import { describe, expect, it } from "vitest";
import { buildPlan, remapEncodingKeyRefs } from "../wizard/build-plan";
import { planToWizardState } from "../wizard/plan-to-wizard";
import { compilePlan } from "./compiler";
import { encodingPlanSchema } from "./schema";
import { initStepLog, stepLogSchema } from "./steplog";
import { encodingTemplateExportUnavailableReason } from "./template";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const cue = {
	key: "break-1",
	kind: "SCTE35_TRIGGER",
	base64EncodedMetadata:
		"/DAnAAAAAAAAAP/wBQb+AylO0AARAg9DVUVJAAAAAX+HCQA0AAGxrykz",
} as const;
const single = () => loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws");
const multiple = () => loadPlan("dolby-dv-hdr10-sdr-2ladder-profile81");

function compile(supplements: unknown[], base = single()) {
	const plan = encodingPlanSchema.parse({ ...base, supplements });
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const steps = compilePlan(plan);
	const firstStart = steps.findIndex((step) => step.kind === "START_ENCODING");
	const saved = stepLogSchema.parse(
		JSON.parse(JSON.stringify(initStepLog(steps))),
	);
	const triggers = saved.filter(
		(step) => step.kind === "CREATE_ENCODING_SUPPLEMENT",
	);
	expect(triggers).toHaveLength(supplements.length);
	for (const step of triggers) {
		const parent = saved.findIndex(
			(op) => op.step === step.refs.encodingId && op.kind === "CREATE_ENCODING",
		);
		expect(parent).toBeGreaterThanOrEqual(0);
		expect(saved.indexOf(step)).toBeGreaterThan(parent);
		expect(saved.indexOf(step)).toBeLessThan(firstStart);
	}
	return { plan, triggers };
}

describe("SCTE-35 VOD injection", () => {
	it("retains the original base64 payload through a wizard copy and persisted pre-start operations", () => {
		const { plan, triggers } = compile([cue]);
		expect(triggers[0]?.refs).toEqual({ encodingId: "encoding" });
		expect(triggers[0]?.payload).toEqual({ supplement: cue });
		expect(triggers[0]?.step).toBe("supplement:break-1");
		expect(buildPlan(planToWizardState(plan)).supplements).toEqual([cue]);
		expect(encodingTemplateExportUnavailableReason(plan)).toBe(
			"ENCODING_SUPPLEMENTS",
		);
	});

	it("targets the first declared encoding by default and permits the same cue on a different encoding", () => {
		const second = { ...cue, key: "break-2", encodingKey: "sdr" };
		const { plan, triggers } = compile([cue, second], multiple());
		expect(triggers.map(({ refs }) => refs)).toEqual([
			{ encodingId: "encoding:dv81" },
			{ encodingId: "encoding:sdr" },
		]);
		expect(triggers.map(({ payload }) => payload)).toEqual([
			{ supplement: cue },
			{ supplement: second },
		]);
		const state = planToWizardState(plan);
		const patch = remapEncodingKeyRefs(state, "sdr", "new-sdr");
		expect(patch.supplements).toEqual([
			cue,
			{ ...second, encodingKey: "new-sdr" },
		]);
	});

	it("rejects duplicate metadata on the default target even if an explicit key aliases it", () => {
		const plan = encodingPlanSchema.parse({
			...multiple(),
			supplements: [
				cue,
				{ ...cue, key: "copy", encodingKey: "dv81" },
				{ ...cue, key: "absent", encodingKey: "missing" },
			],
		});
		expect(
			validatePlan(plan)
				.filter((i) => i.level === "error")
				.map(({ code, path }) => [code, path]),
		).toEqual([
			["PLAN_SUPPLEMENT_DUPLICATE", "supplements.1"],
			["PLAN_SUPPLEMENT_ENCODING", "supplements.2.encodingKey"],
		]);
	});

	it("allows separate trigger data on one encoding and validates the encoded length and alphabet", () => {
		const limit = Buffer.alloc(4096).toString("base64");
		expect(limit).toHaveLength(5464);
		const { triggers } = compile([
			cue,
			{ ...cue, key: "boundary", base64EncodedMetadata: limit },
		]);
		expect(triggers[1]?.payload).toHaveProperty(
			"supplement.base64EncodedMetadata",
			limit,
		);
		for (const base64EncodedMetadata of [
			"",
			"not!base64",
			"AAE",
			"AAAA".repeat(1367),
		]) {
			const result = encodingPlanSchema.safeParse({
				...single(),
				supplements: [{ ...cue, base64EncodedMetadata }],
			});
			expect(result.error?.issues.map((i) => i.path)).toContainEqual([
				"supplements",
				0,
				"base64EncodedMetadata",
			]);
		}
	});

	it("rejects runtime cue fields on VOD metadata and rejects triggers on a QC-only job", () => {
		const base = single();
		expect(
			encodingPlanSchema.safeParse({
				...base,
				supplements: [{ ...cue, cueDuration: 30 }],
			}).success,
		).toBe(false);
		const plan = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.filter(({ codec }) => codec === "H264"),
			muxings: base.muxings.filter((m) =>
				base.renditions.some(
					(r) => r.codec === "H264" && r.key === m.streamKey,
				),
			),
			manifests: [],
			supplements: [cue],
			qc: { vmaf: true, only: true },
		});
		expect(
			validatePlan(plan)
				.filter((i) => i.level === "error")
				.map(({ code, path }) => [code, path]),
		).toEqual([["PLAN_SUPPLEMENT_QC_ONLY", "supplements.0"]]);
	});
});
