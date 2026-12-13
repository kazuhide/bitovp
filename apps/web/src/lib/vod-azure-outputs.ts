import type { EncodingPlan, PlanOutput } from "@bitovp/core";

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

export const azureOutputAccountError =
	"Choose an available Azure credential matching each output's storage account.";

/** Use only resolved public account names. A client pin is a constraint,
 * never evidence that two destinations are independent. */
export function bindAzureOutputAccounts(
	plan: EncodingPlan,
	accounts: ReadonlyMap<string, string>,
) {
	const shared = sharedAzureContainers(plan);
	if (!shared.size) return plan;
	const outputs: PlanOutput[] = [];
	for (const output of plan.outputs) {
		if (output.kind !== "AZURE" || !shared.has(output.container)) {
			outputs.push(output);
			continue;
		}
		const name = accounts.get(output.credentialId);
		if (
			!name ||
			!/^[a-z0-9]{3,24}$/.test(name) ||
			(output.expectedAccountName && output.expectedAccountName !== name)
		)
			return null;
		outputs.push({ ...output, expectedAccountName: name });
	}
	return { ...plan, outputs };
}
