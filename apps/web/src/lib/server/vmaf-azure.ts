import "server-only";
import { type EncodingPlan, sharedAzureContainers } from "@bitovp/core";
import { watchAzureOutputAccounts } from "@bitovp/db";
import { needsAzureAccountCheck } from "@/lib/vod-azure-outputs";

export const vmafAccountConflict =
	"The saved Azure storage account cannot be verified. Restore the original account or re-encode before measuring.";

/** Never bind historical outputs to today's credentials. A manual request
 * reads its selected sources. A retry can also release deferred manifests,
 * so recheck the entire plan before transferring the automatic gate. */
export async function vmafAccountsMatch(
	prisma: Parameters<typeof watchAzureOutputAccounts>[0],
	plan: EncodingPlan,
	selected?: { outputs: ReadonlySet<string>; inputs: ReadonlySet<string> },
): Promise<boolean> {
	if (!needsAzureAccountCheck(plan)) return true;
	const outputs = plan.outputs.filter(
		(output) => !selected || selected.outputs.has(output.key),
	);
	const shared = sharedAzureContainers(plan);
	if (
		outputs.some(
			(output) =>
				output.kind === "AZURE" &&
				!output.expectedAccountName &&
				shared.has(output.container),
		)
	)
		return false;
	const inputs = plan.inputs.filter(
		(input) => !selected || selected.inputs.has(input.key),
	);
	const accounts = await watchAzureOutputAccounts(prisma, plan);
	return [...inputs, ...outputs].every(
		(io) =>
			io.kind !== "AZURE" ||
			io.expectedAccountName === undefined ||
			accounts.get(io.credentialId) === io.expectedAccountName,
	);
}
