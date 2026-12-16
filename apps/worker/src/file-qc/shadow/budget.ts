import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type {
	FileQcShadowByteStats,
	FileQcShadowDraft,
	FileQcShadowPayloadDraft,
	FileQcShadowStatus,
} from "@bitovp/db";
import type { reconcile } from "./compare";
import type { TrackSpec } from "./wire";

const compress = promisify(gzip);
const jobMax = 2 ** 21,
	receiptMax = 32768,
	comparisonMax = 65536,
	statsMax = 2048,
	trackMax = 262144;
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
type ComparisonSummary = { details?: object[]; [key: string]: unknown };
export type DraftStream = {
	spec: TrackSpec;
	events: readonly object[];
	status: "INVALID_OR_INCOMPLETE" | "TRUNCATED_AT_CAP" | "COMPLETE";
	receipt: object;
	comparison: ComparisonSummary & {
		intervalCounts?: NonNullable<
			ReturnType<typeof reconcile>
		>["intervalCounts"];
	};
};
async function encode(
	track: DraftStream,
	limit: number,
): Promise<FileQcShadowPayloadDraft> {
	const { detector, streamIndex } = track.spec;
	// Compression need not be monotone. Keep a known fitting prefix, test the
	// full array first and bound the number of compression attempts.
	let lower = 0,
		upper = track.events.length;
	let best: FileQcShadowPayloadDraft = {
		detector,
		streamIndex,
		eventCount: 0,
		eventsJson: [],
		eventsGzip: null,
		storedBytes: 2,
		rawBytes: 2,
	};
	let count = upper;
	while (count > lower) {
		const slice = track.events.slice(0, count);
		const raw = Buffer.from(JSON.stringify(slice));
		if (raw.byteLength <= jobMax) {
			const compressed = raw.byteLength > 32768 ? await compress(raw) : null;
			const storedBytes = compressed?.byteLength ?? raw.byteLength;
			if (storedBytes <= limit) {
				best = {
					detector,
					streamIndex,
					eventCount: count,
					eventsJson: compressed ? null : slice,
					eventsGzip: compressed,
					rawBytes: raw.byteLength,
					storedBytes,
				};
				lower = count;
			} else upper = count - 1;
		} else upper = count - 1;
		count = Math.ceil((lower + upper) / 2);
	}
	return best;
}
// Byte cuts invalidate pairings, while independent measurements, precision
// and profile thresholds remain useful for the observed part of the stream.
function withoutPairs({
	componentCounts,
	intervalCounts,
	details,
	omittedDetailsCount,
	conserved,
	...metadata
}: DraftStream["comparison"]) {
	if (!intervalCounts) return { ...metadata, observedOnly: true };
	const { splitLeft, splitRight, ...observed } = intervalCounts;
	return { ...metadata, intervalCounts: observed, observedOnly: true };
}
function trackId(spec: TrackSpec) {
	return { detector: spec.detector, streamIndex: spec.streamIndex };
}
export function unavailable(
	overallStatus: "NOT_APPLICABLE" | "NOT_SUPPORTED_BUILD",
	ffmpegVersion: string | null,
	reason: string,
) {
	return buildDraft(ffmpegVersion, [], overallStatus, reason);
}
export async function buildDraft(
	ffmpegVersion: string | null,
	streams: DraftStream[],
	unavailableStatus?: "NOT_APPLICABLE" | "NOT_SUPPORTED_BUILD",
	reason?: string,
): Promise<FileQcShadowDraft> {
	const ordered = [...streams].sort((a, b) =>
		a.spec.detector === b.spec.detector
			? a.spec.streamIndex - b.spec.streamIndex
			: a.spec.detector < b.spec.detector
				? -1
				: 1,
	);
	const payloads: FileQcShadowPayloadDraft[] = [];
	let capReason: FileQcShadowByteStats["capReason"] = null;
	// Preflight both ledgers without compressing any event data.
	const summarize = () => {
		const receipts: object[] = [];
		const results: ComparisonSummary[] = [];
		let overallStatus: FileQcShadowStatus =
			unavailableStatus ?? (streams.length ? "COMPLETE" : "NOT_APPLICABLE");
		for (const [i, stream] of ordered.entries()) {
			const dropped =
				stream.events.length -
				(payloads[i]?.eventCount ?? stream.events.length);
			const status =
				dropped && stream.status !== "INVALID_OR_INCOMPLETE"
					? "TRUNCATED_AT_CAP"
					: stream.status;
			if (
				status === "INVALID_OR_INCOMPLETE" ||
				(status === "TRUNCATED_AT_CAP" && overallStatus === "COMPLETE")
			)
				overallStatus = status;
			const key = trackId(stream.spec);
			receipts.push({
				...key,
				...stream.receipt,
				status,
				parser_dropped: dropped,
			});
			results.push({
				...key,
				...(dropped
					? {
							...withoutPairs(stream.comparison),
							unevaluableStreams: 1,
							reason: "BYTE_CAP",
							observedCount: stream.events.length,
						}
					: stream.comparison),
			});
		}
		const receiptsJson = {
			streams: receipts,
			...(overallStatus === "COMPLETE" || overallStatus === "TRUNCATED_AT_CAP"
				? { totalEmitted: ordered.reduce((n, s) => n + s.events.length, 0) }
				: {}),
			...(reason ? { reason } : {}),
		};
		const reconciliationJson =
			bytes({ streams: results }) <= comparisonMax
				? { streams: results }
				: {
						detailsOmittedByBudget: true,
						streams: results.map(({ details, ...rest }) => ({
							...rest,
							omittedDetailsCount:
								Number(rest.omittedDetailsCount ?? 0) + (details?.length ?? 0),
						})),
					};
		const receiptsBytes = bytes(receiptsJson),
			reconciliationBytes = bytes(reconciliationJson);
		if (receiptsBytes > receiptMax || reconciliationBytes > comparisonMax)
			throw new Error("Shadow summary budget exceeded");
		const storedPayloadBytes = payloads.reduce(
			(total, item) => total + item.storedBytes,
			0,
		);
		const byteStatsJson: FileQcShadowByteStats = {
			receiptsBytes,
			reconciliationBytes,
			byteStatsBytes: 0,
			rawPayloadBytes: payloads.reduce(
				(total, item) => total + item.rawBytes,
				0,
			),
			storedPayloadBytes,
			totalStoredBytes: 0,
			cappedByBytes: capReason !== null,
			capReason,
		};
		for (let i = 0; i < 8; i++) {
			byteStatsJson.totalStoredBytes =
				receiptsBytes +
				reconciliationBytes +
				storedPayloadBytes +
				byteStatsJson.byteStatsBytes;
			const actual = bytes(byteStatsJson);
			if (actual === byteStatsJson.byteStatsBytes) break;
			byteStatsJson.byteStatsBytes = actual;
		}
		if (
			byteStatsJson.byteStatsBytes > statsMax ||
			byteStatsJson.totalStoredBytes !==
				receiptsBytes +
					reconciliationBytes +
					storedPayloadBytes +
					bytes(byteStatsJson)
		)
			throw new Error("Shadow byte accounting failed");
		return { overallStatus, receiptsJson, reconciliationJson, byteStatsJson };
	};
	let summary = summarize();
	for (const stream of ordered) {
		const item = await encode(stream, trackMax);
		if (item.eventCount !== stream.events.length)
			capReason ??= "TRACK_BYTE_BUDGET";
		payloads.push(item);
	}
	// The summary includes its own exact serialized length. Shed only suffixes
	// in reverse allocation order and reprice it after every status transition.
	summary = summarize();
	let last = payloads.length - 1;
	while (summary.byteStatsJson.totalStoredBytes > jobMax) {
		const item = payloads[last],
			stream = ordered[last];
		if (!item || !stream)
			throw new Error("Shadow minimum evidence exceeds job budget");
		if (!item.eventCount) {
			last--;
			continue;
		}
		const over = summary.byteStatsJson.totalStoredBytes - jobMax;
		capReason = "JOB_BYTE_BUDGET";
		payloads[last] = await encode(stream, Math.max(2, item.storedBytes - over));
		if (!payloads[last]?.eventCount) last--;
		summary = summarize();
	}
	return {
		detectorVersions: {
			ffmpegVersion,
			videoqc: streams.some((s) => s.spec.detector === "VIDEOQC") ? 1 : null,
			audioqc: streams.some((s) => s.spec.detector === "AUDIOQC") ? 1 : null,
		},
		...summary,
		payloads,
	};
}
