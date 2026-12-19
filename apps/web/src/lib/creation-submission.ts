import { z } from "zod";
import { ApiError, apiFetch } from "./api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
	canonicalCreateRequestJson,
	creationErrorCode,
} from "./creation-submission-contract";
import { canonicalJson, sha256 } from "./creation-submission-digest";

type SubmissionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type CreationSeed = { createdAt: number; nonce: string };
export type CreationBody = (seed: CreationSeed, snapshot: unknown) => unknown;
export type CreationCompatibility = {
	currentLiveWizard?: true;
	reservedLive?: boolean;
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
		readonly reason:
			| "storage"
			| "pendingLimit"
			| "response"
			| "legacyReceipt"
			| "pendingReservation",
	) {
		super(reason);
	}
}

const baseSchema = z.object({ id: z.uuid(), createdAt: z.number().finite() });
const pendingSchema = baseSchema.extend({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	nonce: z.string().regex(/^[a-f0-9]{32}$/),
	requestKey: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
	format: z.literal("effective-template").optional(),
	currentLiveWizard: z.literal(true).optional(),
	// A digest of the final wire request (after template expansion) is enough
	// to retrieve the original channel even if the draft or key status changed.
	reservedDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	lookupMiss: z.literal(true).optional(),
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
	}: {
		storage: SubmissionStorage;
		send?: (path: string, init: RequestInit) => Promise<unknown>;
		beforeSend?: () => void;
		headers?: Record<string, string>;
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
	async function sendRequest(
		receipt: PendingCreation,
		body: unknown,
		replayOnly = false,
	) {
		const digest = replayOnly
			? await sha256(canonicalCreateRequestJson(body))
			: undefined;
		beforeSend?.();
		return send(endpoint, {
			method: replayOnly ? "GET" : "POST",
			headers: {
				...headers,
				"Idempotency-Key": receipt.requestKey,
				...(digest && { [CREATE_REQUEST_DIGEST_HEADER]: digest }),
			},
			...(replayOnly ? { cache: "no-store" } : { body: JSON.stringify(body) }),
		});
	}
	function reservedReceipt() {
		return scope[2] === "live"
			? read().pending.find((item) => item.reservedDigest)
			: undefined;
	}
	function forgetReservation(receipt: PendingCreation, accepted: boolean) {
		const current = read();
		const item = current.pending.find(
			(entry) => entry.requestKey === receipt.requestKey,
		);
		if (!item || item.reservedDigest !== receipt.reservedDigest) return;
		if (accepted) {
			current.pending = current.pending.filter((entry) => entry !== item);
			if (current.pending.length === 0) {
				storage.removeItem(storageKey);
				return;
			}
		} else {
			delete item.reservedDigest;
			delete item.lookupMiss;
		}
		write(current);
	}
	return {
		needsReservationLookup() {
			const receipt = reservedReceipt();
			return Boolean(receipt && !receipt.lookupMiss);
		},
		async recoverReservedLive() {
			const receipt = reservedReceipt();
			if (!receipt) throw new CreationSubmissionError("response");
			beforeSend?.();
			try {
				const result = z.object({ id: z.uuid() }).safeParse(
					await send(endpoint, {
						method: "POST",
						headers: { ...headers, "Idempotency-Key": receipt.requestKey },
						body: JSON.stringify({
							mode: "inspectLiveCreation",
							requestDigest: receipt.reservedDigest,
						}),
					}),
				);
				if (!result.success) throw new CreationSubmissionError("response");
				forgetReservation(receipt, true);
				return result.data;
			} catch (error) {
				// A miss can race the initial commit. Permit only an identical,
				// reviewed retry with the original request key.
				if (creationErrorCode(error) === CREATE_REQUEST_NOT_FOUND) {
					const current = read();
					const item = current.pending.find(
						(entry) => entry.requestKey === receipt.requestKey,
					);
					if (item && item.reservedDigest === receipt.reservedDigest) {
						item.lookupMiss = true;
						write(current);
					}
					throw new CreationSubmissionError("pendingReservation");
				}
				throw error;
			}
		},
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
		submit<T>(
			intent: unknown,
			buildBody?: CreationBody,
			compatibility?: CreationCompatibility,
		): Promise<T> {
			try {
				const serialized = canonicalJson(intent);
				const flightKey = `${storageKey}:${serialized}`;
				let flights = inFlight.get(storage);
				if (!flights) {
					flights = new Map();
					inFlight.set(storage, flights);
				}
				const active = flights.get(flightKey);
				if (active) return active as Promise<T>;
				const initial = read();
				if (!initial.base) {
					initial.base = { id: crypto.randomUUID(), createdAt: Date.now() };
					write(initial);
				}
				const base = initial.base;
				const operation = (async () => {
					const digest = await sha256(serialized);
					const outstanding = reservedReceipt();
					if (
						outstanding &&
						(outstanding.digest !== digest ||
							!compatibility?.reservedLive ||
							!outstanding.lookupMiss)
					)
						throw new CreationSubmissionError("pendingReservation");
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
								requestKey,
								nonce,
								...(compatibility?.currentLiveWizard
									? { currentLiveWizard: true as const }
									: compatibility && { format: "effective-template" as const }),
							};
							write({ ...current, pending: [...current.pending, pending] });
						}
					}
					if (!foundReplay) {
						const payload = build
							? build(pending, JSON.parse(serialized))
							: JSON.parse(serialized);
						const reserved = scope[2] === "live" && compatibility?.reservedLive;
						if (reserved) {
							const fingerprint = await sha256(
								canonicalCreateRequestJson(payload),
							);
							const state = read();
							const pendingKey = pending.requestKey;
							const target = state.pending.find(
								(item) => item.requestKey === pendingKey,
							);
							if (
								!target ||
								state.pending.some(
									(item) =>
										item.reservedDigest &&
										(item !== target ||
											item.reservedDigest !== fingerprint ||
											!item.lookupMiss),
								)
							)
								throw new CreationSubmissionError("pendingReservation");
							target.reservedDigest = fingerprint;
							delete target.lookupMiss;
							write(state);
							pending = target;
						}
						try {
							result = await sendRequest(pending, payload, replayOnly);
						} catch (error) {
							// Only an explicit rejection of the initial request is conclusive.
							// Disconnects and provider timeouts retain the receipt.
							if (
								reserved &&
								!outstanding &&
								error instanceof ApiError &&
								[400, 403, 404, 409, 422].includes(error.status) &&
								creationErrorCode(error) !== "CREATE_REQUEST_CONFLICT"
							)
								forgetReservation(pending, false);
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
