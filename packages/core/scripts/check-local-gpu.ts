import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { validateLocalGpuEnvironment } from "../src/env";
import { remediationRecipeSchema } from "../src/file-qc/remediation-recipes";
import { isLocalGpuEnabled } from "../src/local-avc";
import {
	type LocalGpuOperation,
	localGpuAllows,
	localGpuAllowsMeasurement,
	localGpuAllowsRemediation,
	localGpuOperations,
} from "../src/local-gpu";
import { planQcSchema } from "../src/plan/schema";
import { planLocalGpuDisabledIssue } from "../src/plan/submit";
import { type VmafExecution, vmafExecutionSchema } from "../src/vmaf/cloud";

// Lean's proof covers the reference policy. Check the compiled application
// decisions independently, including both spellings of the operator flags.
const model = z
	.array(
		z.strictObject({
			gpu: z.boolean().nullable(),
			work: z.string().min(1),
			mask: z.int().min(0).max(7).nullable(),
			allow: z.boolean(),
		}),
	)
	.min(1)
	.parse(
		JSON.parse(
			execFileSync(
				"lean",
				["-DwarningAsError=true", "--run", "LocalGpu.lean"],
				{
					cwd: new URL(
						"../../../verification/lean/aws-evaluation/",
						import.meta.url,
					),
					encoding: "utf8",
				},
			),
		),
	);
function key(gpu: boolean | null, work: string, mask: number | null = null) {
	return [gpu ?? "unset", work, mask ?? "direct"].join("/");
}
const expected = new Map<string, boolean>();
for (const row of model) {
	const id = key(row.gpu, row.work, row.mask);
	assert(!expected.has(id), `Duplicate Lean case: ${id}`);
	expected.set(id, row.allow);
}
const targets = {
	VMAF_LOCAL_DEFAULT: [undefined, { backend: "LOCAL" }],
	VMAF_LOCAL_CPU: [{ backend: "LOCAL", localMode: "CPU" }],
	VMAF_LOCAL_AUTO: [{ backend: "LOCAL", localMode: "AUTO" }],
	VMAF_CLOUD: [{ backend: "CLOUD", profileId: "test", budgetUsd: 1 }],
} satisfies Record<
	Extract<LocalGpuOperation, `VMAF_${string}`>,
	Array<VmafExecution | undefined>
>;
// Extending backend or localMode requires adding the corresponding cases.
const executions: (VmafExecution | undefined)[] = Object.values(targets).flat();
for (const variant of vmafExecutionSchema.options) {
	const backend = variant.shape.backend.value;
	assert(
		executions.some((e) => e?.backend === backend),
		`Unclassified measurement backend: ${backend}`,
	);
	if ("localMode" in variant.shape) {
		for (const mode of variant.shape.localMode.unwrap().options) {
			assert(
				executions.some((e) => e?.backend === "LOCAL" && e.localMode === mode),
				`Unclassified local mode: ${mode}`,
			);
		}
	}
}
let checks = 0;
const covered = new Set<string>();
for (const [flag, gpu] of [
	[undefined, null],
	["false", false],
	["0", false],
	["true", true],
	["1", true],
] as const) {
	const env = flag === undefined ? {} : { BITOVP_LOCAL_GPU_ENABLED: flag };
	validateLocalGpuEnvironment(env);
	const enabled = isLocalGpuEnabled(env);
	assert.equal(enabled, gpu ?? true, `GPU flag: ${flag}`);
	function check(work: string, allowed: boolean, mask: number | null = null) {
		const id = key(gpu, work, mask);
		assert(expected.has(id), `Missing Lean case: ${id}`);
		assert.equal(
			allowed,
			expected.get(id),
			`BITOVP_LOCAL_GPU_ENABLED=${flag ?? "<unset>"} ${work} ${mask === null ? "direct" : `QC mask=${mask}`} expected=${expected.get(id)} actual=${allowed}`,
		);
		covered.add(id);
		checks++;
	}
	for (const op of localGpuOperations) check(op, localGpuAllows(op, enabled));
	// The startup validator is an independent boundary for clip planning.
	let startupAccepted = true;
	try {
		validateLocalGpuEnvironment({ ...env, BITOVP_LOCAL_SEMANTIC_ENABLED: "1" });
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!error.message.includes("BITOVP_LOCAL_SEMANTIC_ENABLED")
		)
			throw error;
		startupAccepted = false;
	}
	check("LOCAL_CLIP_PLANNING", startupAccepted);
	// Read every recipe from the application's discriminated union. A newly
	// added kind cannot silently inherit an unreviewed CPU classification.
	for (const schema of remediationRecipeSchema.options) {
		const kind = schema.shape.kind.value;
		check(kind, localGpuAllowsRemediation(kind, enabled));
	}
	for (const [op, variants] of Object.entries(targets)) {
		for (const execution of variants) {
			check(op, localGpuAllowsMeasurement(execution, enabled));
			for (let mask = 0; mask < 8; mask++) {
				const qc = planQcSchema.parse({
					execution,
					vmaf: !!(mask & 1),
					psnr: !!(mask & 2),
					banding: !!(mask & 4),
				});
				const issue = planLocalGpuDisabledIssue({ qc }, enabled);
				if (issue) assert.equal(issue.code, "LOCAL_GPU_DISABLED");
				check(op, issue === null, mask);
			}
		}
	}
}
assert.deepEqual(
	[...expected.keys()].filter((id) => !covered.has(id)),
	[],
	"Lean cases missing in TypeScript",
);
console.log(
	`Local GPU policy: ${checks} checks matched ${covered.size} Lean cases`,
);
