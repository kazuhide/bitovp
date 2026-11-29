import { describe, expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { validateEncodingSupplements } from "./encoding-supplements";
import { encodingPlanSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const base = () => loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws");
const destination = { outputKey: "origin", path: "extras/" };
const source = { inputKey: "main", inputPath: "extras/subtitles.scc" };

describe("VOD encoding supplements", () => {
	it("binds independent uploads and stream work to the correct compiled parents", () => {
		const plan = encodingPlanSchema.parse({
			...base(),
			supplements: [
				{
					kind: "SCC_CONVERSION",
					key: "sub",
					...source,
					destination,
					filename: "subs.vtt",
				},
				{
					kind: "BIF",
					key: "thumbs",
					renditionKey: "v540",
					destination,
					filename: "thumbs.bif",
					distance: 10,
					width: 320,
				},
				{ kind: "PSNR", key: "qc", renditionKey: "v540" },
			],
		});
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		expect(() => planToEncodingTemplateYaml(plan)).toThrow(/Plan JSON/);
		const steps = compilePlan(plan);
		expect(steps.find((step) => step.step === "supplement:sub")).toMatchObject({
			kind: "CREATE_ENCODING_SUPPLEMENT",
			refs: {
				encodingId: "encoding",
				inputId: "input:main",
				outputId: "output:origin",
			},
			payload: {
				supplement: {
					kind: "SCC_CONVERSION",
					filename: "subs.vtt",
					inputPath: source.inputPath,
				},
			},
		});
		for (const key of ["thumbs", "qc"]) {
			const index = steps.findIndex(
				(step) => step.step === `supplement:${key}`,
			);
			expect(index).toBeGreaterThan(
				steps.findIndex((step) => step.step === "stream:v540"),
			);
			expect(index).toBeLessThan(
				steps.findIndex((step) => step.kind === "START_ENCODING"),
			);
			expect(steps[index]?.refs).toMatchObject({
				encodingId: "encoding",
				streamId: "stream:v540",
			});
		}
	});

	it("reports dangling references, duplicate singleton measurement, and files already written", () => {
		const plan = base();
		const file = plan.muxings.find((muxing) => muxing.kind === "MP4");
		if (file?.kind !== "MP4" || !file.destination)
			throw new Error("Expected an MP4 fixture");
		const modified = encodingPlanSchema.parse({
			...plan,
			supplements: [
				{
					kind: "SCC_CONVERSION",
					key: "sub",
					...source,
					destination: file.destination,
					filename: file.filename,
				},
				{ kind: "PSNR", key: "qc", renditionKey: "v540" },
				{ kind: "PSNR", key: "qc2", renditionKey: "v540" },
				{
					kind: "CEA_SCC",
					key: "bad",
					...source,
					inputKey: "missing",
					renditionKey: "a64",
				},
			],
		});
		expect(validatePlan(modified).map((issue) => issue.code)).toEqual(
			expect.arrayContaining([
				"PLAN_SUPPLEMENT_OUTPUT_COLLISION",
				"PLAN_SUPPLEMENT_DUPLICATE",
				"PLAN_SUPPLEMENT_INPUT",
				"PLAN_SUPPLEMENT_VIDEO",
			]),
		);
	});

	it("binds DVB burn-in to subtitle-relative ingest and keeps supplement destinations distinct", () => {
		const plan = encodingPlanSchema.parse({
			...base(),
			deliveryMirrors: [{ outputKey: "origin" }],
			supplements: [
				{
					kind: "BURN_IN_DVBSUB",
					key: "subtitle",
					renditionKey: "v540",
					ingestKey: "video",
				},
				{
					kind: "SCC_CONVERSION",
					key: "convert",
					...source,
					destination,
					filename: "captions.vtt",
				},
			],
		});
		expect(validatePlan(plan).map((issue) => issue.code)).toEqual(
			expect.arrayContaining([
				"PLAN_SUPPLEMENT_INGEST",
				"PLAN_SUPPLEMENT_DESTINATION_MIRROR",
			]),
		);
	});

	it("detects supplement collisions across separately configured Azure aliases", () => {
		const plan = base();
		const aliases = ["azure", "azureAlias"];
		const parsed = encodingPlanSchema.parse({
			...plan,
			outputs: [
				...plan.outputs,
				...aliases.map((key, index) => ({
					key,
					kind: "AZURE",
					credentialId: `00000000-0000-4000-8000-00000000000${index + 1}`,
					container: "delivery",
				})),
			],
			supplements: aliases.map((key) => ({
				kind: "BIF",
				key,
				renditionKey: "v540",
				destination: { outputKey: key, path: "extras/" },
				filename: "thumbs.bif",
				distance: 10,
				width: 320,
			})),
		});
		expect(validateEncodingSupplements(parsed)).toEqual([]);
		expect(
			validateEncodingSupplements(
				parsed,
				new Map(aliases.map((key) => [key, "same-azure-container"])),
			).map(({ code }) => code),
		).toEqual(["PLAN_SUPPLEMENT_OUTPUT_COLLISION"]);
	});

	it("requires a BIF size and strict object paths", () => {
		for (const supplement of [
			{
				kind: "BIF",
				key: "no-size",
				renditionKey: "v540",
				destination,
				filename: "thumbs.bif",
				distance: 10,
			},
			{
				kind: "SIDECAR",
				key: "outside",
				inputKey: "main",
				inputPath: "https://example.test/input.vtt",
				destination,
			},
		]) {
			expect(
				encodingPlanSchema.safeParse({ ...base(), supplements: [supplement] })
					.success,
			).toBe(false);
		}
	});

	it("detects shared numbered fragment names for segmented WebVTT sidecars", () => {
		const segmented = {
			kind: "WEBVTT_SIDECAR" as const,
			key: "webvtt",
			inputKey: "main",
			inputPath: "captions/subtitles.vtt",
			destination,
			segmentation: { segmentLength: 4 },
		};
		const converted = {
			kind: "SCC_CONVERSION" as const,
			key: "convert",
			...source,
			destination,
			filename: "fileSequence10.webvtt",
		};
		for (const supplements of [
			[
				segmented,
				{ ...segmented, key: "other-vtt", inputPath: "captions/other.vtt" },
			],
			[segmented, converted],
			[converted, segmented],
		]) {
			const plan = encodingPlanSchema.parse({ ...base(), supplements });
			expect(validateEncodingSupplements(plan).map(({ code }) => code)).toEqual(
				["PLAN_SUPPLEMENT_OUTPUT_COLLISION"],
			);
		}
	});

	it("detects a segmented sidecar and a subtitle muxing using the same numbered output", () => {
		const plan = base();
		const text = plan.renditions.find(
			(rendition) => rendition.codec === "WEBVTT",
		);
		if (!text) throw new Error("Expected a WebVTT fixture");
		const parsed = encodingPlanSchema.parse({
			...plan,
			muxings: [
				...plan.muxings,
				{
					kind: "CHUNKED_TEXT",
					key: "caption-segments",
					streamKey: text.key,
					segmentNaming: "fileSequence%number%.webvtt",
					destination,
				},
			],
			supplements: [
				{
					kind: "WEBVTT_SIDECAR",
					key: "segmented",
					inputKey: source.inputKey,
					inputPath: "subs/captions.vtt",
					destination,
					segmentation: { segmentLength: 4 },
				},
			],
		});
		expect(validateEncodingSupplements(parsed).map(({ code }) => code)).toEqual(
			["PLAN_SUPPLEMENT_OUTPUT_COLLISION"],
		);
	});

	it("rejects an SCC output that would overwrite a sprite index", () => {
		const plan = encodingPlanSchema.parse({
			...base(),
			sprites: [
				{
					key: "scrub",
					streamKey: "v540",
					height: 180,
					distance: 10,
					filename: "sprite.jpg",
					vttName: "sprite.vtt",
					destination,
				},
			],
			supplements: [
				{
					kind: "SCC_CONVERSION",
					key: "converted",
					...source,
					filename: "sprite.vtt",
					destination,
				},
			],
		});
		expect(validateEncodingSupplements(plan).map(({ code }) => code)).toEqual([
			"PLAN_SUPPLEMENT_OUTPUT_COLLISION",
		]);
	});

	it.each([
		["caption-1.vtt", "extras/", "caption-%number%.vtt", true],
		["en_webvtt_seg_1.vtt", "extras/", undefined, true],
		["caption-take1.vtt", "extras/", "caption-%number%.vtt", false],
		["caption-01.vtt", "extras/", "caption-%number%.vtt", false],
		["caption-1.vtt", "another/", "caption-%number%.vtt", false],
		["caption-1212.vtt", "extras/", "caption-%number%%number%.vtt", true],
		["caption-1213.vtt", "extras/", "caption-%number%%number%.vtt", false],
	] as const)("checks the exact numbered subtitle filename %s at %s", (filename, path, segmentNaming, overlaps) => {
		const plan = base();
		const text = plan.renditions.find(
			(rendition) => rendition.codec === "WEBVTT",
		);
		if (!text) throw new Error("Expected a WebVTT fixture");
		const parsed = encodingPlanSchema.parse({
			...plan,
			muxings: [
				...plan.muxings,
				{
					kind: "CHUNKED_TEXT",
					key: "caption-segments",
					streamKey: text.key,
					segmentNaming,
					destination,
				},
			],
			supplements: [
				{
					kind: "SCC_CONVERSION",
					key: "converted",
					...source,
					filename,
					destination: { ...destination, path },
				},
			],
		});
		expect(validateEncodingSupplements(parsed).map(({ code }) => code)).toEqual(
			overlaps ? ["PLAN_SUPPLEMENT_OUTPUT_COLLISION"] : [],
		);
	});

	it.each([
		true,
		false,
	])("reserves WebM segment names only when emitted (progressive %s)", (progressive) => {
		const plan = base();
		const parsed = encodingPlanSchema.parse({
			...plan,
			renditions: [
				...plan.renditions,
				{
					key: "webm-video",
					codec: "VP9",
					ingestKey: "video",
					height: 540,
					bitrate: 1_500_000,
				},
			],
			muxings: [
				...plan.muxings,
				{
					kind: "WEBM",
					key: "webm-output",
					streamKey: "webm-video",
					progressive,
					filename: "preview.webm",
					segmentNaming: "caption-%number%.vtt",
					destination,
				},
			],
			supplements: [
				{
					kind: "SCC_CONVERSION",
					key: "converted",
					...source,
					filename: "caption-1.vtt",
					destination,
				},
			],
		});
		const operation = compilePlan(parsed).find(
			({ step }) => step === "muxing:webm-output",
		);
		expect(operation).toMatchObject({
			kind: progressive
				? "CREATE_MUXING_PROGRESSIVE_WEBM"
				: "CREATE_MUXING_WEBM",
			payload: progressive
				? { filename: "preview.webm" }
				: { segmentNaming: "caption-%number%.vtt" },
		});
		expect(validateEncodingSupplements(parsed).map(({ code }) => code)).toEqual(
			progressive ? [] : ["PLAN_SUPPLEMENT_OUTPUT_COLLISION"],
		);
	});
});
