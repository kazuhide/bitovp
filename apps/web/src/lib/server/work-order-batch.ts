import "server-only";
import { createHash } from "node:crypto";
import type { AppPrismaClient } from "@bitovp/db";
import { z } from "zod";
import type { WorkOrderPreviewRequest } from "@/app/vod/intake/contract";
import type { AuthenticatedContext } from "@/lib/auth/tenancy";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";

type BatchClient = Pick<
	AppPrismaClient,
	"workOrderBatch" | "createRequest" | "$executeRaw"
>;
type BatchInput = Omit<WorkOrderPreviewRequest, "pricing">;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);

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
	{ format, document, mapping, defaultTemplateId, aisaSelection }: BatchInput,
) {
	return sha256({
		organizationId,
		actor,
		format,
		document,
		mapping,
		defaultTemplateId,
		aisaSelection,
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
	const seals = z.record(digest, digest).parse(batch.submitted);
	const keys = orders.map((order) => workOrderRequestKey(seed, order.id));
	// Also recover paid requests accepted before server batches were introduced.
	const accepted = await prisma.createRequest.findMany({
		where: { kind: "VOD_JOB", requestKey: { in: keys } },
		select: { requestKey: true, requestSha256: true, resourceId: true },
	});
	const rows: Record<string, { requestSha256: string; resourceId?: string }> =
		{};
	for (const key of keys) {
		const requestSha256 = seals[key];
		if (requestSha256) rows[key] = { requestSha256 };
	}
	// The resource link survives a failed status lookup, but never establishes
	// delivery or crosses a different launch digest.
	for (const { requestKey, requestSha256, resourceId } of accepted) {
		if (!seals[requestKey] || seals[requestKey] === requestSha256)
			rows[requestKey] = { requestSha256, resourceId };
	}
	return { seed, rows };
}

/** Lock the digest after validation and before dispatch. PostgreSQL rechecks
 * this predicate on the latest tuple, preserving concurrent rows and making
 * conflicting retries stop before calling the paid creation path. */
export async function sealWorkOrderRow(
	prisma: BatchClient,
	scopeHash: string,
	seed: string,
	key: string,
	requestSha256: string,
) {
	const count = await prisma.$executeRaw`
  UPDATE "WorkOrderBatch"
  SET "submitted" = "submitted" || jsonb_build_object(${key}::text, ${requestSha256}::text)
  WHERE "scopeHash" = ${scopeHash} AND "seed" = ${seed}
    AND (NOT ("submitted" ? ${key}::text) OR "submitted" ->> ${key}::text = ${requestSha256})
 `;
	return count === 1;
}
