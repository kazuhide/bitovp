import { watchObjectExtension } from "@bitovp/core";
import { NextResponse } from "next/server";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	inspectWatchSource,
	watchReceiptFields,
	watchSourceConflict,
} from "@/lib/server/watch-source";
import {
	latestWatchRearm,
	pendingWatchWork,
	watchRetryMessages,
} from "@/lib/server/watch-upload";
import { objectBusy, revisionConflict } from "@/lib/watch/managed-events";
import {
	lockedManagedRule,
	revisionApprovalSchema,
	watchOperator,
} from "@/lib/watch/replay";

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string; objectId: string }> },
) {
	const { id, objectId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(objectId);
	if (invalid) return invalid;
	const input = revisionApprovalSchema.safeParse(await readJson(req));
	if (!input.success) return validationError(input.error);
	try {
		const ctx = await getServerContext(req.headers);
		const denied = watchOperator(ctx);
		if (denied) return denied;
		const identity = { id: objectId, watchRuleId: id };
		// HEAD outside the transaction; verify the receipt, storage binding and proof again under lock.
		const proof = await inspectWatchSource(ctx, identity);
		return await ctx.prisma.$transaction(async (tx) => {
			const rule = await lockedManagedRule(tx, id);
			if (!rule) return jsonError(404, "Watch rule not found");
			if (
				!rule.eventEnabled ||
				input.data.approvedConfigRevision !== rule.configRevision
			)
				return revisionConflict();
			const where = {
				...identity,
				state: "ERROR" as const,
				holdReason: "WATCH_CONFIG_REVISION_CHANGED",
				encodingJobId: null,
				acceptedConfigRevision: input.data.expectedAcceptedRevision,
			};
			const source = await tx.watchedObject.findFirst({
				where,
				include: { watchRule: watchReceiptFields.watchRule },
			});
			if (!source) return revisionConflict();
			if (
				rule.extensions.length &&
				!rule.extensions.includes(watchObjectExtension(source.objectKey))
			)
				return jsonError(422, "Extension is outside the current allowlist");
			const conflict = await watchSourceConflict(tx, source, proof);
			if (conflict)
				return jsonError(409, watchRetryMessages[conflict], { code: conflict });
			const latest = await latestWatchRearm(tx, source);
			if (
				(latest && latest.createdAt > source.createdAt) ||
				(await tx.watchedObject.findFirst({
					where: {
						watchRuleId: id,
						objectKey: source.objectKey,
						id: { not: objectId },
						OR: [pendingWatchWork, { createdAt: { gte: source.createdAt } }],
					},
					select: { id: true },
				}))
			)
				return objectBusy();
			// Existing bitovp_watch_object_capacity trigger wakes the worker after commit.
			const result = await tx.watchedObject.updateMany({
				where,
				data: {
					state: "STABLE",
					holdReason: null,
					error: null,
					acceptedConfigRevision: rule.configRevision,
				},
			});
			if (result.count !== 1) return revisionConflict();
			return NextResponse.json(
				{ id: source.id, state: "STABLE" },
				{ status: 202 },
			);
		});
	} catch (e) {
		return routeError(e);
	}
}
