import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { encodingPlanSchema } from "../plan/schema";
import { loadPlan } from "../plan/test-support";
import { buildPlan } from "./build-plan";
import { planToWizardState, tryImportPresetIntoWizard } from "./plan-to-wizard";

it("round-trips DRM metadata and a permission independent of the clear package", () => {
	const baseline = loadPlan("cenc-cbc-drm-on-aws");
	const original = baseline.drm[0];
	if (!original) throw new Error("Missing DRM fixture");
	const plan = encodingPlanSchema.parse({
		...baseline,
		drm: [
			{
				...original,
				name: "Protected media",
				description: "Licensed playback",
				destination: { ...original.destination, acl: "PRIVATE" },
			},
			...baseline.drm.slice(1),
		],
	});
	expect(tryImportPresetIntoWizard(plan).ok).toBe(true);
	const state = planToWizardState(plan);
	const rebuilt = encodingPlanSchema.parse(buildPlan(state));
	expect(rebuilt.drm).toEqual(plan.drm);
	const compiled = compilePlan(rebuilt).find(
		(operation) => operation.step === `drm:${original.key}`,
	);
	expect(compiled?.payload).toMatchObject({
		name: "Protected media",
		description: "Licensed playback",
		acl: "PRIVATE",
	});
});

it("preserves an explicit storage default when the VOD output requests public read", () => {
	const baseline = loadPlan("cenc-cbc-drm-on-aws");
	const original = baseline.drm[0];
	if (!original) throw new Error("Missing DRM fixture");
	const { acl: _, ...destination } = original.destination;
	const plan = encodingPlanSchema.parse({
		...baseline,
		drm: [{ ...original, destination }, ...baseline.drm.slice(1)],
	});
	const state = planToWizardState(plan);
	expect(state.output.publicRead).toBe(true);
	expect(state.drm?.[0]?.acl).toBeNull();
	expect(
		encodingPlanSchema.parse(buildPlan(state)).drm[0]?.destination,
	).toEqual(destination);
});
