import { Blob as NodeBlob } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { admFixture } from "./fixture";
import { inspectAdm } from "./inspect";

const file = (bytes: Uint8Array) => new NodeBlob([bytes]) as Blob;
const inspect = (options?: Parameters<typeof admFixture>[0]) =>
	inspectAdm(file(admFixture(options)));
const ascii = (value: string) => new TextEncoder().encode(value);

describe("local ADM assignment inspection", () => {
	it.each([
		"RIFF",
		"BW64",
		"RF64",
	] as const)("reads %s metadata without requesting PCM", async (container) => {
		const bytes = admFixture({ container, dataBytes: 288000 });
		const source = file(bytes);
		const slices = vi.spyOn(source, "slice");
		const report = await inspectAdm(source);
		expect(report).toMatchObject({
			container,
			channels: 2,
			sampleRate: 48000,
			bitDepth: 24,
			dataBytes: 288000,
			// Odd-length AXML has a pad byte that is also skipped.
			bytesRead: bytes.length - 288000 - 1,
			tracks: [
				{ index: 1, uid: "ATU_00000001", matched: true },
				{ index: 2, uid: "ATU_00000002", matched: true },
			],
			issues: [],
			status: "matched",
		});
		expect(
			slices.mock.calls.every(
				([, end]) => end !== undefined && end <= bytes.length - 288000,
			),
		).toBe(true);
	});

	it("seeks past a 6 GiB data chunk to AXML after the payload", async () => {
		const vector = admFixture({ container: "BW64", dataBytes: 0 });
		const firstMetadata = 12 + 36 + 24;
		const body = 6 * 1024 ** 3;
		const size = vector.length + body;
		const view = new DataView(vector.buffer);
		view.setBigUint64(20, BigInt(size - 8), true);
		view.setBigUint64(28, BigInt(body), true);
		const prefix = new Uint8Array(firstMetadata + 8);
		prefix.set(vector.subarray(0, firstMetadata));
		prefix.set(vector.subarray(-8), firstMetadata);
		const suffix = vector.subarray(firstMetadata, -8);
		const ranges: number[][] = [];
		const source = {
			size,
			slice: (start: number, end: number) => {
				ranges.push([start, end]);
				if (end <= prefix.length) return file(prefix.slice(start, end));
				const tail = prefix.length + body;
				if (start >= tail) return file(suffix.slice(start - tail, end - tail));
				throw new Error("requested PCM bytes");
			},
		} as Blob;
		expect(await inspectAdm(source)).toMatchObject({
			status: "matched",
			bytesRead: vector.length - 1,
			dataBytes: body,
		});
		expect(ranges.at(-1)?.[0]).toBeGreaterThan(body);
	});

	it("normalizes direct channel references with the CHNA _00 padding suffix", async () => {
		const report = await inspect({
			chna: (bytes) => bytes.set(ascii("AC_00010001_00"), 18),
			xml: (value) =>
				value.replace(
					"<audioTrackFormatIDRef>AT_00010001_01</audioTrackFormatIDRef>",
					"<audioChannelFormatIDRef>AC_00010001</audioChannelFormatIDRef>",
				),
		});
		expect(report.status).toBe("matched");
		expect(report.tracks[0]?.trackRef).toBe("AC_00010001");
	});

	it("retains the exact row with a conflicting track reference", async () => {
		const result = await inspect({
			xml: (xml) => xml.replace("AT_00010002_01", "AT_00010003_01"),
		});
		expect(result).toMatchObject({
			status: "mismatch",
			issues: ["references"],
			tracks: [{ matched: true }, { index: 2, matched: false }],
		});
	});

	it("binds hexadecimal identifiers without case-sensitive duplicates", async () => {
		const values = {
			chna: (bytes: Uint8Array) => bytes.set(ascii("ATU_0000000a"), 6),
			xml: (xml: string) => xml.replace("ATU_00000001", "ATU_0000000A"),
		};
		expect((await inspect(values)).status).toBe("matched");
		const collision = await inspect({
			...values,
			xml: (xml) => values.xml(xml).replace("ATU_00000002", "ATU_0000000a"),
		});
		expect(collision.issues).toEqual(["uids"]);
		expect(collision.tracks.every((row) => !row.matched)).toBe(true);
	});

	it("does not accept zero IDs or lookalike XML in foreign namespaces", async () => {
		const zero = await inspect({
			chna: (bytes) => bytes.set(ascii("AT_00000000_00"), 18),
			xml: (xml) => xml.replace("AT_00010001_01", "AT_00000000_00"),
		});
		expect(zero.issues).toEqual(["chna"]);
		const foreign = await inspect({
			xml: (xml) =>
				xml.replace("urn:ebu:metadata-schema:ebuCore_2017", "urn:other"),
		});
		expect(foreign.issues).toEqual(["axml"]);
	});

	it.each([
		['sampleRate="48000"', 'sampleRate="96000"', "references"],
		['bitDepth="24"', 'bitDepth="16"', "references"],
		["AP_00010002", "AP_00010003", "references"],
		["ATU_00000001", "ATU_00000002", "uids"],
		["ATU_00000001", "ATU_00000009", "uids"],
	])("detects conflicting %s in AXML", async (before, after, issue) => {
		const result = await inspect({ xml: (xml) => xml.replace(before, after) });
		expect(result.status).toBe("mismatch");
		expect(result.issues).toContain(issue);
		expect(result.tracks[0]?.matched).toBe(false);
	});
	it("rejects a duplicate binary UID and a missing channel independently", async () => {
		const result = await inspect({
			chna: (bytes) => {
				bytes.set(ascii("ATU_00000001"), 46);
				bytes[44] = 1;
			},
		});
		expect(result.issues).toEqual(["channels", "uids"]);
		expect(result.tracks.map((t) => t.matched)).toEqual([false, false]);
	});
	it.each([
		"<!DOCTYPE ebuCoreMain>",
		'<?xml-stylesheet href="none"?>',
		"<invalid>",
	])("withholds the result for XML containing %s", async (prefix) => {
		expect(await inspect({ xml: (xml) => prefix + xml })).toMatchObject({
			status: "unavailable",
			issues: ["axml"],
		});
	});
	it("rejects competing channel and track references", async () => {
		expect(
			await inspect({
				xml: (xml) =>
					xml.replace(
						"</audioTrackUID>",
						"<audioChannelFormatIDRef>AC_00010001</audioChannelFormatIDRef></audioTrackUID>",
					),
			}),
		).toMatchObject({ status: "unavailable", issues: ["axml"] });
	});

	it.each([
		[0, "xxxx", "container"],
		[12, "JUNK", "format"],
		[36, "JUNK", "chna"],
		[128, "JUNK", "axml"],
		[128, "chna", "duplicate"],
	] as const)("withholds results for malformed chunk at %i", async (offset, name, issue) => {
		const bytes = admFixture();
		bytes.set(ascii(name), offset);
		expect(await inspectAdm(file(bytes))).toMatchObject({
			status: "unavailable",
			issues: [issue],
		});
	});

	it("requires nonempty, complete sample frames and consistent WAVE length", async () => {
		expect((await inspect({ dataBytes: 4 })).issues).toEqual(["data"]);
		expect((await inspectAdm(file(admFixture().slice(0, -1)))).issues).toEqual([
			"truncated",
		]);
		const bytes = admFixture({ container: "BW64" });
		new DataView(bytes.buffer).setBigUint64(20, 2n ** 54n, true);
		expect((await inspectAdm(file(bytes))).issues).toEqual(["limit"]);
	});

	it("does not read over-budget XML", async () => {
		const report = await inspect({
			xml: (text) => text + " ".repeat(2 * 1024 * 1024),
		});
		expect(report.issues).toEqual(["limit"]);
		expect(report.bytesRead).toBeLessThan(256);
	});
	it("distinguishes an unreadable file from the caller aborting", async () => {
		const source = file(admFixture());
		vi.spyOn(source, "slice").mockImplementation(() => {
			throw new Error("offline");
		});
		expect((await inspectAdm(source)).issues).toEqual(["read"]);
		const controller = new AbortController();
		controller.abort();
		await expect(inspectAdm(source, controller.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});

it("uses the 64-bit data size only when selected by the sentinel", async () => {
	const bytes = admFixture({ container: "BW64" });
	const view = new DataView(bytes.buffer);
	view.setBigUint64(28, 2n ** 62n, true);
	expect(await inspectAdm(file(bytes))).toMatchObject({
		status: "unavailable",
		issues: ["limit"],
	});
	view.setUint32(bytes.length - 192 - 4, 192, true);
	expect(await inspectAdm(file(bytes))).toMatchObject({
		status: "matched",
		dataBytes: 192,
	});
});
