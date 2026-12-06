import { describe, expect, it, vi } from "vitest";
import {
	LOCAL_SEMANTIC_INVENTORY_TTL_MS,
	localSemanticInventoryKey,
	localSemanticInventoryView,
} from "./content-editing/local-semantic-inventory";
import {
	LOCAL_SEMANTIC_MODEL,
	LOCAL_SEMANTIC_MODEL_DIGEST,
	LOCAL_SEMANTIC_RUNTIME_VERSION,
} from "./content-editing/local-semantic-protocol";
import { summarizeClipEditingAvailability } from "./content-editing/local-semantic-readiness";
import { localSemanticStageRegistry } from "./content-editing/local-semantic-stages";
import { localSemanticPlanningStageRegistry } from "./content-editing/local-story-choice-stages";
import { localSemanticCombinedStageRegistry } from "./content-editing/local-story-flow-stages";
import * as probe from "./local-semantic-diagnostic-probe";

const organizationId = "22222222-2222-4222-8222-222222222222";
const config = {
	url: "https://fixture.invalid/",
	token: "a".repeat(48),
	caFile: "/fixture/ca",
	profile: "nvidia" as const,
	configId: "11111111-1111-4111-8111-111111111111",
};
const rows = (flow: boolean) =>
	Object.entries(
		(flow ? localSemanticCombinedStageRegistry() : localSemanticStageRegistry())
			.stages,
	).map(([stage, { schema: _schema, ...definition }]) => ({
		stage,
		...definition,
	}));
const health = (stages = rows(true)) => ({
	version: "bitovp-semantic-gateway-v1",
	runtimeVersion: LOCAL_SEMANTIC_RUNTIME_VERSION,
	model: LOCAL_SEMANTIC_MODEL,
	modelDigest: LOCAL_SEMANTIC_MODEL_DIGEST,
	profiles: ["amd", "nvidia"],
	stages,
});
const readiness = {
	version: "bitovp-semantic-readiness-v2",
	organizationId,
	profile: "nvidia",
	scope: "METADATA_ONLY",
	ready: true,
	code: "READY",
	gpu: {
		version: "bitovp-runtime-gpu-capability-v1",
		profile: "nvidia",
		method: "OLLAMA_NATIVE_DISCOVERY",
		backend: "CUDA",
		observedAt: Date.now(),
	},
};
const reader = (value = health()) =>
	vi.fn(async (_config: unknown, path: string) =>
		path === "/health" ? value : readiness,
	);

it("verifies the selected-target Choice registry without probing the legacy model", async () => {
	const stages = Object.entries(
		localSemanticPlanningStageRegistry().stages,
	).map(([stage, { schema: _schema, ...definition }]) => ({
		stage,
		...definition,
	}));
	const good = reader(health(stages));
	await expect(
		probe.probeLocalStoryChoiceRegistry(config, good),
	).resolves.toMatchObject({ code: "READY" });
	expect(good.mock.calls.map((call) => call[1])).toEqual(["/health"]);
	const noChoice = reader(health(rows(false)));
	await expect(
		probe.probeLocalStoryChoiceRegistry(config, noChoice),
	).resolves.toMatchObject({ code: "GATEWAY_VERSION_MISMATCH" });
	expect(noChoice.mock.calls.map((call) => call[1])).toEqual(["/health"]);
});

