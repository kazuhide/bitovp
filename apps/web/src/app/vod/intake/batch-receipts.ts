import { z } from "zod";
import { ApiError, apiFetch } from "@/lib/api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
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
		sealSchema.extend({ localAttemptId: z.uuid().optional() }),
	),
});
type StoredBatch = z.infer<typeof tabSchema>;
type Seal = StoredBatch["rows"][string];

function soleAttempt(key: string, row: Seal) {
	if (row.localAttemptId && !row.resourceId && !row.repeated)
		return JSON.stringify([key, row.requestSha256, row.localAttemptId]);
}
type BatchStorage = Pick<Storage, "getItem" | "setItem">;
/** A seal records an attempt, never permission to proceed. Mounted pages
 * retain the same evidence as the tab, including attempts without a job ID.
 * No raw documents, delivery acknowledgements or launch permissions. */
type BatchEvidence = StoredBatch & {
	gone: Set<string>;
	retired: Set<string>;
	needsRegistration?: boolean;
};
export type WorkOrderMemory = Map<string, BatchEvidence>;

function emptyEvidence(seed: string): BatchEvidence {
	return { seed, rows: {}, gone: new Set(), retired: new Set() };
}

// An SPA navigation can mount a new form and import the same tab attempt
// before its original request settles. Keep only live subscribers, with no
// log of responses and no authority to update the UI or start work.
const mountedForms = new Set<WorkOrderMemory>();

// A tab write can survive a failed readback, or an explicit rejection
// can arrive with no form mounted. Retain only SHA-256 fingerprints of
// exact first attempts known never to have been admitted.
// Eviction falls back to ordinary receipt verification.
const RETIREMENT_LIMIT = 128;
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

export function observeWorkOrderSettlements(memory: WorkOrderMemory) {
	mountedForms.add(memory);
	return () => {
		mountedForms.delete(memory);
	};
}

/** Hide links until a fresh registration re-verifies their batch. Do not
 * drop an outstanding attempt when navigating via the back-forward cache. */
