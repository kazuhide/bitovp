import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { packageRequestSchema, publishPackage } from "./package-publication";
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
function sample(payload: number, duration = 25) {
	const entry = Buffer.alloc(78);
	entry.writeUInt16BE(320, 24);
	entry.writeUInt16BE(180, 26);
	const avc = box(
		"avc1",
		entry,
		box("avcC", Buffer.from([1, 100, 0, 12, 255, 1, 0])),
	);
	const media = box(
		"mdia",
		box("hdlr", Buffer.alloc(8), Buffer.from("vide")),
		box("mdhd", Buffer.alloc(12), word(25)),
		box("minf", box("stbl", box("stsd", word(0), word(1), avc))),
	);
	const fragment = Buffer.concat([
		box(
			"moof",
			box(
				"traf",
				box("tfhd", word(0x20000)),
				box("tfdt", word(0), word(0)),
				box("trun", word(0), word(25)),
			),
		),
		box("mdat", Buffer.from([payload])),
	]);
	return Buffer.concat([
		box("ftyp", Buffer.from("iso6")),
		box("moov", box("trak", media)),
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
