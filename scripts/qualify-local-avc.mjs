// Run on the target host with its installed tools. Node 24 strips the
// planner's types. No customer input, network or fixture adapter.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	existsSync,
	readFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	planLocalAvc,
	resolveAvcHardware,
} from "../packages/core/src/local-avc.ts";

// Service startup verifies the linked tools before accepting work. The
// standalone command additionally requires a live hardware encode.
const runtime = process.argv[2] === "--check-runtime";
assert(
	process.argv.length === (runtime ? 3 : 2),
	"Unexpected verification arguments",
);
if (runtime) {
	const file = resolve(import.meta.dirname, "../.env");
	if (existsSync(file)) process.loadEnvFile(file);
}
function installed(path, name) {
	if (path) return path;
	if (runtime) {
		for (const dir of (process.env.PATH ?? "").split(":")) {
			// An empty or relative entry can resolve differently in a job's cwd.
			// Preserve symlink/.. lookup semantics of the worker's exec call.
			assert(isAbsolute(dir), "Expected absolute PATH entries for media lookup");
			const target = `${dir}/${name}`;
			if (existsSync(target)) return target;
		}
		throw new Error(`Missing native ${name} on PATH`);
	}
	return `/usr/local/bin/${name}`;
}
const ffmpeg = installed(process.env.FFMPEG_PATH, "ffmpeg");
const ffprobe = installed(process.env.FFPROBE_PATH, "ffprobe");
const hardware = resolveAvcHardware();
function run(tool, args, input) {
	return execFileSync(tool, ["-hide_banner", ...args], {
		input,
		timeout: 30_000,
		maxBuffer: 16 * 1024 * 1024,
	});
}
const overrides = [];
if (runtime) {
	// A separate QC directory takes precedence in sweep.ts. Legacy aliases
	// may be symlinks or byte-identical copies of the verified programs.
	const qc = process.env.FILE_QC_BIN_DIR;
	for (const [name, path] of [
		["ffmpeg", process.env.VMAF_FFMPEG_PATH],
		["ffmpeg", process.env.VMAF_HDR_FFMPEG_PATH],
		["ffprobe", process.env.VMAF_HDR_FFPROBE_PATH],
		["ffmpeg", qc && join(qc, "ffmpeg")],
		["ffprobe", qc && join(qc, "ffprobe")],
	]) {
		if (!path) continue;
		assert(isAbsolute(path), "Expected an absolute native media path");
		accessSync(path, constants.X_OK);
		overrides.push([name, path]);
	}
}

let revision;
let configuration;
for (const [name, path] of [
	["ffmpeg", ffmpeg],
	["ffprobe", ffprobe],
]) {
	assert(
		isAbsolute(path),
		"Specify absolute paths to the installed executables",
	);
	// Read through symlinks. CI wrappers forward inspection commands to
	// the real binary but encode with software, so a banner alone is insufficient.
	const bytes = readFileSync(path);
	// Do not normalize link/.. before opening the file. The kernel follows
	// symlinks before resolving the parent component during execution.
	const checked = new Set([path]);
	for (const [tool, alias] of overrides) {
		if (tool !== name || checked.has(alias)) continue;
		assert(
			bytes.equals(readFileSync(alias)),
			`Conflicting native ${name} override`,
		);
		checked.add(alias);
	}
	const magic = bytes.subarray(0, 4).toString("hex");
	assert(
		["7f454c46", "cffaedfe", "feedfacf", "cafebabe", "cafebabf"].includes(
			magic,
		),
		"Hardware qualification requires a native executable",
	);
	assert.match(String(run(path, ["-L"])), /Lesser General Public License/);
	const flags = String(run(path, ["-version"]));
	const version = /^(ffmpeg|ffprobe) version (\S+)/u.exec(flags);
	assert.equal(version?.[1], name);
	assert.match(version[2], /-fileqc[1-9]\d*-lgpl[1-9]\d*$/u);
	revision ??= version[2];
	assert.equal(version[2], revision, "FFmpeg/ffprobe revision mismatch");
	const build = /^\s*configuration: (.+)$/mu.exec(flags)?.[1];
	assert(build);
	configuration ??= build;
	assert.equal(build, configuration, "FFmpeg/ffprobe configuration mismatch");
	for (const name of ["gpl", "nonfree", "libx264", "libx265"]) {
		assert(flags.includes(`--disable-${name}`));
		assert(!flags.includes(`--enable-${name}`));
	}
	const digest = createHash("sha256").update(bytes).digest("hex");
	console.log(flags.split("\n")[0], digest);
}
const encoders = String(run(ffmpeg, ["-encoders"]));
assert.doesNotMatch(encoders, /\blibx26[45]/);
assert(encoders.includes(` ${hardware.encoder} `));
const filters = String(run(ffmpeg, ["-filters"]));
assert.doesNotMatch(filters, /\bcropdetect\b/);
// Only the two prior native installations need legacy options during rollout.
const legacyArea = runtime && revision === "n8.1.3-34-ga35157abb9-fileqc14-lgpl1";
const activeArea = legacyArea ? "bitovp_active_area" : "activeareadetect";
const shadow = Number(/-fileqc(\d+)-lgpl1$/u.exec(revision)?.[1]) >= 17;
for (const filter of ["libvmaf", "zscale", activeArea, ...(shadow ? ["videoqc", "audioqc"] : [])])
	assert(filters.includes(` ${filter} `));
const legacyLogging =
	legacyArea || (runtime && revision === "n9.1-0-g74e4393595-fileqc15-lgpl1");
const instance = legacyLogging ? "log_qc" : "log_instance";
for (const [filter, option] of [
	["ebur128", legacyLogging ? "framelog_qc" : "log_measurements"],
	["metadata", instance],
	["ametadata", instance],
	["astats", instance],
	["blackdetect", "log_pts"],
	["freezedetect", "log_pts"],
	...(shadow ? [["tpad", "quiet_missing_end"]] : []),
]) {
	const help = String(run(ffmpeg, ["-h", `filter=${filter}`]));
	assert.match(
		help,
		new RegExp(`^\\s*${option}\\s+`, "mu"),
		`Missing native FFmpeg option ${filter}.${option}`,
	);
}

if (!runtime) {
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
}
