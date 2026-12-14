import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	computePooled,
	HDR_VMAF_MODELS,
	HDR_VMAF_SCORING_VERSION,
	parseVmafJson,
} from "@bitovp/core";
import { createNodeProcessRunner } from "../feeder/process-runner";
import { runHdrVmafScore } from "../vmaf/hdr-score";

const fixtureDir = fileURLToPath(
	new URL("../../../../tests/browser/fixtures/", import.meta.url),
);
export const hdrJourneyReportPath = join(
	fixtureDir,
	"hdr-qc-measurements.json",
);
const dolbyPath = join(fixtureDir, "hdr-qc-dv10.1.mp4");
const dolbySha256 =
	"85bd5ea1b17e2430c2a234239fcea1ce44511f4c2c8f4d493b10245b3f651956";
const model = HDR_VMAF_MODELS[0];
const frameCount = 12;

export async function measureHdrJourney(signal: AbortSignal) {
	const ffmpegPath = process.env.VMAF_HDR_FFMPEG_PATH;
	const ffprobePath = process.env.VMAF_HDR_FFPROBE_PATH;
	const modelDir = process.env.VMAF_HDR_MODEL_DIR;
	assert(
		ffmpegPath && ffprobePath && modelDir,
		"The pinned HDR runtime is required",
	);
	const runner = createNodeProcessRunner();
	const run = async (program: string, args: string[]) => {
		const result = await runner.run(program, ["-v", "error", ...args], {
			signal,
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stderr, "");
		return result.stdout;
	};
	const directory = await mkdtemp(join(tmpdir(), "bitovp-hdr-journey-"));
	try {
		const fixture = await readFile(dolbyPath);
		assert.equal(
			createHash("sha256").update(fixture).digest("hex"),
			dolbySha256,
		);
		const dolby = await run(ffprobePath, [
			"-select_streams",
			"v:0",
			"-show_frames",
			"-read_intervals",
			"%+#1",
			"-show_entries",
			"frame_side_data=side_data_type",
			"-of",
			"json",
			dolbyPath,
		]);
		assert.match(
			dolby,
			/Dolby Vision Metadata/,
			"The AV1 fixture must carry a decoded RPU",
		);
		const makeFixture = async (
			transfer: "smpte2084" | "arib-std-b67",
			quality: number,
			name: string,
		) => {
			const path = join(directory, `${name}.mp4`);
			await run(process.env.FFMPEG_PATH ?? ffmpegPath, [
				"-nostdin",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=384x216:rate=24",
				"-frames:v",
				String(frameCount),
				"-an",
				"-threads",
				"1",
				"-vf",
				`setparams=range=limited:color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`,
				"-c:v",
				"libx264",
				"-preset",
				"ultrafast",
				"-crf",
				String(quality),
				"-pix_fmt",
				"yuv420p10le",
				"-color_range",
				"tv",
				"-color_primaries",
				"bt2020",
				"-color_trc",
				transfer,
				"-colorspace",
				"bt2020nc",
				"-x264-params",
				"threads=1:bframes=0",
				"-movflags",
				"+faststart",
				path,
			]);
			return path;
		};
		const pqReference = await makeFixture("smpte2084", 0, "pq-reference");
		const pqDistorted = await makeFixture("smpte2084", 34, "pq-distorted");
		const hlgReference = await makeFixture("arib-std-b67", 0, "hlg-reference");
		const hlgDistorted = await makeFixture("arib-std-b67", 34, "hlg-distorted");
		const probe = (path: string) =>
			run(ffprobePath, ["-show_streams", "-show_format", "-of", "json", path]);
		const cases = [
			{
				format: "HDR10",
				referencePath: pqReference,
				distortedPath: pqDistorted,
			},
			{
				format: "HLG",
				referencePath: hlgReference,
				distortedPath: hlgDistorted,
			},
			{
				format: "Dolby Vision 10.1",
				referencePath: pqReference,
				distortedPath: dolbyPath,
			},
		];
		const reports = [];
		for (const { format, referencePath, distortedPath } of cases) {
			const scored = await runHdrVmafScore(
				{ runner, ffmpegPath, ffprobePath },
				{
					model: model.id,
					modelPath: join(modelDir, `${model.id}.json`),
					referencePath,
					distortedPath,
					logPath: join(directory, "scores.json"),
					referenceProbe: await probe(referencePath),
					distortedProbe: await probe(distortedPath),
					threads: 1,
					decoderThreads: 1,
					signal,
				},
			);
			const { frames } = parseVmafJson(scored.log);
			assert.deepEqual(
				frames.map((frame) => frame.frameNum),
				Array.from({ length: frameCount }, (_, i) => i),
			);
			reports.push({
				format,
				model: model.id,
				scoringVersion: HDR_VMAF_SCORING_VERSION,
				hdrMeasurement: scored.hdrMeasurement,
				pooled: computePooled(frames),
				frames,
			});
		}
		return reports;
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}
