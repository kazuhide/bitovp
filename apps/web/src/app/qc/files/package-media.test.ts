import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { inspectPackage, packageFolder } from "./package-inspection";
import {
	decodeSegment,
	inspectSegment,
	type MediaSlice,
} from "./package-media";

const fixtures = resolve(
	__dirname,
	"../../../../../../tests/browser/fixtures/output-comparison",
);
const header = readFileSync(resolve(fixtures, "init.mp4"));
const segment = readFileSync(resolve(fixtures, "segment-000.m4s"));
function local(data: Uint8Array, name = "movie.mp4"): MediaSlice {
	const file = new File([Uint8Array.from(data)], name);
	return { file, start: 0, end: file.size };
}
const init = local(header);
const media = local(segment, "part.m4s");
const signal = new AbortController().signal;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function word(data: Buffer, type: string, offset: number, n: number) {
	const copy = Buffer.from(data);
	const index = copy.indexOf(type);
	expect(index).toBeGreaterThan(3);
	copy.writeUInt32BE(n, index + offset);
	return copy;
}

it("does not credit video bytes to a declared audio rendition, or decode a different role", async () => {
	expect(await inspectSegment(init, media, signal, "video")).toBe("video");
	expect(await inspectSegment(init, media, signal, "audio")).toBe("invalid");
	expect(await decodeSegment(init, media, signal, "audio")).toBe("failed");
});
it("compares a bandwidth-only video variant with declared video after inspecting the fragments", async () => {
	const master = new File(
		[
			"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=200\nb.m3u8\n",
		],
		"main.m3u8",
	);
	const list = (name: string, d: number) =>
		new File(
			[
				`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:3
#EXT-X-MAP:URI="init.mp4"
#EXTINF:${d.toFixed(3)},
s1.m4s
#EXTINF:${(4 - d).toFixed(3)},
s2.m4s
#EXT-X-ENDLIST
`,
			],
			name,
		);
	const report = async (d: number) =>
		inspectPackage(
			packageFolder([
				master,
				list("a.m3u8", 2),
				list("b.m3u8", d),
				local(header, "init.mp4").file,
				local(segment, "s1.m4s").file,
				local(segment, "s2.m4s").file,
			]),
			master.name,
			signal,
			() => {},
		);
	for (const n of [0, 49, 50, 51, 200]) {
		const result = await report(2 + n / 1000);
		expect(result.issues).toEqual(
			n <= 50
				? []
				: [
						{ code: "alignment", path: "a.m3u8", atUs: 2000000 },
						{ code: "alignment", path: "b.m3u8", atUs: 2000000 + 1000 * n },
					],
		);
		expect(result.tracks.map((t) => [t.kind, t.checked])).toEqual([
			["video", 2],
			["video", 2],
		]);
	}
});

it("validates a real fMP4, even when assembled from two slices of one file", async () => {
	expect(await inspectSegment(init, media, signal)).toBe("video");
	const joined = local(
		Buffer.concat([Buffer.alloc(11), header, segment, Buffer.alloc(11)]),
	);
	const a = { ...joined, start: 11, end: 11 + header.length };
	const b = { ...joined, start: a.end, end: joined.end - 11 };
	expect(await inspectSegment(a, b, signal)).toBe("video");
	expect(await inspectSegment(a, { ...b, start: a.end - 1 }, signal)).toBe(
		"invalid",
	);
	expect(await inspectSegment(null, b, signal)).toBe("unsupported");
});

it("PBT rejects every strict prefix of a segment without reading beyond the declared range", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 0, max: media.end - 1 }),
			async (end) => {
				expect(await inspectSegment(init, { ...media, end }, signal)).toBe(
					"invalid",
				);
			},
		),
	);
});

it.each([
	["moov", -4, 7],
	["mvhd", -4, 0],
	["stsd", -4, 0xffffffff],
	["trex", 8, 10],
] as const)("rejects damaged init %s", async (type, offset, n) => {
	expect(
		await inspectSegment(local(word(header, type, offset, n)), media, signal),
	).toBe("invalid");
});

it.each([
	["moof", -4, 0],
	["traf", -4, 0xffffffff],
	["tfhd", 8, 42],
	["trun", 8, 0],
	["trun", 12, 4],
	["trun", 12, 0xffffffff],
	["trun", 16, segment.length],
	["mdat", -4, 8],
] as const)("rejects inconsistent fragment %s at %d (%#)", async (type, offset, n) => {
	expect(
		await inspectSegment(init, local(word(segment, type, offset, n)), signal),
	).toBe("invalid");
});

it("bounds 64-bit boxes, metadata counts and open-ended mdat", async () => {
	const large = Buffer.from("00000001667265650000000000000010", "hex");
	const before = () => local(Buffer.concat([large, segment]));
	expect(await inspectSegment(init, before(), signal)).toBe("video");
	large.writeBigUInt64BE(2n ** 63n, 8);
	expect(await inspectSegment(init, before(), signal)).toBe("invalid");
	const free = Buffer.from("0000000866726565", "hex");
	expect(
		await inspectSegment(
			local(Buffer.concat([header, Buffer.alloc(4096 * 8, free)])),
			media,
			signal,
		),
	).toBe("unsupported");
	const tail = word(segment, "mdat", -4, 0);
	expect(await inspectSegment(init, local(tail), signal)).toBe("video");
	const extra = local(Buffer.concat([tail, Buffer.alloc(4)]));
	expect(
		await inspectSegment(init, { ...extra, end: tail.length }, signal),
	).toBe("invalid");
});

