import { z } from "zod";
import {
	LOCAL_SEMANTIC_MODEL,
	LOCAL_SEMANTIC_MODEL_DIGEST,
	LOCAL_SEMANTIC_RUNTIME_VERSION,
	type LocalSemanticTarget,
	localSemanticTargetSchema,
} from "./local-semantic-protocol";

export const LOCAL_SEMANTIC_INVENTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOCAL_SEMANTIC_INVENTORY_MAX_BYTES = 64 * 1024;
export const LOCAL_SEMANTIC_MODEL_SELECTION_TTL_MS = 5 * 60 * 1000;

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
const targetFields = localSemanticTargetSchema.shape;
const catalogRuntimeSchema = z
	.strictObject({
		runtimeId: targetFields.runtimeId,
		bindingDigest: targetFields.bindingDigest,
		profile: targetFields.profile,
		backend: targetFields.backend,
		devices: z
			.array(
				hardware.devices.element.extend({
					id: z.string().regex(/^(CUDA|ROCm|Vulkan)[0-9]{1,2}$/),
				}),
			)
			.max(16),
		models: z
			.array(
				z.strictObject({
					name: targetFields.model,
					digest: targetFields.modelDigest,
					runtimeVersion: targetFields.runtimeVersion,
					available: z.boolean(),
				}),
			)
			.max(16),
	})
	.refine(
		(runtime) =>
			(runtime.profile === "nvidia"
				? runtime.backend === "CUDA"
				: runtime.backend !== "CUDA") &&
			runtime.devices.every((device) =>
				device.id.startsWith(runtime.backend),
			) &&
			new Set(runtime.devices.map((device) => device.id)).size ===
				runtime.devices.length &&
			new Set(runtime.models.map((model) => model.name)).size ===
				runtime.models.length &&
			(runtime.devices.length > 0 ||
				!runtime.models.some((model) => model.available)),
	);
const catalogHardware = {
	observedAt: hardware.observedAt,
	runtimes: z
		.array(catalogRuntimeSchema)
		.max(8)
		.refine(
			(rows) =>
				new Set(rows.map((runtime) => runtime.runtimeId)).size === rows.length,
		),
};
export const localSemanticGatewayCatalogSchema = z.strictObject({
	version: z.literal("bitovp-semantic-inventory-v2"),
	organizationId: scope.organizationId,
	...catalogHardware,
});
const catalogViewSchema = z.strictObject({
	...catalogHardware,
	captionModel: z.literal("pfnet/plamo-3-translate-31b").optional(),
});

export type LocalSemanticInventoryView =
	| z.infer<typeof localSemanticInventoryViewSchema>
	| z.infer<typeof catalogViewSchema>;

const legacyRecordSchema = localSemanticInventoryViewSchema
	.extend({
		version: z.literal("bitovp-local-semantic-inventory-v1"),
		...scope,
	})
	.refine(consistentHardware);
export const localSemanticInventoryRecordSchema = z.discriminatedUnion(
	"version",
	[
		legacyRecordSchema,
		catalogViewSchema.extend({
			version: z.literal("bitovp-local-semantic-inventory-v2"),
			...scope,
		}),
	],
);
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
		if (row.version === "bitovp-local-semantic-inventory-v2") {
			return {
				observedAt: row.observedAt,
				runtimes: row.runtimes,
				...(row.captionModel ? { captionModel: row.captionModel } : {}),
			};
		}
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

export type LocalSemanticModelSelection = {
	target: LocalSemanticTarget | null;
	version: string | null;
};

export function localSemanticAvailableTargets(
	inventory: LocalSemanticInventoryView,
) {
	if (!("runtimes" in inventory)) return [];
	return inventory.runtimes.flatMap((runtime) =>
		runtime.models
			.filter((model) => model.available)
			.map((model) => ({
				runtimeId: runtime.runtimeId,
				bindingDigest: runtime.bindingDigest,
				profile: runtime.profile,
				backend: runtime.backend,
				model: model.name,
				modelDigest: model.digest,
				runtimeVersion: model.runtimeVersion,
			})),
	);
}
