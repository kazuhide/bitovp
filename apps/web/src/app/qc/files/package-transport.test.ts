import fc from "fast-check";
import { expect, it } from "vitest";
import { transportRole } from "./package-transport";

function packet(pid: number, body: Buffer, start = true, counter = 0) {
	const raw = Buffer.alloc(188, 0xff);
	raw[0] = 0x47;
	raw.writeUInt16BE(pid | (start ? 0x4000 : 0), 1);
	raw[3] = (body.length === 184 ? 0x10 : 0x30) | counter;
	if (body.length < 184) {
		raw[4] = 183 - body.length;
		raw[5] = 0;
	}
	body.copy(raw, 188 - body.length);
	return raw;
}

function psi(pid: number, section: string, offset = 0) {
	return packet(
		pid,
		Buffer.concat([
			Buffer.from([offset]),
			Buffer.alloc(offset, 255),
			Buffer.from(section, "hex"),
		]),
	);
}

// Single program 1: PMT PID 4096, AVC PID 256 and/or ADTS PID 257.
// Fixed section checksums keep the fixtures independent of the CRC reader.
const pat = "00b00d0001c100000001f0002ab104b2";
const both = "02b0170001c10000e100f0001be100f0000fe101f0002f44b99b";
const aac = "02b0120001c10000e101f0000fe101f000ece2b094";
const avc = "02b0120001c10000e100f0001be100f00015bd4d56";
const association = psi(0, pat);
const program = psi(4096, both);
const videoBody = Buffer.from(
	"000001e0000080800521000100010000000109f0000001658884",
	"hex",
);
const audioBody = Buffer.from(
	"000001c000128080052100010001fff14c40015ffc012345",
	"hex",
);
const video = packet(256, videoBody);
const audio = packet(257, audioBody);

function inspect(...packets: Buffer[]) {
	const reader = transportRole();
	for (const raw of packets)
		reader.packet(new DataView(raw.buffer, raw.byteOffset, raw.length), 0);
	return reader.result();
}

it("requires matching PAT, PMT and actual PES on each stream, including audio-only TS", () => {
	expect(inspect()).toBe("unspecified");
	expect(inspect(video, audio)).toBe("unspecified");
	expect(inspect(association, program)).toBe("unspecified");
	expect(inspect(association, program, video)).toBe("unspecified");
	expect(inspect(association, program, audio)).toBe("unspecified");
	expect(inspect(association, program, video, audio)).toBe("video");
	expect(inspect(association, psi(4096, avc), video)).toBe("video");
	expect(inspect(association, psi(4096, aac), audio)).toBe("audio");
	expect(
		inspect(
			association,
			psi(4096, "02b0180001c10000e101f0000fe101f0060a046a706e008f81dc4a"),
			audio,
		),
	).toBe("audio");
});

it("withholds ambiguous programs, changed maps, unrecognized or conflicting tracks and malformed descriptors", () => {
	for (const frames of [
		[psi(0, "00b0110001c100000001f0000002f00120827a4d"), program, video, audio],
		[psi(0, "00b00d0001c100000001f0012e701905"), program, video, audio],
		[association, program, video, audio, psi(4096, aac), audio],
		[association, psi(4096, aac), audio, video],
		[
			association,
			psi(4096, "02b0170001c10000e100f00006e100f0000fe101f0009c973d22"),
			video,
			audio,
		],
		[
			association,
			psi(4096, "02b0170001c10000e100f0001be100f0000fe100f0002e9c151c"),
			video,
		],
		[
			association,
			psi(4096, "02b0170002c10000e100f0001be100f0000fe101f000a82ddeb3"),
			video,
			audio,
		],
		[
			association,
			psi(4096, "02b0180001c10000e101f0000fe101f0060a056a706e00c68cbbc7"),
			audio,
		],
	])
		expect(inspect(...frames)).toBe("unspecified");
});

it("does not credit headers alone, wrong PES ids, mismatched elementary data or cut packets", () => {
	for (const body of [
		audioBody,
		videoBody.subarray(0, 14),
		videoBody.subarray(0, 20),
		Buffer.concat([videoBody.subarray(0, 14), audioBody.subarray(14)]),
		Buffer.concat([
			videoBody.subarray(0, 14),
			audioBody.subarray(14),
			videoBody.subarray(20),
		]),
		Buffer.from(videoBody).fill(0, 6, 7),
		Buffer.from(videoBody).fill(255, 8, 9),
	])
		expect(inspect(association, program, packet(256, body), audio)).toBe(
			"unspecified",
		);
	for (const body of [
		videoBody,
		audioBody.subarray(0, -1),
		Buffer.from(audioBody).fill(0, 14, 16),
		Buffer.from(audioBody).fill(0, 4, 6),
		Buffer.from(audioBody).fill(0, 0, 4),
	])
		expect(inspect(association, program, video, packet(257, body))).toBe(
			"unspecified",
		);
	expect(
		inspect(association, program, packet(256, videoBody, false), audio),
	).toBe("unspecified");
	expect(
		inspect(
			association,
			program,
			video,
			audio,
			packet(257, audioBody, true, 2),
		),
	).toBe("unspecified");
});

