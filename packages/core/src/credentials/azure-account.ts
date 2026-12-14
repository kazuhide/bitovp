/** A stored account name is a constraint on the current credential.
 * Neither a matching container nor a matching blob version proves it. */
export function matchesExpectedAzureAccount(
	expectedAccountName: string | undefined,
	credential: { provider: string; config: unknown } | null | undefined,
): boolean {
	if (expectedAccountName === undefined) return true;
	return (
		credential?.provider === "AZURE_BLOB" &&
		/^[a-z0-9]{3,24}$/.test(expectedAccountName) &&
		(credential.config as { accountName?: unknown } | null)?.accountName ===
			expectedAccountName
	);
}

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
