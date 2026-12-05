import { z } from "zod";
import {
	LOCAL_SEMANTIC_MODEL,
	LOCAL_SEMANTIC_MODEL_DIGEST,
	LOCAL_SEMANTIC_RUNTIME_VERSION,
} from "./local-semantic-protocol";

export const LOCAL_SEMANTIC_INVENTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOCAL_SEMANTIC_INVENTORY_MAX_BYTES = 4096;

const hardware = {
	backend: z.enum(["CUDA", "ROCm"]),
	observedAt: z.number().int().positive(),
	devices: z
		.array(
			z.strictObject({
				id: z.string().regex(/^(CUDA|ROCm)[0-9]{1,2}$/),
				name: z
					.string()
					.regex(/^[A-Za-z0-9][A-Za-z0-9 ._()+™®-]{0,95}$/)
					.optional(),
			}),
		)
		.min(1)
		.max(16),
};
const scope = {
	organizationId: z.uuid(),
	profile: z.enum(["amd", "nvidia"]),
};
const consistentHardware = (row: {
	profile: "amd" | "nvidia";
	backend: "CUDA" | "ROCm";
	devices: { id: string }[];
}) =>
	row.backend === (row.profile === "amd" ? "ROCm" : "CUDA") &&
	row.devices.every((device) => device.id.startsWith(row.backend)) &&
	new Set(row.devices.map((device) => device.id)).size === row.devices.length;

export const localSemanticGatewayInventorySchema = z
	.strictObject({
		version: z.literal("bitovp-semantic-inventory-v1"),
		...scope,
		...hardware,
		model: z
			.strictObject({
				name: z.literal(LOCAL_SEMANTIC_MODEL),
				digest: z.literal(LOCAL_SEMANTIC_MODEL_DIGEST),
				runtimeVersion: z.literal(LOCAL_SEMANTIC_RUNTIME_VERSION),
			})
			.nullable(),
	})
	.refine(consistentHardware);

const localSemanticInventoryViewSchema = z.strictObject({
	...hardware,
	models: z
		.array(z.enum([LOCAL_SEMANTIC_MODEL, "pfnet/plamo-3-translate-31b"]))
		.max(2),
});
export type LocalSemanticInventoryView = z.infer<
	typeof localSemanticInventoryViewSchema
>;

export const localSemanticInventoryRecordSchema =
	localSemanticInventoryViewSchema
		.extend({
			version: z.literal("bitovp-local-semantic-inventory-v1"),
			...scope,
		})
		.refine(consistentHardware);
export type LocalSemanticInventoryRecord = z.infer<
	typeof localSemanticInventoryRecordSchema
>;

export function localSemanticInventoryKey(
	connectionHash: string,
	organizationId: string,
) {
	if (
		!/^[a-f0-9]{64}$/.test(connectionHash) ||
		!z.uuid().safeParse(organizationId).success
	)
		throw new Error("LOCAL_SEMANTIC_INVENTORY_SCOPE_INVALID");
	return (
		"bitovp:local-semantic:inventory:v1:{" +
		connectionHash +
		"}:" +
		organizationId
	);
}

/** Return only the authorized organization and profile's display fields. */
export function localSemanticInventoryView(
	raw: string | null,
	organizationId: string,
	profile: "amd" | "nvidia",
	now: number,
): LocalSemanticInventoryView | undefined {
	if (!raw || raw.length > LOCAL_SEMANTIC_INVENTORY_MAX_BYTES) return undefined;
	try {
		const row = localSemanticInventoryRecordSchema.parse(JSON.parse(raw));
		if (
			row.organizationId !== organizationId ||
			row.profile !== profile ||
			row.observedAt < now - LOCAL_SEMANTIC_INVENTORY_TTL_MS ||
			row.observedAt > now + 5_000
		)
			return undefined;
		return {
			observedAt: row.observedAt,
			devices: row.devices,
			backend: row.backend,
			models: row.models,
		};
	} catch {
		return undefined;
	}
}
