import { gzipSync } from "node:zlib";
import type {
	FileQcShadowByteStats,
	FileQcShadowDraft,
	FileQcShadowPayloadDraft,
	FileQcShadowStatus,
} from "./file-qc-shadow-evidence";

function bytes(value: unknown) {
	return Buffer.byteLength(JSON.stringify(value));
}

export function shadowPayload(
	streamIndex: number,
	events: unknown[] = [],
): FileQcShadowPayloadDraft {
	const rawBytes = bytes(events);
	const eventsGzip = rawBytes > 32768 ? gzipSync(JSON.stringify(events)) : null;
	return {
		detector: "VIDEOQC",
		streamIndex,
		eventCount: events.length,
		rawBytes,
		storedBytes: eventsGzip?.byteLength ?? rawBytes,
		eventsJson: eventsGzip ? null : events,
		eventsGzip,
	};
}

/** An independent synthetic fixture. Keep worker budget code out of DB and route tests. */
export function shadowDraft(
	overallStatus: FileQcShadowStatus = "COMPLETE",
	rows?: FileQcShadowPayloadDraft[],
): FileQcShadowDraft {
	const inapplicable =
		overallStatus === "NOT_APPLICABLE" ||
		overallStatus === "NOT_SUPPORTED_BUILD";
	const invalid = overallStatus === "INVALID_OR_INCOMPLETE";
	const capped = overallStatus === "TRUNCATED_AT_CAP";
	const payloads = rows ?? (inapplicable ? [] : [shadowPayload(0)]);
	const receiptsJson = {
		streams: payloads.map(({ detector, streamIndex, eventCount }) => {
			const observedCount = eventCount + (capped ? 1 : 0);
			const header = { ver: "1", stream: String(streamIndex), cfg: "1234abcd" };
			return {
				detector,
				streamIndex,
				observedCount,
				status: overallStatus,
				parser_dropped: capped ? 1 : 0,
				init: header,
				done: invalid
					? null
					: {
							...header,
							emitted: String(observedCount),
							ok: "1",
							clock_anom: "0",
							c_dropped: "0",
							...(detector === "AUDIOQC" ? { nonfinite: "0" } : {}),
							first_pts: "0",
							end_pts: "24",
							tb: "1/24",
							frames: "24",
						},
				reason: invalid ? "missing_done" : null,
			};
		}),
		...(inapplicable
			? {
					reason:
						overallStatus === "NOT_SUPPORTED_BUILD"
							? "UNSUPPORTED_BUILD"
							: "NO_SIGNAL_SCAN",
				}
			: {}),
		...(inapplicable || invalid
			? {}
			: {
					totalEmitted: payloads.reduce(
						(sum, row) => sum + row.eventCount + (capped ? 1 : 0),
						0,
					),
				}),
	};
	const reconciliationJson = {
		streams: payloads.map(({ detector, streamIndex }) => ({
			detector,
			streamIndex,
			unevaluableStreams: 1,
		})),
	};
	const byteStatsJson: FileQcShadowByteStats = {
		receiptsBytes: bytes(receiptsJson),
		reconciliationBytes: bytes(reconciliationJson),
		byteStatsBytes: 0,
		rawPayloadBytes: payloads.reduce((sum, item) => sum + item.rawBytes, 0),
		storedPayloadBytes: payloads.reduce(
			(sum, item) => sum + item.storedBytes,
			0,
		),
		totalStoredBytes: 0,
		cappedByBytes: capped,
		capReason: capped ? "TRACK_BYTE_BUDGET" : null,
	};
	for (let i = 0; i < 6; i++) {
		byteStatsJson.byteStatsBytes = bytes(byteStatsJson);
		byteStatsJson.totalStoredBytes =
			byteStatsJson.byteStatsBytes +
			byteStatsJson.receiptsBytes +
			byteStatsJson.reconciliationBytes +
			byteStatsJson.storedPayloadBytes;
	}
	return {
		overallStatus,
		detectorVersions: {
			videoqc: payloads.some((row) => row.detector === "VIDEOQC") ? 1 : null,
			audioqc: payloads.some((row) => row.detector === "AUDIOQC") ? 1 : null,
			ffmpegVersion: "fileqc-fixture",
		},
		payloads,
		receiptsJson,
		reconciliationJson,
		byteStatsJson,
	};
}
