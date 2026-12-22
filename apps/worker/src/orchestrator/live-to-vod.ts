import { randomUUID } from "node:crypto";
import {
	deriveLiveToVodStatus,
	hasAisaLiveBinding,
	historicalLiveChannelPlanSchema,
	joinManifestPath,
	type LiveToVodCreateIntent,
	type LiveToVodErrorCode,
	type LiveToVodFamily,
	type LiveToVodFamilyRecord,
	type LiveToVodParams,
	type LiveToVodProviderIdentity,
	type LiveToVodRecord,
	liveToVodFamilyPlan,
	liveToVodFamilySupport,
	liveToVodManifestsOf,
	liveToVodOutputError,
	normalizeLiveToVodRecord,
	priorRollManifestFiles,
	redactSecrets,
	resolveLiveToVodTarget,
	type StepLogEntry,
	stepLogSchema,
} from "@bitovp/core";
import { LiveToVodFenceError, persistLiveToVodAttempt } from "@bitovp/db";
import {
	ChannelStateError,
	type LiveChannelDeps,
	type LiveChannelRow,
} from "./live-channel-runtime";
import {
	isBitmovinError,
	ManifestCreateNotAuthorizedError,
	ManifestIdentityAmbiguousError,
	ManifestIdentityLookupError,
	ManifestIdentityScanIncompleteError,
} from "./ops/shared";
import type { SdkOps, TaskStatusResult } from "./sdk-ops";
import type { CreateStamp } from "./stamping-fetch";

/**
 * The live-to-VOD record is core's `LiveToVodRecord` : per-family
 * status + manifest id/url/error, with the overall status DERIVED from the
 * families. Here it is held with `families` present — the worker always
 * writes the new shape.
 */
type LiveToVodWorkRecord = LiveToVodRecord & {
	attemptId: string;
	revision: number;
	liveChannelRunId: string;
	outputKey: string;
	families: LiveToVodFamilyRecord[];
};

type LiveToVodAttemptCoordinates = {
	attemptId: string;
	liveChannelRunId: string;
	encodingId: string;
};

type LiveToVodErrorFamily = Extract<LiveToVodFamilyRecord, { status: "ERROR" }>;

class RetiredLiveToVodOutputError extends Error {}

class LiveToVodStaleAttemptError extends Error {
	constructor() {
		super("live-to-VOD attempt lost its exact channel/run fence");
		this.name = "LiveToVodStaleAttemptError";
	}
}

// Use the recorded writers, just as we use their paths. A new manifest
// may be public only for the same output and family, with unanimous opt-in.
function recordingManifestAcl(
	entries: readonly StepLogEntry[],
	outputKey: string,
	family: LiveToVodFamily,
) {
	const ref = `output:${outputKey}`;
	let matched = false;
	for (const { kind, status, refs, payload } of entries) {
		if (kind !== `CREATE_MANIFEST_${family}`) continue;
		const index = Array.isArray(refs.mirrorOutputIds)
			? refs.mirrorOutputIds.indexOf(ref)
			: -1;
		if (refs.outputId !== ref && index < 0) continue;
		const acl =
			index >= 0 && Array.isArray(payload.mirrorOutputAcls)
				? payload.mirrorOutputAcls[index]
				: payload.acl;
		if (status !== "DONE" || acl !== "PUBLIC_READ") return "PRIVATE";
		matched = true;
	}
	return matched ? "PUBLIC_READ" : "PRIVATE";
}

function familyManifestId(family: LiveToVodFamilyRecord): string | undefined {
	return "manifestId" in family ? family.manifestId : undefined;
}

function familyProviderIdentity(
	family: LiveToVodFamilyRecord,
): LiveToVodProviderIdentity | undefined {
	return "providerIdentity" in family ? family.providerIdentity : undefined;
}

function liveToVodFamilyError(
	family: LiveToVodFamilyRecord,
	errorCode: LiveToVodErrorCode,
	technicalDetail: string,
	overrides: Partial<LiveToVodErrorFamily> = {},
): LiveToVodErrorFamily {
	const providerIdentity = familyProviderIdentity(family);
	const createIntent =
		"createIntent" in family ? family.createIntent : undefined;
	const manifestId = familyManifestId(family);
	const cleanup = "cleanup" in family ? family.cleanup : undefined;
	const url = "url" in family ? family.url : undefined;
	return {
		type: family.type,
		status: "ERROR",
		errorCode,
		technicalDetail,
		...(providerIdentity ? { providerIdentity } : {}),
		...(createIntent ? { createIntent } : {}),
		...(manifestId ? { manifestId } : {}),
		...(url ? { url } : {}),
		...(cleanup ? { cleanup } : {}),
		...overrides,
	};
}

/**
 * Polls one DEFAULT manifest's generation to FINISHED. Deliberately a local
 * helper rather than the executor's awaitTask: live-to-VOD is not a compiled
 * step (no CompiledOperation, no step log), and its terminal handling is the
 * simpler VOD-style one (FINISHED wins; ERROR/CANCELED fail).
 */
