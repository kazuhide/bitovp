import {
	compileExpectedArtefacts,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { type EngineDeps, verifyArtefacts } from "./engine";

const credentialId = "00000000-0000-4000-8000-000000000010";
const clearKey = "out/clear/spoken-1.aac";
const protectedKey = "out/protected/spoken-1.aac";
const packedMuxing = "muxing:packed";
const packedDrm = "drm:packed-aes";

function expected(
	writeClear = false,
	method: "AES_128" | "SAMPLE_AES" = "AES_128",
) {
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: [base.renditions.find(({ key }) => key === "a128")],
		muxings: [
			{
				kind: "PACKED_AUDIO",
				key: "packed",
				streamKey: "a128",
				segmentLength: 4,
				segmentNamingTemplate: "spoken-%number%.aac",
				...(writeClear && {
					destination: { outputKey: "origin", path: "out/clear/" },
				}),
			},
		],
		drm: [
			{
				kind: "AES",
				key: "packed-aes",
				muxingKey: "packed",
				method,
				credentialId,
				keyFileUri: "content.key",
				destination: { outputKey: "origin", path: "out/protected/" },
			},
		],
		manifests: [],
	});
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	return compileExpectedArtefacts(plan);
}

function world(objects: { key: string; size?: number }[]) {
	const fetchObject = vi.fn(async (_output: string, key: string) => key);
	const fetchConcatenated = vi.fn(async (_output: string, keys: string[]) =>
		keys.join("+"),
	);
	const probe = vi.fn(async (key: string) => {
		if (key.includes("/protected/"))
			throw new Error("Ciphertext requires a decrypted sample");
		return {
			audioCodec: "aac",
			audioSampleRate: 48000,
			audioBitrateBps: 128000,
			audioChannels: 2,
			durationSec: 4,
		};
	});
	const deps: EngineDeps = {
		listAll: async (_output, prefix) =>
			objects.filter(({ key }) => key.startsWith(prefix)),
		fetchObject,
		fetchConcatenated,
		probe,
		readText: vi.fn(),
		parseHls: vi.fn(),
		parseDash: vi.fn(),
		scanBoxes: vi.fn(),
	};
	return { deps, fetchObject, fetchConcatenated, probe };
}

it("checks matching names and byte sizes for encrypted-only Packed Audio without reading ciphertext", async () => {
	const fixture = world([{ key: protectedKey, size: 400 }]);
	const report = await verifyArtefacts(expected(), fixture.deps);
	expect(fixture.probe).not.toHaveBeenCalled();
	expect(fixture.fetchObject).not.toHaveBeenCalled();
	expect(fixture.fetchConcatenated).not.toHaveBeenCalled();
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: `${packedMuxing}:segments`,
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: `${packedMuxing}:segment-bytes`,
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: `${packedDrm}:segments:origin`,
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: `${packedDrm}:segment-bytes:origin`,
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "rendition:a128",
				verdict: "SKIP",
				detail: expect.stringContaining("decrypted sample"),
			}),
		]),
	);
});

it.each([
	{ key: "out/protected/unrelated.aac", size: 400, check: "segments" },
	{ key: protectedKey, size: 0, check: "segment-bytes" },
] as const)("fails Packed Audio delivery checks for $check even with no codec probe", async ({
	key,
	size,
	check,
}) => {
	const fixture = world([{ key, size }]);
	const report = await verifyArtefacts(expected(), fixture.deps);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: `${packedMuxing}:${check}`,
				verdict: "FAIL",
			}),
			expect.objectContaining({
				id: `${packedDrm}:${check}:origin`,
				verdict: "FAIL",
			}),
		]),
	);
	expect(fixture.probe).not.toHaveBeenCalled();
});

it("probes the clear Packed Audio copy while separately verifying AES-128 files", async () => {
	const fixture = world([
		{ key: protectedKey, size: 400 },
		{ key: clearKey, size: 400 },
	]);
	const report = await verifyArtefacts(expected(true), fixture.deps);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(fixture.probe.mock.calls).toEqual([[clearKey]]);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "rendition:a128:audio-codec",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: `${packedDrm}:segments:origin`,
				verdict: "PASS",
			}),
		]),
	);
});

it("keeps SAMPLE-AES distinct from complete-segment encryption", () => {
	const packed = expected(false, "SAMPLE_AES");
	expect(packed.muxings[0]).not.toHaveProperty("aes128Segments");
	expect(packed.drm[0]).not.toHaveProperty("aes128Segments");
});
