import { z } from "zod";
import { ApiError, apiFetch } from "./api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
	canonicalCreateRequestJson,
	creationErrorCode,
} from "./creation-submission-contract";

type SubmissionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type CreationSeed = { createdAt: number; nonce: string };
export type CreationBody = (seed: CreationSeed, snapshot: unknown) => unknown;
export type CreationCompatibility = {
	currentLiveWizard?: true;
	legacy?: {
		intent: unknown;
		request(seed: CreationSeed): {
			body: unknown;
			replayOnly: boolean;
			restoredNameBody?: unknown;
		};
		lookupWithheldPreset?: boolean;
	};
};
export class CreationSubmissionError extends Error {
	constructor(
		readonly reason: "storage" | "pendingLimit" | "response" | "legacyReceipt",
	) {
		super(reason);
	}
}

const baseSchema = z.object({ id: z.uuid(), createdAt: z.number().finite() });
const receiptSealSchema = z.strictObject({
	batch: z.string().regex(/^[a-f0-9]{32}$/),
	requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CreationReceiptSeal = z.infer<typeof receiptSealSchema>;
export type SealedCreationReceipt =
	| { intentDigest: string; status: "accepted"; resourceId: string }
	| { intentDigest: string; status: "pending"; requestSha256: string }
	| { intentDigest: string; status: "gone" };

const pendingSchema = baseSchema.extend({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	nonce: z.string().regex(/^[a-f0-9]{32}$/),
	requestKey: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
	format: z.literal("effective-template").optional(),
	currentLiveWizard: z.literal(true).optional(),
	seal: receiptSealSchema.optional(),
});
const stateSchema = z.object({
	version: z.literal(1),
	base: baseSchema.optional(),
	formSeed: baseSchema.optional(),
	pending: z.array(pendingSchema).max(100),
});
type SubmissionState = z.infer<typeof stateSchema>;
type PendingCreation = z.infer<typeof pendingSchema>;
const inFlight = new WeakMap<object, Map<string, Promise<unknown>>>();

function canonicalJson(value: unknown): string {
	const normalized: unknown = JSON.parse(JSON.stringify(value));
	const sort = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(sort);
		if (node !== null && typeof node === "object")
			return Object.fromEntries(
				Object.entries(node)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([key, entry]) => [key, sort(entry)]),
			);
		return node;
	};
	return JSON.stringify(sort(normalized));
}

async function sha256(value: string) {
	const bytes = new TextEncoder().encode(value);
	return Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}

export function creationIntentDigest(intent: unknown) {
	return sha256(canonicalJson(intent));
}

/** Persist only request digests and random seed metadata, never plans or credentials.
 * Each browser tab owns its session storage; independent tabs create independent intents.
 */
