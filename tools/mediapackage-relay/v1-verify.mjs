import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHlsPublisher } from "./v1-publish.mjs";

const oracle = fileURLToPath(
	new URL("../../verification/lean/LiveV1Publish.lean", import.meta.url),
);
const { windows, traces } = JSON.parse(
	execFileSync("lean", ["--run", oracle], { encoding: "utf8" }),
);
assert.equal(windows.length, 576);
assert.equal(traces.length, 48);

const dir = await mkdtemp(join(tmpdir(), "v1-lean-"));
let index = 0;
function fixture(children) {
	const stateFile = join(dir, String(++index));
	const parent = "channel.m3u8";
	const tracks = Array.from({ length: children }, (_, i) => `v${i}`);
	const master = [
		"#EXTM3U",
		...tracks.flatMap((track) => [
			"#EXT-X-STREAM-INF:BANDWIDTH=1200000",
			`${track}.m3u8`,
		]),
	].join("\n");
	const calls = [];
	function sync(
		{ first, width, ended, discontinuity = 0 },
		successes = Infinity,
	) {
		calls.length = 0;
		return createHlsPublisher({
			identity: "lean",
			stateFile,
			read: async (name) => {
				if (name === parent) return Buffer.from(master);
				if (name.endsWith(".ts")) return Buffer.alloc(188, 0x47);
				const track = name.slice(0, -5);
				return Buffer.from(
					[
						"#EXTM3U",
						"#EXT-X-TARGETDURATION:6",
						`#EXT-X-MEDIA-SEQUENCE:${first}`,
						`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuity}`,
						...Array.from(
							{ length: width },
							(_, i) => `#EXTINF:6,\n${track}-${first + i}.ts`,
						),
						ended ? "#EXT-X-ENDLIST" : "",
					].join("\n"),
				);
			},
			put: async (name) => {
				calls.push(
					name === parent
						? "parent"
						: name.endsWith(".ts")
							? "segment"
							: "child",
				);
				if (calls.length > successes) throw new Error("simulated failure");
			},
		}).sync();
	}
	return { sync, calls };
}

try {
	for (const { prior, next, accepted } of windows) {
		const { sync, calls } = fixture(1);
		await sync(prior);
		if (accepted) await sync(next);
		else {
			await assert.rejects(
				sync(next),
				/^Error: Conflicting v1 (HLS window|segment)$/,
			);
			assert.deepEqual(calls, []);
		}
	}
	for (const { children, width, successes, attempt, retry } of traces) {
		const { sync, calls } = fixture(children);
		const window = { first: 1, width, ended: false };
		if (retry.length)
			await assert.rejects(sync(window, successes), /simulated failure/);
		else await sync(window, successes);
		assert.deepEqual(calls, attempt);
		await sync(window);
		assert.deepEqual(calls, retry);
	}
	console.log(
		"v1 publisher agrees with Lean on",
		windows.length,
		"window transitions and",
		traces.length,
		"publication/restart traces",
	);
} finally {
	await rm(dir, { recursive: true, force: true });
}
