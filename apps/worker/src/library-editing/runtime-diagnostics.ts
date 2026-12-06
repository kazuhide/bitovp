import {
	LOCAL_SEMANTIC_INVENTORY_MAX_BYTES,
	type LocalSemanticConfiguration,
	type LocalSemanticDiagnosticRequest,
	type LocalSemanticDiagnosticResult,
	type LocalSemanticInventoryReceipt,
	type LocalSemanticInventoryRecord,
	type LocalStoryChoiceDiagnosticRequest,
	type LocalStoryChoiceDiagnosticResult,
	type LocalStoryFlowDiagnosticResult,
	localSemanticConnectionHash,
	localSemanticDiagnosticKeys,
	localSemanticDiagnosticRequestSchema,
	localSemanticDiagnosticResultSchema,
	localSemanticInventoryKey,
	localSemanticInventoryRecordSchema,
	localStoryChoiceDiagnosticKeys,
	localStoryChoiceDiagnosticRequestSchema,
	localStoryChoiceDiagnosticResultSchema,
	localStoryFlowDiagnosticKeys,
	localStoryFlowOperatorGate,
	localStoryFlowWorkerHeartbeatSchema,
	type NativeEditingPreflight,
	parseLocalStoryFlowDiagnosticRequest,
	parseLocalStoryFlowDiagnosticResult,
	readLocalSemanticConfiguration,
} from "@bitovp/core";
import type { LocalCaptionTranslationSelection } from "@bitovp/core/local-caption-config";
import {
	probeLocalSemanticGateway,
	probeLocalSemanticInventoryCatalog,
	probeLocalStoryChoiceGateway,
	probeLocalStoryChoiceRegistry,
	probeLocalStoryFlowGateway,
} from "@bitovp/core/local-semantic-diagnostic-probe";

export const LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS = 1_000;

/** A timed-out command cannot commit late or replace a newer observation. */
export const PUBLISH_LOCAL_SEMANTIC_INVENTORY = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
if now >= tonumber(ARGV[4]) then return -1 end
local old = redis.call('GET', KEYS[1])
if old and #old <= ${LOCAL_SEMANTIC_INVENTORY_MAX_BYTES} then
  local ok, decoded = pcall(cjson.decode, old)
  if ok and type(decoded) == 'table' and type(decoded.observedAt) == 'number'
    and decoded.observedAt > tonumber(ARGV[1]) then
    return 0
  end
