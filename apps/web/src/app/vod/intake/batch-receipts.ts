import { workOrderAttemptFingerprint } from "@bitovp/core/work-order";
import { z } from "zod";
import { ApiError, apiFetch } from "@/lib/api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
	CREATE_SESSION_CHANGED,
	creationErrorCode,
} from "@/lib/creation-submission-contract";
import { creationIntentDigest } from "@/lib/creation-submission-digest";
import {
	WORK_ORDER_ENDPOINT,
	WORK_ORDER_PREVIEW_CHANGED,
	WORK_ORDER_RECEIPT_PENDING,
	WORK_ORDER_RECEIPT_STORAGE,
	type WorkOrderPreviewRequest,
	type WorkOrderReceipt,
} from "./contract";

const RETIREMENT_LIMIT = 128;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
// A job and its receipt commit before queue.add. Replayed QUEUED rows
// have no delivery evidence until the worker advances their status.
const resultSchema = z.object({
	id: z.uuid(),
	replayed: z.boolean().optional(),
	enqueueConfirmed: z.boolean().optional(),
	status: z.enum([
		"QUEUED",
		"RUNNING",
		"AWAITING_QC",
		"FINISHED",
		"DRAFT",
		"ERROR",
		"QC_FAILED",
		"CANCELED",
	]),
});
function jobReceipt(value: unknown, source: "lookup" | "submit") {
	const {
		id: resourceId,
		status: jobStatus,
		replayed,
		enqueueConfirmed,
	} = resultSchema.parse(value);
	switch (jobStatus) {
		case "QUEUED":
			if (source === "lookup" || replayed || !enqueueConfirmed)
				return { status: "unconfirmed", resourceId, jobStatus } as const;
			return { status: "accepted", resourceId } as const;
		case "RUNNING":
		case "AWAITING_QC":
		case "FINISHED":
			return { status: "accepted", resourceId } as const;
		default:
			return { status: "failed", resourceId, jobStatus } as const;
	}
}
const sealSchema = z.strictObject({
	requestSha256: digest,
	resourceId: z.uuid().optional(),
	repeated: z.literal(true).optional(),
});
const batchSchema = z.strictObject({
	seed: z.string().regex(/^[a-f0-9]{32}$/u),
	rows: z.record(digest, sealSchema),
});
// Only local storage carries attempt IDs. An authoritative server row and a
// legacy seal must never be mistaken for a rejected local write.
const tabSchema = batchSchema.extend({
	rows: z.record(
		digest,
		sealSchema.extend({
			localAttemptId: z.uuid().optional(),
			previousAttemptId: z.uuid().optional(),
			previousAttemptIds: z.array(z.uuid()).max(RETIREMENT_LIMIT).optional(),
		}),
	),
});
type StoredBatch = z.infer<typeof tabSchema>;
type Seal = StoredBatch["rows"][string];

// Only a complete history of local requests can be discharged by local
// rejections. A legacy repeat, server seal, job or ambiguous merge stays
// sealed even if every attempt known to this document is refused.
function localAttempts(row: Seal): string[] | undefined {
	if (!row.localAttemptId || row.resourceId) return;
	if (row.previousAttemptId && row.previousAttemptIds) return;
	const previous =
		row.previousAttemptIds ??
		(row.previousAttemptId ? [row.previousAttemptId] : []);
	if (Boolean(row.repeated) !== Boolean(previous.length)) return;
	const all = [...previous, row.localAttemptId];
	if (new Set(all).size === all.length) return all;
}

function localSeal(requestSha256: string, ids: string[]): Seal {
	const localAttemptId = ids.at(-1);
	if (ids.length === 1) return { requestSha256, localAttemptId };
	return {
		requestSha256,
		localAttemptId,
		repeated: true,
		// Bound tab growth. A longer or incomplete history remains
		// retry-only unless the server can verify an actual job.
		...(ids.length <= RETIREMENT_LIMIT && {
			previousAttemptIds: ids.slice(0, -1),
		}),
	};
}

function attemptIdentity(key: string, requestSha256: string, attempt: string) {
	return JSON.stringify([key, requestSha256, attempt]);
}

