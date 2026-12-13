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
			repeated: z.literal(true).optional(),
		}),
	),
});
type StoredBatch = z.infer<typeof batchSchema>;
type BatchStorage = Pick<Storage, "getItem" | "setItem">;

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
	}: {
		scope: string[];
		headers: Record<string, string>;
		beforeSend: () => void;
	},
	providedStorage?: BatchStorage,
) {
	const discriminator = await creationIntentDigest(input);
	beforeSend();
	let storage: BatchStorage;
	try {
		storage = providedStorage ?? sessionStorage;
	} catch {
		throw storageUnavailable();
	}
	const storageKey = `bitovp.work-order-batch:${JSON.stringify([...scope, discriminator])}`;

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

	const existing = read();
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
	const currentTab = read();
	if (!currentTab || currentTab.seed !== proposal) throw storageUnavailable();
	const { seed } = registered;
	if (seed !== proposal && Object.keys(currentTab.rows).length)
		throw storageUnavailable();
	// Preserve local seals on conflict. The normal digest-bound lookup will
	// quarantine the row instead of silently adopting a different launch.
	write({ seed, rows: { ...registered.rows, ...currentTab.rows } });

	function current() {
		const batch = read();
		if (!batch || batch.seed !== seed) throw storageUnavailable();
		return batch;
	}

	return {
		seed,
		async recover(): Promise<Map<string, WorkOrderReceipt>> {
			const receipts = new Map<string, WorkOrderReceipt>();
			for (const [key, { requestSha256 }] of Object.entries(current().rows)) {
				beforeSend();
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
					receipts.set(key, receipt);
				} catch (error) {
					const code = creationErrorCode(error);
					if (code === CREATE_REQUEST_NOT_FOUND)
						receipts.set(key, { status: "pending", requestSha256 });
					else if (code === "CREATE_REQUEST_GONE")
						receipts.set(key, { status: "gone" });
					else receipts.set(key, { status: "quarantined" });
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
			if (prior && prior.requestSha256 !== launchDigest)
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
				return jobReceipt(
					await apiFetch(WORK_ORDER_ENDPOINT, {
						method: "POST",
						headers: { ...headers, "Idempotency-Key": key },
						body: JSON.stringify({
							...request,
							managedBatch: true,
							submit: { id, digest: launchDigest },
						}),
					}),
					"submit",
				);
			} catch (error) {
				if (!prior && creationErrorCode(error) === WORK_ORDER_PREVIEW_CHANGED) {
					const latest = current();
					const pending = latest.rows[key];
					// A sole attempt rejected before creation can be reviewed again.
					// A repeat may still have an earlier in-flight acceptance.
					if (pending?.requestSha256 === launchDigest && !pending.repeated) {
						delete latest.rows[key];
						write(latest);
					}
				}
				throw error;
			}
		},
	};
}
