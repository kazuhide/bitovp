import {
	collectDestinationPaths,
	encodingPlanSchema,
	hasUnsafeWatchOutput,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppTransactionClient } from "./client";

/** A scan can use a different key while a measurement reads this one's
 * outputs. The measurement does not consume an additional encoding slot. */
export const watchMeasurementReservation = {
	encodingJob: {
		is: {
			vmafJobs: {
				some: { mode: "VOD", status: { in: ["PENDING", "RUNNING"] } },
			},
		},
	},
} satisfies Prisma.WatchedObjectWhereInput;

/**
 * Existing rules and presets can change. For historical receipts, look at
 * the actual submitted destinations, not today's template or the input name.
 * Reserve everything below the last static directory before any provider
 * substitution. Treat a missing, invalid or unbounded plan as unresolved.
 */
function legacyDirectories(plan: unknown): string[] {
	const parsed = encodingPlanSchema.safeParse(plan);
	// A prior release may have accepted child filenames or segment patterns
	// that do not stay under the directory. Use the same policy as admission.
	if (!parsed.success || hasUnsafeWatchOutput(parsed.data)) return [];
	const paths = collectDestinationPaths(parsed.data);
	if (!paths.length) return [];
	const mirror = parsed.data.qc?.mirrorPath;
	if (mirror !== undefined) paths.push(mirror);
	const roots = new Set<string>();
	for (const path of paths) {
		if (/[\p{Cc}\\?#%]/u.test(path)) return [];
		const segments = path.split("/").filter(Boolean);
		if (segments.some((part) => part === "." || part === "..")) return [];
		const dynamic = segments.findIndex((part) => /[{}$]/u.test(part));
		const root = (dynamic < 0 ? segments : segments.slice(0, dynamic)).join(
			"/",
		);
		if (!root) return [];
		roots.add(`${root}/`);
	}
	return [...roots];
}

type DirectoryOwner = {
	prefix: string | null;
	plan: unknown;
};

function directories(owner: DirectoryOwner) {
	return owner.prefix ? [`${owner.prefix}/`] : legacyDirectories(owner.plan);
}

/**
 * Call under the rule lock in READ COMMITTED. Two keys can render the same
 * directory even with different names (for example a.mts and am.ts with
 * {basename}{ext}). A nested target could replace a rendition or QC mirror.
 * Same-key retries/re-arms have their own generation and upload checks.
 */
export async function watchOutputConflict(
	tx: AppTransactionClient,
	receiptId: string,
	proposed?: string,
): Promise<boolean> {
	const [source] = await tx.$queryRaw<
		(DirectoryOwner & {
			watchRuleId: string;
			organizationId: string;
			objectKey: string;
		})[]
	>`
		SELECT src."watchRuleId", src."organizationId", src."objectKey",
			COALESCE(${proposed ?? null}::text, src."watchOutputPrefix") AS prefix,
			CASE WHEN src."watchOutputPrefix" IS NULL THEN job.plan END AS plan
		FROM "WatchedObject" AS src
		LEFT JOIN "EncodingJob" AS job ON job.id = src."encodingJobId"
			AND job."organizationId" = src."organizationId"
		WHERE src.id = ${receiptId}::uuid`;
	if (!source) return true;
	const roots = directories(source);
	// Filter disjoint recorded prefixes in PostgreSQL. Fetch old plans in
	// small pages so a long-running rule never loads all job bodies at once.
	let cursor: string | null = null;
	const pageSize = 16;
	for (;;) {
		const peers: (DirectoryOwner & { id: string })[] = await tx.$queryRaw`
			SELECT peer.id, peer."watchOutputPrefix" AS prefix,
				CASE WHEN peer."watchOutputPrefix" IS NULL THEN job.plan END AS plan
			FROM "WatchedObject" AS peer
			LEFT JOIN "EncodingJob" AS job ON job.id = peer."encodingJobId"
				AND job."organizationId" = peer."organizationId"
			WHERE peer."watchRuleId" = ${source.watchRuleId}::uuid
				AND peer."organizationId" = ${source.organizationId}::uuid
				AND peer."objectKey" <> ${source.objectKey}
				AND (peer."encodingJobId" IS NOT NULL OR peer."watchOutputPrefix" IS NOT NULL)
				AND (${cursor}::uuid IS NULL OR peer.id > ${cursor}::uuid)
				AND (${source.prefix}::text IS NULL OR peer."watchOutputPrefix" IS NULL
					OR starts_with(${source.prefix}::text || '/', peer."watchOutputPrefix" || '/')
					OR starts_with(peer."watchOutputPrefix" || '/', ${source.prefix}::text || '/'))
			ORDER BY peer.id LIMIT ${pageSize}`;
		for (const peer of peers) {
			const other = directories(peer);
			if (
				!roots.length ||
				!other.length ||
				roots.some((root) =>
					other.some((path) => path.startsWith(root) || root.startsWith(path)),
				)
			)
				return true;
			cursor = peer.id;
		}
		if (peers.length < pageSize) return false;
	}
}

function root(contentId: string) {
	return contentId.split("#rearm-", 1)[0] ?? contentId;
}

// Older installations could create multiple re-arms in the same millisecond.
// A nested re-arm follows its ancestor. For parallel re-arms the final suffix
// must establish a strict order, or the output owner is ambiguous.
function precedes(peer: string, current: string) {
	if (root(peer) !== root(current)) return false;
	if (current.startsWith(`${peer}#rearm-`)) return true;
	if (peer.startsWith(`${current}#rearm-`)) return false;
	const suffix = (id: string) => Number(/#rearm-(\d+)$/.exec(id)?.[1]);
	const a = suffix(peer);
	const b = suffix(current);
	return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a < b;
}

/**
 * A second encoding can replace the QC mirror even for an unchanged upload.
 * Serialize a FINISHED job's measurement admission with re-arm and dispatch.
 * Use READ COMMITTED, before locking the encoding, and create or claim the
 * measurement in this transaction. Never hold the rule across storage I/O.
 * The second statement sees receipts committed while the rule lock waited.
 * Source identity and the parent generation are separate caller checks.
 */
export async function watchMeasurementOutput(
	tx: AppTransactionClient,
	encodingJobId: string,
): Promise<"current" | "superseded" | "missing"> {
	const locked = await tx.$queryRaw<{ id: string; watchRuleId: string }[]>`
		SELECT receipt.id, rule.id AS "watchRuleId"
		FROM "WatchRule" AS rule
		JOIN "WatchedObject" AS receipt ON receipt."watchRuleId" = rule.id
			AND receipt."organizationId" = rule."organizationId"
		WHERE receipt."encodingJobId" = ${encodingJobId}::uuid
		ORDER BY rule.id, receipt.id LIMIT 2 FOR UPDATE OF rule`;
	const [link] = locked;
	if (!link) return "missing";
	if (locked.length !== 1) return "superseded";
	const records = await tx.watchedObject.findMany({
		where: { encodingJobId },
		take: 2,
		select: {
			id: true,
			watchRuleId: true,
			objectKey: true,
			contentId: true,
			createdAt: true,
			state: true,
			encodingJob: { select: { watchSourceDetached: true, createdAt: true } },
		},
	});
	const [source] = records;
	if (
		!source ||
		records.length !== 1 ||
		source.id !== link.id ||
		source.watchRuleId !== link.watchRuleId ||
		!source.encodingJob ||
		source.encodingJob.watchSourceDetached ||
		(source.state !== "SUBMITTED" && source.state !== "ERROR")
	)
		return "superseded";
	if (await watchOutputConflict(tx, source.id)) return "superseded";
	const other = {
		watchRuleId: source.watchRuleId,
		objectKey: source.objectKey,
		id: { not: source.id },
	};
	const newer = await tx.watchedObject.findFirst({
		where: {
			...other,
			OR: [
				// A reservation can already be in flight before the job is linked.
				{ state: "SUBMITTED", encodingJobId: null },
				{ createdAt: { gt: source.createdAt } },
				{
					encodingJob: {
						is: { createdAt: { gt: source.encodingJob.createdAt } },
					},
				},
				{
					encodingJob: {
						is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
					},
				},
				watchMeasurementReservation,
			],
		},
		select: { id: true },
	});
	if (newer) return "superseded";
	const peers = await tx.watchedObject.findMany({
		where: { ...other, createdAt: source.createdAt },
		select: { contentId: true },
	});
	return peers.every((peer) => precedes(peer.contentId, source.contentId))
		? "current"
		: "superseded";
}
