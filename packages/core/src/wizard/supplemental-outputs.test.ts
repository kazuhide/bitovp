import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compilePlan } from "../plan/compiler";
import { validateEncodingSupplements } from "../plan/encoding-supplements";
import { encodingPlanSchema, trackMetadataSchema } from "../plan/schema";
import { planToEncodingTemplateYaml } from "../plan/template";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	remapInputKeyRefs,
} from "./build-plan";
import { planToWizardState, tryImportPresetIntoWizard } from "./plan-to-wizard";

const credentialId = "11111111-1111-4111-8111-111111111111";

function wizard() {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Additional outputs";
	const main = {
		key: "main",
		inputKey: "main",
		kind: "S3" as const,
		credentialId,
		bucket: "media",
		path: "picture.mov",
	};
	state.inputFiles = [
		main,
		{ ...main, key: "titles", path: "captions/title.scc" },
		{ ...main, key: "titlesSrt", path: "captions/title.srt" },
		{ ...main, key: "english", path: "captions/en.vtt" },
	];
	state.output = {
		...state.output,
		credentialId,
		bucket: "output",
		basePath: "job/",
		publicRead: true,
	};
	state.videos = [{ codec: "H264", height: 720, bitrate: 2_000_000 }];
	return state;
}

describe("additional output wizard", () => {
	it("allows BCP 47 private use for media only", () => {
		expect(
			trackMetadataSchema.parse({ language: "x-notes", labelLanguage: "en" }),
		).toEqual({ language: "x-notes", labelLanguage: "en" });
		expect(
			trackMetadataSchema.safeParse({ labelLanguage: "x-notes" }).success,
		).toBe(false);
	});
	it.each([
		{ mediaLanguage: "en-GB", label: "English captions" },
		{ mediaLanguage: "x-notes", label: "English captions" },
		{ mediaLanguage: "en-GB", label: "L".repeat(201), long: true },
	])("keeps copied media identity when only label language changes ($mediaLanguage, long=$long)", ({
		mediaLanguage,
		label,
	}) => {
		const state = wizard();
		state.sources = {
			fileStreams: [{ key: "captions", inputFile: "english" }],
		};
		state.subtitles = [
			{
				source: "captions",
				label,
				language: mediaLanguage,
			},
		];
		const legacy = encodingPlanSchema.parse(buildPlan(state));
		const copied = planToWizardState(legacy);
		const subtitle = copied.subtitles?.[0];
		if (!subtitle) throw new Error("Expected the copied subtitle track");
		subtitle.trackMetadata = { labelLanguage: "en" };
		const plan = encodingPlanSchema.parse(buildPlan(copied));
		const compiled = compilePlan(plan);
		const stream = compiled.find(
			({ kind, refs }) =>
				kind === "CREATE_STREAM" && refs.inputStreamId === "file:captions",
		);
		const metadata = { label, language: mediaLanguage, labelLanguage: "en" };
		expect(stream?.payload.metadata).toEqual(metadata);
		const track = stream?.step.slice("stream:".length);
		if (!track) throw new Error("Expected the subtitle stream");
		expect(parse(planToEncodingTemplateYaml(plan))).toMatchObject({
			encodings: {
				main: { streams: { [track]: { properties: { metadata } } } },
			},
		});
	});

	it.each([
		["TEXT", { filename: "webvtt.vtt", startOffset: 0 }],
		[
			"CHUNKED_TEXT",
			{
				segmentLength: 4,
				segmentNamingTemplate: "vtt_{segment_rand_chars:8}.vtt",
				startOffset: 10.5,
			},
		],
	] as const)("copies the %s subtitle options and serializes the same timestamps and naming to templates", (kind, fields) => {
		const state = wizard();
		state.sources = {
			fileStreams: [{ key: "captions", inputFile: "english" }],
		};
		state.subtitles = [{ source: "captions", muxing: { kind, ...fields } }];
		const plan = encodingPlanSchema.parse(buildPlan(state));
		const text = plan.muxings.find((mux) => mux.kind === kind);
		if (!text) throw new Error("Missing subtitle output");
		expect(tryImportPresetIntoWizard(plan).ok).toBe(true);
		expect(planToWizardState(plan).subtitles?.[0]?.muxing).toMatchObject({
			...fields,
		});
		const payload = compilePlan(plan).find(
			({ step }) => step === `muxing:${text.key}`,
		)?.payload;
		expect(payload).toMatchObject(fields);
		expect(payload).not.toHaveProperty("segmentNaming");
		expect(parse(planToEncodingTemplateYaml(plan))).toMatchObject({
			encodings: {
				main: {
					muxings: {
						[kind === "TEXT" ? "text" : "chunkedText"]: {
							[text.key]: { properties: fields },
						},
					},
				},
			},
		});
	});

	it("round-trips BIF, SCC conversion and both WebVTT paths with exact copy semantics", () => {
		const state = wizard();
		const source = encodingPlanSchema.parse({
			...buildPlan(state),
			supplements: [
				{
					kind: "BIF",
					key: "bif",
					renditionKey: "v720",
					filename: "thumbs.bif",
					distance: 5,
					width: 160,
					destination: { outputKey: "origin", path: "extras/", acl: "PRIVATE" },
				},
				{
					kind: "SCC_CONVERSION",
					key: "scc",
					inputKey: "main",
					inputPath: "captions/title.scc",
					filename: "captions.vtt",
					destination: { outputKey: "origin", path: "job/" },
				},
				{
					kind: "SIDECAR",
					key: "sidecar",
					inputKey: "main",
					inputPath: "captions/en.vtt",
					destination: { outputKey: "origin", path: "", acl: "PUBLIC_READ" },
				},
				{
					kind: "WEBVTT_SIDECAR",
					key: "webvtt",
					inputKey: "main",
					inputPath: "captions/en.vtt",
					destination: { outputKey: "origin", path: "forced/" },
				},
			],
		});
		const imported = tryImportPresetIntoWizard(source);
		expect(imported.ok).toBe(true);
		if (!imported.ok) throw new Error(imported.reasonKey);
		const rebuilt = encodingPlanSchema.parse(buildPlan(imported.state));
		expect(rebuilt).toEqual(source);
		expect(validateEncodingSupplements(rebuilt)).toEqual([]);
		expect(
			compilePlan(rebuilt)
				.filter(({ kind }) => kind === "CREATE_ENCODING_SUPPLEMENT")
				.map(({ step, refs }) => [step, refs]),
		).toEqual([
			[
				"supplement:bif",
				{
					encodingId: "encoding",
					streamId: "stream:v720",
					outputId: "output:origin",
				},
			],
			[
				"supplement:scc",
				{
					encodingId: "encoding",
					inputId: "input:main",
					outputId: "output:origin",
				},
			],
			[
				"supplement:sidecar",
				{
					encodingId: "encoding",
					inputId: "input:main",
					outputId: "output:origin",
				},
			],
			[
				"supplement:webvtt",
				{
					encodingId: "encoding",
					inputId: "input:main",
					outputId: "output:origin",
				},
			],
		]);
	});

	it("round-trips embedded SCC and SRT without turning them into separate outputs", () => {
		const state = wizard();
		state.manifests = { hls: false, dash: false };
		state.supplements = [
			{
				kind: "CEA_SCC",
				key: "scc",
				renditionKey: "v720",
				inputFile: "titles",
				smpteTimecodeFlavor: "DROP_FRAME",
			},
			{
				kind: "CEA_SRT",
				key: "srt",
				renditionKey: "v720",
				inputFile: "titlesSrt",
				characterEncoding: "UTF_16",
				ccChannel: "CC3",
			},
		];
		const source = encodingPlanSchema.parse(buildPlan(state));
		const imported = tryImportPresetIntoWizard(source);
		expect(imported.ok).toBe(true);
		if (!imported.ok) throw new Error(imported.reasonKey);
		expect(encodingPlanSchema.parse(buildPlan(imported.state))).toEqual(source);
		expect(validateEncodingSupplements(source)).toEqual([]);
		expect(
			compilePlan(source).filter(
				(op) => op.kind === "CREATE_ENCODING_SUPPLEMENT",
			),
		).toMatchObject([
			{
				step: "supplement:scc",
				payload: {
					supplement: {
						kind: "CEA_SCC",
						inputPath: "captions/title.scc",
						smpteTimecodeFlavor: "DROP_FRAME",
					},
				},
				refs: { inputId: "input:main", streamId: "stream:v720" },
			},
			{
				step: "supplement:srt",
				payload: {
					supplement: {
						kind: "CEA_SRT",
						inputPath: "captions/title.srt",
						characterEncoding: "UTF_16",
						ccChannel: "CC3",
					},
				},
				refs: { inputId: "input:main", streamId: "stream:v720" },
			},
		]);
	});

	it("tracks a renamed source and refuses to use the main video as a fallback", () => {
		const state = wizard();
		state.supplements = [
			{
				kind: "SCC_CONVERSION",
				key: "scc",
				inputFile: "titles",
				filename: "converted.vtt",
			},
		];
		const renamed = {
			...state,
			...remapInputKeyRefs(state, "titles", "subtitle"),
			inputFiles: state.inputFiles.map((file) =>
				file.key === "titles"
					? { ...file, key: "subtitle", path: "new.scc" }
					: file,
			),
		};
		expect(
			encodingPlanSchema.parse(buildPlan(renamed)).supplements?.[0],
		).toMatchObject({
			inputPath: "new.scc",
			destination: { outputKey: "origin", path: "job/", acl: "PUBLIC_READ" },
		});
		expect(
			encodingPlanSchema.safeParse(
				buildPlan({
					...renamed,
					inputFiles: renamed.inputFiles.filter(
						(file) => file.key !== "subtitle",
					),
				}),
			).success,
		).toBe(false);
	});

	it("preserves a reused ASS/SSA input and burn-in settings when copying the job", () => {
		const state = wizard();
		const main = state.inputFiles[0];
		if (!main) throw new Error("Missing controlled main input");
		state.inputFiles.push({ ...main, key: "assa", path: "captions/movie.ass" });
		state.supplements = [
			{
				kind: "BURN_IN_ASSA",
				key: "overlay",
				inputFile: "assa",
				renditionKey: "v720",
				characterEncoding: "UTF_8",
			},
		];
		const plan = encodingPlanSchema.parse(buildPlan(state));
		expect(validateEncodingSupplements(plan)).toEqual([]);
		expect(tryImportPresetIntoWizard(plan).ok).toBe(true);
		expect(buildPlan(planToWizardState(plan)).supplements).toEqual(
			plan.supplements,
		);
		expect(
			compilePlan(plan).find(({ step }) => step === "supplement:overlay"),
		).toMatchObject({
			payload: {
				supplement: {
					kind: "BURN_IN_ASSA",
					characterEncoding: "UTF_8",
					inputPath: "captions/movie.ass",
				},
			},
			refs: { inputId: "input:main", streamId: "stream:v720" },
		});
	});

	it("preserves unsupported native options via verbatim plan import", () => {
		const state = wizard();
		const source = encodingPlanSchema.parse({
			...buildPlan(state),
			supplements: [
				{ kind: "PSNR", key: "provider-metrics", renditionKey: "v720" },
			],
		});
		expect(tryImportPresetIntoWizard(source).ok).toBe(false);
		expect(buildPlan(planToWizardState(source))).not.toHaveProperty(
			"supplements",
		);
	});
});
