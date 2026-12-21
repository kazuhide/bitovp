import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { type EncodingPlan, encodingPlanSchema } from "../plan/schema";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { tryImportPresetIntoWizard } from "./plan-to-wizard";

function makeState(kind: WizardState["output"]["kind"] = "S3") {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Storage test";
	const credentialId = "11111111-1111-4111-8111-111111111111";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId,
		bucket: "source",
		path: "movie.mp4",
	});
	Object.assign(state.output, {
		kind,
		credentialId,
		bucket: "delivery",
		basePath: "package/",
		publicRead: false,
	});
	state.manifests.dash = true;
	return state;
}

function build(state: WizardState) {
	return encodingPlanSchema.parse(buildPlan(state));
}

function destinations(plan: EncodingPlan) {
	return [...plan.muxings, ...plan.manifests].flatMap(
		(row) => row.destination ?? [],
	);
}

it.each([
	"S3",
	"S3_ROLE_BASED",
	"GENERIC_S3",
	"GCS",
	"GCS_SERVICE_ACCOUNT",
] as const)("requests PRIVATE for both muxings and both manifests on %s when not public", (kind) => {
	const state = makeState(kind);
	const plan = build(state);
	expect(destinations(plan).map((d) => d.acl)).toEqual(
		Array(4).fill("PRIVATE"),
	);
	const writes = compilePlan(plan).filter(
		(op) => op.refs.outputId === "output:origin",
	);
	expect(writes.map((op) => op.payload.acl)).toEqual(Array(4).fill("PRIVATE"));
	state.output.publicRead = true;
	expect(destinations(build(state)).map((d) => d.acl)).toEqual(
		Array(4).fill("PUBLIC_READ"),
	);
});

it.each([
	"AZURE",
	"SFTP",
	"AKAMAI_NETSTORAGE",
] as const)("never invents a destination ACL on %s", (kind) => {
	const state = makeState(kind);
	state.output.explicitPrivateAcl = true;
	state.manifests.hlsOptions = { acl: "PRIVATE" };
	const outputs = destinations(build(state));
	expect(outputs).toHaveLength(4);
	for (const output of outputs) expect(output).not.toHaveProperty("acl");
});

it("keeps a legacy omission on import, and applies PRIVATE on explicit selection", () => {
	const plan = build(makeState());
	for (const output of destinations(plan)) delete output.acl;
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error("Could not import legacy output");
	expect(imported.state.output.explicitPrivateAcl).toBe(false);
	expect(build(imported.state)).toEqual(plan);
	imported.state.output.explicitPrivateAcl = true;
	expect(build(imported.state)).toEqual(build(makeState()));
});

it("keeps local destination controls distinct from the shared default", () => {
	const state = makeState();
	state.manifests.hlsOptions = { acl: null };
	state.manifests.dashOptions = { acl: "PUBLIC_READ" };
	const plan = build(state);
	expect(destinations(plan).map((d) => d.acl)).toEqual([
		"PRIVATE",
		"PRIVATE",
		undefined,
		"PUBLIC_READ",
	]);
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error("Could not import mixed grants");
	expect(build(imported.state)).toEqual(plan);
});

it("does not send a private S3 grant to a mirror without object ACL support", () => {
	const state = makeState();
	state.additionalOutputs = [
		{
			kind: "SFTP",
			credentialId: state.output.credentialId,
			bucket: "",
			name: "Files",
		},
	];
	const writes = compilePlan(build(state)).filter(
		(op) => op.refs.outputId === "output:origin",
	);
	expect(writes).toHaveLength(4);
	for (const op of writes) {
		expect(op.payload.acl).toBe("PRIVATE");
		expect(op.payload.mirrorOutputAcls).toEqual([null]);
	}
});
