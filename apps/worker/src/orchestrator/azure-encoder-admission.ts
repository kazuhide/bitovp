import { azureStorageAuthentication, type StepLogEntry } from "@bitovp/core";
import type { ExecutorContext, ResolvedCredential } from "./executor";

const azureEntraEncoderError =
	"Azure Entra ID storage requires Bitmovin Encoder 2.273.0 or later";

function supportsAzureEntra(version: unknown): boolean {
	if (version === "STABLE" || version === "BETA" || version === "LATEST")
		return true;
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
		return false;
	const parts = version.split(".").map(Number);
	const [major = 0, minor = 0] = parts;
	return (
		parts.every(Number.isSafeInteger) &&
		(major > 2 || (major === 2 && minor >= 273))
	);
}

function pendingAzureStorage(entry: StepLogEntry): boolean {
	return (
		entry.status !== "DONE" &&
		(entry.kind === "CREATE_INPUT_AZURE" ||
			entry.kind === "CREATE_OUTPUT_AZURE")
	);
}

/** Apply the provider's version requirement to the Azure resources an encoding uses. */
export async function preflightAzureEncoderCredentials(
	entries: readonly StepLogEntry[],
	resolveCredential: ExecutorContext["resolveCredential"],
): Promise<ExecutorContext["resolveCredential"]> {
	if (!entries.some(pendingAzureStorage)) return resolveCredential;
	const unsupportedEncodings = new Set(
		entries
			.filter(
				(entry) =>
					entry.kind === "CREATE_ENCODING" &&
					!supportsAzureEntra(entry.payload.encoderVersion),
			)
			.map((entry) => entry.step),
	);
	if (!unsupportedEncodings.size) return resolveCredential;

	// Traverse dependencies from operations belonging to the incompatible
	// encodings. This includes mirror outputs and plan-wide manifest resources.
	const byStep = new Map(entries.map((entry) => [entry.step, entry]));
	const stack = entries.filter(
		(entry) =>
			typeof entry.refs.encodingId === "string" &&
			unsupportedEncodings.has(entry.refs.encodingId),
	);
	const visited = new Set<string>();
	const checked = new Map<string, ResolvedCredential>();
	while (stack.length) {
		const entry = stack.pop();
		if (!entry || visited.has(entry.step)) continue;
		visited.add(entry.step);
		const credentialId = entry.payload.credentialId;
		if (
			pendingAzureStorage(entry) &&
			typeof credentialId === "string" &&
			!checked.has(credentialId)
		) {
			const credential = await resolveCredential(credentialId);
			if (
				credential.provider === "AZURE_BLOB" &&
				azureStorageAuthentication(credential.secret)?.servicePrincipal
			)
				throw new Error(azureEntraEncoderError);
			checked.set(credentialId, credential);
		}
		for (const dependency of Object.values(entry.refs).flat()) {
			const required = byStep.get(dependency);
			if (required && !visited.has(dependency)) stack.push(required);
		}
	}
	if (!checked.size) return resolveCredential;

	// Use exactly the credential snapshot that passed admission. Vault changes
	// are observed on the next attempt without a check-to-dispatch race.
	return async (credentialId) =>
		checked.get(credentialId) ?? resolveCredential(credentialId);
}
