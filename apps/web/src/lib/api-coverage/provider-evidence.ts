import { z } from "zod";
import { type CoverageEndpoint, sameOperation } from "./operation-ledger";

const text = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.regex(/^[^\r\n]+$/);
const translation = z.strictObject({ en: text, ja: text });
const runMetadata = z.strictObject({
	id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
	recordedOn: z.iso.date(),
	bitovpRevision: z.string().regex(/^[a-f0-9]{40}$/),
	sdkVersion: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/),
	title: translation,
	encoder: z
		.strictObject({ requested: text.optional(), observed: text.optional() })
		.optional(),
});
const observedOperation = z.strictObject({
	sdkMethod: z.string().startsWith("encoding."),
	httpVerb: z.enum([
		"GET",
		"POST",
		"PUT",
		"PATCH",
		"DELETE",
		"HEAD",
		"OPTIONS",
	]),
	path: z.string().startsWith("/encoding/"),
	result: translation,
});
const providerArchive = z.strictObject({
	schemaVersion: z.literal(1),
	runs: z.array(
		z.strictObject({
			run: runMetadata,
			observations: z.array(observedOperation).nonempty(),
		}),
	),
});

export type ProviderObservation = {
	run: z.infer<typeof runMetadata>;
	result: z.infer<typeof translation>;
};
export type ProviderEvidence = {
	operations: Record<string, ProviderObservation[]>;
};

export function buildProviderEvidence(
	census: {
		provenance: { sdkVersion: string };
		endpoints: CoverageEndpoint[];
	},
	archive: unknown,
): ProviderEvidence {
	const { runs } = providerArchive.parse(archive);
	const endpoints = new Map(
		census.endpoints.map((endpoint) => [endpoint.sdkMethod, endpoint]),
	);
	const runIds = new Set<string>();
	const operations = new Map<string, ProviderObservation[]>();
	for (const { run, observations } of runs) {
		if (runIds.has(run.id))
			throw new Error(`Duplicate provider run: ${run.id}`);
		runIds.add(run.id);
		const methods = new Set<string>();
		for (const operation of observations) {
			const { sdkMethod, result } = operation;
			if (methods.has(sdkMethod)) {
				throw new Error(
					`Duplicate provider observation: ${run.id} ${sdkMethod}`,
				);
			}
			methods.add(sdkMethod);
			const endpoint = endpoints.get(sdkMethod);
			if (!endpoint || !sameOperation(endpoint, operation)) {
				if (run.sdkVersion !== census.provenance.sdkVersion) continue;
				throw new Error(`Unknown provider operation: ${run.id} ${sdkMethod}`);
			}
			const records = operations.get(sdkMethod) ?? [];
			records.push({ run, result });
			operations.set(sdkMethod, records);
		}
	}
	return { operations: Object.fromEntries(operations) };
}
