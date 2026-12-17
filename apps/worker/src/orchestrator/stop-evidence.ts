import {
	classifyProviderStatusWord,
	type StepLogEntry,
	stepLogSchema,
} from "@bitovp/core";
import type { SdkOps } from "./sdk-ops";
import type { StopRemoteDeps } from "./stop-remote-encodings";

/** A missing START is a damaged receipt. Only the persisted, unattempted
 * compiler steps plus the provider's CREATED state prove non-dispatch. */
export function neverDispatched(entries: readonly StepLogEntry[], id: string) {
	const creates = entries.filter(
		(e) => e.kind === "CREATE_ENCODING" && e.resourceId === id,
	);
	return (
		creates.length > 0 &&
		creates.every((c) => {
			const starts = entries.filter(
				(s) => s.kind === "START_ENCODING" && s.refs.encodingId === c.step,
			);
			return (
				starts.length > 0 &&
				starts.every((s) => s.status === "PENDING" && s.startedAt === undefined)
			);
		})
	);
}

type Evidence = {
	confirmedTerminalEncodingIds: string[];
	confirmedNeverStartedEncodingIds: string[];
};

export async function readStopEvidence(
	entries: readonly StepLogEntry[],
	ids: Iterable<string>,
	sdk: Pick<SdkOps, "getEncodingStatus">,
	prior: Evidence = {
		confirmedTerminalEncodingIds: [],
		confirmedNeverStartedEncodingIds: [],
	},
) {
	const terminal = new Set(prior.confirmedTerminalEncodingIds);
	const never = new Set(
		prior.confirmedNeverStartedEncodingIds.filter((id) =>
			neverDispatched(entries, id),
		),
	);
	for (const id of new Set(ids)) {
		if (terminal.has(id) || never.has(id)) continue;
		try {
			const { status } = await sdk.getEncodingStatus(id);
			if (classifyProviderStatusWord(status) === "TERMINAL") terminal.add(id);
			else if (status === "CREATED" && neverDispatched(entries, id))
				never.add(id);
		} catch {
			// No proof. Preserve the job's original error and retry on the next sweep.
		}
	}
	return {
		confirmedTerminalEncodingIds: [...terminal].sort(),
		confirmedNeverStartedEncodingIds: [...never].sort(),
	};
}

/** Bounded, read-only provider rechecks also cover STOP acknowledgements
 * that were still RUNNING. Never move the attended recovery grace clock. */
export function createEvidenceReconciler(deps: StopRemoteDeps) {
	let after: string | undefined;
	return async () => {
		const rows = await deps.prisma.encodingJob.findMany({
			where: {
				status: { in: ["CANCELED", "ERROR"] },
				attemptClaimedAt: null,
				bitmovinAccountId: { not: null },
				...(after ? { id: { gt: after } } : {}),
			},
			select: {
				id: true,
				status: true,
				updatedAt: true,
				bitmovinEncodingId: true,
				bitmovinAccountId: true,
				stepLog: true,
				queueGeneration: true,
				encoderStoppedConfirmedFor: true,
				confirmedTerminalEncodingIds: true,
				confirmedNeverStartedEncodingIds: true,
			},
			orderBy: { id: "asc" },
			take: 50,
		});
		const deadline = Date.now() + 15000;
		for (const row of rows) {
			if (Date.now() > deadline) return;
			after = row.id;
			const parsed = stepLogSchema.safeParse(row.stepLog);
			if (!parsed.success || !row.bitmovinAccountId) continue;
			const ids = new Set<string>();
			for (const entry of parsed.data)
				if (entry.kind === "CREATE_ENCODING" && entry.resourceId)
					ids.add(entry.resourceId);
			if (row.bitmovinEncodingId) {
				if (row.encoderStoppedConfirmedFor === row.bitmovinEncodingId)
					ids.delete(row.bitmovinEncodingId);
				else ids.add(row.bitmovinEncodingId);
			}
			for (const id of [
				...row.confirmedTerminalEncodingIds,
				...row.confirmedNeverStartedEncodingIds,
			])
				ids.delete(id);
			if (!ids.size) continue;
			try {
				const account = await deps.revealBitmovinAccount(row.bitmovinAccountId);
				const sdk = deps.makeSdk({
					...account,
					bitmovinAccountId: row.bitmovinAccountId,
					encodingJobId: row.id,
					orphanStopOnly: true,
				});
				for (const entry of parsed.data) {
					if (
						entry.kind === "CREATE_ENCODING" &&
						entry.resourceId &&
						entry.resourceAccount &&
						(entry.resourceAccount.id !== row.bitmovinAccountId ||
							entry.resourceAccount.version !== account.resourceScopeVersion)
					)
						ids.delete(entry.resourceId);
				}
				const proof = await readStopEvidence(parsed.data, ids, sdk, row);
				if (
					proof.confirmedTerminalEncodingIds.length +
						proof.confirmedNeverStartedEncodingIds.length <=
					row.confirmedTerminalEncodingIds.length +
						row.confirmedNeverStartedEncodingIds.length
				)
					continue;
				await deps.prisma.encodingJob.updateMany({
					where: {
						id: row.id,
						status: row.status,
						updatedAt: row.updatedAt,
						attemptClaimedAt: null,
						queueGeneration: row.queueGeneration,
						bitmovinEncodingId: row.bitmovinEncodingId,
						bitmovinAccountId: row.bitmovinAccountId,
						confirmedTerminalEncodingIds: {
							equals: row.confirmedTerminalEncodingIds,
						},
						confirmedNeverStartedEncodingIds: {
							equals: row.confirmedNeverStartedEncodingIds,
						},
					},
					data: { ...proof, updatedAt: row.updatedAt },
				});
			} catch {
				console.warn(
					"[orchestrator] provider confirmation deferred for",
					row.id,
				);
			}
		}
		if (rows.length < 50) after = undefined;
	};
}
