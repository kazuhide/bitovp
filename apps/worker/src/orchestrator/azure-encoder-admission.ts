import {
	azureStorageAuthentication,
	type EncodingPlan,
	type StepLogEntry,
} from "@bitovp/core";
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

/** Both the retained VOD plan and a compiled step can carry a storage pin.
 * Recovery reuses DONE resources, so exec-io alone cannot enforce these pins.
 * Validate only before new work: a rotated credential must not strand a poll
 * or prevent stopping a resource that was already admitted. */
export function vodAzureAccountCheck(
	plan: Pick<EncodingPlan, "inputs" | "outputs">,
	entries: readonly StepLogEntry[],
	resolveCredential: ExecutorContext["resolveCredential"],
) {
	const pins = new Map<string, string>();
	let conflict = false;
	function pin(id: unknown, account: unknown) {
		if (account === undefined) return;
		if (
			typeof id !== "string" ||
			!id ||
			typeof account !== "string" ||
			!/^[a-z0-9]{3,24}$/.test(account) ||
			(pins.has(id) && pins.get(id) !== account)
		) {
			conflict = true;
			return;
		}
		pins.set(id, account);
	}
	const planIo = new Map<
		string,
		EncodingPlan["inputs"][number] | EncodingPlan["outputs"][number]
	>([
		...plan.inputs.map((input) => [`input:${input.key}`, input] as const),
		...plan.outputs.map((output) => [`output:${output.key}`, output] as const),
	]);
	for (const io of [...plan.inputs, ...plan.outputs])
		if (io.kind === "AZURE") pin(io.credentialId, io.expectedAccountName);
	for (const entry of entries) {
		const io = planIo.get(entry.step);
		const azure =
			entry.kind === "CREATE_INPUT_AZURE" ||
			entry.kind === "CREATE_OUTPUT_AZURE";
		const expected = azure ? entry.payload.expectedAccountName : undefined;
		if (
			expected === undefined &&
			!(io?.kind === "AZURE" && io.expectedAccountName !== undefined)
		)
			continue;
		if (
			!azure ||
			(io &&
				(io.kind !== "AZURE" ||
					(entry.kind === "CREATE_INPUT_AZURE") !==
						entry.step.startsWith("input:") ||
					io.credentialId !== entry.payload.credentialId))
		)
			conflict = true;
		pin(entry.payload.credentialId, expected);
	}
	if (!pins.size && !conflict) return undefined;
	return async (): Promise<ExecutorContext["resolveCredential"]> => {
		if (conflict) throw new Error("Inconsistent Azure storage account pins");
		const checked = new Map<string, ResolvedCredential>();
		for (const [id, account] of pins) {
			const credential = await resolveCredential(id).catch(() => {
				// A retrieval or decoding error can include provider details.
				throw new Error(
					"Azure storage account could not be verified after submission",
				);
			});
			if (
				credential.provider !== "AZURE_BLOB" ||
				credential.config.accountName !== account
			)
				throw new Error("Azure storage account changed after submission");
			checked.set(id, credential);
		}
		// Use the checked snapshot for resource creation. Each START invokes
		// this check afresh against the original resolver, including on retry.
		return async (id) => checked.get(id) ?? resolveCredential(id);
	};
}

/** A START retained after a crash can be an already-running encode. Defer
 * those checks to the executor, which first reconciles the provider status. */
export function needsAzureSetupCheck(
	entries: readonly StepLogEntry[],
): boolean {
	const next = entries.find((entry) => entry.status !== "DONE");
	if (
		!next ||
		next.kind.startsWith("AWAIT_") ||
		next.kind === "CAPTURE_PER_TITLE_RESULTS"
	)
		return false;
	return (
		!next.kind.startsWith("START_") ||
		(next.status === "PENDING" && next.startedAt === undefined)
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
