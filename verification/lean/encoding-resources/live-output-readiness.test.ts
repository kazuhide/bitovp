import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { deliveryDiagnosis, selectLiveTelemetry } from "../../../apps/web/src/app/live/[id]/live-telemetry.ts";
import { liveNextAction } from "../../../packages/core/src/live/next-action.ts";

const now = Date.parse("2026-12-09T09:00:00Z");
const fixtureVerdict = { stale: false, endlist: false, edgeDelaySeconds: 6 };

type Origin =
	| "missing"
	| "failed"
	| "empty"
	| "moving"
	| "stalled"
	| "pastPublish"
	| "unrelatedCursor"
	| "firstRead"
	| "legacyAwaiting"
	| "legacyEndlist"
	| "disappeared"
	| "endedEmpty";

type Case = {
	finished: boolean;
	age: number | null;
	origin: Origin;
	report: boolean | null;
	output: string;
	action: string;
};

function observedOrigin(origin: Origin, age: number | null) {
	const stamp = age === null ? {} : { lastFetchAtMs: now - age };
	const playlist = { segmentCount: 21 };
	switch (origin) {
		case "missing":
			return stamp;
		case "failed":
			// The pre-fix worker could mark a failed storage request AWAITING.
			return { ...stamp, publish: "AWAITING", unavailableReason: "Access denied" };
		case "empty":
		case "legacyAwaiting":
			return {
				...stamp,
				publish: "AWAITING",
				...(origin === "empty" ? { confirmedAbsent: true, verifiedPlaylistReads: true } : {}),
				playlists: { video: { segmentCount: 0 } },
				lastVerdicts: { video: fixtureVerdict },
			};
		case "disappeared":
			return { ...stamp, publish: "PUBLISHED", confirmedAbsent: true, verifiedPlaylistReads: true, playlists: { video: playlist } };
		case "endedEmpty":
		case "legacyEndlist":
			return {
				...stamp,
				...(origin === "endedEmpty"
					? { verifiedPlaylistReads: true, unavailableReason: "Another rendition was unreadable" }
					: {}),
				playlists: { video: { segmentCount: 0 } },
				lastVerdicts: { video: { ...fixtureVerdict, endlist: true } },
			};
		case "moving":
		case "stalled":
		case "firstRead":
			return {
				...stamp,
				verifiedPlaylistReads: true,
				playlists: {
					video: { ...playlist, ...(origin === "moving" ? { hasObservedProgress: true } : {}) },
				},
				lastVerdicts: { video: { ...fixtureVerdict, stale: origin === "stalled" } },
			};
		case "pastPublish":
			return { ...stamp, publish: "PUBLISHED", playlists: { video: playlist } };
		case "unrelatedCursor":
			return {
				...stamp,
				playlists: { other: playlist },
				lastVerdicts: { video: fixtureVerdict },
			};
	}
}

test("Lean output readiness agrees with the production diagnosis and next action", () => {
	const cases = JSON.parse(
		execFileSync("lean", ["-DwarningAsError=true", "--run", "LiveOutputReadiness.lean"], {
			cwd: new URL(".", import.meta.url),
			encoding: "utf8",
			timeout: 30_000,
		}),
	) as Case[];
	assert.equal(cases.length, 432);
	for (const { finished, age, origin, report, output, action } of cases) {
		const poll = {
			at: new Date(now).toISOString(),
			raw: {
				ingest: { status: "CONNECTED", healthy: true },
				...(report === null ? {} : {
					output: { manifests: { hls: [{ manifestUpdates: [{
						manifestUpdateWallClockTime: new Date(report ? now : now - 300_000).toISOString(),
					}] }] } },
				}),
			},
		};
		const telemetry = selectLiveTelemetry({
			runId: "current",
			poll,
			nowMs: now,
			mode: finished ? "finished" : "live",
		});
		const current = deliveryDiagnosis(telemetry, observedOrigin(origin, age), now);
		const label = JSON.stringify({ finished, origin, age, report });
		assert.equal(current.output, output, label);
		assert.equal(liveNextAction({
			status: finished ? "STOPPED" : "RUNNING",
			ingestConnected: current.input === "CONNECTED",
			hasEncoding: true,
			output: current.output,
			armedStartCount: 0,
			overdueArmedCount: 0,
			openAlerts: 0,
		}).code, action, label);
	}
});
