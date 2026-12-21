import { expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { manifestCurlSnapshot } from "../plan/manifest-curl";
import { type EncodingPlan, encodingPlanSchema } from "../plan/schema";
import { initStepLog } from "../plan/steplog";
import { loadPlan } from "../plan/test-support";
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
	const outputs = destinations(build(state));
	expect(outputs).toHaveLength(4);
	for (const output of outputs) expect(output).not.toHaveProperty("acl");
});

it("leaves grants already present in older Azure samples untouched on reopen", () => {
	const state = makeState("AZURE");
	const plan = build(state);
	for (const row of destinations(plan)) row.acl = "PUBLIC_READ";
	expect(destinations(plan).map((d) => d.acl)).toEqual(
		Array(4).fill("PUBLIC_READ"),
	);
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error("Could not import old Azure grants");
	expect(build(imported.state)).toEqual(plan);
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
	imported.state.output.kind = "SFTP";
	for (const output of destinations(build(imported.state)))
		expect(output).not.toHaveProperty("acl");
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

it.each([
	"AZURE",
	"SFTP",
	"AKAMAI_NETSTORAGE",
] as const)("drops a copied report ACL when switching to %s", (kind) => {
	const state = makeState();
	const original = loadPlan("kantar-audio-watermark");
	if (!original.kantar) throw new Error("Missing watermark");
	const { reportDestination, ...kantar } = original.kantar;
	state.kantar = {
		...kantar,
		credentialId: state.output.credentialId,
		reportPath: reportDestination.path,
	};
	const saved = build(state);
	expect(saved.kantar?.reportDestination.acl).toBe("PRIVATE");
	const imported = tryImportPresetIntoWizard(saved);
	if (!imported.ok) throw new Error("Could not copy the report");
	expect(imported.state.kantar?.reportPrivate).toBe(true);
	imported.state.output.kind = kind;
	const changed = build(imported.state);
	expect(changed.kantar?.reportDestination).not.toHaveProperty("acl");
	const report = compilePlan(changed).find(
		(op) => op.kind === "CREATE_KANTAR_WATERMARK",
	);
	expect(report?.payload).toBeDefined();
	expect(report?.payload).not.toHaveProperty("reportAcl");
});

it("does not carry legacy Azure media or report grants into a different container", () => {
	const state = makeState("AZURE");
	const original = loadPlan("kantar-audio-watermark").kantar;
	if (!original) throw new Error("Missing watermark");
	const { reportDestination, ...kantar } = original;
	state.kantar = {
		...kantar,
		credentialId: state.output.credentialId,
		reportPath: reportDestination.path,
	};
	const plan = build(state);
	if (!plan.kantar) throw new Error("Missing report");
	plan.kantar.reportDestination.acl = "PUBLIC_READ";
	for (const row of destinations(plan)) row.acl = "PUBLIC_READ";
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error("Cannot restore old Azure job");
	expect(build(imported.state)).toEqual(plan);
	imported.state.output.bucket = "other";
	const next = build(imported.state);
	expect(next.kantar?.reportDestination).not.toHaveProperty("acl");
	for (const row of destinations(next)) expect(row).not.toHaveProperty("acl");
	imported.state.output.bucket = "delivery";
	expect(build(imported.state)).toEqual(plan);
});

it("only retains a legacy report grant on its original non-ACL destination", () => {
	const state = makeState("SFTP");
	const original = loadPlan("kantar-audio-watermark").kantar;
	if (!original) throw new Error("Missing watermark");
	const { reportDestination, ...kantar } = original;
	state.kantar = {
		...kantar,
		credentialId: state.output.credentialId,
		reportPath: reportDestination.path,
	};
	const plan = build(state);
	if (!plan.kantar) throw new Error("Missing report");
	const unmarked = tryImportPresetIntoWizard(plan);
	if (!unmarked.ok || !unmarked.state.kantar)
		throw new Error("Missing imported report");
	unmarked.state.kantar.reportPrivate = true;
	expect(build(unmarked.state).kantar?.reportDestination).not.toHaveProperty(
		"acl",
	);
	plan.kantar.reportDestination.acl = "PRIVATE";
	const imported = tryImportPresetIntoWizard(plan);
	if (!imported.ok) throw new Error("Cannot restore old job");
	expect(build(imported.state)).toEqual(plan);
	imported.state.output.credentialId = "22222222-2222-4222-8222-222222222222";
	expect(build(imported.state).kantar?.reportDestination).not.toHaveProperty(
		"acl",
	);
});

it.each([
	"CREATE_MANIFEST_HLS",
	"CREATE_MANIFEST_DASH",
])("reproduces mirror grants from %s snapshots", (kind) => {
	const state = makeState();
	state.additionalOutputs = [
		{
			kind: "AZURE",
			credentialId: state.output.credentialId,
			name: "Azure",
			bucket: "container",
		},
	];
	const step = initStepLog(compilePlan(build(state))).find(
		(op) => op.kind === kind,
	);
	if (!step) throw new Error("Missing manifest");
	const request = {
		...step.payload,
		refs: { outputId: "primary", mirrorOutputIds: ["secondary"] },
	};
	const snapshot = manifestCurlSnapshot({ ...step, request });
	if (!snapshot) throw new Error("No cURL snapshot");
	expect(snapshot.request.outputs).toEqual([
		{
			outputId: "primary",
			outputPath: "package/",
			acl: [{ permission: "PRIVATE" }],
		},
		{ outputId: "secondary", outputPath: "package/" },
	]);
	expect(
		manifestCurlSnapshot({
			...step,
			request: { ...request, mirrorOutputAcls: [] },
		}),
	).toBe(false);
	const previous = manifestCurlSnapshot({
		...step,
		request: { ...request, mirrorOutputAcls: undefined },
	});
	if (!previous) throw new Error("Missing legacy cURL");
	expect(previous.request.outputs).toMatchObject([
		{},
		{ acl: [{ permission: "PRIVATE" }] },
	]);
});

it("reconstructs manual Smooth outputs without leaking internal mirror fields", () => {
	const plan = build(makeState());
	const op = initStepLog(compilePlan(plan)).find(
		(row) => row.kind === "CREATE_MANIFEST_HLS",
	);
	if (!op) throw new Error("Missing manifest");
	const rebuilt = manifestCurlSnapshot({
		...op,
		kind: "CREATE_MANIFEST_SMOOTH",
		payload: { generationMode: "MANUAL" },
		refs: { outputId: "output:origin", mirrorOutputIds: ["output:mirror"] },
		request: {
			refs: { outputId: "primary", mirrorOutputIds: ["mirror"] },
			name: "Smooth",
			serverManifestName: "media.ism",
			clientManifestName: "video.ismc",
			acl: "PRIVATE",
			outputPath: "smooth/",
			mirrorOutputAcls: [null],
		},
	});
	if (!rebuilt) throw new Error("Missing Smooth output");
	expect(rebuilt.request).toEqual({
		serverManifestName: "media.ism",
		clientManifestName: "video.ismc",
		name: "Smooth",
		outputs: [
			{
				outputId: "primary",
				outputPath: "smooth/",
				acl: [{ permission: "PRIVATE" }],
			},
			{ outputId: "mirror", outputPath: "smooth/" },
		],
	});
});
