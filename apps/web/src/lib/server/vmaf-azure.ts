import "server-only";
import { type EncodingPlan, sharedAzureContainers } from "@bitovp/core";
import { type AppTransactionClient, azureWatchAccountName } from "@bitovp/db";
import { needsAzureAccountCheck } from "@/lib/vod-azure-outputs";

export const vmafAccountConflict =
	"The saved Azure storage account cannot be verified. Restore the original account or re-encode before measuring.";

/** Never bind historical outputs to today's credentials. A manual request
 * reads its selected sources. A retry can also release deferred manifests,
 * so recheck the entire plan before transferring the automatic gate. */
export async function vmafAccountsMatch(
	prisma: Pick<AppTransactionClient, "credential">,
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
	const pins = [...inputs, ...outputs].flatMap((io) =>
		io.kind === "AZURE" && io.expectedAccountName !== undefined
			? [{ id: io.credentialId, expected: io.expectedAccountName }]
			: [],
	);
	if (!pins.length) return true;
	const credentials = await prisma.credential.findMany({
		where: {
			id: { in: [...new Set(pins.map(({ id }) => id))] },
			provider: "AZURE_BLOB",
		},
		select: { id: true, config: true },
	});
	const accounts = new Map(
		credentials.map(({ id, config }) => [id, azureWatchAccountName(config)]),
	);
	return pins.every(({ id, expected }) => accounts.get(id) === expected);
}
