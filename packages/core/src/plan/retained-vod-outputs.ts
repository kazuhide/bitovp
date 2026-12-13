import { outputFileCollisions } from "./output-file-collisions";
import type { EncodingPlan } from "./schema";
import type { StepLogEntry } from "./steplog";

/** Different Azure credentials can point to the same container. Keep
 * single-account templates (including samples with placeholders) portable. */
export function sharedAzureContainers(plan: unknown) {
	const shared = new Set<string>();
	const first = new Map<string, string>();
	const outputs = (plan as { outputs?: unknown } | null)?.outputs;
	if (!Array.isArray(outputs)) return shared;
	for (const output of outputs) {
		if (
			output?.kind !== "AZURE" ||
			typeof output.container !== "string" ||
			typeof output.credentialId !== "string"
		)
			continue;
		const prior = first.get(output.container);
		if (prior && prior !== output.credentialId) shared.add(output.container);
		else first.set(output.container, output.credentialId);
	}
	return shared;
}

const unproven = {
	code: "AZURE_RETRY_BINDING_UNPROVEN",
	message:
		"The original Azure output accounts cannot be verified. Review the destinations and use re-run-as-new before encoding.",
} as const;

/** A resume replays the original steps. Looking up today's credentials cannot
 * identify a previously created output. Require the original account and
 * matching compiled operation for each shared-container destination, even
 * when all steps are still pending. Only a fresh job can bind a new account. */
function hasUnprovenAzureBindings(
	plan: EncodingPlan,
	entries: readonly StepLogEntry[],
) {
	const outputs = plan.outputs.filter((output) => output.kind === "AZURE");
	if (
		!outputs.length &&
		!entries.some((entry) => entry.kind === "CREATE_OUTPUT_AZURE")
	)
		return false;
	const shared = sharedAzureContainers(plan);
	const planned = new Map(
		outputs.map((output) => [`output:${output.key}`, output]),
	);
	if (planned.size !== outputs.length) return true;
	const seen = new Set<string>();
	for (const step of entries) {
		const output = planned.get(step.step);
		if (!output && step.kind !== "CREATE_OUTPUT_AZURE") continue;
		if (!output || step.kind !== "CREATE_OUTPUT_AZURE" || seen.has(step.step))
			return true;
		seen.add(step.step);
		const { credentialId, container, expectedAccountName } = step.payload;
		if (credentialId !== output.credentialId || container !== output.container)
			return true;
		if (
			expectedAccountName !== undefined &&
			expectedAccountName !== output.expectedAccountName
		)
			return true;
		if (shared.has(output.container) && !expectedAccountName) return true;
	}
	return outputs.some(
		(output) =>
			shared.has(output.container) &&
			(!output.expectedAccountName || !seen.has(`output:${output.key}`)),
	);
}

/** Inspect the saved plan and log before resolving or changing either. Use
 * the same collision rules on every cloud. The legacy non-Azure whole-file
 * exception applies only to normal delivery, never to generated QC files. */
export function retainedVodOutputConflict(
	plan: EncodingPlan,
	entries: readonly StepLogEntry[],
): { code: string; message: string } | undefined {
	if (hasUnprovenAzureBindings(plan, entries)) return unproven;
	return outputFileCollisions(plan, "warning").find(
		(issue) => issue.level === "error",
	);
}