function videoPes(payload: Buffer, bounded = false) {
	const raw = Buffer.concat([videoBody.subarray(0, 14), payload]);
	if (bounded) raw.writeUInt16BE(raw.length - 6, 4);
	return raw;
}

it("withholds empty AVC slices before a NAL prefix, a PES boundary or the end of the segment", () => {
	const map = psi(4096, avc);
	for (const data of [
		"0000016500000109f0",
		"000001410000000109f0",
		"00000165",
		"0000016500",
		"00000165000000",
		"00000165000003",
		"00000165000002",
		"0000016500000380",
	]) {
		for (const bounded of [false, true]) {
			const body = videoPes(Buffer.from(data, "hex"), bounded);
			const empty = packet(256, body);
			expect(inspect(association, map, empty)).toBe("unspecified");
			expect(
				inspect(association, map, empty, packet(256, videoBody, true, 1)),
			).toBe("unspecified");
			expect(inspect(association, map, video, packet(256, body, true, 1))).toBe(
				"unspecified",
			);
		}
	}
});

it("PBT separates leading slice bytes from the next start code across TS packets", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 2, max: 12 }),
			fc.integer({ min: 2, max: 12 }),
			fc.nat(),
			fc.constantFrom(0x01, 0x41, 0x65),
			fc.boolean(),
			(leading, trailing, split, header, bounded) => {
				for (const payload of ["", "008884", "000003018884", "8884"]) {
					const bytes = videoPes(
						Buffer.concat([
							Buffer.alloc(leading),
							Buffer.from([1, header]),
							Buffer.from(payload, "hex"),
							Buffer.alloc(trailing),
							Buffer.from("0109f0", "hex"),
						]),
						bounded,
					);
					const cut = 15 + (split % (bytes.length - 15));
					expect(
						inspect(
							association,
							psi(4096, avc),
							packet(256, bytes.subarray(0, cut), true, 15),
							packet(256, bytes.subarray(cut), false, 0),
						),
					).toBe(payload ? "video" : "unspecified");
				}
			},
		),
		{ seed: 655, numRuns: 256 },
	);
});

it("PBT reads section pointers, repeated tables, offsets and PES cuts across buffers", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 155 }),
			fc.integer({ min: 1, max: 36 }),
			fc.integer({ min: 15, max: videoBody.length - 1 }),
			(skip, prefix, cut) => {
				const bytes = Buffer.concat([
					Buffer.alloc(prefix),
					psi(0, pat, skip),
					psi(4096, both, skip),
					packet(256, videoBody.subarray(0, cut), true, 15),
				]);
				const reader = transportRole();
				const view = new DataView(
					bytes.buffer,
					bytes.byteOffset,
					bytes.byteLength,
				);
				for (let at = prefix; at < bytes.length; at += 188)
					reader.packet(view, at);
				expect(reader.result()).toBe("unspecified");
				for (const next of [
					association,
					program,
					audio,
					packet(256, videoBody.subarray(cut), false, 0),
				])
					reader.packet(new DataView(next.buffer, next.byteOffset, 188), 0);
				expect(reader.result()).toBe("video");
			},
		),
		{ seed: 188, numRuns: 128 },
	);
});

it("PBT rejects bit damage in either PSI section", () => {
	fc.assert(
		fc.property(fc.boolean(), fc.nat(), fc.nat(7), (map, index, bit) => {
			const bad = Buffer.from(map ? program : association);
			const i = 187 - (index % ((map ? both : pat).length / 2));
			bad.writeUInt8(bad.readUInt8(i) ^ (1 << bit), i);
			expect(
				inspect(map ? association : bad, map ? bad : program, video, audio),
			).toBe("unspecified");
		}),
		{ seed: 917, numRuns: 256 },
	);
});

it("PBT does not throw or identify a role in arbitrary partial packets", () => {
	fc.assert(
		fc.property(
			fc.uint8Array({ maxLength: 376 }),
			fc.integer({ min: -2, max: 378 }),
			(bytes, at) => {
				const reader = transportRole();
				reader.packet(
					new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
					at,
				);
				expect(reader.result()).toBe("unspecified");
			},
		),
		{ seed: 74, numRuns: 300 },
	);
});

it("PBT never treats arbitrary payloads without a PES start as a declared track", () => {
	fc.assert(
		fc.property(
			fc.uint8Array({ minLength: 1, maxLength: 184 }),
			fc.boolean(),
			(bytes, isVideo) => {
				const body = Buffer.from(bytes);
				body[0] = 255;
				const pid = isVideo ? 256 : 257;
				expect(
					inspect(
						association,
						program,
						isVideo ? audio : video,
						packet(pid, body),
					),
				).toBe("unspecified");
			},
		),
		{ seed: 4153, numRuns: 250 },
	);
});
