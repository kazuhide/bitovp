import { encodingPlanSchema } from "@bitovp/core";
import type { AppPrismaClient } from "./client";

export function azureWatchAccountName(config: unknown): string | null {
	const name = (config as { accountName?: unknown } | null)?.accountName;
	return typeof name === "string" && /^[a-z0-9]{3,24}$/.test(name)
		? name
		: null;
}

/** Only named tenant credentials can prove that equal container names are distinct. */
export async function watchAzureOutputAccounts(
	prisma: Pick<AppPrismaClient, "credential">,
	body: unknown,
) {
	const accounts = new Map<string, string>();
	const plan = encodingPlanSchema.safeParse(body);
	if (!plan.success || plan.data.inputs[0]?.kind !== "AZURE") return accounts;
	const ids = plan.data.outputs.flatMap((output) =>
		output.kind === "AZURE" ? [output.credentialId] : [],
	);
	if (ids.length === 0) return accounts;
	const credentials = await prisma.credential.findMany({
		where: { id: { in: ids }, provider: "AZURE_BLOB" },
		select: { id: true, config: true },
	});
	for (const { id, config } of credentials) {
		const name = azureWatchAccountName(config);
		if (name) accounts.set(id, name);
	}
	return accounts;
}
