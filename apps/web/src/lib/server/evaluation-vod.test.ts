import {
	compilePlan,
	DEFAULT_VMAF_MODEL,
	encodingPlanSchema,
} from "@bitovp/core";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	tryImportPresetIntoWizard,
} from "@bitovp/core/wizard";
import { expect, it } from "vitest";
import { labMeasurementTargets } from "./vmaf-lab-targets";

function state() {
	const s = structuredClone(DEFAULT_WIZARD_STATE);
	s.name = "Evaluation";
	const credentialId = "11111111-1111-4111-8111-111111111111";
	Object.assign(s.inputFiles[0] ?? {}, {
		credentialId,
		bucket: "input",
		path: "sample.mp4",
	});
	Object.assign(s.output, {
		credentialId,
		kind: "S3",
		bucket: "evaluation",
		basePath: "test/",
		publicRead: false,
	});
	s.manifests.dash = true;
	return s;
}

it("sends one undetermined language to both protocols unless the audio track has a language", () => {
	const plan = encodingPlanSchema.parse(buildPlan(state()));
	const track = plan.renditions.find((row) => row.codec === "AAC");
	if (!track) throw new Error("AAC missing");
	for (const lang of ["und", "ja"]) {
		if (lang === "ja") track.metadata = { language: lang };
		const steps = compilePlan(plan);
		expect(
			steps.find((s) => s.kind === "CREATE_HLS_AUDIO_MEDIA")?.payload.language,
		).toBe(lang);
		expect(
			steps.find((s) => s.kind === "CREATE_DASH_ADAPTATION_SET_AUDIO")?.payload
				.lang,
		).toBe(lang);
	}
});

it("preserves explicit per-manifest language overrides from saved plans", () => {
	const s = state();
	s.manifests.hlsOptions = { audioLanguage: "en" };
	s.manifests.dashOptions = { audioLanguage: "ja" };
	const plan = encodingPlanSchema.parse(buildPlan(s));
	const restored = tryImportPresetIntoWizard(plan);
	if (!restored.ok) throw new Error("Unable to import evaluation plan");
	expect(encodingPlanSchema.parse(buildPlan(restored.state))).toEqual(plan);
});

it("requires QC copies before evaluating VMAF and CAMBI with the SDR fMP4 sample", () => {
	const s = state();
	const targets = (source: "OUTPUT_MP4" | "QC_MIRROR") =>
		labMeasurementTargets(encodingPlanSchema.parse(buildPlan(s)), {
			source,
			banding: true,
			bandingOnly: false,
		});
	for (const source of ["OUTPUT_MP4", "QC_MIRROR"] as const)
		expect(targets(source)).toMatchObject({ status: 409 });
	s.qc = {
		vmaf: true,
		banding: true,
		psnr: false,
		model: DEFAULT_VMAF_MODEL,
		execution: { backend: "LOCAL", localMode: "CPU" },
	};
	expect(targets("QC_MIRROR")).toHaveProperty("accounts");
});
