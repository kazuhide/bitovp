import "server-only";
import type BitmovinApi from "@bitmovin/api-sdk";
import type { GenericS3Input } from "@bitmovin/api-sdk";
import {
	compareSlateCompatibility,
	decideSlatePreparation,
	describeMediaDifferences,
	heartbeatIngestMedia,
	isSlateSupportedProvider,
	type MediaAttributes,
	matchesExpectedAzureAccount,
	normalizeSlateInputPath,
	type ProbeResult,
	parseMediaAttributes,
	type SlateInputPath,
	type SlateSource,
	slateConversionDestination,
	slateImageDifference,
	slateS3InputEndpoint,
} from "@bitovp/core";
import type { CredentialSummary, SlateReceipt } from "@bitovp/db";
import { fileQcStorageNamespace } from "@bitovp/storage";
import type {
	SlatePreflightDto,
	SlatePreflightStandDown,
} from "@/lib/live-runtime/schemas";
import type { ServerContext } from "./context";
import { inspectSlate, slateHistory } from "./slate-inspection";
import { browserForCredentialId } from "./storage";

/**
 * Slate compatibility PREFLIGHT for the direct registration path (C36 / WP-A2).
 *
 * `POST /api/live-channels/[id]/insertable-content` used to hand any
 * `{inputId, inputPath}` straight to Bitmovin. Measured 2026-09-02 (channel
 * 0645c2f1): a 23.976 fps / 44.1 kHz clip registered against a 30 fps /
 * 48 kHz ingest reached READY in one second and both scheduled insertions
 * went to provider ERROR 21 s after scheduling — READY validates nothing.
 * The scheduled-source path (`apps/worker/src/orchestrator/slate-register.ts`,
 * ) had run this check since 2026-08-29; the direct path did not.
 *
 * The web tier owns no ffprobe. The probe is the STORAGE INSPECTION the
 * worker already performs for the storage browser (a bounded read + ffprobe,
 * written to `StorageInspection.probe`), so this module adopts the object's
 * latest FINISHED inspection, or starts one and reports PENDING — the picker
 * polls until it lands. The verdict itself is `compareSlateCompatibility`
 * from `@bitovp/core`, the same table the worker uses, against the same
 * ingest reference the worker reads (`loadChannelIngestMedia`'s two
 * instruments, in the same order: the run's recorded reference, then the
 * encoder's heartbeat).
 *
 * Conservative like its worker sibling: a candidate that cannot be resolved
 * to a readable object (a legacy `inputId` whose bucket no vaulted credential
 * can open, an unsupported input type, an inspection that errored) is
 * UNVERIFIED with a stated reason — never silently accepted as "compatible".
 * For the raw `inputs` shape that still registers (stood down, and says so);
 * for the picker's shape the same verdict carries a REFUSE preparation (row
 * #330): what cannot be probed cannot be converted, so it is not registered.
 */

export type SlatePreflightRequest =
	| { kind: "source"; source: SlateSource }
	| { kind: "input"; inputId: string; inputPath: string };

type PreflightResult =
	| { status: "PENDING"; dto: SlatePreflightDto }
	| { status: "OK"; dto: SlatePreflightDto; candidate: SlateSource | null }
	| {
			status: "INCOMPATIBLE";
			dto: SlatePreflightDto;
			candidate: SlateSource;
			/** True when the refusal is the still-image kind, not an attribute. */
			image: boolean;
	  }
	| {
			status: "UNVERIFIED";
			dto: SlatePreflightDto;
			candidate: SlateSource | null;
	  };

export type SlatePreflightOutcome = PreflightResult & {
	verify?: () => Promise<boolean>;
	receipt?: SlateReceipt;
};

/** The plain sentence a stood-down verdict carries — one spelling everywhere. */
export function unverifiedSummary(
	standDown: SlatePreflightStandDown,
	note: string,
): string {
	return `preflight UNVERIFIED (${standDown}): ${note}`;
}

/**
 * How many vaulted credentials the legacy-shape resolver will try against a
 * bucket before giving up — the same cap as the storage browser's
 * "which credential opens this bucket?" search (`find-credential-for-bucket`).
 */