it("rejects invalid lengths before slicing or allocating payloads", async () => {
	const part = local(Buffer.alloc(10));
	const cut = vi.spyOn(part.file, "slice");
	for (const end of [
		0,
		-1,
		11,
		0.5,
		NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
	])
		expect(await inspectSegment(null, { ...part, end }, signal)).toBe(
			"invalid",
		);
	const end = 129 * 1024 * 1024;
	Object.defineProperty(part.file, "size", { value: end });
	expect(await inspectSegment(null, { ...part, end }, signal)).toBe(
		"unsupported",
	);
	expect(cut).not.toHaveBeenCalled();
});

function packets(count: number) {
	const packet = Buffer.alloc(188, 0xff);
	packet.set([0x47, 0x40, 0, 0x10]);
	return Buffer.alloc(188 * count, packet);
}

it("PBT checks TS packet alignment and every sync byte", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 64 }),
			fc.nat(),
			async (n, index) => {
				const data = packets(n);
				const inspect = () => inspectSegment(null, local(data, "x.ts"), signal);
				// Packet headers alone provide no PAT, PMT or elementary stream.
				expect(await inspect()).toBe("unsupported");
				data[(index % n) * 188] = 0;
				expect(await inspect()).toBe("invalid");
			},
		),
	);
	const data = packets(2049);
	data[2048 * 188] = 0;
	expect(await inspectSegment(null, local(data, "x.ts"), signal)).toBe(
		"invalid",
	);
});

it("rejects TS errors and withholds encrypted transport", async () => {
	const inspect = (data: Uint8Array) =>
		inspectSegment(null, local(data, "x.ts"), signal);
	expect(await inspect(packets(1).subarray(0, 187))).toBe("invalid");
	for (const [index, value] of [
		[1, 0x80],
		[3, 0],
		[3, 0x20],
		[3, 0x30],
	] as const) {
		const data = packets(1);
		data[index] = value;
		expect(await inspect(data)).toBe("invalid");
	}
	const scrambled = packets(1);
	scrambled[3] = 0xd0;
	expect(await inspect(scrambled)).toBe("unsupported");
});

function player(onLoad: (v: HTMLVideoElement) => void) {
	const create = vi.fn((_blob: Blob | MediaSource) => "blob:local");
	const revoke = vi.fn();
	const close = vi.fn();
	vi.stubGlobal(
		"URL",
		class extends URL {
			static override createObjectURL = create;
			static override revokeObjectURL = revoke;
		},
	);
	vi.stubGlobal(
		"VideoFrame",
		class {
			timestamp = 0;
			displayWidth = 160;
			displayHeight = 90;
			close = close;
		},
	);
	const canPlay = vi
		.spyOn(HTMLMediaElement.prototype, "canPlayType")
		.mockReturnValue("probably");
	const load = vi
		.spyOn(HTMLMediaElement.prototype, "load")
		.mockImplementation(function (this: HTMLVideoElement) {
			if (!this.hasAttribute("src")) return;
			Object.defineProperties(this, {
				currentSrc: { value: this.src, configurable: true },
				readyState: { value: 4 },
				videoWidth: { value: 160 },
				videoHeight: { value: 90 },
			});
			onLoad(this);
		});
	return { create, revoke, close, load, canPlay };
}

it("never hands manifests or media with external references to a player", async () => {
	const { create } = player(vi.fn());
	const external = local(word(header, "url ", 4, 0));
	expect(await inspectSegment(external, media, signal)).toBe("unsupported");
	expect(await decodeSegment(external, media, signal)).toBe("unavailable");
	const manifest = local(
		Buffer.from("#EXTM3U\nhttps://example.invalid/movie.ts\n"),
		"x.m3u8",
	);
	expect(await decodeSegment(null, manifest, signal)).toBe("unavailable");
	expect(await decodeSegment(null, { ...manifest, end: 0 }, signal)).toBe(
		"failed",
	);
	expect(create).not.toHaveBeenCalled();
});

it("requires a readable frame from just the selected local bytes and closes it", async () => {
	const { create, revoke, close, load } = player((v) =>
		v.dispatchEvent(new Event("loadeddata")),
	);
	expect(await decodeSegment(init, media, signal)).toBe("decoded");
	expect(create.mock.calls[0]?.[0]).toMatchObject({
		type: "video/mp4",
		size: header.length + segment.length,
	});
	expect(close).toHaveBeenCalledOnce();
	expect(load).toHaveBeenCalledTimes(2);
	expect(load.mock.contexts[0]).not.toHaveAttribute("src");
	expect(revoke).toHaveBeenCalledWith("blob:local");
});

it("withholds decode when the codec is unsupported or the source changes", async () => {
	const { create, canPlay, close, revoke } = player((v) => {
		Object.defineProperty(v, "currentSrc", { value: "blob:other" });
		v.dispatchEvent(new Event("canplay"));
	});
	canPlay.mockReturnValueOnce("");
	expect(await decodeSegment(init, media, signal)).toBe("unavailable");
	expect(create).not.toHaveBeenCalled();
	expect(await decodeSegment(init, media, signal)).toBe("failed");
	expect(close).not.toHaveBeenCalled();
	expect(revoke).toHaveBeenCalledOnce();
});

it("propagates cancellation before reading and while waiting for a frame", async () => {
	const abort = new AbortController();
	const { revoke } = player(() => abort.abort());
	await expect(decodeSegment(init, media, abort.signal)).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(revoke).toHaveBeenCalledOnce();
	await expect(inspectSegment(init, media, abort.signal)).rejects.toMatchObject(
		{ name: "AbortError" },
	);
});

it("releases a stalled decoder after a bounded wait", async () => {
	vi.useFakeTimers();
	const { revoke } = player(vi.fn());
	const decoding = decodeSegment(init, media, signal);
	await vi.advanceTimersByTimeAsync(8001);
	expect(await decoding).toBe("failed");
	expect(revoke).toHaveBeenCalledOnce();
});
