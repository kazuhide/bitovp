import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compilePlan, encodingPlanSchema } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { buildPlan } from "./build-plan";
import { buildSubmissionPlan, parseImportedPlan } from "./plan-import";
import { planToWizardState, tryImportPresetIntoWizard } from "./plan-to-wizard";

function rawPlan(parameters: Record<string, unknown>) {
	const plan = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
			),
			"utf8",
		),
	);
	return {
		...plan,
		bitmovin: {
			...plan.bitmovin,
			accountId: "00000000-0000-4000-8000-00000000aaaa",
		},
		filters: [{ key: "scale", kind: "SCALE", ...parameters }],
	};
}

describe("Scale filter plan import", () => {
	it.each([
		["SCALE", { width: 1280 }],
		["DEINTERLACE", { parity: "TOP_FIELD_FIRST" }],
	] as const)("preserves %s resource details when reopening and recompiling the wizard", (kind, fields) => {
		const resource = {
			name: "Programme filter",
			description: "Delivery version\nApproved for broadcast",
		};
		const raw = rawPlan({ kind, ...fields, ...resource });
		const video = raw.renditions.find(
			(rendition: { codec: string }) => rendition.codec === "H264",
		);
		if (!video) throw new Error("Missing fixture video");
		video.filters = [{ filterKey: "scale", position: 0 }];
		const plan = encodingPlanSchema.parse(raw);
		const imported = tryImportPresetIntoWizard(plan);
		if (!imported.ok) throw new Error("Expected editable filter plan");
		expect(imported.state.filters?.[0]).toMatchObject(resource);
		const rebuilt = encodingPlanSchema.parse(
			buildPlan(planToWizardState(plan)),
		);
		expect(rebuilt.filters).toEqual(plan.filters);
		const step = compilePlan(rebuilt).find(
			(operation) => operation.kind === `CREATE_FILTER_${kind}`,
		);
		expect(step?.payload).toMatchObject(resource);
	});
	it("preserves the imported Scale fields and explicit algorithm on submission", () => {
		const raw = rawPlan({
			width: 1280,
			scalingAlgorithm: "BICUBIC",
			sampleAspectRatioNumerator: 1,
			sampleAspectRatioDenominator: 1,
		});
		const result = parseImportedPlan(JSON.stringify(raw));
		if (!result.ok) throw new Error(result.errorKey);
		expect(result.imported.evaluation.ok).toBe(true);
		expect(buildSubmissionPlan(result.imported, "")).toEqual(raw);
	});
	it.each([
		{ scalingAlgorithm: "UNKNOWN" },
		{ sampleAspectRatioNumerator: 1 },
		{ sampleAspectRatioDenominator: 1 },
	])("blocks imported invalid Scale parameters %j", (parameters) => {
		const raw = rawPlan(parameters);
		const result = parseImportedPlan(JSON.stringify(raw));
		if (!result.ok) throw new Error(result.errorKey);
		expect(result.imported.evaluation.ok).toBe(false);
		expect(result.imported.raw.filters).toEqual(raw.filters);
	});
});
