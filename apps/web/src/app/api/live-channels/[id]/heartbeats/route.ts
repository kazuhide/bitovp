import { parsePushHeartbeatEvidence } from "@bitovp/core";
import { NextResponse } from "next/server";
import { getServerContext } from "@/lib/server/context";
import {
	downsampleHeartbeats,
	type HeartbeatHistoryPoint,
	type PushHeartbeatSample,
	projectHeartbeatRow,
	pushHeartbeatPoints,
} from "@/lib/server/heartbeat-history";
import { invalidIdResponse, routeError } from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string }> };

/** Default lookback for the trend chart (minutes). */
const DEFAULT_WINDOW_MINUTES = 120;
/**
 * Hard cap on the lookback. Retention is 7 days now (2026-09-02), so this is
 * a CHART bound, not the table's: the trend chart is the on-air readout and
 * six hours is as far back as a downsampled 500-point line stays legible;
 * the per-run heartbeat log is the surface for anything older.
 */
const MAX_WINDOW_MINUTES = 360;

export type HeartbeatHistoryResponse = {
	windowMinutes: number;
	points: HeartbeatHistoryPoint[];
	/** Mixed history identifies the source of each point. */
	source: "push" | "poll" | "mixed";
};

/**
 * Bounded push read: WebhookEvent has no (liveChannelRunId) index yet, so a
 * take caps the scan. The 360-minute max window at the 2s push cadence is
 * ~10,800 samples, so the cap sits just above that: a fully-covered window is
 * never truncated. A run-scoped (un-windowed) view of a run longer than the cap
 * reads as truncated and falls back to the materialized observations,
 * which retain the history beyond the raw receipt cap.
 */
const MAX_PUSH_ROWS = 11_000;

function providerTimestampMs(raw: unknown): number {
	const timestamp =
		raw !== null && typeof raw === "object" && "timestamp" in raw
			? raw.timestamp
			: undefined;
	return typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
}

/** Parse a verified push receipt into a heartbeat sample (`value` is the body). */
function pushSampleFromRaw(
	raw: unknown,
	receivedAt: Date,
): PushHeartbeatSample | null {
	const value =
		raw !== null && typeof raw === "object" && "value" in raw
			? raw.value
			: undefined;
	const evidence = parsePushHeartbeatEvidence(value);
	// This chart presents input status and packet/bitrate observations.
	// Valid output-only receipts belong to their own views.
	if (!evidence?.ingest) return null;
	const at = new Date(evidence.timestamp);
	return at <= receivedAt ? { at, value: evidence } : null;
}

function parseWindowMinutes(raw: string | null): number {
	const parsed = raw === null ? Number.NaN : Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_WINDOW_MINUTES;
	}
	return Math.min(Math.floor(parsed), MAX_WINDOW_MINUTES);
}

/**
 * Heartbeat history for the dashboard trend chart: the channel's recent
 * LiveHeartbeat rows within `windowMinutes` (default 120, cap 360), ordered by
 * `at`, projected to per-poll delta series + ingest status + a representative
 * bitrate/fps, and downsampled past HEARTBEAT_POINT_CAP so a spike always
 * survives. Secret-free (the rows are already redacted). Empty window → [].
 */
