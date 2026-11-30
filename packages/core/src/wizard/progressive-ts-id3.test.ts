import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { encodingPlanSchema } from "../plan/schema";
import { planToEncodingTemplateYaml } from "../plan/template";
import { buildPlan, DEFAULT_WIZARD_STATE } from "./build-plan";
import { planToWizardState, tryImportPresetIntoWizard } from "./plan-to-wizard";

it("preserves Progressive TS text, frame and imported raw ID3 tags through editing", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const credentialId = "11111111-1111-4111-8111-111111111111";
	state.name = "Timed metadata";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, {
		credentialId,
		bucket: "deliveries",
		basePath: "broadcast/",
	});
	const tags = [
		{
			key: "title",
			format: "PLAIN_TEXT" as const,
			positionMode: "TIME" as const,
			time: 1.25,
			frameId: "TIT2",
			text: "Programme",
		},
		{
			key: "frame",
			format: "FRAME_ID" as const,
			positionMode: "FRAME" as const,
			frame: 0,
			frameId: "TXXX",
			bytes: "Zml4dHVyZQ==",
		},
		{
			key: "raw",
			format: "RAW" as const,
			positionMode: "TIME" as const,
			time: 10,
			bytes: "SUQzAwAAAAAAAA==",
		},
	];
	state.videos = [
		{
			codec: "H264",
			height: 720,
			bitrate: 2_000_000,
			muxing: Object.assign(
				{ kind: "PROGRESSIVE_TS" as const, filename: "programme.ts" },
				{
					id3Tags: tags.map((tag) =>
						tag.format === "RAW"
							? { ...tag, rawBytesAuthored: true as const }
							: tag,
					),
				},
			),
		},
	];
	state.manifests = { hls: false, dash: false };
	state.audios = [];
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(plan.muxings[0]).toMatchObject({
		kind: "PROGRESSIVE_TS",
		id3Tags: tags,
	});
	const preset = tryImportPresetIntoWizard(plan);
	expect(preset.ok).toBe(true);
	if (!preset.ok) throw new Error("Expected editable Progressive TS");
	expect(preset.state.videos[0]?.muxing).toMatchObject({ id3Tags: tags });
	const editor = planToWizardState(plan);
	const rebuilt = encodingPlanSchema.parse(buildPlan(editor));
	expect(rebuilt).toEqual(plan);
	expect(
		compilePlan(rebuilt)
			.filter((op) => op.kind === "CREATE_PROGRESSIVE_TS_ID3")
			.map((op) => op.payload),
	).toEqual(tags.map(({ key: _key, ...tag }) => tag));
	const yaml = planToEncodingTemplateYaml(rebuilt);
	expect(yaml).toContain("text: Programme");
	expect(yaml).toContain("frame: 0");
	expect(yaml).toContain("bytes: SUQzAwAAAAAAAA==");
	const muxing = state.videos[0]?.muxing;
	if (!muxing) throw new Error("Missing Progressive TS muxing");
	for (const bytes of ["", "invalid base64!"]) {
		muxing.id3Tags = muxing.id3Tags?.map((tag) =>
			tag.format === "RAW" ? { ...tag, bytes } : tag,
		);
		const invalid = encodingPlanSchema.safeParse(buildPlan(state));
		expect(invalid.success).toBe(false);
		if (!invalid.success)
			expect(invalid.error.issues.map(({ path }) => path)).toContainEqual([
				"muxings",
				0,
				"id3Tags",
				2,
				"bytes",
			]);
	}
});
