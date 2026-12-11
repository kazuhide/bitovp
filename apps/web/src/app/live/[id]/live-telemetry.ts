import {
	HEARTBEAT_FUTURE_SKEW_TOLERANCE_MS,
	heartbeatSampleFresh,
	INGEST_CONNECTED_MAX_AGE_MS,
	type LiveOutputState,
	newestManifestUpdateMs,
	RUN_HEALTH_OUTPUT_FRESH_MS,
} from "@bitovp/core";
import type { HeartbeatReception } from "../live-shared";
import { summarizeOrigin } from "./delivery-status";
import { heartbeatReceptionView } from "./heartbeat-reception";

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
type Sample = { at: string; raw: unknown; deltas: unknown };
function pollSample(value: unknown): Sample | null {
	const row = record(value);
	return typeof row?.at === "string" &&
		Number.isFinite(Date.parse(row.at)) &&
		record(row.raw)
		? { at: row.at, raw: row.raw, deltas: row.deltas ?? {} }
		: null;
}
function sampleFresh(sample: Sample, nowMs: number): boolean {
	const timestamp = record(sample.raw)?.timestamp;
	return (
		heartbeatSampleFresh(sample, nowMs) &&
		(timestamp === undefined || heartbeatSampleFresh({ at: timestamp }, nowMs))
	);
}

/** Display-only selection. It does not write Poll mirrors or authorize lifecycle actions. */
export function selectLiveTelemetry(input: {
	reception?: HeartbeatReception;
	runId: string | null;
	poll: unknown;
	nowMs: number;
	mode: "live" | "finished";
}) {
	const reception = heartbeatReceptionView(
		input.reception,
		input.runId,
		input.nowMs,
		input.mode,
	);
	const historical = input.mode === "finished";
	const pushCurrent =
		reception.state === "fresh" && reception.sampleState === "fresh";
	const push = reception.latest;
	const mirror = pollSample(input.poll);
	const mirrorFromPush = record(input.poll)?.source === "PUSH";
	const mirrorCurrent = mirror !== null && sampleFresh(mirror, input.nowMs);
	const poll = mirrorFromPush ? null : mirror;
	const pollCurrent = poll !== null && mirrorCurrent;
	const pushSample: Sample | null =
		push?.sampledAt &&
		Number.isFinite(Date.parse(push.sampledAt)) &&
		(pushCurrent || historical)
			? { at: push.sampledAt, raw: push.raw, deltas: {} }
			: mirrorFromPush && (historical || mirrorCurrent)
				? mirror
				: null;
	const source = pushSample
		? "push"
		: poll && (historical || pollCurrent)
			? "poll"
			: "none";
	const sample =
		source === "push" ? pushSample : source === "poll" ? poll : null;
	const previous =
		source === "push" && input.reception?.state === "available"
			? input.reception.previous
			: null;
	const previousMs = previous?.sampledAt
		? Date.parse(previous.sampledAt)
		: Number.NaN;
	const sampleMs = sample ? Date.parse(sample.at) : Number.NaN;
	const providerTimestamp =
		source === "push" ? sample?.at : record(sample?.raw)?.timestamp;
	const providerMs =
		typeof providerTimestamp === "string"
			? Date.parse(providerTimestamp)
			: Number.NaN;
	const previousUsable =
		Number.isFinite(previousMs) &&
		Number.isFinite(sampleMs) &&
		sampleMs > previousMs &&
		sampleMs - previousMs <= INGEST_CONNECTED_MAX_AGE_MS;
	const pushOutput =
		!historical && source === "push" && sample
			? encoderOutputEvidence("push", sample, input.nowMs)
			: null;
	const pollOutput =
		!historical && pollCurrent
			? encoderOutputEvidence("poll", poll, input.nowMs)
			: null;
	// Heartbeats can carry a repeated last update or omit output entirely.
	// Compare the update itself. Push wins when both channels saw the same update.
	const encoderOutput =
		pushOutput &&
		(!pollOutput || pushOutput.updateAtMs >= pollOutput.updateAtMs)
			? pushOutput
			: pollOutput;
	return {
		source,
		sample,
		reception,
		historical,
		current: !historical && sample !== null,
		providerSampleAtMs: Number.isFinite(providerMs) ? providerMs : undefined,
		previousRaw: previousUsable ? previous?.raw : null,
		previousSampleAtMs: previousUsable ? previousMs : undefined,
		encoderOutput,
	};
}

export type LiveTelemetry = ReturnType<typeof selectLiveTelemetry>;
export type DeliveryNotice =
	| "ENDED"
	| "UNKNOWN"
	| "INPUT_WAITING"
	| "INPUT_LOST"
	| "OUTPUT_AWAITING"
	| "OUTPUT_STALLED"
	| "OUTPUT_UNKNOWN"
	| "PUSH_UNAVAILABLE"
	| "HEALTHY";