export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		const url = new URL(req.url);
		const windowMinutes = parseWindowMinutes(
			url.searchParams.get("windowMinutes"),
		);
		// Run-scoped review : a FINISHED run's
		// samples, un-windowed — the post-mortem needs the whole run, not the
		// last 2h relative to NOW (which for an old run is empty). Still
		// channel-scoped so a foreign run id reads as no rows, never a leak.
		// Retention caveat (verified against live-processor's prune, not
		// hearsay): each poll prunes THIS CHANNEL's rows older than 7 days
		// relative to the new sample, in capped batches. So with no later run
		// the samples persist indefinitely; once a later run polls, anything
		// older than 7 days of that newest sample drains over the next few
		// sweeps — and the run's `heartbeatSummary` outlives its rows.
		const runId = url.searchParams.get("runId");
		const invalidRun = runId ? invalidIdResponse(runId) : null;
		if (invalidRun) {
			return invalidRun;
		}
		const since = new Date(Date.now() - windowMinutes * 60_000);
		const ctx = await getServerContext();
		// Push receipts retain plain run ids beyond the run's lifetime. Resolve
		// an explicit run through its channel before either series reads it.
		if (
			runId &&
			!(await ctx.prisma.liveChannelRun.findFirst({
				where: { id: runId, liveChannelId: id },
				select: { id: true },
			}))
		) {
			return NextResponse.json<HeartbeatHistoryResponse>({
				windowMinutes,
				points: [],
				source: "poll",
			});
		}
		const rows = await ctx.prisma.liveHeartbeat.findMany({
			where: runId
				? { liveChannelId: id, liveChannelRunId: runId }
				: { liveChannelId: id, at: { gte: since } },
			orderBy: { at: "asc" },
			select: {
				at: true,
				raw: true,
				deltas: true,
				liveChannelRunId: true,
				source: true,
			},
		});
		// Signed receipts provide the fine-grained series. Both kinds of
		// materialized observation can identify runs with retained receipts.
		const runIds = runId
			? [runId]
			: [
					...new Set(
						rows
							.map((row) => row.liveChannelRunId)
							.filter((value): value is string => value !== null),
					),
				];
		const projectedPush = rows.some((row) => row.source === "PUSH");
		const mixed = projectedPush && rows.some((row) => row.source !== "PUSH");
		let points: HeartbeatHistoryPoint[] | null = null;
		let source: HeartbeatHistoryResponse["source"] = mixed
			? "mixed"
			: projectedPush
				? "push"
				: "poll";
		// Mixed histories already have a comparable materialized series.
		// Replacing it with full-cadence receipts would lose the later Pull.
		if (!mixed && runIds.length > 0) {
			const pushRows = await ctx.prisma.webhookEvent.findMany({
				where: {
					eventType: "LIVE_ENCODING_HEARTBEAT",
					signatureValid: true,
					liveChannelRunId: { in: runIds },
					...(runId ? {} : { receivedAt: { gte: since } }),
				},
				orderBy: { receivedAt: "asc" },
				take: MAX_PUSH_ROWS + 1,
				select: { raw: true, receivedAt: true },
			});
			// A truncated push read would supersede poll with an incomplete
			// series (dropping the tail), so only supersede when push is whole.
			if (pushRows.length <= MAX_PUSH_ROWS) {
				const samples = pushRows
					.map((row) => pushSampleFromRaw(row.raw, row.receivedAt))
					.filter((value): value is PushHeartbeatSample => value !== null);
				const signed = pushHeartbeatPoints(samples);
				const lastSigned = signed.at(-1);
				if (lastSigned) {
					const lastPushMs = Date.parse(lastSigned.at);
					// Before Push was materialized, these runs only had Poll rows.
					// Preserve complete signed history and append disjoint,
					// actually newer Pull observations when Push fell silent.
					const pollTail = rows.filter((row) => {
						if (row.source === "PUSH" || row.at.getTime() <= lastPushMs)
							return false;
						const observedMs = providerTimestampMs(row.raw);
						return !Number.isFinite(observedMs) || observedMs > lastPushMs;
					});
					if (pollTail.length > 0) {
						points = downsampleHeartbeats([
							...signed.map((point) => ({ ...point, source: "push" as const })),
							...pollTail.map((row) => ({
								...projectHeartbeatRow(row),
								source: "poll" as const,
							})),
						]);
						source = "mixed";
					} else {
						points = downsampleHeartbeats(signed);
						source = "push";
					}
				}
			}
		}
		if (points === null) {
			points = downsampleHeartbeats(
				rows.map((row) => ({
					...projectHeartbeatRow(row),
					...(mixed
						? {
								source:
									row.source === "PUSH" ? ("push" as const) : ("poll" as const),
							}
						: {}),
				})),
			);
		}
		const payload: HeartbeatHistoryResponse = { windowMinutes, points, source };
		return NextResponse.json(payload);
	} catch (err) {
		return routeError(err);
	}
}
