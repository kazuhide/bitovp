import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	hlsPeakBandwidth,
	packageRequestSchema,
	publishPackage,
} from "./package-publication";
import { inspectPackageTrack } from "./package-track";

function word(n: number) {
	const data = Buffer.alloc(4);
	data.writeUInt32BE(n);
	return data;
}
function box(type: string, ...values: Buffer[]) {
	const data = Buffer.concat(values);
	return Buffer.concat([word(data.length + 8), Buffer.from(type), data]);
}

// Structural test vector. The real codec smoke uses the ffmpeg command in the runbook.
function sample(
	payload: number,
	duration = 25,
	edit = false,
	parameterChange = false,
	version = 0,
) {
	const identity = Buffer.concat(
		[65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000].map(word),
	);
	const entry = Buffer.alloc(78);
	entry.writeUInt16BE(1, 6);
	entry.writeUInt16BE(320, 24);
	entry.writeUInt16BE(180, 26);
	const avc = box(
		"avc1",
		entry,
		box(
			"avcC",
			Buffer.from(
				"0164000cffe100186764000cacb202833f3e0220000003002000000641e2854901000668ebc3cb22c0fdf8f800",
				"hex",
			),
		),
	);
	const media = box(
		"mdia",
		box("hdlr", Buffer.alloc(8), Buffer.from("vide")),
		box("mdhd", Buffer.alloc(12), word(25)),
		box(
			"minf",
			box("dinf", box("dref", word(0), word(1), box("url ", word(1)))),
			box(
				"stbl",
				box("stsd", word(0), word(1), avc),
				box("stsz", Buffer.alloc(12)),
				box("stts", Buffer.alloc(8)),
				box("stsc", Buffer.alloc(8)),
				box("stco", Buffer.alloc(8)),
			),
		),
	);
	function moof(offset: number) {
		return box(
			"moof",
			box("mfhd", word(0), word(1)),
			box(
				"traf",
				box("tfhd", word(0x20000), word(1)),
				box("tfdt", word(0), word(0)),
				box("trun", word(5), word(1), word(offset), word(0x02000000)),
			),
		);
	}
	const unit = Buffer.concat([
		...(parameterChange ? [word(2), Buffer.from([0x68, 0xc0])] : []),
		word(3),
		Buffer.from([0x65, 0xb8, payload]),
	]);
	const fragment = Buffer.concat([moof(moof(0).length + 8), box("mdat", unit)]);
	return Buffer.concat([
		box("ftyp", Buffer.from("iso5"), word(0), Buffer.from("iso6")),
		box(
			"moov",
			box(
				"mvhd",
				word(version << 24),
				Buffer.alloc(8 + version * 8),
				word(1000),
				Buffer.alloc(20 + 4 * version),
				identity,
				Buffer.alloc(28),
			),
			box(
				"trak",
				box(
					"tkhd",
					word(version << 24),
					Buffer.alloc(8 + version * 8),
					word(1),
					Buffer.alloc(24 + 4 * version),
					identity,
					word(320 * 65536),
					word(180 * 65536),
				),
				media,
				...(edit
					? [
							box(
								"edts",
								box(
									"elst",
									word(0),
									word(2),
									word(1000),
									word(0xffffffff),
									word(65536),
									word(0),
									word(0),
									word(65536),
								),
							),
						]
					: []),
			),
			box(
				"mvex",
				box(
					"trex",
					word(0),
					word(1),
					word(1),
					word(duration),
					word(unit.length),
					word(0),
				),
			),
		),
		box(
			"sidx",
			word(0),
			word(1),
			word(25),
			word(0),
			word(0),
			word(1),
			word(fragment.length),
			word(duration),
			word(0x80000000),
		),
		fragment,
	]);
}

let directory: string;
const request = packageRequestSchema.parse({
	organizationId: randomUUID(),
	referenceId: randomUUID(),
	format: "HLS",
	destination: {
		provider: "s3",
		bucket: "approved-output",
		region: "us-east-1",
		expectedBucketOwner: "123456789012",
	},
	renditions: [0, 1].map((i) => ({
		file: `video${i}.mp4`,
		reportId: randomUUID(),
		profileDigest: "b".repeat(64),
	})),
});
const config = () => join(directory, "request.json");
const accept = async () => {};
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "bitovp-package-"));
	for (const i of [0, 1])
		await writeFile(join(directory, `video${i}.mp4`), sample(i));
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

