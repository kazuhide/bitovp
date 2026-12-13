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
	const conflicts = new Set<string>();

	function inspect(batch: BatchEvidence) {
		if (batch.needsRegistration) return;
		const ids = new Set<string>();
		for (const [key, row] of Object.entries(batch.rows))
			if (row.resourceId && !batch.gone.has(key)) ids.add(row.resourceId);
		onKnownJobs?.([...ids]);
	}

	// Preserve the original row digest and any observed job ID. A second
	// source may complete an observation, but never overwrite a conflict.
	function retain(batch: StoredBatch) {
		beforeSend();
		if (remembered?.seed !== batch.seed) {
			conflicts.clear();
			remembered = {
				seed: batch.seed,
				rows: {},
				gone: new Set(),
				retired: new Set(),
			};
		}
		for (const [key, incoming] of Object.entries(batch.rows)) {
			const local = remembered.rows[key];
			if (!local) remembered.rows[key] = { ...incoming };
			else if (
				local.requestSha256 !== incoming.requestSha256 ||
				(local.resourceId &&
					incoming.resourceId &&
					local.resourceId !== incoming.resourceId)
			) {
				conflicts.add(key);
			} else {
				if (incoming.resourceId) local.resourceId = incoming.resourceId;
				if (incoming.repeated) local.repeated = true;
			}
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

	function read() {
		try {
			const saved = storage.getItem(storageKey);
			if (saved === null) return null;
			const batch = tabSchema.parse(JSON.parse(saved));
			if (remembered?.seed === batch.seed && remembered.retired.size) {
				for (const [key, row] of Object.entries(batch.rows)) {
					const attempt = soleAttempt(key, row);
					if (attempt && remembered.retired.has(attempt))
						delete batch.rows[key];
				}
			}
			return batch;
		} catch {
			throw storageUnavailable();
		}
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
	if (remembered) remembered.needsRegistration = false;
	const evidence = retain(registered);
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

	// Retire only this exact, never-admitted attempt. Remember the decision
	// before any fallible cleanup, since stale tab bytes can reappear later.
	function retire(key: string, row: Seal) {
		const attempt = soleAttempt(key, row);
		const known = evidence.rows[key];
		if (
			!attempt ||
			(known && soleAttempt(key, known) !== attempt) ||
			(memory?.has(storageKey) && memory.get(storageKey) !== evidence)
		)
			return false;
		evidence.retired.add(attempt);
		delete evidence.rows[key];
		memory?.set(storageKey, evidence);
		return true;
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
					receipts.set(key, remember(key, requestSha256, receipt));
				} catch (error) {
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
			beforeSend();
			const batch = current();
			const prior = batch.rows[key];
			const known = evidence.rows[key];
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
				localAttemptId: crypto.randomUUID(),
				...(prior && { repeated: true as const }),
			};
			batch.rows[key] = row;
			try {
				write(batch);
			} catch (error) {
				// A readback can fail after setItem succeeded. No request
				// has been dispatched, so this is not an unknown launch.
				if (!prior) retire(key, row);
				throw error;
			}
			// From this point the request may reach the server, even if the
			// browser loses the entire tab record while awaiting its reply.
			evidence.rows[key] = row;
			memory?.set(storageKey, evidence);
			try {
				const job = await apiFetch<z.infer<typeof resultSchema>>(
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
				beforeSend();
				const receipt = remember(key, launchDigest, jobReceipt(job, "submit"));
				if (
					receipt.status === "accepted" &&
					job.enqueueConfirmed === true &&
					!job.replayed
				)
					confirmedEnqueues.add(receipt.resourceId);
				return receipt;
			} catch (error) {
				beforeSend();
				const code = creationErrorCode(error);
				if (
					error instanceof ApiError &&
					error.status === 410 &&
					code === "CREATE_REQUEST_GONE"
				)
					evidence.gone.add(key);
				if (
					!prior &&
					error instanceof ApiError &&
					error.status === 409 &&
					(code === WORK_ORDER_PREVIEW_CHANGED ||
						code === WORK_ORDER_RECEIPT_PENDING)
				) {
					if (!retire(key, row)) throw storageUnavailable();
					const latest = current();
					// Preserve siblings even if rewriting the tab now fails.
					// A replacement attempt or acknowledgement for this key
					// requires a fresh reconciliation, not a deletion.
					retain(latest);
					if (latest.rows[key]) throw storageUnavailable();
					write(latest);
				}
				throw error;
			}
		},
	};
}
