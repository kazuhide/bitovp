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
const batchSchema = z.strictObject({
	seed: z.string().regex(/^[a-f0-9]{32}$/u),
	rows: z.record(
		digest,
		z.strictObject({
			requestSha256: digest,
			resourceId: z.uuid().optional(),
			repeated: z.literal(true).optional(),
		}),
	),
});
type StoredBatch = z.infer<typeof batchSchema>;
type BatchStorage = Pick<Storage, "getItem" | "setItem">;
export type WorkOrderBatchBinding = Readonly<{
	storageKey: string;
	seed: string;
}>;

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
		inspectBatch,
		onKnownJobs,
	}: {
		scope: string[];
		headers: Record<string, string>;
		beforeSend: () => void;
		inspectBatch?: WorkOrderBatchBinding;
		onKnownJobs?: (
			binding: WorkOrderBatchBinding,
			jobs: ReadonlyMap<string, string>,
		) => void;
	},
	providedStorage?: BatchStorage,
) {
	const discriminator = await creationIntentDigest(input);
	beforeSend();
	const storageKey = `bitovp.work-order-batch:${JSON.stringify([...scope, discriminator])}`;
	// Inspection is safe for this exact principal and document even if the
	// tab was cleared or storage is blocked. Never use the remembered seed
	// to open a batch or authorize dispatch.
	if (inspectBatch?.storageKey === storageKey)
		onKnownJobs?.(inspectBatch, new Map());
	let storage: BatchStorage;
	try {
		storage = providedStorage ?? sessionStorage;
	} catch {
		throw storageUnavailable();
	}

	function read() {
		try {
			const saved = storage.getItem(storageKey);
			return saved === null ? null : batchSchema.parse(JSON.parse(saved));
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

	// Links are display evidence only. Publish the scoped, validated tab
	// snapshot before OPEN_BATCH and the merged snapshot before a quota
	// failure can interrupt persistence. Neither grants dispatch authority.
	function showKnownJobs(batch: StoredBatch) {
		const jobs = new Map<string, string>();
		for (const [key, row] of Object.entries(batch.rows))
			if (row.resourceId) jobs.set(key, row.resourceId);
		onKnownJobs?.({ storageKey, seed: batch.seed }, jobs);
	}

	const existing = read();
	// An empty tab entry may only be a proposal left by a failed OPEN_BATCH.
	// It cannot supersede a previously confirmed seed until registration.
	const hasSeals = existing && Object.keys(existing.rows).length > 0;
	if (hasSeals) showKnownJobs(existing);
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
	if (!hasSeals || seed !== proposal) showKnownJobs(registered);
	const currentTab = read();
	if (!currentTab || currentTab.seed !== proposal) {
		if (currentTab)
			onKnownJobs?.({ storageKey, seed: currentTab.seed }, new Map());
		throw storageUnavailable();
	}
	if (seed !== proposal && Object.keys(currentTab.rows).length)
		throw storageUnavailable();
	// Never replace a local in-flight seal with another launch. A job link
	// from the server is useful for recovery, but is not proof of delivery.
	const conflicts = new Set<string>();
	const rows = currentTab.rows;
	for (const [key, remote] of Object.entries(registered.rows)) {
		const local = rows[key];
		if (!local) rows[key] = remote;
		else if (
			local.requestSha256 !== remote.requestSha256 ||
			(local.resourceId &&
				remote.resourceId &&
				local.resourceId !== remote.resourceId)
		)
			conflicts.add(key);
		else if (remote.resourceId) local.resourceId = remote.resourceId;
	}
	showKnownJobs({ seed, rows });
	write({ seed, rows });

	function current() {
		const batch = read();
		if (!batch || batch.seed !== seed) throw storageUnavailable();
		return batch;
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
		binding: { storageKey, seed },
		async recover(): Promise<Map<string, WorkOrderReceipt>> {
			const receipts = new Map<string, WorkOrderReceipt>();
			for (const [key, { requestSha256, resourceId }] of Object.entries(
				current().rows,
			)) {
				beforeSend();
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
					receipts.set(key, remember(key, requestSha256, receipt));
				} catch (error) {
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
					else if (status === 410 && code === "CREATE_REQUEST_GONE")
						receipts.set(key, { status: "gone" });
					else receipts.set(key, quarantine(resourceId));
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
			if (prior?.resourceId) return quarantine(prior.resourceId);
			if (conflicts.has(key) || (prior && prior.requestSha256 !== launchDigest))
				throw new ApiError(409, "An earlier work order receipt is unresolved", {
					code: WORK_ORDER_RECEIPT_PENDING,
				});
			const row = {
				requestSha256: launchDigest,
				...(prior && { repeated: true as const }),
			};
			batch.rows[key] = row;
			write(batch);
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
				const receipt = remember(key, launchDigest, jobReceipt(job, "submit"));
				if (
					receipt.status === "accepted" &&
					job.enqueueConfirmed === true &&
					!job.replayed
				)
					confirmedEnqueues.add(receipt.resourceId);
				return receipt;
			} catch (error) {
				const code = creationErrorCode(error);
				if (
					!prior &&
					error instanceof ApiError &&
					error.status === 409 &&
					(code === WORK_ORDER_PREVIEW_CHANGED ||
						code === WORK_ORDER_RECEIPT_PENDING)
				) {
					const latest = current();
					const pending = latest.rows[key];
					// A sole attempt rejected before creation can be reviewed again.
					// A repeat may still have an earlier in-flight acceptance.
					if (
						pending?.requestSha256 === launchDigest &&
						!pending.repeated &&
						!pending.resourceId
					) {
						delete latest.rows[key];
						write(latest);
					}
				}
				throw error;
			}
		},
	};
}
