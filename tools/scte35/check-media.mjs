// Decode the complete 80-second sample with the system FFmpeg tools.
// Run independently of the packet-level tests, which require only Node.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signals } from "./fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "scte35-"));
try {
	const file = join(dir, "trial.ts");
	execFileSync(process.execPath, [
		fileURLToPath(new URL("./fixture.mjs", import.meta.url)),
		"file",
		file,
	]);
	const { streams } = JSON.parse(
		execFileSync(
			"ffprobe",
			[
				"-v",
				"error",
				"-count_frames",
				"-show_entries",
				"stream=codec_name,id,start_time,duration,nb_read_frames",
				"-of",
				"json",
				file,
			],
			{ encoding: "utf8" },
		),
	);
	assert.deepEqual(
		streams.map((s) => [s.codec_name, Number(s.id)]),
		[
			["h264", 256],
			["aac", 257],
			["scte_35", 500],
		],
	);
	const [video, audio] = streams;
	assert.equal(Number(video.start_time), 2);
	assert.equal(Number(video.nb_read_frames), 2000);
	assert.equal(Number(video.duration), 80);
	assert(Math.abs(Number(audio.duration) - 80) < 0.1);
	const data = readFileSync(file);
	assert.equal(data.length % (7 * 188), 0, "incomplete SRT message");
	const cues = [];
	for (let p = 0; p < data.length; p += 188) {
		assert.equal(data[p], 0x47);
		if ((data.readUInt16BE(p + 1) & 8191) !== 500) continue;
		const length = 3 + (data.readUInt16BE(p + 6) & 4095);
		cues.push(data.subarray(p + 5, p + 5 + length).toString("base64"));
	}
	assert.deepEqual(
		cues,
		signals.map(([, s]) => s),
	);
	execFileSync("ffmpeg", [
		"-nostdin",
		"-v",
		"error",
		"-xerror",
		"-i",
		file,
		"-map",
		"0:v",
		"-map",
		"0:a",
		"-f",
		"null",
		"-",
	]);
	console.log(
		"Decoded 80 s of H.264 and AAC with all five SCTE-35 sections on PID 500.",
	);
} finally {
	rmSync(dir, { force: true, recursive: true });
}