export const LEGACY_CREDENTIAL_SEARCH_CAP = 8;

/**
 * What the channel's CURRENT run is ingesting — the web mirror of the worker's
 * `loadChannelIngestMedia`, same two instruments in the same order. Never
 * throws: no reference is "no opinion".
 */
export async function loadSlateIngestReference(
	ctx: ServerContext,
	channelId: string,
): Promise<MediaAttributes | null> {
	const run = await ctx.prisma.liveChannelRun
		.findFirst({
			where: { liveChannelId: channelId },
			orderBy: { seq: "desc" },
			select: { ingestMedia: true, lastHeartbeat: true },
		})
		.catch(() => null);
	if (run) {
		return (
			parseMediaAttributes(run.ingestMedia) ??
			heartbeatIngestMedia(run.lastHeartbeat)
		);
	}
	const channel = await ctx.prisma.liveChannel
		.findUnique({
			where: { id: channelId },
			select: { lastHeartbeat: true },
		})
		.catch(() => null);
	return heartbeatIngestMedia(channel?.lastHeartbeat ?? null);
}

type StorageInput = {
	bucket: string;
	matches: (
		ctx: ServerContext,
		credential: CredentialSummary,
	) => boolean | Promise<boolean>;
};

/** A generic endpoint can serve multiple private namespaces under the same
 * bucket name. Compare the account in memory only, never in a DTO or receipt. */
async function matchesGenericS3(
	ctx: ServerContext,
	credential: CredentialSummary,
	input: GenericS3Input,
) {
	const { provider } = credential;
	if (
		(provider !== "GENERIC_S3" &&
			provider !== "AKAMAI_OBJECT_STORAGE" &&
			provider !== "OCI_OBJECT_STORAGE") ||
		!input.host ||
		!input.accessKey ||
		typeof input.ssl !== "boolean" ||
		(input.accessStyle !== "PATH" && input.accessStyle !== "VIRTUAL_HOSTED")
	)
		return false;
	const config = (credential.config ?? {}) as Record<string, unknown>;
	const endpoint = slateS3InputEndpoint(provider, config);
	// Compare the provider's effective port even when it was omitted at creation.
	if (
		!endpoint ||
		endpoint.host !== input.host.toLowerCase() ||
		endpoint.ssl !== input.ssl ||
		endpoint.port !== (input.port ?? 8000) ||
		endpoint.accessStyle !== input.accessStyle ||
		(input.signingRegion && input.signingRegion !== endpoint.signingRegion)
	)
		return false;
	const auth = await ctx.credentials.revealVersioned(credential.id);
	return (
		auth.provider === provider &&
		auth.updatedAt.getTime() === credential.updatedAt.getTime() &&
		JSON.parse(auth.secret)?.accessKeyId === input.accessKey
	);
}

/** A readable bucket alone is not proof of the provider's object location. */
async function resolveInputBucket(
	api: BitmovinApi,
	inputId: string,
): Promise<StorageInput | { bucket: null; reason: string }> {
	const typed = await api.encoding.inputs.type.get(inputId);
	const type = String(typed.type ?? "");
	switch (type) {
		case "S3": {
			const input = await api.encoding.inputs.s3.get(inputId);
			// S3 bucket names are unique within an AWS partition, not across
			// China, GovCloud and standard AWS deployments.
			const partition = fileQcStorageNamespace({
				provider: "AWS_S3",
				config: {
					region: input.cloudRegion?.toLowerCase().replaceAll("_", "-"),
				},
			});
			return input.bucketName
				? {
						bucket: input.bucketName,
						matches: (_, { provider, config }) =>
							provider === "AWS_S3" &&
							fileQcStorageNamespace({
								provider,
								config: config as Record<string, unknown>,
							}) === partition,
					}
				: { bucket: null, reason: "S3 input carries no bucketName" };
		}
		case "GENERIC_S3": {
			const input = await api.encoding.inputs.genericS3.get(inputId);
			return input.bucketName
				? {
						bucket: input.bucketName,
						matches: (ctx, credential) =>
							matchesGenericS3(ctx, credential, input),
					}
				: { bucket: null, reason: "Generic S3 input carries no bucketName" };
		}
		case "GCS": {
			const input = await api.encoding.inputs.gcs.get(inputId);
			return input.bucketName
				? {
						bucket: input.bucketName,
						matches: (_, credential) => credential.provider === "GCS_HMAC",
					}
				: { bucket: null, reason: "GCS input carries no bucketName" };
		}
		case "AZURE": {
			const input = await api.encoding.inputs.azure.get(inputId);
			return input.container
				? {
						bucket: input.container,
						matches: (_, credential) =>
							!!input.accountName &&
							matchesExpectedAzureAccount(input.accountName, credential),
					}
				: { bucket: null, reason: "Azure input carries no container" };
		}
		default:
			return {
				bucket: null,
				reason: `input type ${type || "unknown"} is not a browsable file storage`,
			};
	}
}

