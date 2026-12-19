// A synthetic, constant-rate demonstration source. Only the exact single-program
// FFmpeg layout below is supported. Never read or remux the operator's footage.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const packet = 188;
const chunk = packet * 7;
const bytesPerSecond = 187500;
const lead = 4;

// Fixed splice_info_section vectors (including CRC), independently decodable
// with threefive. The video starts at PTS 2 s. Times here are relative to it.
// 101: explicit out/in, 202: provider placement opportunity, 303: auto return.
export const signals = [
	[20, "/DAgAAAAAAAAAP/wDwUAAABlf8/+AB42YABlAAAAACGSv7s="],
	[32, "/DAgAAAAAAAAAP/wDwUAAABlf0/+AC6xIABlAAAAAJRDkR4="],
	[44, "/DApAAAAAAAAAP/wBQb+AD8r4AATAhFDVUVJAAAAyn+/AAA0AQEBAZRDIAI="],
	[56, "/DAnAAAAAAAAAP/wBQb+AE+moAARAg9DVUVJAAAAyn+/AAA1AQFyv+R8"],
	[64, "/DAlAAAAAAAAAP/wFAUAAAEvf+/+AFqjIP4ACvyAAS8AAAAAStSdKw=="],
];

// A/B comparison on the same timeline. Use splice_insert with an explicit
// break_duration for every OUT. Keep the first two matching INs as well.
export const timedSignals = [
	[20, "/DAlAAAAAAAAAP/wFAUAAABlf+/+AB42YP4AEHrAAGUAAAAAOmSM+w=="],
	signals[1],
	[44, "/DAlAAAAAAAAAP/wFAUAAADKf+/+AD8r4P4AEHrAAMoAAAAAdlxb/g=="],
	[56, "/DAgAAAAAAAAAP/wDwUAAADKf0/+AE+moADKAAAAANbG928="],
	signals[4],
];

// PMT for program 1, PCR and AVC on PID 256, AAC on 257. Add the CUEI
// registration descriptor and a stream of type 0x86 on PID 500. Both tables
// have fixed section lengths and CRCs. Keep each packet's continuity counter.
const av = Buffer.from(
	"0002b0170001c10000e100f0001be100f0000fe101f0002f44b99b",
	"hex",
);
const withCues = Buffer.from(
	"0002b0250001c10000e100f0060504435545491be100f0000fe101f00086e1f4f0038a0101eed1b600",
	"hex",
);

export function embed(ts, timed = false) {
	const schedule = timed ? timedSignals : signals;
	let tables = 0;
	let next = 0;
	if (ts.length % packet) throw new Error("Truncated TS packet");
	for (let offset = 0; offset < ts.length; offset += packet) {
		if (ts[offset] !== 0x47) throw new Error("Missing TS sync byte");
		const pid = ts.readUInt16BE(offset + 1) & 0x1fff;
		if (pid === 500) throw new Error("Cue PID already in use");
		if (pid === 4096) {
			if (
				ts[offset + 1] !== 0x50 ||
				(ts[offset + 3] & 0xf0) !== 0x10 ||
				!ts.subarray(offset + 4, offset + 4 + av.length).equals(av)
			) {
				throw new Error("Unexpected FFmpeg program map");
			}
			withCues.copy(ts, offset + 4);
			tables++;
		}
		// Replace stuffing only. No change to PCR, PES, or transport rate.
		if (pid !== 0x1fff || next === schedule.length) continue;
		const [at, data] = schedule[next];
		const seconds = offset / bytesPerSecond;
		if (seconds < at - lead) continue;
		if (seconds > at - lead + 1)
			throw new Error("No timely null packet for cue");
		ts.fill(0xff, offset + 5, offset + packet);
		ts.writeUInt16BE(0x41f4, offset + 1);
		ts[offset + 3] = 0x10 | next;
		ts[offset + 4] = 0;
		Buffer.from(data, "base64").copy(ts, offset + 5);
		next++;
	}
	if (!tables || next !== schedule.length)
		throw new Error("Incomplete SCTE-35 fixture");
	return ts;
}

function generate(timed) {
	const raw = execFileSync(
		"ffmpeg",
		[
			"-nostdin",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=640x360:r=25",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=1000:sample_rate=48000",
			"-t",
			"80",
			"-c:v",
			"libx264",
			"-g",
			"50",
			"-bf",
			"0",
			"-sc_threshold",
			"0",
			"-preset",
			"ultrafast",
			"-b:v",
			"800k",
			"-minrate",
			"800k",
			"-maxrate",
			"800k",
			"-bufsize",
			"1600k",
			"-c:a",
			"aac",
			"-ac",
			"2",
			"-b:a",
			"96k",
			"-muxrate",
			String(bytesPerSecond * 8),
			"-output_ts_offset",
			"2",
			"-muxdelay",
			"0",
			"-f",
			"mpegts",
			"pipe:1",
		],
		{ maxBuffer: 17_000_000 },
	);
	const ts = embed(raw, timed);
	// srt-live-transmit pads a short final read with zeroes. Finish the
	// 1316-byte message with valid null TS packets instead.
	if (ts.length % chunk === 0) return ts;
	const padding = Buffer.alloc(chunk - (ts.length % chunk), 0xff);
	for (let i = 0; i < padding.length; i += packet)
		padding.writeUInt32BE(0x471fff10, i);
	return Buffer.concat([ts, padding]);
}

async function play(timed) {
	if (process.stdout.isTTY) throw new Error("Pipe play into srt-live-transmit");
	const ts = generate(timed);
	const start = performance.now();
	for (let offset = 0; offset < ts.length; offset += chunk) {
		const due = start + (1000 * offset) / bytesPerSecond;
		const wait = due - performance.now();
		if (wait > 0) await sleep(wait);
		if (!process.stdout.write(ts.subarray(offset, offset + chunk)))
			await once(process.stdout, "drain");
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const args = process.argv.slice(2);
	const timed = args.at(-1) === "--timed-splice";
	if (timed) args.pop();
	const [mode, path] = args;
	if (mode === "file" && path && args.length === 2)
		writeFileSync(path, generate(timed), { flag: "wx" });
	else if (mode === "play" && args.length === 1) await play(timed);
	else
		throw new Error(
			"Usage: node tools/scte35/fixture.mjs (file NEW.ts | play) [--timed-splice]",
		);
}
