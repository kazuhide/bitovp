import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { encodingPlanSchema } from "../plan/schema";
import { loadPlan } from "../plan/test-support";
import { validatePlan } from "../plan/validate";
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

it("keeps a copied private DRM ACL when the shared VOD output becomes public", () => {
	const baseline = loadPlan("cenc-cbc-drm-on-aws");
	const plan = encodingPlanSchema.parse({
		...baseline,
		manifests: baseline.manifests.map((row) => ({
			...row,
			destination: { ...row.destination, acl: "PRIVATE" },
		})),
		muxings: baseline.muxings.map((row) =>
			row.destination
				? { ...row, destination: { ...row.destination, acl: "PRIVATE" } }
				: row,
		),
		drm: baseline.drm.map((row) => ({
			...row,
			destination: { ...row.destination, acl: "PRIVATE" },
		})),
	});
	const copied = planToWizardState(plan);
	expect(copied.output.explicitPrivateAcl).toBe(true);
	const changed = encodingPlanSchema.parse(
		buildPlan({
			...copied,
			output: { ...copied.output, publicRead: true, explicitPrivateAcl: false },
		}),
	);
	expect(changed.manifests[0]?.destination.acl).toBe("PUBLIC_READ");
	expect(changed.drm.map((row) => row.destination.acl)).toEqual(
		plan.drm.map(() => "PRIVATE"),
	);
});

it("omits copied VOD DRM grants after switching to storage without object ACLs", () => {
	const baseline = loadPlan("cenc-cbc-drm-on-aws");
	const copied = planToWizardState(baseline);
	const changed = encodingPlanSchema.parse(
		buildPlan({
			...copied,
			output: { ...copied.output, kind: "SFTP" },
		}),
	);
	expect(changed.drm.map((row) => row.destination.acl)).toEqual(
		baseline.drm.map(() => undefined),
	);
	const raw = {
		...changed,
		drm: changed.drm.map((row) => ({
			...row,
			destination: { ...row.destination, acl: "PRIVATE" as const },
		})),
	};
	expect(validatePlan(raw)).toContainEqual(
		expect.objectContaining({
			code: "DRM_OUTPUT_ACL",
			path: "drm[0].destination.acl",
		}),
	);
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

it("keeps the VOD DRM ACL off an incompatible mirror", () => {
	const baseline = loadPlan("cenc-cbc-drm-on-aws");
	const plan = encodingPlanSchema.parse({
		...baseline,
		outputs: [
			...baseline.outputs,
			{
				key: "ftp-mirror",
				name: "SFTP mirror",
				kind: "SFTP",
				credentialId: "00000000-0000-4000-8000-000000000001",
			},
		],
		deliveryMirrors: [{ outputKey: "ftp-mirror" }],
	});
	const drm = compilePlan(plan).find((op) => op.kind === "CREATE_DRM_CENC");
	expect(drm?.refs.mirrorOutputIds).toEqual(["output:ftp-mirror"]);
	expect(drm?.payload).toMatchObject({
		acl: "PUBLIC_READ",
		mirrorOutputAcls: [null],
	});
});