function sameAttempts(a: Seal, b: Seal) {
	return JSON.stringify(localAttempts(a)) === JSON.stringify(localAttempts(b));
}

// Merge compatible histories by prefix, never by arrival time. A shorter
// snapshot cannot retire later attempts. Divergent or incomplete histories
// remain opaque and cannot be discharged by a local rejection.
function mergeSeal(previous: Seal, incoming: Seal): Seal {
	if (incoming.resourceId) return { ...incoming };
	if (previous.resourceId) return { ...previous };
	const left = localAttempts(previous);
	const right = localAttempts(incoming);
	if (left && right) {
		const [shorter, longer] =
			left.length <= right.length ? [left, right] : [right, left];
		if (shorter.every((nonce, index) => nonce === longer[index]))
			return localSeal(previous.requestSha256, longer);
	}
	return { requestSha256: previous.requestSha256, repeated: true };
}

function workOrderAccessRevoked(error: unknown): error is ApiError {
	return (
		error instanceof ApiError &&
		(error.status === 401 ||
			error.status === 403 ||
			(error.status === 409 &&
				(creationErrorCode(error) === CREATE_SESSION_CHANGED ||
					creationErrorCode(error) === "TENANT_CHANGED")))
	);
}

type BatchStorage = Pick<Storage, "getItem" | "setItem">;
/** A seal records an attempt, never permission to proceed. Mounted pages
 * retain the same evidence as the tab, including attempts without a job ID.
 * No raw documents, delivery acknowledgements or launch permissions. */
type BatchEvidence = StoredBatch & {
	// Replies held by a new form before it observes matching tab/server
	// seals. Never serialize these, count them as queued or expose their IDs.
	unverified: StoredBatch["rows"];
	gone: Set<string>;
	retired: Set<string>;
	needsRegistration?: boolean;
};
export type WorkOrderMemory = Map<string, BatchEvidence>;

function emptyEvidence(seed: string): BatchEvidence {
	return {
		seed,
		rows: {},
		unverified: {},
		gone: new Set(),
		retired: new Set(),
	};
}

// An SPA navigation can mount a new form and import the same tab attempt
// before its original request settles. Keep only live subscribers, with no
// log of responses. Only a live, independently verified review can use a
// notification to refresh inspection links. It cannot authorize a launch.
type Observer = {
	refresh: () => void;
	revoke: (scopeKey: string, error: ApiError) => void;
};
const mountedForms = new Map<WorkOrderMemory, Observer>();
// After suspension only an exact, newly registered batch may be shown.
// This applies even to replies arriving after a different document opens.
const restoredBatches = new WeakMap<WorkOrderMemory, Map<string, string>>();
// A denial can arrive between SPA mounts, even before the next session
// read. Keep the restriction for this document and principal independently
// of the UI subscriber. A fresh registration restores only its exact batch.
const deniedScopes = new WeakMap<Document, Map<string, Map<string, string>>>();
function documentDenials() {
	if (typeof document === "undefined") return;
	let scopes = deniedScopes.get(document);
	if (!scopes) {
		scopes = new Map();
		deniedScopes.set(document, scopes);
	}
	return scopes;
}

// Revocation applies to the same authenticated principal, even when a
// request from an earlier review finishes after an SPA navigation.
export function reportWorkOrderRevocation(scopeKey: string, error: unknown) {
	if (!workOrderAccessRevoked(error)) return false;
	documentDenials()?.set(scopeKey, new Map());
	for (const observer of mountedForms.values())
		observer.revoke(scopeKey, error);
	return true;
}

// A tab write can survive a failed readback, or an explicit rejection
// can arrive with no form mounted. Retain only SHA-256 fingerprints of
// exact local attempts known never to have been admitted.
// Eviction falls back to ordinary receipt verification.
const documentRetirements = new WeakMap<Document, Set<string>>();
function retirementHints() {
	if (typeof document === "undefined") return new Set<string>();
	let hints = documentRetirements.get(document);
	if (!hints) {
		hints = new Set();
		documentRetirements.set(document, hints);
	}
	return hints;
}