export function suspendWorkOrderMemory(memory: WorkOrderMemory) {
	for (const batch of memory.values()) batch.needsRegistration = true;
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
	}: {
		scope: string[];
		headers: Record<string, string>;
		beforeSend: () => void;
		memory?: WorkOrderMemory;
		onKnownJobs?: (jobs: string[]) => void;
	},
	providedStorage?: BatchStorage,
) {
	const discriminator = await creationIntentDigest(input);
	beforeSend();
	const storageKey = `bitovp.work-order-batch:${JSON.stringify([...scope, discriminator])}`;
	let remembered = memory?.get(storageKey);
	const conflicts = new Map<string, "digest" | "job">();
	const retirements = retirementHints();
	const fingerprints = new Map<string, string>();

	// Hash outside the synchronous storage read/compare/write path. A fresh
	// read after hashing can only match the exact same seed and local seal.
	function checkRetirements(batch: StoredBatch | null) {
		if (!batch || !retirements.size) return;
		const candidates: Promise<void>[] = [];
		for (const [key, row] of Object.entries(batch.rows)) {
			const attempt = soleAttempt(key, row);
			if (!attempt) continue;
			const identity = JSON.stringify([batch.seed, attempt]);
			if (fingerprints.has(identity)) continue;
			candidates.push(
				creationIntentDigest([storageKey, identity]).then((value) => {
					fingerprints.set(identity, value);
				}),
			);
			if (candidates.length === RETIREMENT_LIMIT) break;
		}
		if (candidates.length) return Promise.all(candidates);
	}

	function inspect(batch: BatchEvidence) {
		if (batch.needsRegistration) return;
		const ids = new Set<string>();
		for (const [key, row] of Object.entries(batch.rows))
			if (row.resourceId && !batch.gone.has(key)) ids.add(row.resourceId);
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
		for (const [key, incoming] of Object.entries(batch.rows)) {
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
			// A separate issuance or server seal is independent evidence.
			// No older reply may retire their combined seal as a sole attempt.
			if (
				local.localAttemptId !== incoming.localAttemptId ||
				local.requestSha256 !== incoming.requestSha256
			)
				delete local.localAttemptId;
			if (local.requestSha256 !== incoming.requestSha256) {
				if (!conflicts.has(key)) conflicts.set(key, "digest");
				if (incoming.resourceId) remembered.rows[key] = { ...incoming };
				continue;
			}
			if (incoming.resourceId) local.resourceId = incoming.resourceId;
			if (incoming.repeated) local.repeated = true;
		}
		if (remembered.retired.size || Object.keys(remembered.rows).length)
			memory?.set(storageKey, remembered);
		else memory?.delete(storageKey);
		inspect(remembered);
		return remembered;
	}

	// Expose only inspection links before the tab and server are available.
	// A fresh open must register a seed and re-check all matching seals.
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

	function excludeRetired(batch: StoredBatch) {
		for (const [key, row] of Object.entries(batch.rows)) {
			const attempt = soleAttempt(key, row);
			if (!attempt) continue;
			const fingerprint = fingerprints.get(
				JSON.stringify([batch.seed, attempt]),
			);
			if (
				(remembered?.seed === batch.seed && remembered.retired.has(attempt)) ||
				(fingerprint && retirements.has(fingerprint))
			)
				delete batch.rows[key];
		}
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

	let existing = read();
	const checking = checkRetirements(existing);
	if (checking) {
		await checking;
		beforeSend();
		existing = read();
	}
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
	if (remembered) remembered.needsRegistration = false;
	const evidence = retain(registered, "server");
	let currentTab = read();
	const rechecking = checkRetirements(currentTab);
	if (rechecking) {
		await rechecking;
		beforeSend();
		currentTab = read();
	}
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

	function mountedCopies(retiring = false) {
		const copies = new Set([evidence]);
		for (const form of mountedForms) {
			let batch = form.get(storageKey);
			if (!batch && retiring) {
				// A remounted form may still be unable to read the tab. Keep
				// just the exact rejection marker until it can verify its seed.
				batch = emptyEvidence(seed);
				batch.needsRegistration = true;
				form.set(storageKey, batch);
			}
			if (batch?.seed === seed) copies.add(batch);
		}
		return copies;
	}

	// Retire only this exact, never-admitted attempt. Remember the decision
	// before any fallible cleanup, since stale tab bytes can reappear later.
	function retire(key: string, row: Seal, fingerprint: string) {
		const attempt = soleAttempt(key, row);
		if (!attempt) return false;
		noteRetirement(retirements, fingerprint);
		const known = evidence.rows[key];
		if (
			(known && soleAttempt(key, known) !== attempt) ||
			(memory?.has(storageKey) && memory.get(storageKey) !== evidence)
		)
			return false;
		for (const copy of mountedCopies(Boolean(known))) {
			const local = copy.rows[key];
			if (local && soleAttempt(key, local) !== attempt) continue;
			copy.retired.add(attempt);
			delete copy.rows[key];
		}
		// Only a pre-send write failure has no mounted seal yet. A response
		// arriving after unmount must not reattach the disposed cache.
		if (!known) memory?.set(storageKey, evidence);
		return true;
	}

	function settleRejection(key: string, row: Seal, fingerprint: string) {
		// An expired preview cannot publish UI state or dispatch more work.
		// Its refusal still settles this one issued request. Match the raw
		// tab record so no new attempt, sibling or replacement seed is edited.
		if (!retire(key, row, fingerprint)) throw storageUnavailable();
		const latest = readTab();
		if (!latest || latest.seed !== seed) throw storageUnavailable();
		const pending = latest.rows[key];
		let failed = false;
		if (pending && soleAttempt(key, pending) === soleAttempt(key, row)) {
			delete latest.rows[key];
			try {
				write(latest);
			} catch {
				failed = true;
			}
		}
		// retain checks the original generation and principal before
		// exposing siblings, including those observed before a quota error.
		retain(excludeRetired(latest));
		if (failed || latest.rows[key]) throw storageUnavailable();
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
		// Bind an acknowledgement to the exact issued digest before a quota
		// failure can lose it. A conflicting ID never replaces a known job.
		const known = evidence.rows[key];
		if (
			!known ||
			known.requestSha256 !== requestSha256 ||
			(known.resourceId && known.resourceId !== receipt.resourceId)
		)
			return quarantine(known?.resourceId);
		known.resourceId = receipt.resourceId;
		try {
			const batch = current();
			const row = batch.rows[key];
			if (!row || row.requestSha256 !== requestSha256)
				return quarantine(receipt.resourceId);
			if (row.resourceId && row.resourceId !== receipt.resourceId)
				return quarantine(row.resourceId);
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

	// A fresh 201 covers only the remaining submissions in this open
	// batch. A recovered link never proves that queue.add succeeded.
	const confirmedEnqueues = new Set<string>();
	const reviewedPending = new Set<string>();
	return {
		seed,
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
					beforeSend();
					const code = creationErrorCode(error);
					// Even a missing record contradicts an already observed job.
					// Never downgrade that evidence to permission to retry.
					const status = error instanceof ApiError ? error.status : undefined;
					// Let the page revoke inspection as well as dispatch.
					if (status === 401 || status === 403) throw error;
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
			// A previous form can settle during any sibling lookup. A known
			// job surviving a failed lookup is inspectable, never retryable.
			reviewedPending.clear();
			for (const [key, receipt] of receipts) {
				if (
					receipt.status !== "pending" &&
					!(receipt.status === "quarantined" && !receipt.resourceId)
				)
					continue;
				const latest = evidence.rows[key];
				if (latest?.resourceId)
					receipts.set(key, quarantine(latest.resourceId));
				else if (receipt.status === "pending") {
					if (!latest) receipts.delete(key);
					else reviewedPending.add(key);
				}
			}
			return receipts;
		},
		async submit(
			request: WorkOrderPreviewRequest,
			id: string,
			requestSha256: string,
		) {
			if (request.seed !== seed) throw storageUnavailable();
			const key = await workOrderRowKey(seed, id);
			const launchDigest = digest.parse(requestSha256);
			const localAttemptId = crypto.randomUUID();
			const attempt = soleAttempt(key, {
				requestSha256: launchDigest,
				localAttemptId,
			});
			const fingerprint = await creationIntentDigest([
				storageKey,
				JSON.stringify([seed, attempt]),
			]);
			beforeSend();
			const batch = current();
			const prior = batch.rows[key];
			const known = evidence.rows[key];
			if (reviewedPending.has(key) && !known) throw storageUnavailable();
			if (known?.resourceId || prior?.resourceId)
				return quarantine(known?.resourceId ?? prior?.resourceId);
			if (
				conflicts.has(key) ||
				evidence.gone.has(key) ||
				known?.requestSha256 !== prior?.requestSha256 ||
				(prior && prior.requestSha256 !== launchDigest)
			)
				throw new ApiError(409, "An earlier work order receipt is unresolved", {
					code: WORK_ORDER_RECEIPT_PENDING,
				});
			const row = {
				requestSha256: launchDigest,
				localAttemptId,
				...(prior && { repeated: true as const }),
			};
			batch.rows[key] = row;
			try {
				write(batch);
			} catch (error) {
				// A readback can fail after setItem succeeded. No request
				// has been dispatched, so this is not an unknown launch.
				if (!prior) retire(key, row, fingerprint);
				throw error;
			}
			// From this point the request may reach the server, even if the
			// browser loses the entire tab record while awaiting its reply.
			evidence.rows[key] = { ...row };
			memory?.set(storageKey, evidence);
			let job: z.infer<typeof resultSchema>;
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
				const code = creationErrorCode(error);
				if (
					!prior &&
					error instanceof ApiError &&
					error.status === 409 &&
					(code === WORK_ORDER_PREVIEW_CHANGED ||
						code === WORK_ORDER_RECEIPT_PENDING)
				) {
					settleRejection(key, row, fingerprint);
				}
				beforeSend();
				if (
					error instanceof ApiError &&
					error.status === 410 &&
					code === "CREATE_REQUEST_GONE"
				)
					evidence.gone.add(key);
				throw error;
			}
			const observed = jobReceipt(job, "submit");
			// A delayed job ID is evidence against a second attempt, never
			// delivery authority for the new review.
			for (const copy of mountedCopies()) {
				const issued = copy.rows[key];
				if (
					issued?.localAttemptId === row.localAttemptId &&
					issued.requestSha256 === launchDigest &&
					!issued.resourceId
				)
					issued.resourceId = observed.resourceId;
			}
			beforeSend();
			const receipt = remember(key, launchDigest, observed);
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
