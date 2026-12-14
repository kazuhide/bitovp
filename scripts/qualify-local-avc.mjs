// Run on the target host with its installed tools. Node 24 strips the
// planner's types. No files, customer input, network or fixture adapter.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	planLocalAvc,
	resolveAvcHardware,
} from "../packages/core/src/local-avc.ts";

const ffmpeg = process.env.FFMPEG_PATH ?? "/usr/local/bin/ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "/usr/local/bin/ffprobe";
const hardware = resolveAvcHardware();
function run(tool, args, input) {
	return execFileSync(tool, ["-hide_banner", ...args], {
		input,
		timeout: 30_000,
		maxBuffer: 16 * 1024 * 1024,
	});
}
for (const path of [ffmpeg, ffprobe]) {
	assert(
		isAbsolute(path),
		"Specify absolute paths to the installed executables",
	);
	assert.match(String(run(path, ["-L"])), /Lesser General Public License/);
	const flags = String(run(path, ["-version"]));
	for (const name of ["gpl", "nonfree", "libx264", "libx265"]) {
		assert(flags.includes(`--disable-${name}`));
		assert(!flags.includes(`--enable-${name}`));
	}
	console.log(
		flags.split("\n")[0],
		createHash("sha256").update(readFileSync(path)).digest("hex"),
	);
}
const encoders = String(run(ffmpeg, ["-encoders"]));
assert.doesNotMatch(encoders, /\blibx26[45]/);
assert(encoders.includes(` ${hardware.encoder} `));
const filters = String(run(ffmpeg, ["-filters"]));
assert.doesNotMatch(filters, /\bcropdetect\b/);
for (const filter of ["libvmaf", "zscale", "bitovp_active_area"])
	assert(filters.includes(` ${filter} `));

for (const kind of ["live", "slate", "preview", "editing", "preparation"]) {
	const plan = planLocalAvc({ kind, gop: 25, profile: "high" }, hardware);
	const encoded = run(ffmpeg, [
		"-nostdin",
		"-v",
		"error",
		"-filter_threads",
		"2",
		...plan.globalArgs,
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=640x360:rate=25:duration=1",
		"-vf",
		plan.filter("setsar=1"),
		...plan.codecArgs,
		"-an",
		"-f",
		"h264",
		"pipe:1",
	]);
	const probe = JSON.parse(
		run(
			ffprobe,
			[
				"-v",
				"error",
				"-threads",
				"2",
				"-f",
				"h264",
				"-show_entries",
				"stream=codec_name,profile,width,height,pix_fmt,color_space:frame=interlaced_frame",
				"-of",
				"json",
				"pipe:0",
			],
			encoded,
		),
	);
	assert.equal(probe.streams.length, 1);
	const stream = probe.streams[0];
	assert.equal(stream.codec_name, "h264");
	assert.equal(stream.profile, "High");
	assert.equal(stream.width, 640);
	assert.equal(stream.height, 360);
	assert.equal(stream.pix_fmt, "yuv420p");
	assert.equal(probe.frames.length, 25);
	assert(probe.frames.every((frame) => frame.interlaced_frame === 0));
	if (kind === "editing" || kind === "preparation")
		assert.equal(stream.color_space, "bt709");
	console.log(
		hardware.encoder,
		kind,
		probe.frames.length,
		stream.profile,
		stream.pix_fmt,
	);
}
