import "server-only";
import { createHash } from "node:crypto";
import {
	masterKeyFromEnv,
	type SlateSource,
	sameSlateSourceVersion,
	slateSourceIdentitySchema,
} from "@bitovp/core";
import {
	type CredentialSummary,
	readCheckedSlate,
	SLATE_INSPECTION_SELECT,
	type SlateInspection,
	type SlateReceipt,
	slateReceipt,
} from "@bitovp/db";
import type { ServerContext } from "./context";
import { handOffStorageRow } from "./inspection-handoff";
import type { SlatePreflightRequest } from "./slate-preflight";
import { browserForCredentialId } from "./storage";

/** The request survives both credential deletion and inspection pruning.
 * Locate it before attempting to turn an input ID back into a credential. */
export async function slateHistory(
	ctx: ServerContext,
	accountId: string,
	request: SlatePreflightRequest,
	path: string,
) {
	const key =
		request.kind === "source"
			? [request.source.credentialId, request.source.bucket]
			: [request.inputId];
	const requestKey = createHash("sha256")
		.update(JSON.stringify([accountId, request.kind, ...key, path]))
		.digest("hex");
	const where = { kind: "SLATE_INSPECTION" as const, requestKey };
	const prior = await ctx.prisma.createRequest.findFirst({
		where,
		select: { resourceId: true, requestSha256: true },
	});
	const receipt = prior
		? {
				...where,
				resourceId: prior.resourceId,
				requestSha256: prior.requestSha256,
			}
		: null;
	const row = receipt
		? await ctx.prisma.storageInspection.findUnique({
				where: { id: receipt.resourceId },
				select: SLATE_INSPECTION_SELECT,
			})
		: null;
	return {
		requestKey,
		receipt,
		row,
		stillUnbound: async () =>
			!(await ctx.prisma.createRequest.findFirst({
				where,
				select: { resourceId: true },
			})),
	};
}

type CredentialVersion = Pick<CredentialSummary, "provider" | "updatedAt">;
async function head(
	ctx: ServerContext,
	source: SlateSource,
	expectedCredential?: CredentialVersion,
) {
	let browser: Awaited<ReturnType<typeof browserForCredentialId>> = null;
	try {
		browser = await browserForCredentialId(
			ctx,
			source.credentialId,
			undefined,
			{ expectedCredential },
		);
		const identity = slateSourceIdentitySchema.safeParse(
			await browser?.headObject?.({ bucket: source.bucket, key: source.key }),
		);
		return identity.success ? identity.data : null;
	} catch {
		return null;
	} finally {
		browser?.dispose?.();
	}
}

type History = Awaited<ReturnType<typeof slateHistory>>;
type SourceVersion = NonNullable<Awaited<ReturnType<typeof head>>>;
type Checked = {
	row: SlateInspection;
	receipt: SlateReceipt;
	unconfirmed: boolean;
	verify: () => Promise<boolean>;
};
type Refusal = "SLATE_SOURCE_UNVERIFIED" | "SLATE_RESELECT_REQUIRED";

function matches(
	row: SlateInspection,
	source: SlateSource,
	version: SourceVersion,
	expectedCredential?: CredentialVersion,
) {
	return (
		// A new endpoint under the same credential ID can reuse a blob version.
		(!expectedCredential || row.createdAt > expectedCredential.updatedAt) &&
		row.credentialId === source.credentialId &&
		row.bucket === source.bucket &&
		row.objectKey === source.key &&
		row.handoffKind === "SLATE" &&
		!row.verifyAudioCopy &&
		sameSlateSourceVersion(row.slateSourceIdentity, version)
	);
}

