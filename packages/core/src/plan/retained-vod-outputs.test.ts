import { expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { retainedVodOutputConflict } from "./retained-vod-outputs";
import { samplePresetPlan } from "./sample-presets";
import { encodingPlanSchema } from "./schema";
import { initStepLog } from "./steplog";

const credentials = [
	"11111111-1111-4111-8111-111111111111",
	"22222222-2222-4222-8222-222222222222",
];

function layout(kind: "AZURE" | "S3" | "GCS" = "AZURE") {
	const sample = encodingPlanSchema.parse(
		samplePresetPlan("fixed-bitrate-hls-on-aws"),
	);
	const outputs = credentials.map((credentialId, index) => ({
		key: index ? "second" : "first",
		credentialId,
		kind,
		...(kind === "AZURE"
			? { container: "media", expectedAccountName: index ? "beta" : "alpha" }
			: { bucket: "media" }),
	}));
	const plan = encodingPlanSchema.parse({
		...sample,
		outputs,
		renditions: sample.renditions.filter(({ codec }) => codec === "H264"),
		muxings: outputs.map(({ key }, index) => ({
			key,
			kind: "MP4",
			streamKey: index ? "v360" : "v540",
			filename: "feature.mp4",
			destination: { outputKey: key, path: "delivery" },
		})),
		manifests: [],
	});
	const entries = initStepLog(compilePlan(plan));
	const first = entries.find(({ step }) => step === "output:first");
	const next = entries.find(({ step }) => step === "output:second");
	if (!first || !next) throw new Error("Missing compiled output");
	first.status = "DONE";
	first.resourceId = "alpha-resource";
	return { plan, entries, first, next };
}

it("reuses confirmed distinct Azure destinations without relabeling any resource", () => {
	const { plan, entries } = layout();
	const before = structuredClone({ plan, entries });
	expect(retainedVodOutputConflict(plan, entries)).toBeUndefined();
	expect({ plan, entries }).toEqual(before);
});

it.each([
	"step pin",
	"plan pin",
	"container",
	"credential",
	"kind",
	"missing",
	"duplicate",
	"unbound pending",
	"prior account",
] as const)("refuses a shared Azure container when the saved records disagree (%s)", (field) => {
	const { plan, entries, first, next } = layout();
	const output = plan.outputs[0];
	if (output?.kind !== "AZURE") throw new Error("Missing Azure output");
	switch (field) {
		case "step pin":
			delete first.payload.expectedAccountName;
			break;
		case "plan pin":
			delete output.expectedAccountName;
			break;
		case "container":
			first.payload.container = "other";
			break;
		case "credential":
			first.payload.credentialId = next.payload.credentialId;
			break;
		case "kind":
			first.kind = "CREATE_OUTPUT_S3";
			break;
		case "missing":
			entries.splice(entries.indexOf(first), 1);
			break;
		case "duplicate":
			entries.push(first);
			break;
		case "unbound pending":
			delete next.payload.expectedAccountName;
			break;
		case "prior account":
			first.payload.expectedAccountName = "gamma";
			break;
	}
	expect(retainedVodOutputConflict(plan, entries)).toMatchObject({
		code: "AZURE_RETRY_BINDING_UNPROVEN",
		message: expect.stringContaining("re-run-as-new"),
	});
});

it.each([
	"S3",
	"GCS",
] as const)("keeps ordinary historical %s delivery policy and blocks generated QC collisions", (kind) => {
	const { plan, entries } = layout(kind);
	expect(retainedVodOutputConflict(plan, entries)).toBeUndefined();
	const file = plan.muxings[1];
	if (file?.kind !== "MP4" || !file.destination)
		throw new Error("Missing delivery file");
	file.filename = "v540.mp4";
	file.destination.path = "review/qc";
	const withQc = encodingPlanSchema.parse({
		...plan,
		qc: { vmaf: true, mirrorPath: "review" },
	});
	expect(
		retainedVodOutputConflict(withQc, initStepLog(compilePlan(withQc))),
	).toMatchObject({
		code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
	});
});
