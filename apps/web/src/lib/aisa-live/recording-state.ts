import {
	AISA_PDT_TOLERANCE_SECONDS,
	type AisaPlaybackMoment,
} from "./playback";
import type { AisaRecordingErrorCode } from "./recording-limits";
import type { AisaRecordingTimeline } from "./recording-timeline";
import { recordingTimeWindows } from "./timeline-layout";

export function recordingErrorCode(
	value: unknown,
): AisaRecordingErrorCode | undefined {
	if (!value || typeof value !== "object" || !("code" in value)) return;
	switch (value.code) {
		case "RECORDING_PENDING":
		case "RECORDING_EXPIRED":
		case "RECORDING_TOO_LARGE":
		case "RECORDING_UNAVAILABLE":
			return value.code;
	}
}

export type AisaMomentRecordingState =
	| "ready"
	| "pending"
	| "gap"
	| "outside"
	| "unknown"
	| "expired";

export const recordingStateMessage = {
	ready: "aisaLive.timelinePlayable",
	pending: "aisaLive.timelineCatchingUp",
	gap: "aisaLive.timelineGap",
	outside: "aisaLive.timelineOutside",
	unknown: "aisaLive.timelineRecordingUnknown",
	expired: "aisaLive.timelineExpired",
} as const satisfies Record<AisaMomentRecordingState, string>;

export function measureRecording(
	timeline: AisaRecordingTimeline,
	origin: number,
) {
	const first = timeline.fragments[0];
	const last = timeline.fragments.at(-1);
	const start = (Number(first?.programDateTime ?? NaN) - origin) / 1000;
	const end =
		(Number(last?.programDateTime ?? NaN) - origin) / 1000 +
		(last?.duration ?? NaN);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
		return undefined;
	return {
		start,
		end,
		endList: timeline.endList,
		windows: recordingTimeWindows(timeline.fragments, origin),
	};
}

type UnavailableRecordingState = "pending" | "unknown" | "expired";

export function missingRecordingState(
	error: unknown,
): UnavailableRecordingState {
	const code = recordingErrorCode(error);
	if (code === "RECORDING_PENDING") return "pending";
	if (code === "RECORDING_EXPIRED") return "expired";
	return "unknown";
}

export function recordingStateForMoment(
	moment: AisaPlaybackMoment,
	coverage: ReturnType<typeof measureRecording>,
	whenUnavailable: UnavailableRecordingState = "unknown",
): AisaMomentRecordingState {
	if (!coverage) return whenUnavailable;
	const {
		startInSeconds: start,
		endInSeconds: end,
		anchorInSeconds: anchor,
	} = moment;
	if (
		![start, end, anchor].every(Number.isFinite) ||
		start < 0 ||
		end <= start ||
		anchor < start ||
		anchor > end
	)
		return "unknown";
	const tolerance = AISA_PDT_TOLERANCE_SECONDS;
	if (end <= coverage.start || start < coverage.start - tolerance)
		return coverage.endList ? "outside" : "unknown";
	const observedEnd = Math.min(end, coverage.end);
	const observed = observedEnd > start;
	const covered = coverage.windows.some(
		(window) =>
			window.start <= start + tolerance &&
			window.start < observedEnd &&
			window.end > start &&
			window.end >= observedEnd - tolerance,
	);
	if (observed && !covered) return "gap";
	if (start >= coverage.end || end > coverage.end + tolerance)
		return coverage.endList ? "outside" : "pending";
	return covered ? "ready" : "unknown";
}
