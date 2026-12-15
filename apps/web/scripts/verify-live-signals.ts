import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { incomingRateMbps, timelineLanes } from "../src/lib/live-signals";
import { moqHeartbeatSeries } from "../src/lib/moq-player/heartbeat-series";

const model = fileURLToPath(
	new URL("../../../verification/lean/LiveSignals.lean", import.meta.url),
);
const cases = JSON.parse(
	execFileSync("lean", ["--run", model], { encoding: "utf8" }),
);
assert.equal(cases.length, 16);
for (const { bytes, bits, visible, labels } of cases) {
	const mbps = bits === null ? null : bits / 1_000_000;
	assert.deepEqual(timelineLanes(visible), labels);
	assert.equal(incomingRateMbps(bytes), mbps);
	const [point] = moqHeartbeatSeries([
		{
			observedAt: "2026-01-01T00:00:00Z",
			sampledAt: null,
			source: "poll",
			ingestStatus: null,
			ingestHealthy: null,
			videoIncomingBitrateBps: bytes,
			audioIncomingBitrateBps: bytes,
			videoFps: null,
			droppedPacketsVideo: null,
			droppedPacketsAudio: null,
			corruptPacketsVideo: null,
			corruptPacketsAudio: null,
			segmentProcessingMeanMs: null,
			segmentProcessingMinMs: null,
			segmentProcessingMaxMs: null,
		},
	]);
	assert.equal(point?.videoMbps, mbps);
	assert.equal(point?.audioMbps, mbps);
}
console.log(
	"Live signals: %d Lean cases agree with chart projections",
	cases.length,
);