it.each([
	"HLS",
	"DASH",
] as const)("reproduces approved bytes and writes the %s root last", async (format) => {
	const objects = new Map<string, Buffer>();
	const authorize = vi.fn(accept);
	const result = await publishPackage(
		config(),
		{ ...request, format },
		authorize,
		async () => ({
			create: async (key, bytes) => {
				expect(key).toMatch(/^bitovp-packages\/[a-f0-9-]{36}\/[^/]+$/);
				objects.set(key.split("/").at(-1) ?? "", bytes);
			},
		}),
	);
	expect(result.state).toBe("PUBLISHED");
	expect(authorize.mock.calls.length).toBeGreaterThanOrEqual(2);
	expect(authorize).toHaveBeenCalledWith([
		expect.objectContaining({ width: 320, height: 180, frameCount: 1 }),
		expect.objectContaining({ width: 320, height: 180, frameCount: 1 }),
	]);
	for (const i of [0, 1])
		expect(
			Buffer.concat([
				objects.get(`v${i}-init.mp4`) ?? Buffer.alloc(0),
				objects.get(`v${i}-0.m4s`) ?? Buffer.alloc(0),
			]),
		).toEqual(sample(i));
	const root = format === "HLS" ? "master.m3u8" : "manifest.mpd";
	expect([...objects.keys()].at(-1)).toBe(root);
	const document = objects.get(root)?.toString();
	expect(document).toContain("avc1.64000c");
	if (format === "HLS") {
		expect(document).toContain("v1.m3u8");
		expect(objects.get("v1.m3u8")?.toString()).toContain("v1-0.m4s");
	} else expect(document).toContain('startNumber="0"');
});
it("validates without opening a destination, and fails before upload on a denied receipt", async () => {
	expect(await publishPackage(config(), request, accept)).toEqual({
		state: "VALIDATED",
		renditions: 2,
	});
	const open = vi.fn();
	await expect(
		publishPackage(
			config(),
			request,
			async () => {
				throw new Error("denied");
			},
			open,
		),
	).rejects.toThrow("denied");
	expect(open).not.toHaveBeenCalled();
});
it("rejects source replacement after validation", async () => {
	const create = vi.fn(accept);
	await expect(
		publishPackage(
			config(),
			request,
			async () => writeFile(join(directory, "video0.mp4"), sample(7)),
			async () => ({ create }),
		),
	).rejects.toThrow("changed after QC");
	expect(create).toHaveBeenCalledTimes(1);
});
it.each([
	"upload",
	"recheck",
])("withholds playlists after failed %s", async (stage) => {
	const created: string[] = [];
	let checks = 0;
	await expect(
		publishPackage(
			config(),
			request,
			async () => {
				if (++checks === 2 && stage === "recheck") throw new Error("stopped");
			},
			async () => ({
				create: async (key) => {
					if (stage === "upload" && key.endsWith("v1-0.m4s"))
						throw new Error("stopped");
					created.push(key);
				},
			}),
		),
	).rejects.toThrow("stopped");
	expect(created.some((key) => key.endsWith(".m3u8"))).toBe(false);
});
it("rejects repeated or misaligned tracks and trailing bytes", async () => {
	const path = join(directory, "video1.mp4");
	for (const data of [sample(0), sample(1, 24)]) {
		await writeFile(path, data);
		await expect(publishPackage(config(), request, accept)).rejects.toThrow(
			"segment aligned",
		);
	}
	for (const data of [
		Buffer.concat([sample(1), word(8)]),
		sample(1).subarray(0, -1),
		Buffer.alloc(50),
	]) {
		await writeFile(path, data);
		await expect(inspectPackageTrack(path)).rejects.toThrow();
	}
});
it("rejects a path outside the request directory and unrecognized properties", () => {
	expect(
		packageRequestSchema.safeParse({
			...request,
			renditions: request.renditions.map((item) => ({
				...item,
				file: "../bad.mp4",
			})),
		}).success,
	).toBe(false);
	expect(
		packageRequestSchema.safeParse({ ...request, manifest: "unmeasured.mpd" })
			.success,
	).toBe(false);
});

