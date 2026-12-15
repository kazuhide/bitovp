import { describe, expect, it } from "vitest";
import sourcePlan from "../plan/__fixtures__/mp4-muxed-av-progressive.plan.json";
import { encodingPlanSchema } from "../plan/schema";
import {
	resolveStandaloneVodAnalysisTarget,
	standaloneVodAnalysisSchema,
	vodClipAnalysisPayload,
} from "./vod-clipping";

describe("standalone VOD analysis at encoding submission", () => {
	const plan = encodingPlanSchema.parse(sourcePlan);

	it("uses the original picture and primary delivery output with inline AISA disabled", () => {
		expect(plan.aiSceneAnalysis).toBeUndefined();
		expect(resolveStandaloneVodAnalysisTarget(plan)).toEqual({
			source: {
				kind: "S3",
				inputKey: "main",
				credentialId: "00000000-0000-4000-8000-000000000001",
				bucket: "sample-input-bucket",
				key: "path/to/your/input/file.mp4",
			},
			destination: {
				kind: "S3",
				outputKey: "origin",
				credentialId: "00000000-0000-4000-8000-000000000002",
				bucket: "sample-output-bucket",
				prefix: "output/mp4-muxed-av-progressive/vod-analysis",
			},
		});
	});

	it("requires a native original input and declines version-pinned QC captures", () => {
		expect(
			resolveStandaloneVodAnalysisTarget({
				...plan,
				intakeQc: {
					reportId: "00000000-0000-4000-8000-00000000000b",
					targetDigest: "b".repeat(64),
				},
			}),
		).toBeNull();
	});

	it("rejects an ambiguous or derived picture source and unsupported primary output", () => {
		const rendition = plan.renditions[0];
		const ingest = plan.ingest[0];
		if (!rendition || !ingest) throw new Error("Missing fixture");
		expect(
			resolveStandaloneVodAnalysisTarget({
				...plan,
				renditions: [{ ...rendition, ingestKey: "derived-trim" }],
			}),
		).toBeNull();
		expect(
			resolveStandaloneVodAnalysisTarget({
				...plan,
				ingest: [
					...plan.ingest,
					{ ...ingest, key: "second-video", inputPath: "/different.mp4" },
				],
				renditions: [
					...plan.renditions,
					{ ...rendition, key: "other-rendition", ingestKey: "second-video" },
				],
			}),
		).toBeNull();
		expect(
			resolveStandaloneVodAnalysisTarget({
				...plan,
				outputs: [
					{
						key: "origin",
						kind: "AZURE",
						name: "Other output",
						credentialId: plan.outputs[0]?.credentialId ?? "",
						container: "container",
					},
				],
			}),
		).toBeNull();
	});

	it("keeps clipping optional and rejects a blank prompt", () => {
		expect(standaloneVodAnalysisSchema.parse({ mode: "ANALYSIS" })).toEqual({
			mode: "ANALYSIS",
		});
		expect(
			standaloneVodAnalysisSchema.parse({ mode: "PREPARE_CLIPS" }),
		).toEqual({ mode: "PREPARE_CLIPS" });
		expect(
			standaloneVodAnalysisSchema.safeParse({
				mode: "GENERATE_CLIPS",
				prompt: " ",
				subtitles: false,
			}).success,
		).toBe(false);
		const payload = vodClipAnalysisPayload({
			name: "metadata only",
			inputId: "input",
			inputPath: "/video.mp4",
			output: { id: "output", prefix: "vod-analysis/task" },
			filename: "asset-description.json",
			renderSource: false,
		});
		expect(payload).not.toHaveProperty("renderSource");
		expect(payload.assetDescription).toMatchObject({
			filename: "asset-description.json",
			outputs: [
				{ outputId: "output", outputPath: "vod-analysis/task/analysis/" },
			],
		});
		expect(payload.video.outputs[0]?.outputPath).toBe(
			"vod-analysis/task/video/",
		);
	});

	it("reserves space for the metadata key within the storage limit", () => {
		const withPath = (path: string) => ({
			...plan,
			muxings: plan.muxings.map((mux) =>
				"destination" in mux && mux.destination
					? { ...mux, destination: { ...mux.destination, path } }
					: mux,
			),
		});
		const exampleSuffix =
			"/vod-analysis/analyses/00000000-0000-4000-8000-000000000000/analysis/asset-description.json";
		const base = "a".repeat(1024 - exampleSuffix.length);
		expect(resolveStandaloneVodAnalysisTarget(withPath(base))).not.toBeNull();
		expect(resolveStandaloneVodAnalysisTarget(withPath(`${base}b`))).toBeNull();
		expect(
			resolveStandaloneVodAnalysisTarget(withPath("あ".repeat(350))),
		).toBeNull();
	});
});
