import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** Drive the actual worker from the installed Web test's private fixture. */
export function verifyLiveHeartbeatJourney(fixture: { directory: string }) {
	const output = execFileSync(
		"pnpm",
		[
			"--filter",
			"@bitovp/worker",
			"exec",
			"tsx",
			"src/testing/live-heartbeat-journey.ts",
			join(fixture.directory, "browser.json"),
		],
		{
			cwd: new URL("../../", import.meta.url),
			encoding: "utf8",
			timeout: 45_000,
			maxBuffer: 128_000,
		},
	);
	assert.match(
		output,
		/^Live heartbeat journey passed: 6 sequences, 36 accepted deliveries, 6 discarded polls$/m,
	);
}