async function awaitManifest(
	family: LiveToVodFamily,
	manifestId: string,
	sdk: SdkOps,
	poll: {
		intervalMs: number;
		timeoutMs: number;
		sleep(ms: number): Promise<void>;
	},
	label: string,
): Promise<void> {
	const deadline = Date.now() + poll.timeoutMs;
	for (;;) {
		const task =
			family === "HLS"
				? await sdk.getHlsManifestStatus(manifestId)
				: await sdk.getDashManifestStatus(manifestId);
		if (task.status === "FINISHED") {
			return;
		}
		if (
			task.status === "ERROR" ||
			task.status === "CANCELED" ||
			task.status === "TRANSFER_ERROR"
		) {
			const detail = task.messages?.length
				? `: ${task.messages.join("; ")}`
				: "";
			throw new Error(`${label} ended ${task.status}${detail}`);
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`${label} timed out after ${Math.round(poll.timeoutMs / 1000)}s (last status ${task.status})`,
			);
		}
		await poll.sleep(poll.intervalMs);
	}
}

/**
 *  — what a SAVED manifest id reads back as at the provider, on a
 * retry after a start/poll failure or a lost response. The decision this
 * feeds is made BEFORE any new create: FINISHED is adopted as-is, CREATED is
 * started, RUNNING is polled, FAILED is deleted (terminal cleanup) and then
 * replaced, MISSING (404) is replaced. Any other readback failure propagates —
 * the family goes ERROR with its id retained for the next retry.
 */
type ManifestReadback =
	| { kind: "FINISHED" }
	| { kind: "CREATED" }
	| { kind: "RUNNING"; status: string }
	| { kind: "FAILED"; detail: string }
	| { kind: "MISSING" };

async function readbackManifest(
	family: LiveToVodFamily,
	manifestId: string,
	sdk: SdkOps,
): Promise<ManifestReadback> {
	let task: TaskStatusResult;
	try {
		task =
			family === "HLS"
				? await sdk.getHlsManifestStatus(manifestId)
				: await sdk.getDashManifestStatus(manifestId);
	} catch (err) {
		if (isBitmovinError(err) && err.httpStatusCode === 404) {
			return { kind: "MISSING" };
		}
		throw err;
	}
	switch (task.status) {
		case "FINISHED":
			return { kind: "FINISHED" };
		case "CREATED":
			return { kind: "CREATED" };
		case "ERROR":
		case "CANCELED":
		case "TRANSFER_ERROR":
			return {
				kind: "FAILED",
				detail: task.messages?.length
					? `${task.status}: ${task.messages.join("; ")}`
					: task.status,
			};
		default:
			return { kind: "RUNNING", status: task.status };
	}
}

/**
 *  — terminal cleanup of a default manifest this roll can no longer
 * use (for example, generation failed or the destination changed). The exact
 * provider id and DELETE_PENDING intent are persisted before this helper runs;
 * a rejected delete or non-404 readback leaves that identity unresolved and
 * blocks replacement. Returns true only after readback confirms it is gone.
 */
async function discardManifest(
	family: LiveToVodFamily,
	manifestId: string,
	sdk: SdkOps,
	why: string,
): Promise<boolean> {
	try {
		if (family === "HLS") {
			await sdk.deleteHlsManifest(manifestId);
		} else {
			await sdk.deleteDashManifest(manifestId);
		}
		const readback = await readbackManifest(family, manifestId, sdk);
		if (readback.kind === "MISSING") {
			return true;
		}
		console.error(
			`[live-channel] live-to-VOD delete of ${family} manifest ${manifestId} was not confirmed (${String(redactSecrets(why))}); readback is ${readback.kind}`,
		);
		return false;
	} catch (err) {
		const safeWhy = String(redactSecrets(why));
		const safeError = String(
			redactSecrets(err instanceof Error ? err.message : String(err)),
		);
		console.error(
			`[live-channel] live-to-VOD could not delete ${family} manifest ${manifestId} (${safeWhy}): ${safeError} — it is an ORPHAN at the provider until a retry deletes it`,
		);
		return false;
	}
}

/**
 * A live-to-VOD record write that FAILED (the DB, not the provider). Distinct
 * from a family failure on purpose: a family failure is recorded and the loop
 * moves on; a persist failure means nothing more can be recorded, so the roll
 * stops where it is. The create identity was persisted before the provider
 * POST, so a response that arrived after this failed write stays attributable
 * and a retry may only reconcile it; it is never deleted without a durable id.
 */
class LiveToVodPersistError extends Error {
	constructor(cause: unknown) {
		super(
			`live-to-VOD record could not be persisted: ${
				cause instanceof Error ? cause.message : String(cause)
			}`,
			{ cause },
		);
		this.name = "LiveToVodPersistError";
	}
}

