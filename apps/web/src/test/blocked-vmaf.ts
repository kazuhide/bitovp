import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compilePlan, encodingPlanSchema, initStepLog } from "@bitovp/core";

export function blockedVmafFixture() {
	const plan = encodingPlanSchema.parse({
		...JSON.parse(
			readFileSync(
				resolve(
					process.cwd(),
					"../../packages/core/src/plan/__fixtures__/ai-scene-analysis-pertitle.plan.json",
				),
				"utf8",
			),
		),
		generation: { timing: "POST_ENCODING" },
		qc: {
			vmaf: true,
			model: "vmaf_v0.6.1",
			gate: {
				onFail: "BLOCK_MANIFESTS",
				rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
			},
		},
	});
	const steps = initStepLog(compilePlan(plan)).map((step) => ({
		...step,
		status: step.phase === "post-qc" ? "PENDING" : "DONE",
	}));
	return { plan, steps };
}
