import "server-only";
import { createHash } from "node:crypto";
import type { AppPrismaClient, AppTransactionClient } from "@bitovp/db";
import { z } from "zod";
import type { WorkOrderPreviewRequest } from "@/app/vod/intake/contract";
import type { AuthenticatedContext } from "@/lib/auth/tenancy";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import type { CreateRequestIdentity } from "./create-request";

type BatchClient = Pick<
	AppPrismaClient,
	"workOrderBatch" | "createRequest" | "$executeRaw"
>;
type BatchInput = Omit<WorkOrderPreviewRequest, "pricing">;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const sealedRows = z.record(
	digest,
	z.union([
		digest.transform((requestSha256) => ({
			requestSha256,
			enqueuedJobId: undefined,
		})),
		z.strictObject({ requestSha256: digest, enqueuedJobId: z.uuid() }),
	]),
);

function sha256(value: object) {
	return createHash("sha256")
		.update(canonicalCreateRequestJson(value))
		.digest("hex");
}

// Pricing is advisory. Only inputs that affect the launch select a new batch.
export function workOrderScope(
	{
		organizationId,
		actor,
	}: Pick<AuthenticatedContext, "organizationId" | "actor">,
	{
		format,
		document,
		mapping,
		defaultTemplateId,
		aisaSelection,
		testBatch,
	}: BatchInput,
) {
	return sha256({
		organizationId,
		actor,
		format,
		document,
		mapping,
		defaultTemplateId,
		aisaSelection,
		...(testBatch ? { testBatch } : {}),
	});
}

export function workOrderRequestKey(seed: string, id: string) {
	return sha256({ seed, id });
}

/** Registration has no provider side effects. A concurrent first open keeps
 * the winning seed. An already-spent seed cannot be reused by another batch. */
export async function registerWorkOrderBatch(
	prisma: BatchClient,
	scopeHash: string,
	proposedSeed: string,
	orders: readonly { id: string }[],
) {
	await prisma.workOrderBatch.createMany({
		data: [{ scopeHash, seed: proposedSeed }],
		skipDuplicates: true,
	});
	const batch = await prisma.workOrderBatch.findFirst({
		where: { scopeHash },
		select: { seed: true, submitted: true },
	});
	if (!batch) return null;
	const { seed } = batch;
	const seals = sealedRows.parse(batch.submitted);
	const keys = orders.map((order) => workOrderRequestKey(seed, order.id));
	// Also recover paid requests accepted before server batches were introduced.
	const accepted = await prisma.createRequest.findMany({
		where: { kind: "VOD_JOB", requestKey: { in: keys } },
		select: { requestKey: true, requestSha256: true, resourceId: true },
	});
	const rows: Record<string, { requestSha256: string; resourceId?: string }> =
		{};
	for (const key of keys) {
		const requestSha256 = seals[key]?.requestSha256;
		if (requestSha256) rows[key] = { requestSha256 };
	}
	// The resource link survives a failed status lookup, but never establishes
	// delivery or crosses a different launch digest.
	for (const { requestKey, requestSha256, resourceId } of accepted) {
		if (!seals[requestKey] || seals[requestKey].requestSha256 === requestSha256)
			rows[requestKey] = { requestSha256, resourceId };
	}
	return { seed, rows };
}

/** Internal dispatch only. The HTTP request cannot supply this callback. */
export type WorkOrderAdmission = CreateRequestIdentity &
	Pick<AuthenticatedContext, "organizationId" | "actor"> & {
		seal: (tx: AppTransactionClient) => Promise<boolean>;
	};

/** Serialize admission in the same transaction as the job and receipt.
 * Validation failures cannot strand a new seal. Existing unresolved seals
 * still block siblings and permit only an identical retry. */
