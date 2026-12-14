import type { LiveHeartbeatSample } from "./sdk-ops";

/** The four cumulative SDK packet counters we delta per poll. */
const HEARTBEAT_COUNTER_KEYS = [
	"droppedPacketsVideo",
	"droppedPacketsAudio",
	"corruptPacketsVideo",
	"corruptPacketsAudio",
] as const;

export type HeartbeatCounterDeltas = Partial<
	Record<(typeof HEARTBEAT_COUNTER_KEYS)[number], number>
>;

export type PersistedHeartbeat = {
	/** Poll request-start time (ours), distinct from the sample's timestamp. */
	at: string;
	raw: LiveHeartbeatSample;
	deltas: HeartbeatCounterDeltas;
};

/**
 * The SDK counters are CUMULATIVE since encoding start (research note §5)
 * — rate displays need per-poll deltas. First poll (no previous sample)
 * yields ZERO deltas: there is no observed interval yet, and reporting
 * the lifetime total as "this interval" would fake a packet-loss spike
 * (the totals stay readable in `raw`). Counter resets (current <
 * previous ⇒ the encoder restarted) count from the restart value.
 */
export function computeHeartbeatDeltas(
	previous: LiveHeartbeatSample | undefined,
	current: LiveHeartbeatSample,
): HeartbeatCounterDeltas {
	const deltas: HeartbeatCounterDeltas = {};
	for (const key of HEARTBEAT_COUNTER_KEYS) {
		const cur = current.ingest?.[key];
		if (typeof cur !== "number") {
			continue;
		}
		const prev = previous?.ingest?.[key];
		if (typeof prev !== "number") {
			deltas[key] = 0;
			continue;
		}
		deltas[key] = cur >= prev ? cur - prev : cur;
	}
	return deltas;
}