/** Preserve the legacy stand-down for an empty vault or an unreadable
 * object. A different storage location cannot stand in for that object. */
async function findCredentialForObject(
	ctx: ServerContext,
	input: StorageInput,
	key: string,
	boundId?: string,
): Promise<CredentialSummary | "mismatch" | null> {
	const candidates = boundId
		? [await ctx.credentials.get(boundId)]
		: (await ctx.credentials.list()).filter((c) =>
				isSlateSupportedProvider(c.provider),
			);
	// Only a compatible storage location consumes a remote probe.
	let probes = 0;
	for (const candidate of candidates) {
		if (probes >= LEGACY_CREDENTIAL_SEARCH_CAP) break;
		let browser: Awaited<ReturnType<typeof browserForCredentialId>> = null;
		try {
			if (!candidate || !(await input.matches(ctx, candidate))) continue;
			if (boundId) return candidate;
			probes += 1;
			browser = await browserForCredentialId(ctx, candidate.id, undefined, {
				expectedCredential: candidate,
			});
			if (!browser) continue;
			const page = await browser.listObjects({
				bucket: input.bucket,
				prefix: key,
				limit: 1,
			});
			if (page.objects.some((object) => object.key === key)) return candidate;
		} catch {
			// Missing credentials or a redacted input are not evidence.
		} finally {
			browser?.dispose?.();
		}
	}
	return probes === 0 && candidates.length ? "mismatch" : null;
}

function unverified(
	standDown: SlatePreflightStandDown,
	note: string,
	inputPath: SlateInputPath,
	candidate: SlateSource | null,
): SlatePreflightOutcome {
	return {
		status: "UNVERIFIED",
		candidate,
		dto: {
			status: "DONE",
			verdict: "UNVERIFIED",
			standDown,
			note,
			summary: unverifiedSummary(standDown, note),
			inputPath,
			...(candidate ? { candidate } : {}),
			// : a picked file nobody could probe is REFUSED, not
			// registered as it is — an unprobed MP4 would air with half-speed
			// audio, an unprobed MKV never. The raw `inputs` shape ignores
			// `preparation` (no credential to write with) and stands down as
			// before.
			preparation: { action: "REFUSE", reason: note },
		},
	};
}

/**
 * Resolve the request to an object, adopt or start its inspection, and judge
 * it against the channel's ingest. See the module docblock for the
 * stand-down rules.
 */
