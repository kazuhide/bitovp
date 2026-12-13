import type { CredentialStore, CredentialSummary } from "@bitovp/db";

export class StorageCredentialChangedError extends Error {
	constructor() {
		super("Storage credential changed during lookup");
	}
}

/** A caller has inspected the provider and configuration. Never use a newer
 * credential with that earlier configuration, even if its ID is unchanged. */
export async function readStorageSecretForSnapshot(
	credentials: Pick<CredentialStore, "revealVersioned">,
	id: string,
	checked: Pick<CredentialSummary, "provider" | "updatedAt">,
): Promise<Record<string, string>> {
	const row = await credentials.revealVersioned(id);
	if (
		row.provider !== checked.provider ||
		row.updatedAt.getTime() !== checked.updatedAt.getTime()
	)
		throw new StorageCredentialChangedError();
	try {
		return JSON.parse(row.secret) as Record<string, string>;
	} catch {
		throw new SyntaxError("Invalid storage credential data");
	}
}