export function createSubmissionClient(
	scope: readonly string[],
	{
		storage,
		send = apiFetch,
		beforeSend,
		headers = {},
		preparedSeed,
	}: {
		storage: SubmissionStorage;
		send?: (path: string, init: RequestInit) => Promise<unknown>;
		beforeSend?: () => void;
		headers?: Record<string, string>;
		/** Bind sequential submissions to the seed displayed by a batch preview. */
		preparedSeed?: CreationSeed;
	},
) {
	const storageKey = `bitovp.creation-intent:${JSON.stringify(scope)}`;
	const endpoint =
		scope[2] === "live" ? "/api/live-channels" : "/api/encoding-jobs";
	function read(): SubmissionState {
		try {
			const saved = storage.getItem(storageKey);
			return saved === null
				? { version: 1, pending: [] }
				: stateSchema.parse(JSON.parse(saved));
		} catch {
			// A damaged receipt cannot safely be replaced with a new request key.
			throw new CreationSubmissionError("storage");
		}
	}
	function write(state: SubmissionState) {
		try {
			storage.setItem(storageKey, JSON.stringify(state));
		} catch {
			throw new CreationSubmissionError("storage");
		}
	}
	function lookupReceipt(receipt: PendingCreation, requestSha256: string) {
		beforeSend?.();
		return send(endpoint, {
			method: "GET",
			cache: "no-store",
			headers: {
				...headers,
				"Idempotency-Key": receipt.requestKey,
				[CREATE_REQUEST_DIGEST_HEADER]: requestSha256,
			},
		});
	}

	async function sendRequest(
		receipt: PendingCreation,
		body: unknown,
		replayOnly = false,
	) {
		if (replayOnly)
			return lookupReceipt(
				receipt,
				await sha256(canonicalCreateRequestJson(body)),
			);
		beforeSend?.();
		return send(endpoint, {
			method: "POST",
			headers: { ...headers, "Idempotency-Key": receipt.requestKey },
			body: JSON.stringify(body),
		});
	}
	return {
		hasPendingLegacyLiveRequest(): boolean {
			return read().pending.some((receipt) => !receipt.currentLiveWizard);
		},
		getSeed(): CreationSeed {
			const state = read();
			if (!state.formSeed) {
				const source = state.pending[0] ??
					state.base ?? { id: crypto.randomUUID(), createdAt: Date.now() };
				state.formSeed = { id: source.id, createdAt: source.createdAt };
				if (!state.base && state.pending.length === 0)
					state.base = state.formSeed;
				write(state);
			}
			return {
				createdAt: state.formSeed.createdAt,
				nonce: state.formSeed.id.replaceAll("-", ""),
			};
		},
		async recoverSealed(batch: string): Promise<SealedCreationReceipt[]> {
			const recovered: SealedCreationReceipt[] = [];
			for (const entry of read().pending) {
				if (entry.seal?.batch !== batch) continue;
				const { requestSha256 } = entry.seal;
				const intentDigest = entry.digest;
				try {
					const response = z
						.object({ id: z.uuid() })
						.safeParse(await lookupReceipt(entry, requestSha256));
					if (!response.success) throw new CreationSubmissionError("response");
					recovered.push({
						intentDigest,
						status: "accepted",
						resourceId: response.data.id,
					});
				} catch (error) {
					const code = creationErrorCode(error);
					if (code === CREATE_REQUEST_NOT_FOUND) {
						recovered.push({ intentDigest, status: "pending", requestSha256 });
						continue;
					}
					if (code === "CREATE_REQUEST_GONE") {
						recovered.push({ intentDigest, status: "gone" });
						continue;
					}
					throw error;
				}
			}
			// Keep the seal available if the page reloads before an accepted
			// receipt has been shown. Future lookups remain read-only.
			return recovered;
		},

		submit<T>(
			intent: unknown,
			buildBody?: CreationBody,
			compatibility?: CreationCompatibility,
			receiptSeal?: CreationReceiptSeal,
		): Promise<T> {
			try {
				const serialized = canonicalJson(intent);
				const seal = receiptSeal
					? receiptSealSchema.parse(receiptSeal)
					: undefined;
				const flightKey = `${storageKey}:${serialized}`;
				let flights = inFlight.get(storage);
				if (!flights) {
					flights = new Map();
					inFlight.set(storage, flights);
				}
				const active = flights.get(flightKey);
				if (active) return active as Promise<T>;
				const initial = read();
				const preparedBase = preparedSeed
					? baseSchema.parse({
							id: preparedSeed.nonce.replace(
								/^([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/u,
								"$1-$2-$3-$4-$5",
							),
							createdAt: preparedSeed.createdAt,
						})
					: undefined;
				if (
					preparedBase &&
					initial.base &&
					(initial.base.id !== preparedBase.id ||
						initial.base.createdAt !== preparedBase.createdAt)
				) {
					throw new CreationSubmissionError("storage");
				}
				if (!initial.base) {
					// An acknowledged row clears the local receipt. The next row of
					// the same preview still uses the reviewed output namespace.
					initial.base = preparedBase ?? {
						id: crypto.randomUUID(),
						createdAt: Date.now(),
					};
					write(initial);
				}
				const base = initial.base;
				const operation = (async () => {
					const digest = await sha256(serialized);
					let current = read();
					let pending = current.pending.find(
						(entry) => entry.digest === digest,
					);
					let build = buildBody;
					let replayOnly = false;
					let result: unknown;
					let foundReplay = false;
					const older = current.pending.filter((entry) => !entry.format);
					const legacy = compatibility?.legacy;
					if (!pending && legacy && older.length) {
						const legacyDigest = await sha256(canonicalJson(legacy.intent));
						pending = older.find((entry) => entry.digest === legacyDigest);
						if (legacy.lookupWithheldPreset) {
							// Re-entering the original protected path can recreate
							// the old intent exactly. Even an exact match may only
							// recover an accepted receipt, never submit the old plan.
							for (const receipt of pending ? [pending] : older) {
								const { body, restoredNameBody } = legacy.request(receipt);
								const candidates =
									restoredNameBody === undefined
										? [body]
										: [body, restoredNameBody];
								for (const candidate of candidates) {
									try {
										result = await sendRequest(receipt, candidate, true);
										pending = receipt;
										foundReplay = true;
										break;
									} catch (error) {
										const code = creationErrorCode(error);
										if (
											code !== CREATE_REQUEST_NOT_FOUND &&
											code !== "CREATE_REQUEST_CONFLICT"
										)
											throw error;
									}
								}
								if (foundReplay) break;
							}
							// A different stored digest can be an effect of projection,
							// not proof that the operator initiated a new request.
							if (!foundReplay)
								throw new CreationSubmissionError("legacyReceipt");
						} else if (pending) {
							const request = legacy.request(pending);
							build = () => request.body;
							replayOnly = request.replayOnly;
						}
					}
					if (!pending) {
						if (current.pending.length >= 100)
							throw new CreationSubmissionError("pendingLimit");
						const requestKey = await sha256(`${base.id}:${digest}`);
						const nonce = requestKey.slice(0, 32);
						// Other intents can finish hashing while this one derives its seed.
						current = read();
						pending = current.pending.find((entry) => entry.digest === digest);
						if (!pending) {
							if (current.pending.length >= 100)
								throw new CreationSubmissionError("pendingLimit");
							pending = {
								...base,
								digest,
								...(seal ? { seal } : {}),
								requestKey,
								nonce,
								...(compatibility?.currentLiveWizard
									? { currentLiveWizard: true as const }
									: compatibility && { format: "effective-template" as const }),
							};
							write({ ...current, pending: [...current.pending, pending] });
						}
					}
					if (
						seal &&
						(pending.seal?.batch !== seal.batch ||
							pending.seal.requestSha256 !== seal.requestSha256)
					) {
						throw new ApiError(
							409,
							"Earlier work order receipt is unresolved",
							{
								code: "WORK_ORDER_RECEIPT_PENDING",
							},
						);
					}
					if (!foundReplay) {
						const payload = build
							? build(pending, JSON.parse(serialized))
							: JSON.parse(serialized);
						try {
							result = await sendRequest(pending, payload, replayOnly);
						} catch (error) {
							if (
								replayOnly &&
								creationErrorCode(error) === CREATE_REQUEST_NOT_FOUND
							)
								throw new CreationSubmissionError("response");
							throw error;
						}
					}
					if (!z.object({ id: z.uuid() }).safeParse(result).success)
						throw new CreationSubmissionError(
							foundReplay ? "legacyReceipt" : "response",
						);
					flights.delete(flightKey);
					const anotherActive = [...flights.keys()].some((key) =>
						key.startsWith(`${storageKey}:`),
					);
					try {
						const latest = read();
						latest.pending = latest.pending.filter(
							(entry) =>
								entry.digest !== pending.digest ||
								entry.requestKey !== pending.requestKey,
						);
						if (!anotherActive && latest.base?.id === pending.id)
							delete latest.base;
						if (!anotherActive && latest.pending.length === 0)
							delete latest.formSeed;
						if (latest.pending.length === 0 && !latest.base)
							storage.removeItem(storageKey);
						else write(latest);
					} catch {
						// The create is confirmed. Keep the old receipt for a safe replay if cleanup fails.
					}
					return result as T;
				})();
				flights.set(flightKey, operation);
				void operation
					.finally(() => {
						if (flights.get(flightKey) === operation) flights.delete(flightKey);
						if (
							![...flights.keys()].some((key) =>
								key.startsWith(`${storageKey}:`),
							)
						) {
							try {
								const latest = read();
								if (
									latest.pending.length === 0 &&
									latest.base?.id === base.id
								) {
									delete latest.base;
									// A mounted template still displays this form's generated name.
									if (latest.formSeed) write(latest);
									else storage.removeItem(storageKey);
								}
							} catch {
								// Pending request metadata remains intact when browser storage is unavailable.
							}
						}
					})
					.catch(() => {});
				return operation;
			} catch (error) {
				return Promise.reject(error);
			}
		},
	};
}