async function recordSelection(
	ctx: ServerContext,
	source: SlateSource,
	version: SourceVersion,
	history: History,
	adopt: SlateInspection | null,
) {
	if (!adopt) masterKeyFromEnv();
	return ctx.prisma.$transaction(async (tx) => {
		const row =
			adopt ??
			(await tx.storageInspection.create({
				data: {
					credentialId: source.credentialId,
					bucket: source.bucket,
					objectKey: source.key,
					status: "PENDING",
					handoffKind: "SLATE",
					slateSourceIdentity: version,
					objectSize: BigInt(version.size),
				},
				select: SLATE_INSPECTION_SELECT,
			}));
		const receipt = slateReceipt(history.requestKey, row);
		if (history.receipt) {
			const changed = await tx.createRequest.updateMany({
				where: history.receipt,
				data: { resourceId: row.id, requestSha256: receipt.requestSha256 },
			});
			// Roll back an unbound row when another explicit selection won.
			if (!changed.count) throw new Error("Slate inspection selection changed");
		} else {
			await tx.createRequest.create({ data: receipt });
		}
		return { row, receipt };
	});
}

export async function inspectSlate(
	ctx: ServerContext,
	source: SlateSource,
	history: History,
	reselect: boolean,
	expectedCredential?: CredentialVersion,
): Promise<Checked | Refusal> {
	const version = await head(ctx, source, expectedCredential);
	if (!version) return "SLATE_SOURCE_UNVERIFIED";
	let { row, receipt } = history;
	let unconfirmed = false;
	if (!receipt || reselect) {
		// Only this explicit selection can consider another inspection. A
		// PENDING or RUNNING request cannot cause a second submission.
		const latest = await ctx.prisma.storageInspection.findFirst({
			where: {
				credentialId: source.credentialId,
				bucket: source.bucket,
				objectKey: source.key,
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: SLATE_INSPECTION_SELECT,
		});
		const adopt =
			latest &&
			latest.id !== receipt?.resourceId &&
			matches(latest, source, version, expectedCredential)
				? latest
				: null;
		if (
			row &&
			(row.status === "PENDING" || row.status === "RUNNING") &&
			adopt?.status !== "FINISHED"
		) {
			// A deliberate check can switch to a completed selection, but
			// cannot start a second inspection while the first is in flight.
			return inspectSlate(ctx, source, history, false, expectedCredential);
		}
		({ row, receipt } = await recordSelection(
			ctx,
			source,
			version,
			history,
			adopt,
		));
		if (!adopt) {
			const id = row.id;
			const result = await handOffStorageRow(row, () =>
				ctx.prisma.storageInspection.findUnique({
					where: { id },
					select: SLATE_INSPECTION_SELECT,
				}),
			);
			row = result.row;
			unconfirmed = result.status === 202;
		}
	}
	if (
		!row ||
		row.id !== receipt.resourceId ||
		!matches(row, source, version, expectedCredential)
	)
		return "SLATE_RESELECT_REQUIRED";
	const sealed = slateReceipt(history.requestKey, row);
	if (receipt.requestSha256 !== sealed.requestSha256) {
		if (
			receipt.requestSha256 !==
			slateReceipt(history.requestKey, row, true).requestSha256
		)
			return "SLATE_RESELECT_REQUIRED";
		// The first terminal read seals the result. A competing identical
		// poll can win the CAS; accept only its exact same result.
		const changed = await ctx.prisma.createRequest.updateMany({
			where: receipt,
			data: { requestSha256: sealed.requestSha256 },
		});
		if (
			!changed.count &&
			!(await ctx.prisma.createRequest.findFirst({ where: sealed }))
		)
			return "SLATE_RESELECT_REQUIRED";
	}
	if (
		!row.handoffFailure &&
		(row.status === "FINISHED" || row.status === "ERROR") &&
		!sameSlateSourceVersion(row.sourceIdentity, version)
	)
		return "SLATE_SOURCE_UNVERIFIED";
	return {
		row,
		receipt: sealed,
		unconfirmed,
		verify: async () => {
			const current = await head(ctx, source, expectedCredential);
			return (
				sameSlateSourceVersion(current, version) &&
				!!(await readCheckedSlate(ctx.prisma, source, sealed))
			);
		},
	};
}