describe("configured GPU and model inventory", () => {
	const inventory = () => ({
		version: "bitovp-semantic-inventory-v1",
		organizationId,
		profile: "nvidia",
		backend: "CUDA",
		observedAt: Date.now(),
		devices: [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5090" }],
		model: {
			name: LOCAL_SEMANTIC_MODEL,
			digest: LOCAL_SEMANTIC_MODEL_DIGEST,
			runtimeVersion: LOCAL_SEMANTIC_RUNTIME_VERSION,
		},
	});

	it("reads the versioned inventory endpoint with pinned model identity", async () => {
		const wire = inventory();
		const read = vi.fn().mockResolvedValue(wire);
		await expect(
			probe.probeLocalSemanticInventory(config, read),
		).resolves.toEqual({
			version: "bitovp-local-semantic-inventory-v1",
			organizationId,
			profile: wire.profile,
			backend: wire.backend,
			observedAt: wire.observedAt,
			devices: wire.devices,
			models: [LOCAL_SEMANTIC_MODEL],
		});
		expect(read).toHaveBeenCalledTimes(1);
		expect(read.mock.calls[0]?.[1]).toBe("/inventory/v1/nvidia");
	});

	it("preserves a positively identified GPU without claiming an uninstalled model", async () => {
		const read = vi.fn().mockResolvedValue({ ...inventory(), model: null });
		await expect(
			probe.probeLocalSemanticInventory(config, read),
		).resolves.toMatchObject({
			devices: inventory().devices,
			models: [],
		});
	});

	it("keeps a bounded observation scoped to the configured profile, organization and connection key", async () => {
		const wire = inventory();
		const record = await probe.probeLocalSemanticInventory(
			config,
			vi.fn().mockResolvedValue(wire),
		);
		const raw = JSON.stringify(record);
		const other = "33333333-3333-4333-8333-333333333333";
		const key = localSemanticInventoryKey("a".repeat(64), organizationId);
		expect(key).not.toBe(localSemanticInventoryKey("a".repeat(64), other));
		expect(key).not.toBe(
			localSemanticInventoryKey("b".repeat(64), organizationId),
		);
		expect(
			localSemanticInventoryView(
				raw,
				organizationId,
				"nvidia",
				wire.observedAt,
			),
		).toEqual({
			backend: wire.backend,
			devices: wire.devices,
			models: [LOCAL_SEMANTIC_MODEL],
			observedAt: wire.observedAt,
		});
		expect(
			localSemanticInventoryView(raw, other, "nvidia", wire.observedAt),
		).toBeUndefined();
		expect(
			localSemanticInventoryView(raw, organizationId, "amd", wire.observedAt),
		).toBeUndefined();
		expect(
			localSemanticInventoryView(
				raw,
				organizationId,
				"nvidia",
				wire.observedAt + LOCAL_SEMANTIC_INVENTORY_TTL_MS + 1,
			),
		).toBeUndefined();
	});
	it("drops stale and malformed hardware or model evidence including a legacy endpoint", async () => {
		const good = inventory();
		for (const value of [
			{ ...good, observedAt: Date.now() - 100_000 },
			{ ...good, observedAt: Date.now() + 60_000 },
			{ ...good, backend: "ROCm" },
			{ ...good, devices: [{ id: "CPU0" }] },
			{ ...good, devices: [{ id: "CUDA0", name: "/run/private" }] },
			{ ...good, model: { ...good.model, digest: "foreign" } },
			readiness,
		]) {
			await expect(
				probe.probeLocalSemanticInventory(
					config,
					vi.fn().mockResolvedValue(value),
				),
			).resolves.toBeUndefined();
		}
		await expect(
			probe.probeLocalSemanticInventory(
				config,
				vi.fn().mockRejectedValue(new Error("legacy 404")),
			),
		).resolves.toBeUndefined();
	});
});

describe("multi-runtime GPU inventory", () => {
	const catalog = () => ({
		version: "bitovp-semantic-inventory-v2",
		organizationId,
		observedAt: Date.now(),
		runtimes: [
			{
				runtimeId: "nvidia-cuda",
				bindingDigest: "c".repeat(64),
				profile: "nvidia",
				backend: "CUDA",
				devices: [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5060 Ti" }],
				models: [
					{
						name: "qwen4-local:35b-a3b-q8_0",
						digest: "a".repeat(64),
						runtimeVersion: "0.40.21",
						available: true,
					},
				],
			},
			{
				runtimeId: "amd-vulkan",
				bindingDigest: "d".repeat(64),
				profile: "amd",
				backend: "Vulkan",
				devices: [{ id: "Vulkan0", name: "AMD Radeon 890M Graphics" }],
				models: [
					{
						name: "qwen4:35b-a3b-gguf-bf16",
						digest: "b".repeat(64),
						runtimeVersion: "0.40.21",
						available: false,
					},
				],
			},
		],
	});

	it("shows verified GPU to model associations and keeps unqualified tags visible", async () => {
		const wire = catalog();
		const read = vi.fn().mockResolvedValue(wire);
		const record = await probe.probeLocalSemanticInventoryCatalog(config, read);
		expect(read.mock.calls.map((call) => call[1])).toEqual(["/inventory/v2"]);
		const raw = JSON.stringify(record);
		expect(
			localSemanticInventoryView(
				raw,
				organizationId,
				"nvidia",
				wire.observedAt,
			),
		).toEqual({
			observedAt: wire.observedAt,
			runtimes: wire.runtimes,
		});
		expect(
			localSemanticInventoryView(
				raw,
				"33333333-3333-4333-8333-333333333333",
				"nvidia",
				wire.observedAt,
			),
		).toBeUndefined();
	});

	it("rejects available models whose runtime has no verified GPU", async () => {
		const wire = catalog();
		wire.runtimes = wire.runtimes.map((entry, index) =>
			index === 0 ? { ...entry, devices: [] } : entry,
		);
		await expect(
			probe.probeLocalSemanticInventoryCatalog(
				config,
				vi.fn().mockResolvedValue(wire),
			),
		).resolves.toBeUndefined();
	});

	it("rejects observations where the hardware backend contradicts the vendor", async () => {
		const wire = catalog();
		wire.runtimes = wire.runtimes.map((entry, index) =>
			index === 0 ? { ...entry, profile: "amd" } : entry,
		);
		await expect(
			probe.probeLocalSemanticInventoryCatalog(
				config,
				vi.fn().mockResolvedValue(wire),
			),
		).resolves.toBeUndefined();
	});
});

describe("passive GPU device-access metadata", () => {
	it.each([
		["nvidia", "CUDA"],
		["amd", "ROCm"],
	] as const)("accepts fresh %s access without claiming native discovery", async (profile, backend) => {
		const observedAt = Date.now() - 1_000;
		const read = vi.fn(async (_config: unknown, path: string) =>
			path === "/health"
				? health()
				: {
						...readiness,
						profile,
						gpu: {
							...readiness.gpu,
							method: "PASSIVE_DEVICE_ACCESS",
							profile,
							backend,
							observedAt,
						},
					},
		);
		const result = await probe.probeLocalClipGateway(
			{ ...config, profile },
			read,
		);
		expect(result).toEqual({
			scope: "METADATA_ONLY",
			code: "READY",
			gpuObservedAt: observedAt,
			authorizedOrganizationId: organizationId,
		});
		expect(read.mock.calls.map((call) => call[1])).toEqual([
			"/health",
			`/readiness/${profile}`,
		]);
		const hash = "a".repeat(64);
		const heartbeat = {
			version: "local-semantic-worker-v1",
			connectionHash: hash,
			instanceId: config.configId,
			profile,
			state: "READY",
			observedAt: Date.now(),
			clipAvailability: {
				version: "local-clip-availability-v2",
				checkedAt: result.gpuObservedAt,
				code: result.code,
				authorizedOrganizationId: result.authorizedOrganizationId,
			},
		};
		expect(
			summarizeClipEditingAvailability(
				[heartbeat],
				hash,
				profile,
				Date.now(),
				organizationId,
			),
		).toBe(true);
		expect(
			summarizeClipEditingAvailability(
				[heartbeat],
				hash,
				profile,
				Date.now(),
				"33333333-3333-4333-8333-333333333333",
			),
		).toBe(false);
		expect(
			summarizeClipEditingAvailability(
				[heartbeat],
				hash,
				profile,
				observedAt + 15_001,
				organizationId,
			),
		).toBe(false);
	});

	it.each([
		["missing proof", undefined, "GPU_UNVERIFIED"],
		["another profile", { profile: "amd" }, "GPU_UNVERIFIED"],
		["another backend", { backend: "ROCm" }, "GPU_UNVERIFIED"],
		["old observation", { observedAt: 84_999 }, "GPU_UNVERIFIED"],
		["future observation", { observedAt: 105_001 }, "GPU_UNVERIFIED"],
		["unknown method", { method: "CACHED_NATIVE_RESULT" }, "INVALID_RESPONSE"],
		["CPU backend", { backend: "CPU" }, "INVALID_RESPONSE"],
	] as const)("rejects passive %s without upgrading its evidence", async (_label, changes, code) => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
		try {
			const read = vi.fn(async (_config: unknown, path: string) =>
				path === "/health"
					? health()
					: {
							...readiness,
							gpu:
								changes === undefined
									? undefined
									: {
											...readiness.gpu,
											method: "PASSIVE_DEVICE_ACCESS",
											observedAt: 100_000,
											...changes,
										},
						},
			);
			await expect(probe.probeLocalClipGateway(config, read)).resolves.toEqual({
				scope: "METADATA_ONLY",
				code,
				gpuObservedAt: undefined,
				authorizedOrganizationId: undefined,
			});
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		undefined,
		"not-a-tenant",
	])("rejects passive readiness with invalid tenant %s", async (organizationId) => {
		const read = vi.fn(async (_config: unknown, path: string) =>
			path === "/health"
				? health()
				: {
						...readiness,
						organizationId,
						gpu: {
							...readiness.gpu,
							method: "PASSIVE_DEVICE_ACCESS",
							observedAt: Date.now(),
						},
					},
		);
		await expect(probe.probeLocalClipGateway(config, read)).resolves.toEqual({
			scope: "METADATA_ONLY",
			code: "INVALID_RESPONSE",
			gpuObservedAt: undefined,
			authorizedOrganizationId: undefined,
		});
	});

	it("does not publish passive success from a GPU_UNVERIFIED response", async () => {
		const read = vi.fn(async (_config: unknown, path: string) =>
			path === "/health"
				? health()
				: {
						...readiness,
						ready: false,
						code: "GPU_UNVERIFIED",
						gpu: {
							...readiness.gpu,
							method: "PASSIVE_DEVICE_ACCESS",
							observedAt: Date.now(),
						},
					},
		);
		await expect(probe.probeLocalClipGateway(config, read)).resolves.toEqual({
			scope: "METADATA_ONLY",
			code: "GPU_UNVERIFIED",
			gpuObservedAt: undefined,
			authorizedOrganizationId: undefined,
		});
	});
});

describe("FLOW exact six-stage metadata probe", () => {
	it("attests the token-authorized organization only from authenticated readiness metadata", async () => {
		await expect(
			probe.probeLocalClipGateway(config, reader()),
		).resolves.toMatchObject({
			code: "READY",
			gpuObservedAt: readiness.gpu.observedAt,
			authorizedOrganizationId: organizationId,
		});
		const oldRead = vi.fn(async (_config: unknown, path: string) =>
			path === "/health"
				? health()
				: {
						...readiness,
						version: "bitovp-semantic-readiness-v1",
						organizationId: undefined,
					},
		);
		await expect(
			probe.probeLocalClipGateway(config, oldRead),
		).resolves.toMatchObject({ code: "INVALID_RESPONSE" });
	});
	it.each([
		undefined,
		{
			version: "bitovp-runtime-gpu-capability-v1",
			profile: "amd",
			method: "OLLAMA_NATIVE_DISCOVERY",
			backend: "ROCm",
			observedAt: Date.now(),
		},
		{
			version: "bitovp-runtime-gpu-capability-v1",
			profile: "nvidia",
			method: "OLLAMA_NATIVE_DISCOVERY",
			backend: "ROCm",
			observedAt: Date.now(),
		},
		{
			version: "bitovp-runtime-gpu-capability-v1",
			profile: "nvidia",
			method: "OLLAMA_NATIVE_DISCOVERY",
			backend: "CUDA",
			observedAt: Date.now() - 15_001,
		},
	])("rejects old config-only readiness or unbound GPU metadata %#", async (gpu) => {
		const read = vi.fn(async (_config: unknown, path: string) =>
			path === "/health" ? health() : { ...readiness, gpu },
		);
		await expect(
			probe.probeLocalSemanticGateway(config, read),
		).resolves.toMatchObject({ code: "GPU_UNVERIFIED" });
	});
	it("adds a named six-stage probe while keeping legacy four-stage behavior", async () => {
		const read = reader();
		await expect(
			probe.probeLocalStoryFlowGateway(config, read),
		).resolves.toEqual({ scope: "METADATA_ONLY", code: "READY" });
		expect(read.mock.calls.map((c) => c[1])).toEqual([
			"/health",
			"/readiness/nvidia",
		]);
		await expect(
			probe.probeLocalSemanticGateway(config, reader(health(rows(false)))),
		).resolves.toMatchObject({ code: "READY" });
		await expect(
			probe.probeLocalSemanticGateway(config, reader()),
		).resolves.toMatchObject({ code: "READY" });
		await expect(
			probe.probeLocalStoryFlowGateway(config, reader(health(rows(false)))),
		).resolves.toMatchObject({ code: "GATEWAY_VERSION_MISMATCH" });
	});
	it("rejects missing, duplicate, unknown, mismatched-version, schema or token rows before readiness", async () => {
		const definitions = rows(true);
		const first = definitions[0];
		if (!first) throw new Error("Missing authored registry entry");
		for (const stages of [
			definitions.slice(1),
			[...definitions, first],
			[...definitions, { ...first, stage: "UNKNOWN" }],
			[...definitions.slice(1), { ...first, stage: "UNKNOWN" }],
			[{ ...first, promptVersion: "wrong" }, ...definitions.slice(1)],
			[{ ...first, schemaHash: "f".repeat(64) }, ...definitions.slice(1)],
			[{ ...first, maxOutputTokens: 1 }, ...definitions.slice(1)],
		]) {
			const read = reader(health(stages));
			await expect(
				probe.probeLocalStoryFlowGateway(config, read),
			).resolves.toMatchObject({ code: "GATEWAY_VERSION_MISMATCH" });
			expect(read).toHaveBeenCalledTimes(1);
		}
	});
	it("retains model/profile and sanitized error checks without native or POST access", async () => {
		await expect(
			probe.probeLocalStoryFlowGateway(
				config,
				reader({ ...health(), model: "other" }),
			),
		).resolves.toMatchObject({ code: "GATEWAY_VERSION_MISMATCH" });
		await expect(
			probe.probeLocalStoryFlowGateway(
				config,
				reader({ ...health(), profiles: ["amd"] }),
			),
		).resolves.toMatchObject({ code: "GATEWAY_VERSION_MISMATCH" });
		const read = vi.fn(async () => {
			throw new Error("private-token-sentinel");
		});
		await expect(
			probe.probeLocalStoryFlowGateway(config, read),
		).resolves.toEqual({ scope: "METADATA_ONLY", code: "CONNECTION_FAILED" });
	});
});