it("derives peak HLS bitrate from contiguous target-duration windows", () => {
	expect(
		hlsPeakBandwidth(
			[
				{ duration: 2000, size: 500000 },
				{ duration: 40, size: 50000 },
			],
			1000,
		),
	).toBe(2156863);
	expect(() =>
		hlsPeakBandwidth([{ duration: 100, size: 20000 }], 1000),
	).toThrow();
});
it("requires an independent IDR sample and matching sizes, offsets, timing and track IDs even for SAP segments", async () => {
	const path = join(directory, "video1.mp4");
	for (const [name, delta, value] of [
		["mfhd", 0, 0x66726565],
		["mfhd", 4, 1],
		["mfhd", 8, 0],
		["mfhd", 8, 2],
		["avc1", 28, 0x050002d0],
		["tfdt", 4, 1],
		["trun", 16, 0x02010000],
		["trun", 16, 0x01000000],
		["trun", 12, 1],
		["trun", 8, 0xffffffff],
		["trex", 20, 5],
		["trex", 16, 1],
		["tfhd", 8, 2],
		["mdat", 4, 4],
	] as const) {
		const bytes = sample(1);
		bytes.writeUInt32BE(value, bytes.indexOf(name) + delta);
		await writeFile(path, bytes);
		await expect(inspectPackageTrack(path)).rejects.toThrow();
	}
	const bytes = sample(1);
	bytes[bytes.length - 3] = 0x41;
	await writeFile(path, bytes);
	await expect(inspectPackageTrack(path)).rejects.toThrow();
});

it("rejects a shifted edit list, a changed in-band parameter set and IDRs that require previous fragments", async () => {
	const path = join(directory, "video1.mp4");
	const missing = sample(1);
	// first_mb_in_slice=0, slice_type=2, pic_parameter_set_id=1
	missing[missing.length - 2] = 0xb4;
	const mismatched = sample(1);
	mismatched[mismatched.indexOf("avcC") + 4 + 8 + 24 + 3 + 1] = 0xa0;
	for (const data of [
		sample(1, 25, true),
		sample(1, 25, false, true),
		missing,
		mismatched,
	]) {
		await writeFile(path, data);
		await expect(inspectPackageTrack(path)).rejects.toThrow();
	}
});
it.each([
	"HLS",
	"DASH",
] as const)("withholds the %s receipt after revocation during root readback", async (format) => {
	let active = true;
	const authorize = async () => {
		if (!active) throw new Error("revoked");
	};
	await expect(
		publishPackage(config(), { ...request, format }, authorize, async () => ({
			create: async (key) => {
				if (key.endsWith("master.m3u8") || key.endsWith("manifest.mpd"))
					active = false;
			},
		})),
	).rejects.toThrow("revoked");
	expect(active).toBe(false);
});

it.each([
	0, 1,
])("requires empty self-contained initialization for version %i movie and track headers", async (version) => {
	const path = join(directory, "video1.mp4");
	const bytes = sample(1, 25, false, false, version);
	await writeFile(path, bytes);
	await expect(inspectPackageTrack(path)).resolves.toMatchObject({
		duration: 25,
	});
	for (const [name, delta, value] of [
		["mvhd", 20 + version * 8, 1],
		["tkhd", 24 + version * 8, 1],
		["mvhd", 20 + version * 12, 1],
		["tkhd", 24 + version * 12, 1],
		["mvhd", 40 + version * 12, 0],
		["mvhd", 44 + version * 12, 65536],
		["mvhd", 72 + version * 12, 0],
		["tkhd", 44 + version * 12, 0],
		["mvhd", 4, 0x02000000],
		["tkhd", 4, 0x02000000],
		["mvex", 0, 0],
		["stsz", 12, 1],
		["stts", 8, 1],
		["stco", 8, 1],
		["url ", 4, 0],
		["iso6", 0, 0],
	] as const) {
		const corrupt = Buffer.from(bytes);
		const offset = corrupt.indexOf(name);
		expect(offset).toBeGreaterThan(0);
		corrupt.writeUInt32BE(value, offset + delta);
		await writeFile(path, corrupt);
		await expect(inspectPackageTrack(path), name).rejects.toThrow();
	}
});

it("rejects DASH bandwidth above unsignedInt before contacting storage", async () => {
	for (const i of [0, 1]) {
		const bytes = sample(i);
		// Keep the track and index clocks aligned while raising the peak.
		bytes.writeUInt32BE(200_000_000, bytes.indexOf("mdhd") + 16);
		bytes.writeUInt32BE(200_000_000, bytes.indexOf("sidx") + 12);
		const path = join(directory, `video${i}.mp4`);
		await writeFile(path, bytes);
		expect((await inspectPackageTrack(path)).bandwidth).toBeGreaterThan(
			0xffffffff,
		);
	}
	const open = vi.fn(async () => ({ create: vi.fn() }));
	await expect(
		publishPackage(config(), { ...request, format: "DASH" }, accept, open),
	).rejects.toThrow(/DASH bandwidth/);
	expect(open).not.toHaveBeenCalled();
});
