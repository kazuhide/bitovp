import { encodingPlanSchema } from "@bitovp/core";
import type { AppPrismaClient } from "./client";

export function azureWatchAccountName(config: unknown): string | null {
	const name = (config as { accountName?: unknown } | null)?.accountName;
	return typeof name === "string" && /^[a-z0-9]{3,24}$/.test(name)
		? name
		: null;
}

/** Resolve all Azure destinations plus any input with a saved account pin.
 * The watch rule validates its substituted source against its own account. */
export async function watchAzureOutputAccounts(
	prisma: Pick<AppPrismaClient, "credential">,
	body: unknown,
) {
	const accounts = new Map<string, string>();
	const plan = encodingPlanSchema.safeParse(body);
	if (!plan.success) return accounts;
	const ids = new Set<string>();
	for (const output of plan.data.outputs)
		if (output.kind === "AZURE") ids.add(output.credentialId);
	for (const input of plan.data.inputs)
		if (input.kind === "AZURE" && input.expectedAccountName)
			ids.add(input.credentialId);
	if (!ids.size) return accounts;
	const credentials = await prisma.credential.findMany({
		where: { id: { in: [...ids] }, provider: "AZURE_BLOB" },
		select: { id: true, config: true },
	});
	for (const { id, config } of credentials) {
		const name = azureWatchAccountName(config);
		if (name) accounts.set(id, name);
	}
	return accounts;
}