/** Reuse the channel's normal ownership checks and stamped SDK factory. */
export function createLiveToVodAction(
	deps: Pick<
		LiveChannelDeps,
		"prisma" | "now" | "pollIntervalMs" | "pollTimeoutMs" | "sleep"
	>,
	{
		loadChannel,
		encodingIdOf,
		sdkFor,
	}: {
		loadChannel(id: string): Promise<LiveChannelRow>;
		encodingIdOf(row: LiveChannelRow): string;
		sdkFor(
			row: LiveChannelRow,
			monitoringSignal: undefined,
			manifestStamp: CreateStamp,
		): Promise<SdkOps>;
	},
) {
	/**
	 * live-to-VOD (P5): Bitmovin has NO live-to-VOD API. This generates
	 * DEFAULT VOD manifests over the channel's own STOPPED encoding —
	 * i.e. over the segments it already recorded — and starts them with
	 * **manifestGenerator LEGACY**, the single documented exception to
	 * C3's "always V2" (V2 refuses a live encoding's muxings).
	 *
	 * STOPPED-only by design: a RUNNING channel's recording is still
	 * growing, so a manifest generated now would be truncated and
	 * immediately stale. The output is REUSED from the channel's own step
	 * log (`output:<key>` → resourceId), so no new credentials are needed
	 * and the VOD manifest lands beside the recording it describes.
	 *
	 * WHERE it lands is a provider constraint, not a preference (C35): a
	 * default manifest's `outputPath` must be a PARENT of every muxing's,
	 * or the create is refused with `code 2701`. The destination is
	 * therefore DERIVED from the muxing paths in this channel's own step
	 * log, and an explicit `params.path` is held to the same rule here
	 * rather than at Bitmovin — see `resolveLiveToVodTarget`. Because that
	 * path is the same on every roll, a RETRY is separated by FILENAME:
	 * earlier rolls' manifests are read back from the records and the new
	 * one counts past them, so a re-run never overwrites a previous one.
	 *
	 * WHICH families is a property of the recording, not a preference either
	 * a DASH default manifest
	 * enumerates fMP4 muxings only, so the default over a segmented-TS
	 * recording is HLS alone (`liveToVodFamilySupport`). Each family is then
	 * processed INDEPENDENTLY with its own status, id, url and error on the
	 * record; the overall status is derived (FINISHED / PARTIAL / ERROR) and
	 * one family's failure never erases another's success. A retry (the
	 * route carries a PARTIAL/ERROR record forward) re-runs only the failed
	 * families, and a family whose id was saved is READ BACK — adopted,
	 * started, polled or cleaned up — before anything new is created.
	 *
	 * Progress/result live in `liveChannel.liveToVod`. This worker is NOT
	 * the only writer (the earlier "only writer" claim here is what made the
	 * blind update look safe): the route claims RUNNING first so a
	 * double-submit cannot start two runs, a scheduler/route re-air nulls
	 * the column as it mints a new run, and the dead-job reaper stamps
	 * ERROR. So every `save` below is FENCED on `bitmovinEncodingId`
	 *  — a write whose encoding is no longer the channel's current
	 * one is abandoned, never allowed to clobber the new run. Channel
	 * `status` is NEVER touched — a live-to-VOD failure is not a channel
	 * failure.
	 */
	return async function liveToVod(
		liveChannelId: string,
		params: LiveToVodParams,
		coordinates?: LiveToVodAttemptCoordinates,
	): Promise<void> {
		const row = await loadChannel(liveChannelId);
		const encodingId = encodingIdOf(row);
		const claimed = normalizeLiveToVodRecord(row.liveToVod);
		const attemptId = coordinates?.attemptId ?? claimed?.attemptId;
		const liveChannelRunId =
			coordinates?.liveChannelRunId ?? claimed?.liveChannelRunId;
		if (
			claimed === null ||
			attemptId === undefined ||
			liveChannelRunId === undefined ||
			claimed.attemptId !== attemptId ||
			claimed.liveChannelRunId !== liveChannelRunId ||
			claimed.revision === undefined ||
			(coordinates !== undefined && coordinates.encodingId !== encodingId)
		) {
			throw new ChannelStateError(
				"live-to-VOD queue identity does not match the exact claimed channel run",
			);
		}
		const retryableDelivery =
			claimed.status === "RUNNING" ||
			claimed.status === "ERROR" ||
			claimed.status === "PARTIAL";
		if (!retryableDelivery || claimed.errorCode === "L2V_RECORD_INVALID") {
			throw new ChannelStateError(
				claimed.errorCode === "L2V_RECORD_INVALID"
					? "live-to-VOD claimed record is invalid; provider reconciliation is required before another create"
					: `live-to-VOD queue attempt is no longer active (status: ${claimed.status})`,
			);
		}
		if (row.status !== "STOPPED") {
			throw new ChannelStateError(
				`live-to-VOD needs a STOPPED channel (status: ${row.status}) — a running recording would yield a truncated manifest`,
			);
		}
		const outputKey = claimed.outputKey;
		if (!outputKey) {
			throw new ChannelStateError(
				"live-to-VOD claim carries no exact output identity",
			);
		}
		if (params.outputKey !== undefined && params.outputKey !== outputKey) {
			throw new ChannelStateError(
				`Queued output "${params.outputKey}" does not match claimed output "${outputKey}"`,
			);
		}
		// A delivery can outlive an upgrade or a change in the recording's binding.
		// Read both the exact recording and the newest airing, as the public route does.
		const checkPublication = async () => {
			const binding = {
				stepLog: true,
				aisaAnalysisId: true,
				aisaStatus: true,
				aisaSnapshot: true,
			} as const;
			const exact = await deps.prisma.liveChannelRun.findFirst({
				where: {
					id: liveChannelRunId,
					liveChannelId,
					bitmovinEncodingId: encodingId,
				},
				select: {
					...binding,
					liveChannel: {
						select: {
							origin: true,
							plan: true,
							stepLog: true,
							bitmovinEncodingId: true,
							status: true,
							liveToVod: true,
							runs: { orderBy: { seq: "desc" }, take: 1, select: binding },
						},
					},
				},
			});
			if (
				!exact ||
				exact.liveChannel.bitmovinEncodingId !== encodingId ||
				exact.liveChannel.status !== "STOPPED" ||
				normalizeLiveToVodRecord(exact.liveChannel.liveToVod)?.attemptId !==
					attemptId
			)
				throw new LiveToVodStaleAttemptError();
			if (
				hasAisaLiveBinding(exact.liveChannel, exact) ||
				hasAisaLiveBinding(exact.liveChannel, exact.liveChannel.runs[0])
			)
				throw new ChannelStateError(
					"Live-to-VOD publication is unavailable for an AISA recording",
				);
			return liveToVodOutputError(
				outputKey,
				exact.liveChannel.plan,
				exact.liveChannel.stepLog,
				exact.stepLog,
			);
		};
		// A previously dispatched manifest may still be observed. New writes
		// must be safe both in the loaded snapshot and at the provider boundary.
		let outputError =
			(await checkPublication()) ??
			liveToVodOutputError(outputKey, row.plan, row.stepLog);
		const assertPublishable = async () => {
			// Once retired, keep every remaining family read-only for this delivery.
			outputError ??= await checkPublication();
			if (outputError) throw new RetiredLiveToVodOutputError(outputError);
		};
		const plan = historicalLiveChannelPlanSchema.parse(row.plan);
		const target = plan.outputs.find((o) => o.key === outputKey);
		if (!target) {
			throw new ChannelStateError(
				`Output "${outputKey}" is not in the channel plan`,
			);
		}
		//  (review-4 #7). An Akamai MSL output is a LIVE
		// streaming destination addressed by streamId + eventName; it has
		// no bucket and no path, so writing a VOD asset "to <name>/vod"
		// into it is meaningless. It matters because the default is
		// `outputs[0]`, so an MSL-only channel would silently pick it and
		// build a request Akamai cannot honour.
		if (target.kind === "AKAMAI_MSL") {
			const usable = plan.outputs
				.filter(
					(o) =>
						o.kind !== "AKAMAI_MSL" &&
						!liveToVodOutputError(o.key, plan, row.stepLog),
				)
				.map((o) => `"${o.key}" (${o.kind})`);
			throw new ChannelStateError(
				`Output "${outputKey}" is an Akamai MSL live destination and cannot receive a live-to-VOD asset — ${
					usable.length > 0
						? `pick a storage output: ${usable.join(", ")}`
						: "this channel has no storage output to write one to"
				}`,
			);
		}
		// The Bitmovin output resource was created during provisioning —
		// its id lives in the step log, so live-to-VOD never re-creates it.
		const entries = stepLogSchema.parse(row.stepLog);
		const outputId = entries.find(
			(e) => e.step === `output:${outputKey}` && e.status === "DONE",
		)?.resourceId;
		if (!outputId) {
			throw new ChannelStateError(
				`Step log carries no provisioned output for "${outputKey}" — provision the channel first`,
			);
		}
		// C35 / : a DEFAULT manifest's outputPath must be a PARENT
		// of every muxing's outputPath, or the create is refused with
		// `code 2701 … not a sub path`. The old default `<run
		// outputPrefix>/vod`  and its `<name>/vod`
		// predecessor were SIBLINGS of the muxings, so every roll died at
		// the first manifest (measured against the real provider
		// 2026-08-29). Both the derived default and an explicit
		// `params.path` are resolved against the muxing paths the STEP LOG
		// records — see `resolveLiveToVodTarget` for why that source
		// cannot drift from what was sent. #155's re-air isolation
		// survives: for a run-scoped plan every recorded muxing path is
		// already inside the run's subtree, so their parent is too.
		//
		// A RETRY is the second half of the same rule (review-357). A
		// FINISHED or ERRORed roll does not block another one (the route's
		// 409 is RUNNING-only), and a second roll derives the SAME path, so
		// without the earlier rolls' filenames it would point a new manifest
		// resource at the file the first one wrote. They are NOT in the step
		// log — that describes provisioning, and a roll is not a step — so
		// they are read from the records: the run mirror keeps one per run,
		// and this MUST happen before the first `save`, which replaces the
		// latest run's record with this roll's RUNNING one. (The channel
		// column is read too, though by now the route has usually replaced
		// it with its claim — it costs nothing and covers a direct call.)
		const priorRolls = await deps.prisma.liveChannelRun.findMany({
			where: { liveChannelId },
			select: { liveToVod: true },
		});
		const resolved = resolveLiveToVodTarget(
			entries,
			params.path,
			priorRollManifestFiles([
				row.liveToVod,
				...priorRolls.map((run) => run.liveToVod),
			]),
		);
		if (!resolved.ok) {
			throw new ChannelStateError(resolved.reason);
		}
		const { path, nameFor } = resolved.target;
		// The DEFAULT family set is what
		// the RECORDED muxings can carry — a segmented-TS recording rolls HLS
		// alone. Asking the provider for a DASH default manifest over TS is
		// refused (400 / code 2700), and the previous `?? ["HLS", "DASH"]`
		// plus a sequential all-or-error loop then reported the DELIVERED HLS
		// as a whole-record ERROR with `manifests: []` (paid run 2026-08-30).
		// An explicit incompatible family is refused HERE before any provider
		// call; the route 422s it first, so this is the answer for a direct
		// call and the reason both give is the same function's.
		const support = liveToVodFamilySupport(entries);
		const explicit = params.manifests !== undefined;
		const requested: LiveToVodFamily[] = params.manifests ?? support.supported;
		const refused = support.unsupported.find((u) =>
			requested.includes(u.family),
		);
		if (refused) {
			throw new ChannelStateError(refused.reason);
		}
		if (requested.length === 0) {
			throw new ChannelStateError(
				"No manifest family is compatible with this recording's muxings",
			);
		}
		// What the route CLAIMED: a fresh roll (planned families PENDING), or a
		// RETRY carrying a PARTIAL/ERROR record's families forward so only the
		// failed ones run again (§14.6 LF-02 item 5). Those families are this
		// roll's own only at the destination they were created at; a
		// re-targeted roll cannot reuse their ids, so the ones that never
		// finished are cleaned up rather than left behind at the provider.
		const claimedFamilies = claimed?.families ?? [];
		const everyFamilyAtDestination = claimedFamilies.every((family) => {
			const identity = familyProviderIdentity(family);
			return (
				identity === undefined ||
				(identity.encodingId === encodingId &&
					identity.outputId === outputId &&
					identity.outputPath === path)
			);
		});
		const resumable =
			claimed !== null &&
			claimedFamilies.length > 0 &&
			claimed.outputId === outputId &&
			claimed.path === path &&
			everyFamilyAtDestination;
		// Refuse a retarget before replacing the old destination or deleting
		// any provider object that still belongs to it.
		if (
			outputError &&
			!resumable &&
			claimedFamilies.some((family) => familyManifestId(family) !== undefined)
		) {
			throw new ChannelStateError(outputError);
		}
		let record: LiveToVodWorkRecord = {
			status: "RUNNING",
			attemptId,
			revision: claimed.revision,
			liveChannelRunId,
			outputKey,
			...(claimed.queueJobId ? { queueJobId: claimed.queueJobId } : {}),
			requestedAt: claimed.requestedAt ?? deps.now(),
			outputId,
			path,
			...(claimed.priorManifests && claimed.priorManifests.length > 0
				? { priorManifests: claimed.priorManifests }
				: {}),
			families: resumable
				? liveToVodFamilyPlan({
						requested,
						explicit,
						support,
						carried: claimedFamilies,
					})
				: claimedFamilies,
			manifests: [],
		};
		// : this roll's progress writes are FENCED on the encoding it
		// is archiving. A scheduler re-air of a STOPPED channel (sweep.ts case
		// "STOPPED", and the actions-route restart) nulls bitmovinEncodingId
		// and liveToVod and mints a new run in ONE claim; once it lands, this
		// roll belongs to a run that is gone, so a BLIND update (what this was)
		// would write the old run's record over the new run's PROVISIONING
		// state — the #216 blind-writer race, here for live-to-VOD. The token
		// is the encoding id (`encodingId`, read once at entry via
		// encodingIdOf): every re-air changes it, this roll never touches it
		// (so successive saves stay self-consistent, which an `updatedAt` token
		// could not — save itself bumps updatedAt), and it is @unique (so a
		// full re-air cycle back to STOPPED cannot ABA past a bare state-enum
		// token). A String identity match also dodges #254's SQL-NULL
		// `{ equals: DbNull }` sentinel trap. persistFenced's shape: fence the
		// channel write, and mirror to the run only when the fence held.
		// A family outcome is durable on every write, but the roll stays claimed
		// RUNNING until the one final save that also seals `finishedAt`. If the
		// last family made an intermediate save terminal, the route could accept a
		// retry while this worker still had a final write left and that stale write
		// could replace the retry's claim. Once settled, the overall status is
		// derived from the families and `manifests` is always their FINISHED
		// projection .
		const save = async (
			families: LiveToVodFamilyRecord[],
			options: {
				settled?: boolean;
				finishedAt?: string;
				errorCode?: LiveToVodErrorCode;
				technicalDetail?: string;
			} = {},
		): Promise<void> => {
			const next: LiveToVodWorkRecord = {
				...record,
				families,
				manifests: liveToVodManifestsOf(families),
				status: options.settled ? deriveLiveToVodStatus(families) : "RUNNING",
				...(options.finishedAt ? { finishedAt: options.finishedAt } : {}),
				...(options.errorCode ? { errorCode: options.errorCode } : {}),
				...(options.technicalDetail
					? { technicalDetail: options.technicalDetail }
					: {}),
			};
			try {
				record = (await persistLiveToVodAttempt(deps.prisma, {
					liveChannelId,
					liveChannelRunId,
					encodingId,
					attemptId,
					expectedRevision: record.revision,
					// Structural identity fields include names such as outputKey and
					// ownerToken. Generic object redaction treats those key names as
					// secrets and would destroy the CAS/reconciliation identity itself.
					// Provider prose is redacted before it enters technicalDetail.
					record: next,
				})) as LiveToVodWorkRecord;
			} catch (err) {
				if (err instanceof LiveToVodFenceError) {
					throw new LiveToVodStaleAttemptError();
				}
				throw new LiveToVodPersistError(err);
			}
		};
		const replaceFamily = (
			index: number,
			family: LiveToVodFamilyRecord,
		): LiveToVodFamilyRecord[] =>
			record.families.map((current, i) => (i === index ? family : current));
		const familyAt = (index: number): LiveToVodFamilyRecord => {
			const family = record.families[index];
			if (!family) {
				throw new Error(
					`live-to-VOD family index ${index} disappeared during the exact attempt`,
				);
			}
			return family;
		};
		const saveFinishedUnlessTerminal = async (
			families: LiveToVodFamilyRecord[],
		): Promise<void> => {
			const stillInFlight = families.some(
				(family) =>
					family.status === "PENDING" ||
					family.status === "CREATED" ||
					family.status === "RUNNING",
			);
			if (stillInFlight) {
				await save(families);
				return;
			}
			// Keep the last outcome in memory until the one settled write adds
			// finishedAt. Normalization derives overall status from families, so
			// persisting it one write earlier would expose a retryable terminal
			// record while this delivery still owns a final write.
			record = {
				...record,
				families,
				manifests: liveToVodManifestsOf(families),
			};
		};
		let manifestStep: string | undefined;
		let manifestRecovery = false;
		let manifestCreateAllowed = false;
		const sdk = await sdkFor(row, undefined, {
			jobId: liveChannelId,
			currentStep: () => manifestStep,
			beforeMutation: assertPublishable,
			adoptWindow: () => manifestRecovery,
			allowCreate: () => manifestCreateAllowed,
		});
		const poll = {
			intervalMs: deps.pollIntervalMs,
			timeoutMs: deps.pollTimeoutMs,
			sleep: deps.sleep,
		};
		const ownerToken = randomUUID();
		const manifestNameFor = (family: LiveToVodFamily): string =>
			nameFor(family);
		const newIntent = (family: LiveToVodFamily): LiveToVodCreateIntent => ({
			ownerToken,
			status: "CREATE_PENDING",
			requestedAt: deps.now(),
			...(target.kind === "S3"
				? { acl: recordingManifestAcl(entries, outputKey, family) }
				: {}),
		});
		const createFor = async (
			identity: LiveToVodProviderIdentity,
			intent: LiveToVodCreateIntent,
			allowCreate: boolean,
		): Promise<string> => {
			// Reconstruct the exact stamped request. An older S3 intent without
			// an ACL can be looked up but can never authorize a new write.
			if (allowCreate && target.kind === "S3" && !intent.acl)
				throw new Error("Missing S3 manifest ACL on a new create intent");
			const isHls = identity.manifestName.endsWith(".m3u8");
			const create = isHls
				? sdk.createDefaultHlsManifest
				: sdk.createDefaultDashManifest;
			manifestStep = `live-to-vod:${liveChannelRunId}:${identity.attemptId}:${isHls ? "hls" : "dash"}`;
			manifestCreateAllowed = allowCreate;
			// An unresolved intent from this attempt may reconcile, never POST again.
			// A different durable attempt can establish absence before claiming new intent.
			manifestRecovery = !allowCreate && identity.attemptId === attemptId;
			try {
				return await create({
					encodingId: identity.encodingId,
					manifestName: identity.manifestName,
					name: `${String(row.name ?? liveChannelId)} VOD ${identity.manifestName.endsWith(".m3u8") ? "HLS" : "DASH"}`,
					destination: {
						outputId: identity.outputId,
						outputPath: identity.outputPath,
						...(intent.acl ? { acl: intent.acl } : {}),
					},
					strictIdentity: true,
					allowCreate,
				});
			} finally {
				manifestStep = undefined;
				manifestRecovery = false;
				manifestCreateAllowed = false;
			}
		};

		try {
			await save(record.families);

			// A destination change cannot inherit an unfinished provider object.
			// Persist DELETE_PENDING first and require a 404 readback before the
			// family plan is replaced at the new destination.
			if (!resumable) {
				for (let i = 0; i < record.families.length; i++) {
					const stale = familyAt(i);
					const staleId = familyManifestId(stale);
					if (stale.status === "FINISHED" || staleId === undefined) {
						continue;
					}
					if (!familyProviderIdentity(stale)) {
						const invalid = liveToVodFamilyError(
							stale,
							"L2V_RECORD_INVALID",
							"An unfinished legacy family has a provider id but no exact provider identity; automatic cleanup is unsafe",
						);
						await save(replaceFamily(i, invalid), {
							settled: true,
							finishedAt: deps.now(),
							errorCode: "L2V_RECORD_INVALID",
							technicalDetail: invalid.technicalDetail,
						});
						throw new Error(invalid.technicalDetail);
					}
					const pendingCleanup = liveToVodFamilyError(
						stale,
						"L2V_PROVIDER_DELETE_UNCONFIRMED",
						"Retargeted manifest cleanup is pending provider confirmation",
						{
							cleanup: {
								providerId: staleId,
								status: "DELETE_PENDING",
								requestedAt: deps.now(),
								errorCode: "L2V_PROVIDER_DELETE_UNCONFIRMED",
							},
						},
					);
					await save(replaceFamily(i, pendingCleanup));
					await assertPublishable();
					const gone = await discardManifest(
						stale.type,
						staleId,
						sdk,
						"the roll was re-targeted before it finished",
					);
					if (!gone) {
						await save(record.families, {
							settled: true,
							finishedAt: deps.now(),
							errorCode: "L2V_PROVIDER_DELETE_UNCONFIRMED",
							technicalDetail:
								"Retargeted manifest deletion was not confirmed by provider readback",
						});
						throw new Error(
							"Retargeted manifest deletion was not confirmed — no replacement is created",
						);
					}
					const persistedCleanup = familyAt(i);
					const confirmed = liveToVodFamilyError(
						persistedCleanup,
						"L2V_PROVIDER_DELETE_UNCONFIRMED",
						"Retargeted manifest deletion confirmed",
						{
							cleanup: {
								providerId: staleId,
								status: "DELETE_CONFIRMED",
								requestedAt:
									"cleanup" in persistedCleanup && persistedCleanup.cleanup
										? persistedCleanup.cleanup.requestedAt
										: deps.now(),
								confirmedAt: deps.now(),
							},
						},
					);
					await save(replaceFamily(i, confirmed));
				}
				await save(
					liveToVodFamilyPlan({
						requested,
						explicit,
						support,
						carried: [],
					}),
				);
			}
			// Families are INDEPENDENT (§14.6 LF-02 items 3–5): each runs in its
			// own try, records its own outcome, and the loop goes on to the next.
			// A FINISHED family (carried from a retry) and a SKIPPED one are never
			// touched; a carried family that was not requested keeps its history.
			const failures: Array<{
				code: LiveToVodErrorCode;
				detail: string;
			}> = [];
			for (let index = 0; index < record.families.length; index++) {
				let entry = familyAt(index);
				if (
					!requested.includes(entry.type) ||
					entry.status === "FINISHED" ||
					entry.status === "SKIPPED_UNSUPPORTED"
				) {
					continue;
				}
				const family = entry.type;
				const label = `live-to-vod:${family.toLowerCase()}`;
				let stage: "lookup" | "create" | "start" | "status" | "delete" =
					"lookup";
				try {
					let existingId = familyManifestId(entry);
					if (outputError && existingId === undefined) {
						// A pre-upgrade CREATE may have committed without saving its ID.
						// Only reconcile the retained intent. Never mint a new one here.
						const identity = familyProviderIdentity(entry);
						if (!identity || !("createIntent" in entry && entry.createIntent))
							throw new RetiredLiveToVodOutputError(outputError);
						existingId = await createFor(identity, entry.createIntent, false);
						entry = {
							type: family,
							status: "CREATED",
							providerIdentity: identity,
							manifestId: existingId,
						};
						await save(replaceFamily(index, entry));
					}
					if (existingId !== undefined) {
						const identity = familyProviderIdentity(entry);
						if (!identity) {
							throw new Error(
								`${label} has a provider id without an exact provider identity`,
							);
						}
						// A retry over a SAVED id (item 4): read it back and decide —
						// adopt, reuse or clean up — before any create can happen.
						const seen = await readbackManifest(family, existingId, sdk);
						if (seen.kind === "FINISHED") {
							await saveFinishedUnlessTerminal(
								replaceFamily(index, {
									type: family,
									status: "FINISHED",
									providerIdentity: identity,
									manifestId: existingId,
									url: joinManifestPath(
										identity.outputPath,
										identity.manifestName,
									),
								}),
							);
							continue;
						}
						if (outputError && seen.kind !== "RUNNING")
							throw new RetiredLiveToVodOutputError(outputError);
						if (seen.kind === "RUNNING") {
							entry = {
								type: family,
								status: "RUNNING",
								providerIdentity: identity,
								manifestId: existingId,
							};
							await save(replaceFamily(index, entry));
						} else if (seen.kind === "CREATED") {
							entry = {
								type: family,
								status: "CREATED",
								providerIdentity: identity,
								manifestId: existingId,
							};
							await save(replaceFamily(index, entry));
						} else {
							if (seen.kind === "FAILED") {
								stage = "delete";
								const pendingCleanup = liveToVodFamilyError(
									entry,
									"L2V_PROVIDER_DELETE_UNCONFIRMED",
									`${label} ended ${seen.detail}; deletion is pending confirmation`,
									{
										cleanup: {
											providerId: existingId,
											status: "DELETE_PENDING",
											requestedAt: deps.now(),
											errorCode: "L2V_PROVIDER_DELETE_UNCONFIRMED",
										},
									},
								);
								await save(replaceFamily(index, pendingCleanup));
								await assertPublishable();
								const gone = await discardManifest(
									family,
									existingId,
									sdk,
									`its generation ended ${seen.detail}`,
								);
								if (!gone) {
									throw new Error(
										`${label} manifest ${existingId} ended ${seen.detail} and could not be deleted — no replacement is created until it is`,
									);
								}
								const requestedAt =
									pendingCleanup.cleanup?.requestedAt ?? deps.now();
								await save(
									replaceFamily(
										index,
										liveToVodFamilyError(
											pendingCleanup,
											"L2V_PROVIDER_DELETE_UNCONFIRMED",
											"Provider deletion confirmed",
											{
												cleanup: {
													providerId: existingId,
													status: "DELETE_CONFIRMED",
													requestedAt,
													confirmedAt: deps.now(),
												},
											},
										),
									),
								);
							}
							// Gone (deleted, or never there): this family starts over.
							// Its old url stays in the taken set through the claim the
							// route carried, so the replacement counts past it.
							entry = { type: family, status: "PENDING" };
							await save(replaceFamily(index, entry));
						}
					}
					entry = familyAt(index);
					if (familyManifestId(entry) === undefined) {
						// The VOD manifest now shares a directory with the LIVE
						// ones, so the FILENAME is what keeps them apart — the
						// live plan's own `stream.m3u8`/`stream.mpd` must not be
						// overwritten by the archive of the very run they describe.
						let identity = familyProviderIdentity(entry);
						let intent =
							"createIntent" in entry ? entry.createIntent : undefined;
						if (!identity || !intent) {
							identity = {
								attemptId,
								encodingId,
								outputId,
								outputPath: path,
								manifestName: manifestNameFor(family),
							};
							intent = newIntent(family);
							entry = {
								type: family,
								status: "PENDING",
								providerIdentity: identity,
								createIntent: intent,
							};
							await save(replaceFamily(index, entry));
						}
						const ownsCreate =
							identity.attemptId === attemptId &&
							intent.ownerToken === ownerToken;
						stage = ownsCreate ? "create" : "lookup";
						let manifestId: string;
						try {
							manifestId = await createFor(identity, intent, ownsCreate);
						} catch (err) {
							if (
								err instanceof ManifestCreateNotAuthorizedError &&
								identity.attemptId !== attemptId
							) {
								identity = {
									attemptId,
									encodingId,
									outputId,
									outputPath: path,
									manifestName: manifestNameFor(family),
								};
								intent = newIntent(family);
								entry = {
									type: family,
									status: "PENDING",
									providerIdentity: identity,
									createIntent: intent,
								};
								await save(replaceFamily(index, entry));
								stage = "create";
								manifestId = await createFor(identity, intent, true);
							} else {
								throw err;
							}
						}
						entry = {
							type: family,
							status: "CREATED",
							providerIdentity: identity,
							manifestId,
						};
						// Item 4: the id is DURABLE before start/poll. If this write
						// fails, the pre-POST create identity remains durable and the
						// retry becomes lookup-only; never delete an id the DB did not
						// successfully retain.
						await save(replaceFamily(index, entry));
					}
					entry = familyAt(index);
					if (entry.status === "CREATED") {
						await assertPublishable();
						stage = "start";
						// C3 exception: LEGACY is what can enumerate a live
						// encoding's recorded muxings.
						if (family === "HLS") {
							await sdk.startHlsManifest(entry.manifestId, {
								manifestGenerator: "LEGACY",
							});
						} else {
							await sdk.startDashManifest(entry.manifestId, {
								manifestGenerator: "LEGACY",
							});
						}
						entry = {
							type: family,
							status: "RUNNING",
							providerIdentity: entry.providerIdentity,
							manifestId: entry.manifestId,
						};
						await save(replaceFamily(index, entry));
					}
					entry = familyAt(index);
					if (entry.status !== "RUNNING") {
						throw new Error(`${label} did not reach a runnable provider state`);
					}
					stage = "status";
					await awaitManifest(family, entry.manifestId, sdk, poll, label);
					await saveFinishedUnlessTerminal(
						replaceFamily(index, {
							type: family,
							status: "FINISHED",
							providerIdentity: entry.providerIdentity,
							manifestId: entry.manifestId,
							url: joinManifestPath(
								entry.providerIdentity.outputPath,
								entry.providerIdentity.manifestName,
							),
						}),
					);
				} catch (err) {
					if (
						err instanceof LiveToVodPersistError ||
						err instanceof LiveToVodStaleAttemptError ||
						err instanceof ChannelStateError
					) {
						throw err;
					}
					// This family failed; the others still run, and whatever it
					// created stays recorded (manifestId/url) for the retry's readback.
					const message = String(
						redactSecrets(err instanceof Error ? err.message : String(err)),
					);
					const code: LiveToVodErrorCode =
						err instanceof RetiredLiveToVodOutputError
							? "L2V_RETIRED_OUTPUT"
							: err instanceof ManifestIdentityAmbiguousError ||
									err instanceof ManifestIdentityScanIncompleteError
								? "L2V_PROVIDER_LOOKUP_AMBIGUOUS"
								: err instanceof ManifestIdentityLookupError
									? "L2V_PROVIDER_LOOKUP_FAILED"
									: err instanceof ManifestCreateNotAuthorizedError
										? "L2V_QUEUE_STATE_UNKNOWN"
										: stage === "delete"
											? "L2V_PROVIDER_DELETE_UNCONFIRMED"
											: stage === "start"
												? "L2V_PROVIDER_START_FAILED"
												: stage === "status"
													? "L2V_PROVIDER_STATUS_FAILED"
													: stage === "lookup"
														? "L2V_PROVIDER_LOOKUP_FAILED"
														: "L2V_PROVIDER_CREATE_FAILED";
					entry = familyAt(index);
					const failed = liveToVodFamilyError(entry, code, message, {
						...("createIntent" in entry && entry.createIntent
							? {
									createIntent: {
										...entry.createIntent,
										...(code === "L2V_PROVIDER_LOOKUP_FAILED" ||
										code === "L2V_PROVIDER_LOOKUP_AMBIGUOUS" ||
										code === "L2V_QUEUE_STATE_UNKNOWN"
											? {
													status: "LOOKUP_UNKNOWN" as const,
													errorCode: code,
													technicalDetail: message,
												}
											: {}),
									},
								}
							: {}),
					});
					failures.push({ code, detail: `${family}: ${message}` });
					await save(replaceFamily(index, failed));
				}
			}
			const detail = failures.map((failure) => failure.detail).join("; ");
			await save(record.families, {
				settled: true,
				finishedAt: deps.now(),
				...(failures[0] ? { errorCode: failures[0].code } : {}),
				...(detail ? { technicalDetail: detail } : {}),
			});
			if (failures.length > 0) {
				// FINISHED families are already on the record (PARTIAL keeps them);
				// the job still fails so the failure is visible where jobs are.
				throw new Error(`live-to-VOD ${record.status}: ${detail}`);
			}
		} catch (err) {
			if (err instanceof LiveToVodStaleAttemptError) {
				console.warn(
					`[live-channel] live-to-VOD attempt ${attemptId} lost its exact channel/run fence; abandoning stale delivery`,
				);
				return;
			}
			throw err;
		}
	};
}