function noteRetirement(hints: Set<string>, fingerprint: string) {
	hints.add(fingerprint);
	if (hints.size > RETIREMENT_LIMIT) {
		const oldest = hints.values().next().value;
		if (oldest) hints.delete(oldest);
	}
}

export function observeWorkOrderSettlements(
	memory: WorkOrderMemory,
	observer: Observer,
) {
	mountedForms.set(memory, observer);
	return () => {
		mountedForms.delete(memory);
	};
}

/** Hide links until a fresh registration re-verifies their batch. Do not
 * drop an outstanding attempt when navigating via the back-forward cache. */
export function suspendWorkOrderMemory(memory: WorkOrderMemory) {
	restoredBatches.set(memory, new Map());
}

function storageUnavailable() {
	return new ApiError(409, "The work order batch receipt is unavailable", {
		code: WORK_ORDER_RECEIPT_STORAGE,
	});
}

export function workOrderRowKey(seed: string, id: string) {
	return creationIntentDigest({ seed, id });
}

/** The server owns the batch seed and submitted digests. Retain old tab
 * receipts so an upgrade cannot forget a previous in-flight submission. */
export async function openWorkOrderBatch(
	input: Omit<WorkOrderPreviewRequest, "seed" | "pricing">,
	{
		scope,
		headers,
		beforeSend,
		memory,
		onKnownJobs,
		onInspect,
	}: {
		scope: string[];
		headers: Record<string, string>;
		beforeSend: () => void;
		memory?: WorkOrderMemory;
		onKnownJobs?: (jobs: string[]) => void;
		onInspect?: (refresh: () => void) => void;
	},
	providedStorage?: BatchStorage,
) {
	const principal = JSON.stringify(scope);
	const denials = documentDenials();
	const requestedUnder = denials?.get(principal);
	const discriminator = await creationIntentDigest(input);
	beforeSend();
	const storageKey = `bitovp.work-order-batch:${JSON.stringify([...scope, discriminator])}`;
	let remembered = memory?.get(storageKey);
	const conflicts = new Map<string, "digest" | "job">();
	const retirements = retirementHints();

	function suspended(form: WorkOrderMemory | undefined, batch: BatchEvidence) {
		const restored = form && restoredBatches.get(form);
		const scopeRestore = denials?.get(principal);
		return (
			batch.needsRegistration ||
			(restored !== undefined && restored.get(storageKey) !== batch.seed) ||
			(scopeRestore !== undefined &&
				scopeRestore.get(storageKey) !== batch.seed)
		);
	}

	function inspect(batch: BatchEvidence) {
		if (suspended(memory, batch)) return;
		const ids = new Set<string>();
		for (const [key, row] of Object.entries(batch.rows))
			if (row.resourceId && !batch.gone.has(key) && !batch.unverified[key])
				ids.add(row.resourceId);
		onKnownJobs?.([...ids]);
	}

	// Preserve the original row digest and any observed job ID. A second
	// source may complete an observation, but never overwrite a conflict.
	function retain(batch: StoredBatch, source: "tab" | "server" = "tab") {
		beforeSend();
		if (remembered?.seed !== batch.seed) {
			conflicts.clear();
			remembered = emptyEvidence(batch.seed);
		}
		for (const [key, seal] of Object.entries(batch.rows)) {
			const held = remembered.unverified[key];
			let incoming = seal;
			if (held) {
				if (
					held.requestSha256 === seal.requestSha256 &&
					(!held.resourceId ||
						!seal.resourceId ||
						held.resourceId === seal.resourceId)
				) {
					incoming = mergeSeal(held, seal);
					delete remembered.unverified[key];
				} else if (source === "server" && seal.resourceId && !held.resourceId) {
					// A different plan may have won admission in another tab.
					delete remembered.unverified[key];
				} else
					conflicts.set(
						key,
						held.resourceId && seal.resourceId ? "job" : "digest",
					);
			}
			const local = remembered.rows[key];
			if (
				local?.resourceId &&
				incoming.resourceId &&
				local.resourceId !== incoming.resourceId
			) {
				// Two observed jobs for one key cannot be reconciled locally.
				conflicts.set(key, "job");
				continue;
			}
			// The server binds the request key to a concrete job and digest.
			// A pending tab request cannot displace it, even if a revised plan
			// won admission elsewhere. Status must still be verified below.
			if (source === "server" && incoming.resourceId) {
				if (conflicts.get(key) !== "job") conflicts.delete(key);
				remembered.rows[key] = { ...incoming };
				continue;
			}
			if (!local) {
				remembered.rows[key] = { ...incoming };
				continue;
			}
			if (source === "tab" && local.resourceId) continue;
			if (local.requestSha256 !== incoming.requestSha256) {
				if (!conflicts.has(key)) conflicts.set(key, "digest");
				delete local.localAttemptId;
				if (incoming.resourceId) remembered.rows[key] = { ...incoming };
				continue;
			}
			remembered.rows[key] = mergeSeal(local, incoming);
		}
		if (source === "server") {
			// A surviving local attempt still needs lookup even when the
			// tab was cleared and the registered batch has no committed job.
			for (const [key, pending] of Object.entries(remembered.unverified)) {
				if (pending.resourceId || remembered.rows[key]) continue;
				remembered.rows[key] = pending;
				delete remembered.unverified[key];
			}
		}
		memory?.set(storageKey, remembered);
		inspect(remembered);
		return remembered;
	}

	// Expose only inspection links before the tab and server are available.
	// A fresh open must register a seed and re-check all matching seals.
	// An outstanding submission may settle before OPEN_BATCH returns,
	// or after registration failed. Bind inspection to this exact input
	// before any fallible tab or server reads, independently of dispatch.
	onInspect?.(() => {
		try {
			beforeSend();
		} catch {
			return;
		}
		if (remembered) inspect(remembered);
	});
	if (remembered) inspect(remembered);
	let storage: BatchStorage;
	try {
		storage = providedStorage ?? sessionStorage;
	} catch {
		throw storageUnavailable();
	}

	function readTab() {
		try {
			const saved = storage.getItem(storageKey);
			return saved === null ? null : tabSchema.parse(JSON.parse(saved));
		} catch {
			throw storageUnavailable();
		}
	}

	// Keep older IDs under a live newer attempt. This leaves a new
	// issuance untouched by an old reply, yet permits either reply order
	// to release the seal once every exact ID has been accounted for.
	function trimRetired(
		batch: StoredBatch,
		key: string,
		retired?: Set<string>,
		budget = { remaining: RETIREMENT_LIMIT },
	) {
		const row = batch.rows[key];
		if (!row) return false;
		const ids = localAttempts(row);
		if (!ids) return false;
		const length = ids.length;
		while (ids.length) {
			const id = ids.at(-1);
			if (!id) break;
			const attempt = attemptIdentity(key, row.requestSha256, id);
			if (!retired?.has(attempt)) {
				if (!retirements.size || budget.remaining <= 0) break;
				budget.remaining--;
				if (
					!retirements.has(
						workOrderAttemptFingerprint(storageKey, batch.seed, attempt),
					)
				)
					break;
			}
			ids.pop();
		}
		if (ids.length === length) return false;
		if (ids.length) batch.rows[key] = localSeal(row.requestSha256, ids);
		else delete batch.rows[key];
		return true;
	}

	function excludeRetired(batch: StoredBatch) {
		const retired =
			remembered?.seed === batch.seed ? remembered.retired : undefined;
		// Never yield between observing a pending seal and retaining it.
		// Bound synchronous work even for malformed or oversized tab data.
		const budget = { remaining: RETIREMENT_LIMIT };
		for (const key of Object.keys(batch.rows))
			trimRetired(batch, key, retired, budget);
		return batch;
	}

	function read() {
		const batch = readTab();
		return batch && excludeRetired(batch);
	}

	function write(batch: StoredBatch) {
		try {
			const bytes = JSON.stringify(batch);
			storage.setItem(storageKey, bytes);
			if (storage.getItem(storageKey) !== bytes) throw storageUnavailable();
		} catch {
			throw storageUnavailable();
		}
	}

	const existing = read();
	// An empty tab entry may only be a proposal left by a failed OPEN_BATCH.
	// It cannot supersede a previously confirmed seed until registration.
	if (existing && Object.keys(existing.rows).length) {
		if (!remembered || remembered.seed === existing.seed) retain(existing);
		else {
			// Only the server can supersede a previously observed batch.
			remembered.needsRegistration = true;
			onKnownJobs?.([]);
		}
	}
	const proposal = existing?.seed ?? crypto.randomUUID().replaceAll("-", "");
	if (!existing) write({ seed: proposal, rows: {} });
	beforeSend();
	const registered = batchSchema.parse(
		await apiFetch(WORK_ORDER_ENDPOINT, {
			method: "POST",
			headers,
			body: JSON.stringify({
				...input,
				operation: "OPEN_BATCH",
				seed: proposal,
			}),
		}),
	);
	beforeSend();
	const { seed } = registered;
	// A verified server snapshot can be the only copy of another tab's
	// launch if reading or writing storage fails at the next instruction.
	// An earlier launch may have reached a newly mounted form while
	// registration was outstanding and before any tab receipt was read.
	remembered ??= memory?.get(storageKey);
	if (denials?.get(principal) !== requestedUnder) throw storageUnavailable();
	requestedUnder?.set(storageKey, seed);
	if (memory) restoredBatches.get(memory)?.set(storageKey, seed);
	if (remembered) remembered.needsRegistration = false;
	const evidence = retain(registered, "server");
	const currentTab = read();
	if (!currentTab || currentTab.seed !== proposal) {
		if (currentTab) {
			evidence.needsRegistration = true;
			onKnownJobs?.([]);
		}
		throw storageUnavailable();
	}
	if (seed !== proposal && Object.keys(currentTab.rows).length)
		throw storageUnavailable();
	if (seed === proposal) retain(currentTab);
	write({ seed, rows: evidence.rows });

	function current() {
		const batch = read();
		if (!batch || batch.seed !== seed) throw storageUnavailable();
		return batch;
	}

	function mountedCopies() {
		const copies = new Set([evidence]);
		for (const form of mountedForms.keys()) {
			let batch = form.get(storageKey);
			if (!batch) {
				batch = emptyEvidence(seed);
				form.set(storageKey, batch);
			}
			if (batch?.seed === seed) copies.add(batch);
		}
		return copies;
	}

	function refreshMounted() {
		for (const [form, { refresh }] of mountedForms) {
			const batch = form.get(storageKey);
			if (batch?.seed === seed && !suspended(form, batch)) refresh();
		}
	}

	// Hold the exact result independently of the tab and of the expired
	// submitter's UI authority. A mounted form binds it only on an exact
	// observation in retain(). A refusal cannot erase a later acceptance.
	function holdUnverified(
		copy: BatchEvidence,
		key: string,
		row: Seal | undefined,
	) {
		if (!row || copy.gone.has(key)) return;
		const bound = copy.rows[key];
		// An older plan can win admission while this form submits a
		// revision. Its job must survive even if the revision is refused,
		// without becoming the revision's job or authorizing a sibling.
		if (
			bound &&
			(!row.resourceId || bound.requestSha256 === row.requestSha256)
		) {
			if (
				bound.requestSha256 === row.requestSha256 &&
				!bound.resourceId &&
				!row.resourceId
			)
				copy.rows[key] = mergeSeal(bound, row);
			return;
		}
		const held = copy.unverified[key];
		if (!held || (!held.resourceId && row.resourceId))
			copy.unverified[key] = { ...row };
		else if (held.requestSha256 === row.requestSha256 && !held.resourceId)
			copy.unverified[key] = mergeSeal(held, row);
		trimRetired({ seed, rows: copy.unverified }, key, copy.retired);
	}

	function retire(
		key: string,
		attempt: string,
		fingerprint: string,
		submitted: boolean,
	) {
		// Keep proof before any fallible storage operations, even if
		// the initiating form was unmounted while waiting for the reply.
		noteRetirement(retirements, fingerprint);
		for (const copy of submitted ? mountedCopies() : [evidence]) {
			copy.retired.add(attempt);
			trimRetired(copy, key, copy.retired);
			trimRetired({ seed, rows: copy.unverified }, key, copy.retired);
			if (submitted && copy !== evidence)
				holdUnverified(copy, key, evidence.rows[key]);
		}
		if (!submitted) memory?.set(storageKey, evidence);
	}

	function settleRejection(
		key: string,
		attempt: string,
		fingerprint: string,
		retry: boolean,
	) {
		retire(key, attempt, fingerprint, true);
		// Another review may have issued a retry or failed readback.
		// Read, compare and update only this row without yielding.
		const latest = readTab();
		if (!latest || latest.seed !== seed) throw storageUnavailable();
		let failed = false;
		if (trimRetired(latest, key, evidence.retired)) {
			try {
				write(latest);
			} catch {
				failed = true;
			}
		}
		// Preserve any surviving original even if the old review has closed.
		// Only a current review can expose newly observed siblings.
		for (const copy of mountedCopies()) {
			if (copy !== evidence) holdUnverified(copy, key, latest.rows[key]);
		}
		retain(excludeRetired(latest));
		if (failed || (!retry && latest.rows[key])) throw storageUnavailable();
	}

	function quarantine(resourceId?: string) {
		return {
			status: "quarantined",
			...(resourceId && { resourceId }),
		} as const;
	}

	function remember(
		key: string,
		requestSha256: string,
		receipt: ReturnType<typeof jobReceipt>,
	) {
		// An acceptance belongs to the managed request (scope, seed, row,
		// digest), even if another tab has registered it or retried it.
		// Only negative evidence depends on a single local attempt ID.
		for (const copy of mountedCopies()) {
			const issued = copy.rows[key];
			if (issued?.requestSha256 !== requestSha256 && copy !== evidence)
				holdUnverified(copy, key, {
					requestSha256,
					resourceId: receipt.resourceId,
				});
			if (
				issued?.requestSha256 === requestSha256 &&
				!issued.resourceId &&
				!copy.gone.has(key)
			)
				issued.resourceId = receipt.resourceId;
		}
		const known = evidence.rows[key];
		if (
			!known ||
			known.requestSha256 !== requestSha256 ||
			(known.resourceId && known.resourceId !== receipt.resourceId)
		)
			return quarantine(known?.resourceId);
		if (evidence.gone.has(key)) return { status: "gone" } as const;
		try {
			const batch = current();
			const row = batch.rows[key];
			if (!row || row.requestSha256 !== requestSha256)
				return quarantine(receipt.resourceId);
			if (row.resourceId && row.resourceId !== receipt.resourceId)
				return quarantine(row.resourceId);
			// The tab already corroborated this exact launch. Promote the ID
			// now, before a quota failure or a later blocked read can lose it.
			for (const copy of mountedCopies()) {
				const held = copy.unverified[key];
				if (
					!copy.rows[key] &&
					!copy.gone.has(key) &&
					held?.requestSha256 === requestSha256 &&
					held.resourceId === receipt.resourceId
				) {
					copy.rows[key] = mergeSeal(row, held);
					delete copy.unverified[key];
				}
			}
			if (!row.resourceId) {
				row.resourceId = receipt.resourceId;
				write(batch);
			}
			return receipt;
		} catch {
			// A failed local write after a paid launch must not lose the
			// acknowledged job link or authorize the next paid row.
			return quarantine(receipt.resourceId);
		}
	}

	// A sibling can settle while this review awaits a first POST. That
	// exact attempt is already guarded by the sending UI. Other reviews,
	// retries and requests with an unknown outcome must still see a hold.
	const sendingFirst = new Set<string>();

	// A previous form can settle during a lookup, while preview is
	// running or after its buttons are visible. Outside recovery, these
	// updates may only block dispatch or supply an inspection link.
	function reconcile(entries: ReadonlyMap<string, WorkOrderReceipt>) {
		const receipts = new Map(entries);
		// A restored tab or a late reply can introduce rows that were not
		// present at all when this preview recovered its receipts.
		for (const [key, seal] of Object.entries(evidence.rows)) {
			const receipt = entries.get(key);
			const first =
				!receipt && !seal.repeated ? localAttempts(seal)?.[0] : undefined;
			if (
				first &&
				sendingFirst.has(attemptIdentity(key, seal.requestSha256, first))
			)
				continue;
			if (
				!receipt ||
				receipt.status === "stale" ||
				(receipt.status === "pending" &&
					(seal.resourceId || seal.requestSha256 !== receipt.requestSha256)) ||
				(receipt.status === "quarantined" && !receipt.resourceId)
			)
				receipts.set(key, quarantine(seal.resourceId));
		}
		for (const [key, receipt] of entries)
			if (receipt.status === "pending" && !evidence.rows[key])
				receipts.set(key, quarantine());
		for (const key of Object.keys(evidence.unverified))
			receipts.set(key, quarantine());
		for (const key of evidence.gone) receipts.set(key, { status: "gone" });
		return receipts;
	}

	// A fresh 201 covers only the remaining submissions in this open
	// batch. A recovered link never proves that queue.add succeeded.
	const confirmedEnqueues = new Set<string>();
	// Keep a snapshot, not a reference to the mutable mounted evidence.
	// A receipt can change while a click awaits its asynchronous row key.
	const reviewedRows = new Map<string, Seal>();
	function hasUnseenRows(batch: StoredBatch) {
		return Object.entries(batch.rows).some(([key, row]) => {
			const reviewed = reviewedRows.get(key);
			if (!reviewed || row.requestSha256 !== reviewed.requestSha256)
				return true;
			if (row.resourceId) return row.resourceId !== reviewed.resourceId;
			// A stale pending tab copy cannot invalidate a matching job
			// whose status was already verified by this open review.
			return !reviewed.resourceId && !sameAttempts(reviewed, row);
		});
	}
	return {
		seed,
		reconcile,
		async recover(): Promise<Map<string, WorkOrderReceipt>> {
			beforeSend();
			retain(current());
			const receipts = new Map<string, WorkOrderReceipt>();
			for (const [key, { requestSha256, resourceId }] of Object.entries(
				evidence.rows,
			)) {
				beforeSend();
				if (evidence.gone.has(key)) {
					receipts.set(key, { status: "gone" });
					continue;
				}
				if (conflicts.has(key)) {
					receipts.set(key, quarantine(resourceId));
					continue;
				}
				try {
					const receipt = jobReceipt(
						await apiFetch("/api/encoding-jobs", {
							method: "GET",
							cache: "no-store",
							headers: {
								...headers,
								"Idempotency-Key": key,
								[CREATE_REQUEST_DIGEST_HEADER]: requestSha256,
							},
						}),
						"lookup",
					);
					beforeSend();
					// A positive lookup is independent of an older rejection
					// that may have settled during this request.
					evidence.rows[key] ??= { requestSha256 };
					receipts.set(key, remember(key, requestSha256, receipt));
				} catch (error) {
					if (workOrderAccessRevoked(error)) throw error;
					beforeSend();
					const code = creationErrorCode(error);
					// Even a missing record contradicts an already observed job.
					// Never downgrade that evidence to permission to retry.
					const status = error instanceof ApiError ? error.status : undefined;
					if (
						!resourceId &&
						status === 404 &&
						code === CREATE_REQUEST_NOT_FOUND
					)
						receipts.set(key, { status: "pending", requestSha256 });
					else if (status === 410 && code === "CREATE_REQUEST_GONE") {
						evidence.gone.add(key);
						receipts.set(key, { status: "gone" });
					} else receipts.set(key, quarantine(resourceId));
				}
			}
			beforeSend();
			reviewedRows.clear();
			for (const [key, receipt] of receipts) {
				const row = evidence.rows[key];
				if (row) reviewedRows.set(key, { ...row });
				else if (receipt.status === "pending") receipts.delete(key);
			}
			return reconcile(receipts);
		},
		async submit(
			request: WorkOrderPreviewRequest,
			id: string,
			requestSha256: string,
		) {
			if (request.seed !== seed) throw storageUnavailable();
			const key = await workOrderRowKey(seed, id);
			const launchDigest = digest.parse(requestSha256);
			const initial = evidence.rows[key];
			const nonce = crypto.randomUUID();
			const previous = initial && localAttempts(initial);
			const row: Seal =
				initial && !previous
					? {
							requestSha256: launchDigest,
							repeated: true,
							localAttemptId: nonce,
						}
					: localSeal(launchDigest, [...(previous ?? []), nonce]);
			const attempt = attemptIdentity(key, launchDigest, nonce);
			const fingerprint = workOrderAttemptFingerprint(
				storageKey,
				seed,
				attempt,
			);
			beforeSend();
			const batch = current();
			const prior = batch.rows[key];
			const known = evidence.rows[key];
			const observedJob = known?.resourceId ?? prior?.resourceId;
			const unseen = hasUnseenRows(batch) || hasUnseenRows(evidence);
			if (unseen || observedJob) {
				// Retain the entire restored snapshot before notifying the UI.
				// No new row is authorized by discovering it at dispatch time.
				retain(batch);
				refreshMounted();
			}
			if (observedJob) return quarantine(observedJob);
			if (reviewedRows.has(key) && !known) throw storageUnavailable();
			if (
				unseen ||
				conflicts.has(key) ||
				Object.keys(evidence.unverified).length > 0 ||
				evidence.gone.has(key) ||
				known?.requestSha256 !== prior?.requestSha256 ||
				(prior && prior.requestSha256 !== launchDigest)
			)
				throw new ApiError(409, "An earlier work order receipt is unresolved", {
					code: WORK_ORDER_RECEIPT_PENDING,
				});
			if (initial !== known || (prior && known && !sameAttempts(prior, known)))
				throw storageUnavailable();
			batch.rows[key] = row;
			try {
				write(batch);
			} catch (error) {
				// A readback can fail after setItem succeeded. No request
				// has been dispatched, so this is not an unknown launch.
				retire(key, attempt, fingerprint, false);
				throw error;
			}
			// From this point the request may reach the server, even if the
			// browser loses the entire tab record while awaiting its reply.
			evidence.rows[key] = { ...row };
			reviewedRows.set(key, { ...row });
			memory?.set(storageKey, evidence);
			let job: z.infer<typeof resultSchema>;
			if (!prior) sendingFirst.add(attempt);
			try {
				job = await apiFetch<z.infer<typeof resultSchema>>(
					WORK_ORDER_ENDPOINT,
					{
						method: "POST",
						headers: { ...headers, "Idempotency-Key": key },
						body: JSON.stringify({
							...request,
							managedBatch: true,
							confirmedEnqueues: confirmedEnqueues.size
								? [...confirmedEnqueues]
								: undefined,
							submit: { id, digest: launchDigest },
						}),
					},
				);
			} catch (error) {
				if (workOrderAccessRevoked(error)) throw error;
				const code = creationErrorCode(error);
				if (
					localAttempts(row) &&
					error instanceof ApiError &&
					error.status === 409 &&
					(code === WORK_ORDER_PREVIEW_CHANGED ||
						code === WORK_ORDER_RECEIPT_PENDING)
				) {
					try {
						settleRejection(key, attempt, fingerprint, Boolean(prior));
					} catch (cleanup) {
						// A still-unresolved earlier attempt already prevents
						// advancing, even if the tab disappeared during retry.
						if (
							!prior ||
							!evidence.rows[key] ||
							creationErrorCode(cleanup) !== WORK_ORDER_RECEIPT_STORAGE
						)
							throw cleanup;
					} finally {
						// Publish only after preserving surviving attempts, including
						// those learned during cleanup of a closed review.
						refreshMounted();
					}
				}
				beforeSend();
				if (
					error instanceof ApiError &&
					error.status === 410 &&
					code === "CREATE_REQUEST_GONE"
				)
					evidence.gone.add(key);
				throw error;
			} finally {
				sendingFirst.delete(attempt);
			}
			const observed = jobReceipt(job, "submit");
			// Record the matching ID before rechecking the submitting form.
			// A closed form may finish recording a receipt but cannot confer
			// delivery authority on itself or another review.
			const receipt = remember(key, launchDigest, observed);
			refreshMounted();
			beforeSend();
			reviewedRows.set(key, { ...row, resourceId: observed.resourceId });
			if (
				receipt.status === "accepted" &&
				job.enqueueConfirmed === true &&
				!job.replayed
			)
				confirmedEnqueues.add(receipt.resourceId);
			return receipt;
		},
	};
}