end
redis.call('PSETEX', KEYS[1], ARGV[2], ARGV[3])
return 1`;

type Keys = ReturnType<typeof localSemanticDiagnosticKeys>;
export async function startLocalSemanticDiagnostics(input: {
	env: Record<string, string | undefined>;
	captionModelHash?: string;
	captionSelection?: LocalCaptionTranslationSelection;
	nativeProbe?: (signal: AbortSignal) => Promise<NativeEditingPreflight>;
	claim(keys: Keys): Promise<string | null>;
	publish(
		keys: Keys,
		result: LocalSemanticDiagnosticResult,
		inventoryReceipt?: LocalSemanticInventoryReceipt,
	): Promise<unknown>;
	publishInventory?(
		key: string,
		record: LocalSemanticInventoryRecord,
		deadline: number,
	): Promise<unknown>;
	probe?: (
		config: LocalSemanticConfiguration,
		signal: AbortSignal,
	) => Promise<LocalSemanticDiagnosticResult["diagnostic"]>;
}) {
	let config: ReturnType<typeof readLocalSemanticConfiguration>;
	try {
		config = readLocalSemanticConfiguration(input.env);
	} catch {
		/* No valid connection identity. */
	}
	if (!config) return { stop: async () => {} };
	const connectionHash = await localSemanticConnectionHash(
		config,
		input.captionModelHash,
	);
	const configured = config;
	const keys = localSemanticDiagnosticKeys(connectionHash);
	const shutdown = new AbortController();
	let stopped = false;
	let pending: Promise<unknown> | undefined;
	let inventoryPending:
		| Promise<LocalSemanticInventoryRecord | undefined>
		| undefined;
	const refreshInventory = (signal: AbortSignal) => {
		const publish = input.publishInventory;
		if (!publish || stopped || signal.aborted)
			return Promise.resolve(undefined);
		if (inventoryPending) return inventoryPending;
		inventoryPending = (async () => {
			const result = localSemanticInventoryRecordSchema.safeParse(
				await probeLocalSemanticInventoryCatalog(
					configured,
					undefined,
					signal,
					input.captionSelection,
				),
			);
			if (!result.success || stopped || signal.aborted) return undefined;
			const deadline = Date.now() + LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				const outcome = await Promise.race([
					publish(
						localSemanticInventoryKey(
							connectionHash,
							result.data.organizationId,
						),
						result.data,
						deadline,
					),
					new Promise<undefined>((resolve) => {
						timeout = setTimeout(
							() => resolve(undefined),
							LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS,
						);
						timeout.unref();
					}),
				]);
				// Zero means an even newer observation already won.
				return outcome === 1 || outcome === 0 ? result.data : undefined;
			} finally {
				if (timeout) clearTimeout(timeout);
			}
		})()
			.catch(() => undefined)
			.finally(() => {
				inventoryPending = undefined;
			});
		return inventoryPending;
	};
	// Launch from Worker bootstrap. A small number of retries cover a Gateway
	// that is still starting without turning passive readiness into GPU scans.
	const attempts = [0, 5_000, 15_000, 30_000];
	const startedAt = Date.now();
	const checkStartupInventory = () => {
		const offset = attempts[0];
		if (
			!input.publishInventory ||
			stopped ||
			inventoryPending ||
			offset === undefined ||
			Date.now() < startedAt + offset
		)
			return;
		attempts.shift();
		void refreshInventory(shutdown.signal).then((observed) => {
			if (observed) attempts.length = 0;
		});
	};
	checkStartupInventory();
	const tick = () => {
		checkStartupInventory();
		if (stopped || pending) return;
		pending = (async () => {
			const raw = await input.claim(keys);
			if (!raw || raw.length > 512 || stopped) return;
			let request: LocalSemanticDiagnosticRequest;
			try {
				request = localSemanticDiagnosticRequestSchema.parse(JSON.parse(raw));
			} catch {
				return;
			}
			const now = Date.now();
			if (request.expiresAt <= now || request.expiresAt > now + 45_000) return;
			const signal = AbortSignal.any([
				shutdown.signal,
				AbortSignal.timeout(request.expiresAt - now),
			]);
			const gatewayDiagnostic = (
				input.probe ??
				((configuration, abort) =>
					probeLocalSemanticGateway(
						configuration,
						undefined,
						abort,
						input.captionSelection,
					))
			)(configured, signal);
			const [diagnostic, native, inventory] = await Promise.all([
				gatewayDiagnostic,
				input.nativeProbe?.(signal),
				refreshInventory(signal),
			]);
			if (stopped || signal.aborted) return;
			const result = localSemanticDiagnosticResultSchema.parse({
				version: "local-semantic-diagnostic-result-v1",
				requestId: request.requestId,
				connectionHash,
				profile: configured.profile,
				observedAt: Date.now(),
				diagnostic: { ...diagnostic, ...(native ? { native } : {}) },
			});
			await input.publish(
				keys,
				result,
				inventory
					? {
							organizationId: inventory.organizationId,
							observedAt: inventory.observedAt,
						}
					: undefined,
			);
		})()
			.catch(() => undefined)
			.finally(() => {
				pending = undefined;
			});
	};
	const interval = setInterval(tick, 1_000);
	interval.unref();
	return {
		stop: async () => {
			stopped = true;
			clearInterval(interval);
			shutdown.abort();
			if (!pending && !inventoryPending) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all([pending, inventoryPending]),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 1_000);
						timer.unref();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
	};
}

/** Choice uses its own capability channel and never upgrades an old worker report. */
export async function startLocalStoryChoiceDiagnostics(input: {
	env: Record<string, string | undefined>;
	initialized: boolean;
	captionModelHash?: string;
	captionSelection?: LocalCaptionTranslationSelection;
	claim(
		keys: ReturnType<typeof localStoryChoiceDiagnosticKeys>,
	): Promise<string | null>;
	publish(
		keys: ReturnType<typeof localStoryChoiceDiagnosticKeys>,
		result: LocalStoryChoiceDiagnosticResult,
	): Promise<unknown>;
	probe?: (
		config: LocalSemanticConfiguration,
		signal: AbortSignal,
	) => Promise<LocalStoryChoiceDiagnosticResult["diagnostic"]>;
}) {
	if (!input.initialized || input.env.BITOVP_LOCAL_STORY_CHOICE_ENABLED !== "1")
		return { stop: async () => {} };
	let config: ReturnType<typeof readLocalSemanticConfiguration>;
	try {
		config = readLocalSemanticConfiguration(input.env);
	} catch {
		/* Invalid configuration cannot advertise capability. */
	}
	if (!config) return { stop: async () => {} };
	const configured = config;
	const connectionHash = await localSemanticConnectionHash(
		config,
		input.captionModelHash,
	);
	const shutdown = new AbortController();
	let stopped = false;
	const lanes = (["runtime", "registry"] as const).map((mode) => {
		const keys = localStoryChoiceDiagnosticKeys(connectionHash, mode);
		const registryOnly = mode === "registry" ? true : undefined;
		let pending: Promise<unknown> | undefined;
		const tick = () => {
			if (stopped || pending) return;
			pending = (async () => {
				const raw = await input.claim(keys);
				if (!raw || raw.length > 512 || stopped) return;
				let request: LocalStoryChoiceDiagnosticRequest;
				try {
					request = localStoryChoiceDiagnosticRequestSchema.parse(
						JSON.parse(raw),
					);
				} catch {
					return;
				}
				const now = Date.now();
				if (
					request.registryOnly !== registryOnly ||
					request.expiresAt <= now ||
					request.expiresAt > now + 45_000
				)
					return;
				const signal = AbortSignal.any([
					shutdown.signal,
					AbortSignal.timeout(request.expiresAt - now),
				]);
				const diagnostic = registryOnly
					? await probeLocalStoryChoiceRegistry(configured, undefined, signal)
					: await (
							input.probe ??
							((configuration, abort) =>
								probeLocalStoryChoiceGateway(
									configuration,
									undefined,
									abort,
									input.captionSelection,
								))
						)(configured, signal);
				if (stopped || signal.aborted) return;
				await input.publish(
					keys,
					localStoryChoiceDiagnosticResultSchema.parse({
						version: "local-story-choice-diagnostic-result-v1",
						requestId: request.requestId,
						connectionHash,
						profile: configured.profile,
						...(registryOnly ? { registryOnly } : {}),
						observedAt: Date.now(),
						diagnostic,
					}),
				);
			})()
				.catch(() => undefined)
				.finally(() => {
					pending = undefined;
				});
		};
		const interval = setInterval(tick, 1_000);
		interval.unref();
		return { interval, pending: () => pending };
	});
	return {
		stop: async () => {
			stopped = true;
			for (const lane of lanes) clearInterval(lane.interval);
			shutdown.abort();
			const pending = lanes.map((lane) => lane.pending());
			if (!pending.some(Boolean)) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled(pending),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 1_000);
						timer.unref();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
	};
}

/** A separate channel; trusted bootstrap must supply a real initialized FLOW capability. */
export async function startLocalStoryFlowDiagnostics(input: {
	env: Record<string, string | undefined>;
	initialized: boolean;
	instanceId: string;
	capabilityHash: string;
	captionModelHash?: string;
	captionSelection?: LocalCaptionTranslationSelection;
	claim(
		keys: ReturnType<typeof localStoryFlowDiagnosticKeys>,
	): Promise<string | null>;
	publish(
		keys: ReturnType<typeof localStoryFlowDiagnosticKeys>,
		result: LocalStoryFlowDiagnosticResult,
	): Promise<unknown>;
	probe?: (
		config: LocalSemanticConfiguration,
		signal: AbortSignal,
	) => Promise<LocalSemanticDiagnosticResult["diagnostic"]>;
}) {
	if (
		!input.initialized ||
		localStoryFlowOperatorGate(input.env.BITOVP_LOCAL_STORY_FLOW_ENABLED) !==
			"ENABLED"
	)
		return { stop: async () => {} };
	const { instanceId, capabilityHash, captionSelection } = input;
	let configured: LocalSemanticConfiguration;
	let connectionHash: string;
	let keys: ReturnType<typeof localStoryFlowDiagnosticKeys>;
	try {
		const config = readLocalSemanticConfiguration(input.env);
		if (
			!config ||
			!localStoryFlowWorkerHeartbeatSchema.shape.instanceId.safeParse(
				instanceId,
			).success
		)
			return { stop: async () => {} };
		configured = config;
		connectionHash = await localSemanticConnectionHash(
			config,
			input.captionModelHash,
		);
		keys = localStoryFlowDiagnosticKeys(connectionHash, capabilityHash);
	} catch {
		return { stop: async () => {} };
	}
	const shutdown = new AbortController();
	let stopped = false;
	let pending: Promise<unknown> | undefined;
	const tick = () => {
		if (stopped || pending) return;
		pending = (async () => {
			const raw = await input.claim(keys);
			if (stopped || raw === null) return;
			const notBefore = Date.now();
			const request = parseLocalStoryFlowDiagnosticRequest(raw, {
				capabilityHash,
				now: notBefore,
			});
			const signal = AbortSignal.any([
				shutdown.signal,
				AbortSignal.timeout(request.expiresAt - notBefore),
			]);
			const diagnostic = await (
				input.probe ??
				((configuration, abort) =>
					probeLocalStoryFlowGateway(
						configuration,
						undefined,
						abort,
						captionSelection,
					))
			)(configured, signal);
			if (stopped || signal.aborted) return;
			const now = Date.now();
			const result = parseLocalStoryFlowDiagnosticResult(
				JSON.stringify({
					version: "local-story-flow-diagnostic-result-v1",
					requestId: request.requestId,
					connectionHash,
					capabilityHash,
					instanceId,
					profile: configured.profile,
					observedAt: now,
					diagnostic,
				}),
				{
					requestId: request.requestId,
					connectionHash,
					capabilityHash,
					instanceId,
					profile: configured.profile,
					now,
					notBefore,
					notAfter: request.expiresAt,
				},
			);
			await input.publish(keys, result);
		})()
			.catch(() => undefined)
			.finally(() => {
				pending = undefined;
			});
	};
	const interval = setInterval(tick, 1_000);
	interval.unref();
	return {
		stop: async () => {
			if (stopped) return;
			stopped = true;
			clearInterval(interval);
			shutdown.abort();
			if (!pending) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					pending,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 1_000);
						timer.unref();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
	};
}