export function workOrderSeal(
	scopeHash: string,
	seed: string,
	key: string,
	requestSha256: string,
	orders: readonly { id: string }[],
	confirmedEnqueues: readonly string[] = [],
) {
	const keys = orders.map((order) => workOrderRequestKey(seed, order.id));
	return async (tx: AppTransactionClient) => {
		if (!keys.includes(key)) return false;
		const [batch] = await tx.$queryRaw<{ submitted: unknown }[]>`
   SELECT "submitted" FROM "WorkOrderBatch"
   WHERE "scopeHash" = ${scopeHash} AND "seed" = ${seed} FOR UPDATE
  `;
		if (!batch) return false;
		const seals = sealedRows.parse(batch.submitted);
		if (seals[key] && seals[key].requestSha256 !== requestSha256) return false;
		const others = [...new Set([...keys, ...Object.keys(seals)])].filter(
			(id) => id !== key,
		);
		if (others.length) {
			// Include paid receipts from before managed batches were introduced.
			const receipts = await tx.createRequest.findMany({
				where: { kind: "VOD_JOB", requestKey: { in: others } },
				select: { requestKey: true, requestSha256: true, resourceId: true },
			});
			const byKey = new Map(receipts.map((r) => [r.requestKey, r]));
			const jobs = await tx.encodingJob.findMany({
				where: { id: { in: receipts.map((r) => r.resourceId) } },
				select: { id: true, status: true, queueGeneration: true },
			});
			const byId = new Map(jobs.map((j) => [j.id, j]));
			for (const id of others) {
				const seal = seals[id],
					receipt = byKey.get(id);
				if (!seal && !receipt) continue;
				if (!receipt || (seal && receipt.requestSha256 !== seal.requestSha256))
					return false;
				const job = byId.get(receipt.resourceId);
				switch (job?.status) {
					case "RUNNING":
					case "AWAITING_QC":
					case "FINISHED":
						break;
					case "QUEUED":
						// The creation receipt alone predates queue.add. Both the server
						// and the current page must have observed the fresh delivery.
						if (
							job.queueGeneration !== 0 ||
							seal?.enqueuedJobId !== receipt.resourceId ||
							!confirmedEnqueues.includes(receipt.resourceId)
						)
							return false;
						break;
					default:
						return false;
				}
			}
		}
		if (seals[key]) return true;
		const count = await tx.$executeRaw`
   UPDATE "WorkOrderBatch" SET "submitted" = "submitted" || jsonb_build_object(${key}::text, ${requestSha256}::text)
   WHERE "scopeHash" = ${scopeHash} AND "seed" = ${seed}
  `;
		return count === 1;
	};
}

/** Record enqueue evidence only on the fresh VOD 201 path. A lookup or
 * replay cannot mint this evidence, including a race against queue.add. */
export async function confirmWorkOrderEnqueue(
	prisma: Pick<AppPrismaClient, "$executeRaw">,
	scopeHash: string,
	seed: string,
	key: string,
	requestSha256: string,
	resourceId: string,
) {
	const count = await prisma.$executeRaw`
  UPDATE "WorkOrderBatch" AS batch
  SET "submitted" = batch."submitted" || jsonb_build_object(${key}::text, jsonb_build_object(
   'requestSha256', ${requestSha256}::text, 'enqueuedJobId', ${resourceId}::text))
  WHERE batch."scopeHash" = ${scopeHash} AND batch."seed" = ${seed}
   AND batch."submitted" ->> ${key}::text = ${requestSha256}
   AND EXISTS (
    SELECT 1 FROM "CreateRequest" AS receipt
    JOIN "EncodingJob" AS job ON job.id = receipt."resourceId"
      AND job."organizationId" = receipt."organizationId" AND job."queueGeneration" = 0
    WHERE receipt."organizationId" = batch."organizationId"
      AND receipt.kind = 'VOD_JOB' AND receipt."requestKey" = ${key}
      AND receipt."requestSha256" = ${requestSha256} AND receipt."resourceId" = ${resourceId}::uuid
   )
 `;
	return count === 1;
}
