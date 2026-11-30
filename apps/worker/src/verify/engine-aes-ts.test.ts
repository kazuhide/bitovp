import { compileExpectedArtefacts, encodingPlanSchema } from "@bitovp/core";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import { expect, it, vi } from "vitest";
import { parseDashText, parseHlsText } from "./adapters";
import { type EngineDeps, verifyArtefacts } from "./engine";

const credentialId = "00000000-0000-4000-8000-000000000010";
const master = [
	"#EXTM3U",
	"#EXT-X-VERSION:4",
	'#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",CLOSED-CAPTIONS=NONE',
	"video_300000.m3u8",
	"",
].join("\n");

const expected = (writeClear: boolean, encryptedDir = "encrypted") =>
	compileExpectedArtefacts(
		encodingPlanSchema.parse(
			buildPlan({
				...DEFAULT_WIZARD_STATE,
				name: "AES transport stream",
				inputFiles: [
					{
						kind: "S3",
						inputKey: "main",
						key: "main",
						name: "input",
						credentialId,
						bucket: "source",
						path: "clip.mov",
					},
				],
				output: {
					...DEFAULT_WIZARD_STATE.output,
					credentialId,
					bucket: "destination",
					basePath: "job",
				},
				videos: [
					{
						height: 360,
						bitrate: 300_000,
						muxing: {
							kind: "TS",
							muxedAudioKeys: ["a96"],
							...(writeClear ? { path: "clear" } : {}),
						},
					},
				],
				audios: [
					{
						codec: "AAC",
						bitrate: 96_000,
						rate: 48_000,
						channelLayout: "CL_STEREO",
						muxing: { ownContainer: false },
					},
				],
				manifests: {
					hls: true,
					dash: false,
					hlsOptions: { drmKind: "AES", videoMuxingKind: "TS" },
				},
				drm: [
					{
						kind: "AES",
						method: "AES_128",
						keyFileUri: "video.key",
						credentialId,
						muxingKey: "v360",
						path: encryptedDir,
					},
				],
			}),
		),
	);

function fixture(
	writeClear: boolean,
	includeKey: boolean,
	encryptedPath = "encrypted/seg_0.ts",
	childUri = "video_300000.m3u8",
) {
	const objects = new Map([
		["job/stream.m3u8", master.replace("video_300000.m3u8", childUri)],
		[
			"job/video_300000.m3u8",
			[
				"#EXTM3U",
				"#EXT-X-VERSION:4",
				"#EXT-X-TARGETDURATION:6",
				...(includeKey ? ['#EXT-X-KEY:METHOD=AES-128,URI="video.key"'] : []),
				"#EXTINF:6,",
				encryptedPath,
				"#EXT-X-ENDLIST",
				"",
			].join("\n"),
		],
		[`job/${encryptedPath}`, "ciphertext fixture"],
	]);
	if (writeClear) objects.set("job/clear/seg_0.ts", "clear fixture");
	const fetchConcatenated = vi.fn(async (_output: string, keys: string[]) =>
		keys.join("+"),
	);
	const probe = vi.fn(async (key: string) => {
		if (key === `job/${encryptedPath}`)
			throw new Error("Encrypted bytes cannot be decoded directly");
		return {
			width: 640,
			height: 360,
			videoCodec: "h264",
			audioCodec: "aac",
			audioSampleRate: 48_000,
			audioChannels: 2,
			fps: 24,
			durationSec: 6,
		};
	});
	const deps: EngineDeps = {
		listAll: async (_outputKey, prefix) =>
			[...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key, size: objects.get(key)?.length })),
		readText: async (_outputKey, key) => {
			const value = objects.get(key);
			if (value === undefined) throw new Error("Missing test object");
			return value;
		},
		fetchObject: async (_outputKey, key) => key,
		fetchConcatenated,
		probe,
		parseHls: parseHlsText,
		parseDash: parseDashText,
		scanBoxes: async () => ({ psshSystemIds: [] }),
	};
	return { deps, probe, fetchConcatenated };
}

it("checks encrypted-only TS objects and HLS AES-128 signaling without probing ciphertext", async () => {
	const test = fixture(false, true);
	const report = await verifyArtefacts(expected(false), test.deps);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(test.probe).not.toHaveBeenCalled();
	expect(test.fetchConcatenated).not.toHaveBeenCalled();
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "rendition:v360", verdict: "SKIP" }),
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:aes-128",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:media-closure",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:media-decodes",
				verdict: "SKIP",
			}),
		]),
	);
});

it.each([
	"encrypted",
	"clear/aes",
])("probes the clear writer and independently checks the protected copy in %s", async (encryptedDir) => {
	const test = fixture(true, true, `${encryptedDir}/seg_0.ts`);
	const report = await verifyArtefacts(expected(true, encryptedDir), test.deps);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(test.probe.mock.calls).toEqual([["job/clear/seg_0.ts"]]);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "rendition:v360:codec", verdict: "PASS" }),
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "PASS",
			}),
		]),
	);
});

it("requires direct clear TS objects even when their encrypted copies exist", async () => {
	const test = fixture(false, true, "clear/aes/seg_0.ts");
	const report = await verifyArtefacts(expected(true, "clear/aes"), test.deps);
	expect(test.probe).not.toHaveBeenCalled();
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "muxing:v360", verdict: "FAIL" }),
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "PASS",
			}),
		]),
	);
});

it.each([
	"./video_300000.m3u8",
	"child/../video_300000.m3u8?mode=vod",
])("verifies AES signaling for the child object referenced by %s", async (childUri) => {
	const test = fixture(false, true, undefined, childUri);
	const report = await verifyArtefacts(expected(false), test.deps);
	const id = `manifest:hls:child:${childUri.replace(/\W+/g, "-")}`;
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: `${id}:aes-128`, verdict: "PASS" }),
			expect.objectContaining({
				id: `${id}:media-closure`,
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: `${id}:media-decodes`,
				verdict: "SKIP",
			}),
		]),
	);
	expect(test.probe).not.toHaveBeenCalled();
});

it("fails for missing AES signaling and a matching filename in the wrong folder", async () => {
	const test = fixture(false, false, "encrypted/nested/seg_0.ts");
	const report = await verifyArtefacts(expected(false), test.deps);
	expect(test.probe).not.toHaveBeenCalled();
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "FAIL",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:aes-128",
				verdict: "FAIL",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:aes-segment-target",
				verdict: "FAIL",
			}),
		]),
	);
});

it("rejects a nonnumeric index in the planned AES segment naming policy", async () => {
	const test = fixture(false, true, "encrypted/seg_other.ts");
	const report = await verifyArtefacts(expected(false), test.deps);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "muxing:v360:segments", verdict: "FAIL" }),
			expect.objectContaining({
				id: "drm:v360-aes:segments:origin",
				verdict: "FAIL",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:aes-segment-target",
				verdict: "FAIL",
			}),
		]),
	);
	expect(test.probe).not.toHaveBeenCalled();
});
