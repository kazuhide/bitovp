import { z } from "zod";

export type LiveStreamKeyPhase = "fresh" | "resume" | "reconcile";
export type LiveStreamKeyEvidence =
	| "free"
	| "sameVerified"
	| "other"
	| "unknown";

export function maySendLiveStreamKey(
	phase: LiveStreamKeyPhase,
	own: boolean,
	evidence: LiveStreamKeyEvidence,
): boolean {
	return (
		own &&
		((phase === "fresh" && evidence === "free") ||
			(phase === "resume" &&
				(evidence === "free" || evidence === "sameVerified")))
	);
}

export class LiveStreamKeyError extends Error {
	constructor(
		readonly code:
			| "LIVE_STREAM_KEY_DUPLICATE"
			| "LIVE_STREAM_KEY_IN_USE"
			| "LIVE_STREAM_KEY_RESELECT"
			| "LIVE_STREAM_KEY_CHECK_PENDING",
	) {
		super(code);
	}
	get status() {
		return this.code === "LIVE_STREAM_KEY_DUPLICATE"
			? 422
			: this.code === "LIVE_STREAM_KEY_CHECK_PENDING"
				? 503
				: 409;
	}
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

/** Extract only reservation references, preserving point order and the original plan. */
export function liveStreamKeyIds(plan: unknown): string[] {
	const input = record(record(plan).liveInput);
	if (
		input.kind !== "REDUNDANT_RTMP" ||
		!Array.isArray(input.staticIngestPoints)
	)
		return [];
	const ids = new Set<string>();
	for (const point of input.staticIngestPoints) {
		const config = record(record(point).streamKeyConfiguration);
		if (config.type !== "ASSIGN") continue;
		const parsed = z.uuid().safeParse(config.streamKeyId);
		if (!parsed.success)
			throw new LiveStreamKeyError("LIVE_STREAM_KEY_RESELECT");
		const id = parsed.data.toLowerCase();
		if (ids.has(id)) throw new LiveStreamKeyError("LIVE_STREAM_KEY_DUPLICATE");
		ids.add(id);
	}
	return [...ids];
}

/** The only projection allowed out of a reservation lookup. */
export type LiveStreamKeyMetadata = {
	id: string;
	status: "UNASSIGNED" | "ASSIGNED";
	encodingId?: string;
	pointId?: string;
};

export async function readLiveStreamKeyMetadata(
	id: string,
	read: () => Promise<unknown>,
): Promise<LiveStreamKeyMetadata> {
	try {
		const row = record(await read());
		if (typeof row.id !== "string" || !row.type || !row.status)
			throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
		if (row.id.toLowerCase() !== id || row.type !== "RESERVED")
			throw new LiveStreamKeyError("LIVE_STREAM_KEY_RESELECT");
		const encodingId = row.assignedEncodingId;
		const pointId = row.assignedIngestPointId;
		if (row.status === "UNASSIGNED" && encodingId == null && pointId == null)
			return { id, status: "UNASSIGNED" };
		if (
			row.status === "ASSIGNED" &&
			typeof encodingId === "string" &&
			encodingId.trim() &&
			(pointId == null || (typeof pointId === "string" && pointId.trim()))
		)
			return {
				id,
				status: "ASSIGNED",
				encodingId,
				...(typeof pointId === "string" ? { pointId } : {}),
			};
		throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
	} catch (error) {
		if (error instanceof LiveStreamKeyError) throw error;
		throw new LiveStreamKeyError(
			record(error).httpStatusCode === 404
				? "LIVE_STREAM_KEY_RESELECT"
				: "LIVE_STREAM_KEY_CHECK_PENDING",
		);
	}
}

/** A matching encoding is meaningful only for the current, fenced airing. */
export function requireLiveStreamKeys(
	ids: readonly string[],
	rows: readonly LiveStreamKeyMetadata[],
	phase: LiveStreamKeyPhase,
	encodingId?: string | null,
	points?: ReadonlyMap<string, string>,
) {
	if (ids.length !== rows.length || new Set(ids).size !== ids.length)
		throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const id of ids) {
		const row = byId.get(id);
		const expectedPoint = points?.get(id);
		const evidence: LiveStreamKeyEvidence = !row
			? "unknown"
			: row.status === "UNASSIGNED" && !row.encodingId && !row.pointId
				? "free"
				: row.status !== "ASSIGNED" || !row.encodingId
					? "unknown"
					: row.encodingId !== encodingId
						? "other"
						: expectedPoint && !row.pointId
							? "unknown"
							: expectedPoint && expectedPoint !== row.pointId
								? "other"
								: "sameVerified";
		if (!maySendLiveStreamKey(phase, true, evidence))
			throw new LiveStreamKeyError(
				evidence === "unknown" || phase === "reconcile"
					? "LIVE_STREAM_KEY_CHECK_PENDING"
					: "LIVE_STREAM_KEY_IN_USE",
			);
	}
}
