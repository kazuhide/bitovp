import { describe, expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { validateEncodingSupplements } from "../plan/encoding-supplements";
import { encodingPlanSchema } from "../plan/schema";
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
