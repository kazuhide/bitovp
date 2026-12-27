import { z } from "zod";
import { ApiError, apiFetch } from "./api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
	canonicalCreateRequestJson,
	creationErrorCode,
} from "./creation-submission-contract";
import {
	canonicalJson,
	sha256,
	synchronousSha256,
} from "./creation-submission-digest";
import { confirmedLiveRequest } from "./live-mirror-confirmation";

type SubmissionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type CreationSeed = { createdAt: number; nonce: string };
export type CreationBody = (seed: CreationSeed, snapshot: unknown) => unknown;
export type CreationCompatibility = {
	liveMirrorConfirmation?: string;
	currentLiveWizard?: true;
	/** A normal Live wizard creation must be recoverable even without a reserved key. */
	protectWizard?: true;
	reservedLive?: boolean;
	dedicatedRelay?: "launch" | "retry" | "separate";
	/** Only when both forms normalize to exactly the same Live plan. */
	equivalentLiveRequest?: unknown;
	generatedParent?: string;
	draftDigest?: string;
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
export type LiveReceiptMetadata = {
	generatedParent?: string;
	draftDigest?: string;
	matchesLegacyWizard?: boolean;
};
export class CreationSubmissionError extends Error {
	constructor(
		readonly reason:
			| "storage"
			| "pendingLimit"
			| "response"
			| "legacyReceipt"
			| "legacyRelay"
			| "removedReceipt"
			| "pendingReservation",
		readonly removed?: LiveReceiptMetadata,
	) {
		super(reason);
	}
}

const baseSchema = z.object({ id: z.uuid(), createdAt: z.number().finite() });
const liveDraft = z.object({
	generatedParent: z
		.string()
		.regex(/^live\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
		.optional(),
	draftDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});
const pendingSchema = baseSchema.extend({
	...liveDraft.shape,
	currentLiveReceipt: z.literal(true).optional(),
	spent: z.literal(true).optional(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	nonce: z.string().regex(/^[a-f0-9]{32}$/),
	requestKey: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
	format: z.literal("effective-template").optional(),
	currentLiveWizard: z.literal(true).optional(),
	wizardDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	// A digest of the final wire request (after template expansion) is enough
	// to retrieve the original channel even if the draft or key status changed.
	reservedDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	// The old request used a prefix. An explicit retry publishes at /
	// with the same key. Either body could win the commit race.
	relayRetryDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	lookupMiss: z.literal(true).optional(),
	relayRejected: z.literal(true).optional(),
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
const freshBase = () => ({ id: crypto.randomUUID(), createdAt: Date.now() });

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
		freshWizard = false,
		confirmation?: string,
	) {
		const digest = replayOnly
			? await sha256(canonicalCreateRequestJson(body))
			: undefined;
		try {
			beforeSend?.();
		} catch (error) {
			// The final synchronous form/session check ran before transport.
			// A fresh local abort has no server outcome to look up.
			if (freshWizard) forgetReservation(receipt, true);
			throw error;
		}
		return send(endpoint, {
			method: replayOnly ? "GET" : "POST",
			headers: {
				...headers,
				"Idempotency-Key": receipt.requestKey,
				...(digest && { [CREATE_REQUEST_DIGEST_HEADER]: digest }),
			},
			...(replayOnly
				? { cache: "no-store" }
				: {
						body: JSON.stringify(
							live ? confirmedLiveRequest(body, confirmation) : body,
						),
					}),
		});
	}
	const live = scope[2] === "live";
	const template = live && scope[3]?.startsWith("template:");
	const wizard = live && scope[3]?.startsWith("wizard:");
	function legacyLiveReceipts(entries: PendingCreation[]) {
		return live
			? entries.filter(
					(item) =>
						!item.currentLiveReceipt &&
						!item.reservedDigest &&
						!item.spent &&
						!item.format,
				)
			: [];
	}
	function reservedReceipt() {
		return live
			? read().pending.find((item) => item.reservedDigest && !item.spent)
			: undefined;
	}
	function metadata(
		receipt: PendingCreation,
		matchesLegacyWizard = false,
	): LiveReceiptMetadata {
		return {
			...(matchesLegacyWizard && { matchesLegacyWizard: true }),
			...(receipt.generatedParent && {
				generatedParent: receipt.generatedParent,
			}),
			...(receipt.draftDigest && { draftDigest: receipt.draftDigest }),
		};
	}
	function recordDeletion(
		receipt: PendingCreation,
		error: unknown,
		matchesLegacyWizard = false,
	) {
		// A missing receipt can race creation. Only the server's positive
		// deletion acknowledgment retires a key, and it stays spent on reload.
		if (
			!live ||
			!(error instanceof ApiError) ||
			error.status !== 410 ||
			creationErrorCode(error) !== "CREATE_REQUEST_GONE"
		)
			return;
		const current = read();
		const item = current.pending.find(
			(entry) =>
				entry.requestKey === receipt.requestKey &&
				entry.digest === receipt.digest,
		);
		if (item) {
			item.spent = true;
			delete item.reservedDigest;
			delete item.lookupMiss;
			delete item.relayRetryDigest;
			delete item.relayRejected;
			// A channel deletion leaves objects in storage. Keep the submitted
			// folder and draft binding alongside the spent request key.
			write(current);
		}
		throw new CreationSubmissionError(
			"removedReceipt",
			metadata(receipt, matchesLegacyWizard),
		);
	}
	// A confirmed lookup ends the same creation as a successful POST.
	// Other pending or spent receipts retain their own original keys.
	function retireCreation(
		state: SubmissionState,
		receipt: PendingCreation,
		recovered = false,
	) {
		const active = [...(inFlight.get(storage)?.keys() ?? [])].some((key) =>
			key.startsWith(`${storageKey}:`),
		);
		state.pending = state.pending.filter(
			(entry) =>
				entry.digest !== receipt.digest ||
				entry.requestKey !== receipt.requestKey,
		);
		// Another client may have verified the receipt before the POST
		// returned. A reload must not derive this already accepted key again.
		if ((recovered || !active) && state.base?.id === receipt.id)
			delete state.base;
		if (!active && state.pending.length === 0) delete state.formSeed;
		if (state.pending.length === 0 && !state.base)
			storage.removeItem(storageKey);
		else write(state);
	}
	function forgetReservation(receipt: PendingCreation, accepted: boolean) {
		const current = read();
		const item = current.pending.find(
			(entry) => entry.requestKey === receipt.requestKey,
		);
		if (!item || item.spent || item.reservedDigest !== receipt.reservedDigest)
			return;
		if (accepted) return retireCreation(current, item, true);
		delete item.reservedDigest;
		delete item.lookupMiss;
		write(current);
	}
	function checkWizardRetry(
		state: SubmissionState,
		digest: string,
		strict: boolean,
	) {
		if (!wizard) return;
		const outstanding = state.pending.filter((item) => !item.spent);
		// Also protect a pending normal creation if the editor subsequently
		// switched to JSON. Dedicated import/copy compatibility stays separate.
		if (!strict) {
			if (outstanding.some((item) => item.wizardDigest))
				throw new CreationSubmissionError("pendingReservation");
			return;
		}
		if (
			outstanding.length > 1 ||
			outstanding.some((item) => item.digest !== digest || !item.lookupMiss)
		)
			throw new CreationSubmissionError("pendingReservation");
	}
	return {
		liveWizardRequests() {
			return wizard
				? read()
						.pending.filter((item) => !item.spent)
						.map((item) => ({
							requestKey: item.requestKey,
							lookupMiss: item.lookupMiss === true,
							kind: item.reservedDigest
								? ("reserved" as const)
								: item.currentLiveReceipt
									? ("ordinary" as const)
									: ("legacy" as const),
						}))
				: [];
		},
		canInspectSingleLegacyWizard() {
			return Boolean(wizard && legacyLiveReceipts(read().pending).length === 1);
		},
		canStartSeparateRelay() {
			const previous = legacyLiveReceipts(read().pending);
			return Boolean(
				template &&
					previous.length &&
					previous.every((item) => item.relayRejected),
			);
		},
		canRetryLegacyRelay() {
			return (
				!!template &&
				legacyLiveReceipts(read().pending).some((item) => item.lookupMiss)
			);
		},
		hasLegacyLiveReceipt() {
			return legacyLiveReceipts(read().pending).length > 0;
		},
		hasReservationReceipt() {
			return Boolean(reservedReceipt());
		},
		needsReservationLookup() {
			const receipt = reservedReceipt();
			return Boolean(receipt && !receipt.lookupMiss);
		},
		async recoverReservedLive(
			intent?: unknown,
			build?: CreationBody,
			equivalentLiveRequest?: unknown,
			relayRootBuild?: CreationBody,
			wizardRequestKey?: string,
		) {
			let buildRoot: (() => unknown) | undefined;
			let matchesLegacyWizard = false;
			let receipt = reservedReceipt();
			let requestDigest = receipt?.reservedDigest;
			if (wizardRequestKey !== undefined) {
				const selected = wizard
					? read().pending.filter(
							(item) => item.requestKey === wizardRequestKey,
						)
					: [];
				receipt = selected[0];
				if (selected.length !== 1 || !receipt || receipt.spent || build)
					throw new CreationSubmissionError("pendingReservation");
				requestDigest = receipt.reservedDigest ?? receipt.wizardDigest;
				if (!requestDigest) {
					// An older wizard kept only the intent hash. JSON.stringify orders
					// integer keys numerically, while the server orders them lexically.
					// Without an exact match we can only inspect the stored hash.
					requestDigest = receipt.digest;
					for (const candidate of [intent, equivalentLiveRequest]) {
						if (candidate === undefined) continue;
						const serialized = canonicalJson(candidate);
						if ((await sha256(serialized)) !== receipt.digest) continue;
						requestDigest = await sha256(
							canonicalCreateRequestJson(JSON.parse(serialized)),
						);
						matchesLegacyWizard = true;
						break;
					}
				}
			}
			if (wizard && receipt?.reservedDigest && !receipt.currentLiveReceipt) {
				// The first version with wire digests did not bind the generated
				// folder or draft. Only a matching current request can supply them.
				for (const candidate of [intent, equivalentLiveRequest]) {
					if (candidate === undefined) continue;
					const snapshot = JSON.parse(canonicalJson(candidate));
					if (
						(await sha256(canonicalCreateRequestJson(snapshot))) ===
						receipt.reservedDigest
					) {
						matchesLegacyWizard = true;
						break;
					}
				}
			}
			if (!receipt) {
				// Older receipts retained an intent digest only. Template output
				// expansion must use the exact matching intent and its old nonce.
				// The wizard used its request body directly, so the server can
				// also confirm a lone stored digest without a restored draft.
				const older = legacyLiveReceipts(read().pending);
				if (intent === undefined && wizard && older.length === 1) {
					receipt = older[0];
					requestDigest = receipt?.digest;
				} else if (intent !== undefined && (!template || build)) {
					for (const candidate of [intent, equivalentLiveRequest]) {
						if (candidate === undefined) continue;
						const serialized = canonicalJson(candidate);
						const digest = await sha256(serialized);
						receipt = older.find((item) => item.digest === digest);
						if (!receipt) continue;
						const snapshot = JSON.parse(serialized);
						const selected = receipt;
						if (wizard && !build) matchesLegacyWizard = true;
						if (template && relayRootBuild)
							buildRoot = () => relayRootBuild(selected, snapshot);
						const wire = build ? build(selected, snapshot) : snapshot;
						requestDigest = await sha256(canonicalCreateRequestJson(wire));
						break;
					}
				}
			}
			if (!receipt || !requestDigest)
				throw new CreationSubmissionError(
					template ? "legacyRelay" : "pendingReservation",
				);
			const previous = receipt;
			const inspect = (digest: string) => {
				beforeSend?.();
				return send(endpoint, {
					method: "POST",
					headers: { ...headers, "Idempotency-Key": previous.requestKey },
					body: JSON.stringify({
						mode: "inspectLiveCreation",
						requestDigest: digest,
					}),
				});
			};
			try {
				const result = z.object({ id: z.uuid() }).safeParse(
					await inspect(requestDigest).catch(async (error) => {
						// Some versions kept the fixed relay root without recording
						// its wire digest. Inspect that representation only after an
						// authenticated digest conflict, always with the original key.
						if (
							error instanceof ApiError &&
							error.status === 409 &&
							creationErrorCode(error) === "CREATE_REQUEST_CONFLICT"
						) {
							const rootDigest =
								previous.relayRetryDigest ??
								(buildRoot
									? await sha256(canonicalCreateRequestJson(buildRoot()))
									: undefined);
							if (rootDigest && rootDigest !== requestDigest)
								return inspect(rootDigest);
						}
						throw error;
					}),
				);
				if (!result.success) throw new CreationSubmissionError("response");
				if (wizardRequestKey !== undefined) beforeSend?.();
				forgetReservation(receipt, true);
				return { ...result.data, ...metadata(receipt, matchesLegacyWizard) };
			} catch (error) {
				if (wizardRequestKey !== undefined) beforeSend?.();
				recordDeletion(receipt, error, matchesLegacyWizard);
				// A miss can race the initial commit. Permit only an identical,
				// reviewed retry with the original request key.
				if (
					(previous.reservedDigest ||
						template ||
						wizardRequestKey !== undefined) &&
					error instanceof ApiError &&
					error.status === 404 &&
					creationErrorCode(error) === CREATE_REQUEST_NOT_FOUND
				) {
					const current = read();
					const item = current.pending.find(
						(entry) => entry.requestKey === previous.requestKey,
					);
					if (
						item &&
						!item.spent &&
						item.reservedDigest === previous.reservedDigest &&
						item.relayRetryDigest === previous.relayRetryDigest
					) {
						item.lookupMiss = true;
						write(current);
					}
					throw new CreationSubmissionError("pendingReservation");
				}
				throw error;
			}
		},
		hasPendingLegacyLiveRequest(): boolean {
			return read().pending.some(
				(receipt) => !receipt.spent && !receipt.currentLiveWizard,
			);
		},
		// The preview must show the final nonce, which is derived from the
		// entire intent. Reading this preview never allocates a paid receipt.
		previewLiveTemplate(intent: unknown, build: CreationBody) {
			if (!template) return;
			const { base, pending } = read();
			const wire = canonicalJson(intent);
			const digest = synchronousSha256(wire);
			const stored = pending.find((item) => item.digest === digest);
			const seed =
				stored ??
				(base && {
					createdAt: base.createdAt,
					nonce: synchronousSha256(base.id + ":" + digest).slice(0, 32),
				});
			return seed ? build(seed, JSON.parse(wire)) : undefined;
		},
		getSeed(): CreationSeed {
			const state = read();
			if (!state.formSeed || (template && !state.base)) {
				// A successful launch retires its base even if another receipt
				// keeps the form's name and date. Never derive a new preview
				// from that retired base. Exact retries use their stored nonce.
				if (template) state.base ??= freshBase();
				const source = state.pending[0] ?? state.base ?? freshBase();
				state.formSeed ??= { id: source.id, createdAt: source.createdAt };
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
					initial.base = freshBase();
					write(initial);
				}
				const base = initial.base;
				const operation = (async () => {
					let wire = serialized;
					let digest = await sha256(serialized);
					if (
						live &&
						!buildBody &&
						compatibility?.equivalentLiveRequest !== undefined
					) {
						const alternate = canonicalJson(
							compatibility.equivalentLiveRequest,
						);
						const alternateDigest = await sha256(alternate);
						const current = read().pending;
						const matching = current.find(
							(item) => item.digest === alternateDigest,
						);
						if (
							matching &&
							(matching.reservedDigest ||
								!current.some((item) => item.digest === digest))
						) {
							digest = alternateDigest;
							wire = alternate;
						}
					}
					const protect = !!(
						wizard &&
						!buildBody &&
						compatibility?.protectWizard
					);
					const wizardDigest = protect
						? await sha256(canonicalCreateRequestJson(JSON.parse(wire)))
						: undefined;
					const outstanding = reservedReceipt();
					if (
						outstanding &&
						(outstanding.digest !== digest ||
							!compatibility?.reservedLive ||
							!outstanding.lookupMiss)
					)
						throw new CreationSubmissionError("pendingReservation");
					let current = read();
					checkWizardRetry(current, digest, protect);
					let fresh = false;
					let pending = current.pending.find(
						(entry) => entry.digest === digest,
					);
					if (pending?.spent)
						throw new CreationSubmissionError(
							"removedReceipt",
							metadata(pending),
						);
					const relayRetry =
						template && compatibility?.dedicatedRelay === "retry";
					if (template) {
						const previous = legacyLiveReceipts(current.pending);
						if (relayRetry) {
							if (!pending?.lookupMiss || !previous.includes(pending))
								throw new CreationSubmissionError("legacyRelay");
						} else if (compatibility?.dedicatedRelay === "separate") {
							// A rejected relay retains its inspection key. A prefix-only
							// change cannot create a separate intent at the same root.
							const first = previous[0];
							if (
								!buildBody ||
								!first ||
								previous.some((entry) => !entry.relayRejected) ||
								(pending && previous.includes(pending))
							)
								throw new CreationSubmissionError("legacyRelay");
							const next = await sha256(
								canonicalCreateRequestJson(buildBody(first, JSON.parse(wire))),
							);
							if (previous.some((entry) => entry.relayRetryDigest === next))
								throw new CreationSubmissionError("legacyRelay");
						} else if (
							previous.length &&
							((compatibility?.dedicatedRelay &&
								!pending?.currentLiveReceipt) ||
								(compatibility?.reservedLive && !pending))
						) {
							throw new CreationSubmissionError("legacyRelay");
						}
					}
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
						checkWizardRetry(current, digest, protect);
						pending = current.pending.find((entry) => entry.digest === digest);
						if (!pending) {
							if (current.pending.length >= 100)
								throw new CreationSubmissionError("pendingLimit");
							fresh = true;
							pending = {
								...base,
								digest,
								requestKey,
								nonce,
								...(live && { currentLiveReceipt: true as const }),
								...(compatibility?.currentLiveWizard
									? { currentLiveWizard: true as const }
									: compatibility && { format: "effective-template" as const }),
							};
							// One durable write before dispatch, including the wire hash.
							// A quota failure cannot strand a partial wizard receipt.
							if (protect && wizardDigest) {
								const draft = liveDraft.safeParse(compatibility);
								if (!draft.success)
									throw new CreationSubmissionError("storage");
								Object.assign(pending, draft.data);
								if (compatibility?.reservedLive)
									pending.reservedDigest = wizardDigest;
								else pending.wizardDigest = wizardDigest;
							}
							write({ ...current, pending: [...current.pending, pending] });
						}
					}
					if (!foundReplay) {
						const payload = build
							? build(pending, JSON.parse(wire))
							: JSON.parse(wire);
						const reserved = live && compatibility?.reservedLive && !relayRetry;
						if (protect) {
							if (!fresh) {
								const storedWire =
									pending.reservedDigest ?? pending.wizardDigest;
								if (
									pending.spent ||
									!pending.lookupMiss ||
									pending.digest !== digest ||
									!wizardDigest ||
									(storedWire && storedWire !== wizardDigest)
								)
									throw new CreationSubmissionError("pendingReservation");
								beforeSend?.();
								// A verified same-intent retry upgrades the old receipt before
								// dispatch, so a second lost response needs no restored plan.
								if (!storedWire) {
									if (reserved) pending.reservedDigest = wizardDigest;
									else pending.wizardDigest = wizardDigest;
								}
								// An identical retry confirms the generated folder, but cannot
								// establish which local draft produced the original wire payload.
								if (
									!pending.generatedParent &&
									compatibility?.generatedParent !== undefined
								) {
									const parent = liveDraft.shape.generatedParent.safeParse(
										compatibility.generatedParent,
									);
									if (!parent.success)
										throw new CreationSubmissionError("storage");
									pending.generatedParent = parent.data;
								}
								delete pending.lookupMiss;
								write(current);
							}
						} else if (reserved || relayRetry) {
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
							if (relayRetry) {
								if (
									!target.lookupMiss ||
									!legacyLiveReceipts([target]).length ||
									(target.relayRetryDigest &&
										target.relayRetryDigest !== fingerprint)
								)
									throw new CreationSubmissionError("legacyRelay");
								target.relayRetryDigest = fingerprint;
							} else {
								const metadata = liveDraft.safeParse({
									generatedParent: compatibility?.generatedParent,
									draftDigest: compatibility?.draftDigest,
								});
								if (!metadata.success || target.spent)
									throw new CreationSubmissionError("storage");
								if (!target.reservedDigest)
									Object.assign(target, metadata.data);
								target.reservedDigest = fingerprint;
							}
							delete target.lookupMiss;
							write(state);
							pending = target;
						}
						try {
							result = await sendRequest(
								pending,
								payload,
								replayOnly,
								fresh && wizard,
								compatibility?.liveMirrorConfirmation,
							);
						} catch (error) {
							if (reserved || relayRetry || protect)
								recordDeletion(
									pending,
									error,
									Boolean(wizard && !pending.currentLiveReceipt),
								);
							// A schedule validation failure is returned before dispatch.
							// Keep the old identity available for inspection or retry.
							if (
								relayRetry &&
								error instanceof ApiError &&
								error.status === 422
							) {
								const state = read();
								const key = pending.requestKey;
								const previous = legacyLiveReceipts(state.pending).find(
									(item) => item.requestKey === key,
								);
								if (
									previous &&
									previous.relayRetryDigest === pending.relayRetryDigest
								) {
									previous.relayRejected = true;
									write(state);
								}
							}
							// Only an explicit rejection of the initial request is conclusive.
							// Disconnects and provider timeouts retain the receipt.
							if (
								error instanceof ApiError &&
								[400, 403, 404, 409, 422].includes(error.status) &&
								creationErrorCode(error) !== "CREATE_REQUEST_CONFLICT"
							) {
								// Imports and AISA share the normal wizard’s receipt scope.
								if (wizard && fresh) forgetReservation(pending, true);
								else if (!protect && reserved && !outstanding)
									forgetReservation(pending, false);
							}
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
					try {
						retireCreation(read(), pending);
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