export type DeliveryInput =
	| "CONNECTED"
	| "WAITING_FOR_FIRST_CONNECT"
	| "DISCONNECTED"
	| "ERROR"
	| "UNKNOWN";

/** The core reader expects arrays; signed provider JSON still needs shape/size checks. */
function observedManifestUpdateMs(
	raw: unknown,
	latestAllowedMs: number,
): number | undefined {
	const manifests = record(record(record(raw)?.output)?.manifests);
	const hls = manifests?.hls;
	if (!Array.isArray(hls) || hls.length > 100) return undefined;
	for (const value of hls) {
		const manifest = record(value);
		if (!manifest) return undefined;
		const updates = manifest.manifestUpdates ?? [];
		if (!Array.isArray(updates) || updates.length > 1000) return undefined;
		for (const value of updates) {
			const update = record(value);
			if (
				!update ||
				(update.manifestUpdateWallClockTime != null &&
					typeof update.manifestUpdateWallClockTime !== "string")
			)
				return undefined;
		}
	}
	return newestManifestUpdateMs(raw, latestAllowedMs);
}

function encoderOutputEvidence(
	source: "push" | "poll",
	sample: Sample,
	nowMs: number,
) {
	const timestamp = source === "poll" ? record(sample.raw)?.timestamp : null;
	const sampledAtMs = Date.parse(
		typeof timestamp === "string" ? timestamp : sample.at,
	);
	const latestAllowedMs =
		Math.min(sampledAtMs, nowMs) + HEARTBEAT_FUTURE_SKEW_TOLERANCE_MS;
	const updateAtMs = observedManifestUpdateMs(sample.raw, latestAllowedMs);
	return updateAtMs === undefined
		? null
		: { source, observedAt: sample.at, updateAtMs };
}

/** Independently fresh origin evidence wins for output; a missing observer is not a failure. */
export function deliveryDiagnosis(
	telemetry: LiveTelemetry,
	observation: unknown,
	nowMs: number,
) {
	const origin = summarizeOrigin(observation);
	const originFresh =
		origin.lastFetchAtMs !== null &&
		heartbeatSampleFresh(
			{ at: new Date(origin.lastFetchAtMs).toISOString() },
			nowMs,
		);
	const originOutput =
		!originFresh || origin.state === "none" || origin.state === "unavailable"
			? null
			: origin.state === "stale"
				? "stalled"
				: origin.state;
	const ingest = record(record(telemetry.sample?.raw)?.ingest);
	const statuses: readonly unknown[] = [
		"CONNECTED",
		"WAITING_FOR_FIRST_CONNECT",
		"DISCONNECTED",
		"ERROR",
	];
	const input: DeliveryInput =
		telemetry.current && statuses.includes(ingest?.status)
			? ingest?.status === "CONNECTED" && ingest.healthy === false
				? "ERROR"
				: (ingest?.status as DeliveryInput)
			: "UNKNOWN";
	const encoderOutput = telemetry.encoderOutput;
	const encoderOutputSource: "push" | "poll" | "none" =
		encoderOutput?.source ?? "none";
	const reportedOutput = encoderOutput
		? nowMs - encoderOutput.updateAtMs <= RUN_HEALTH_OUTPUT_FRESH_MS
		: null;
	const output: LiveOutputState = telemetry.historical
		? "unknown"
		: (originOutput ??
			(reportedOutput === null
				? "unknown"
				: reportedOutput
					? "advancing"
					: "stalled"));
	const outputSource = telemetry.historical
		? "none"
		: originOutput !== null
			? "origin"
			: (encoderOutput?.source ?? "none");
	const outputObservedAt =
		outputSource === "origin" && origin.lastFetchAtMs !== null
			? new Date(origin.lastFetchAtMs).toISOString()
			: (encoderOutput?.observedAt ?? null);
	const notice: DeliveryNotice = telemetry.historical
		? "ENDED"
		: input === "DISCONNECTED" || input === "ERROR"
			? "INPUT_LOST"
			: input === "WAITING_FOR_FIRST_CONNECT"
				? "INPUT_WAITING"
				: output === "stalled"
					? "OUTPUT_STALLED"
					: output === "awaiting"
						? "OUTPUT_AWAITING"
						: !telemetry.current || input === "UNKNOWN"
							? "UNKNOWN"
							: telemetry.source === "poll"
								? "PUSH_UNAVAILABLE"
								: output === "unknown"
									? "OUTPUT_UNKNOWN"
									: "HEALTHY";
	return {
		input,
		output,
		outputSource,
		outputObservedAt,
		notice,
		encoderOutputSource,
		encoderOutputAdvancing: reportedOutput,
	};
}