export async function runSlatePreflight(options: {
	ctx: ServerContext;
	api: BitmovinApi;
	channelId: string;
	request: SlatePreflightRequest;
	bitmovinAccountId: string;
	inspectionId?: string;
	reselect?: boolean;
}): Promise<SlatePreflightOutcome> {
	const { ctx, api, channelId, request } = options;
	const inputPath = normalizeSlateInputPath(
		request.kind === "source" ? request.source.key : request.inputPath,
	);

	const history = await slateHistory(
		ctx,
		options.bitmovinAccountId,
		request,
		inputPath.path,
	);
	const refuse = (
		code: NonNullable<SlatePreflightDto["code"]>,
		inspectionId = history.receipt?.resourceId,
	) => {
		const note =
			code === "QUEUE_DELIVERY_FAILED"
				? "The queue did not deliver this inspection. Run a new check."
				: code === "SLATE_SOURCE_UNVERIFIED"
					? "The selected file has no readable, stable version."
					: "Check the selected Slate inspection again before registration.";
		const result = unverified("INSPECTION_FAILED", note, inputPath, null);
		return { ...result, dto: { ...result.dto, inspectionId, code } };
	};
	if (history.receipt && history.receipt.resourceId !== options.inspectionId)
		return refuse("SLATE_RECHECK_REQUIRED");
	if (
		(!history.receipt && options.inspectionId) ||
		(history.receipt && !history.row && !options.reselect)
	)
		return refuse("SLATE_RESELECT_REQUIRED");
	const unresolved = (reason: SlatePreflightStandDown, note: string) =>
		history.receipt
			? refuse("SLATE_SOURCE_UNVERIFIED")
			: {
					...unverified(reason, note, inputPath, null),
					verify: history.stillUnbound,
				};

	// 1. Which object?
	let candidate: SlateSource;
	let expectedCredential: CredentialSummary | undefined;
	let verifyInput: (() => Promise<boolean>) | undefined;
	if (request.kind === "source") {
		candidate = { ...request.source, key: inputPath.path };
		const credential = await ctx.credentials.get(candidate.credentialId);
		if (!credential) return refuse("SLATE_SOURCE_UNVERIFIED");
		expectedCredential = credential;
	} else {
		let resolved: Awaited<ReturnType<typeof resolveInputBucket>>;
		try {
			resolved = await resolveInputBucket(api, request.inputId);
		} catch (err) {
			return unresolved(
				"INPUT_UNRESOLVED",
				`the Bitmovin input ${request.inputId} could not be read: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		if (resolved.bucket === null) {
			return unresolved(
				"INPUT_UNRESOLVED",
				`the Bitmovin input ${request.inputId} names no bucket to probe (${resolved.reason})`,
			);
		}
		// A revoked selection cannot fall back to a different credential.
		const credential = await findCredentialForObject(
			ctx,
			resolved,
			inputPath.path,
			history.row && !options.reselect ? history.row.credentialId : undefined,
		);
		if (credential === "mismatch") return refuse("SLATE_SOURCE_UNVERIFIED");
		if (!credential) {
			return unresolved(
				"NO_CREDENTIAL",
				`no vaulted storage credential can read ${resolved.bucket}/${inputPath.path}, so the clip was not probed`,
			);
		}
		expectedCredential = credential;
		candidate = {
			credentialId: credential.id,
			bucket: resolved.bucket,
			key: inputPath.path,
		};
		verifyInput = async () => {
			try {
				const current = await resolveInputBucket(api, request.inputId);
				return (
					current.bucket === resolved.bucket &&
					(await current.matches(ctx, credential))
				);
			} catch {
				return false;
			}
		};
	}

	// 2. Poll only the bound inspection. Delivery failures cannot
	// stand down as a legacy parser failure.
	const checked = await inspectSlate(
		ctx,
		candidate,
		history,
		options.reselect === true,
		expectedCredential,
	);
	if (typeof checked === "string") return refuse(checked);
	const { row: latest, receipt } = checked;
	const verify = async () =>
		(await checked.verify()) && (!verifyInput || (await verifyInput()));
	if (latest.handoffFailure)
		return refuse(
			latest.handoffFailure === "QUEUE_DELIVERY_FAILED"
				? "QUEUE_DELIVERY_FAILED"
				: "SLATE_SOURCE_UNVERIFIED",
			latest.id,
		);
	if (latest.status === "ERROR") {
		const result = unverified(
			"INSPECTION_FAILED",
			`the object's inspection failed (${latest.error ?? "no reason recorded"}), so its attributes could not be compared`,
			inputPath,
			candidate,
		);
		return {
			...result,
			verify,
			receipt,
			dto: { ...result.dto, inspectionId: latest.id },
		};
	}
	if (latest.status !== "FINISHED") {
		return {
			status: "PENDING",
			dto: {
				status: "PENDING",
				inspectionId: latest.id,
				...(checked.unconfirmed && { code: "QUEUE_ACK_UNCONFIRMED" as const }),
				summary: `PENDING: inspection ${latest.id} is ${latest.status}`,
				candidate,
				inputPath,
			},
		};
	}

	// 3. The verdict.
	const probe = (latest.probe ?? null) as ProbeResult | null;
	const ingest = await loadSlateIngestReference(ctx, channelId);
	const verdict = compareSlateCompatibility(ingest, probe);
	const preparation = decideSlatePreparation(probe, ingest);
	//  follow-up: where a conversion would land — the channel's own
	// S3-family output (its credential writes there already), else next to
	// the source. Named without its credential id.
	let conversionDestination: SlatePreflightDto["conversionDestination"];
	if (preparation.action === "NORMALIZE") {
		// Not caught: a failed plan read must not turn into a confident
		// "next to the source" — the worker derives the truth from the plan.
		const channel = await ctx.prisma.liveChannel.findUnique({
			where: { id: channelId },
			select: { plan: true },
		});
		const destination = slateConversionDestination(channel?.plan ?? null);
		conversionDestination = destination
			? {
					bucket: destination.bucket,
					keyPrefix: destination.keyPrefix,
					sameAsSource: false,
				}
			: {
					bucket: candidate.bucket,
					keyPrefix: candidate.key.includes("/")
						? candidate.key.slice(0, candidate.key.lastIndexOf("/"))
						: "",
					sameAsSource: true,
				};
	}
	const base = {
		status: "DONE" as const,
		inspectionId: latest.id,
		candidate,
		inputPath,
		kind: verdict.kind,
		container: verdict.container,
		differences: verdict.differences,
		compared: verdict.compared,
		notComparable: verdict.notComparable,
		probe: latest.probe ?? null,
		// : what registration will do about the verdict. The picker's
		// shape acts on it (convert / wait / register as is); the raw shape has
		// no credential to write with, so it still refuses on the verdict.
		preparation,
		...(conversionDestination ? { conversionDestination } : {}),
	};
	if (!verdict.ok) {
		const image = slateImageDifference(verdict) !== undefined;
		const note = image
			? "The still-image slate could not be registered. Use a JPG or PNG and set a display duration when inserting."
			: describeMediaDifferences(verdict.differences.filter((d) => d.blocking));
		return {
			status: "INCOMPATIBLE",
			verify,
			receipt,
			candidate,
			image,
			dto: {
				...base,
				verdict: "INCOMPATIBLE",
				note,
				summary: `INCOMPATIBLE: ${note.replace(/\n/g, "; ")}`,
			},
		};
	}
	if (verdict.standDown !== null) {
		const note =
			verdict.standDown === "NO_PROBE"
				? "the inspection recorded no ffprobe result, so the clip's attributes could not be compared"
				: verdict.standDown === "NO_COMPARABLE_ATTRIBUTE"
					? "the ingest reference carries no attribute the clip can be compared on, so nothing was verified"
					: "the channel has no ingest reference yet (no heartbeat and no recorded source), so the clip's attributes could not be compared";
		return {
			status: "UNVERIFIED",
			verify,
			receipt,
			candidate,
			dto: {
				...base,
				verdict: "UNVERIFIED",
				standDown: verdict.standDown,
				note,
				summary: unverifiedSummary(verdict.standDown, note),
			},
		};
	}
	// An OK names its scope (rev406 R1): on a heartbeat reference the clip was
	// compared on geometry, rates and codecs, and NOT on profile, level, pixel
	// format or channels — "matches the live ingest" alone read as all of it.
	return {
		status: "OK",
		verify,
		receipt,
		candidate,
		dto: {
			...base,
			verdict: "OK",
			summary: `OK: matches the live ingest on ${verdict.compared.join(", ")}${
				verdict.notComparable.length > 0
					? `; not comparable: ${verdict.notComparable.join(", ")}`
					: ""
			}`,
		},
	};
}
