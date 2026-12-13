import { masterKeyFromEnv } from "@bitovp/core";
import { NextResponse } from "next/server";
import { writeAuditLog } from "@/lib/server/audit";
import { getServerContext } from "@/lib/server/context";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { getOrchestratorQueue } from "@/lib/server/queue";
import { unconfirmedVodEnqueue } from "@/lib/server/vod-enqueue";
import {
	claimVodRecovery,
	recoveryDelivery,
	watchJobFields,
	watchRetryMessages,
} from "@/lib/server/watch-upload";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * Override-and-deliver : resume a
 * QC_FAILED job's deferred manifest group DESPITE the failing verdict. The
 * verdict is not amended — the evidence report keeps stating FAIL, plus the
 * fact that delivery was forced (`qcOverriddenAt`). JOB-LEVEL by design
 * (design §6: not per-rule).
 *
 * Mechanics mirror /retry: an atomic status claim is the lock (only one
 * concurrent override can flip QC_FAILED→QUEUED), the enqueue uses a
 * timestamped jobId (a completed BullMQ job under the plain id would swallow
 * the add), and an enqueue error reverts an unclaimed attempt's flag
 * and status together. The audit records whether rollback succeeded.
 * As with /retry, a hard crash between claim and enqueue can leave
 * the job in QUEUED (review-203 N1).
 */
export async function POST(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		// Fail fast like /retry (review-203 N3): with a broken MASTER_KEY the
		// worker cannot decrypt anything — consuming the override (audit +
		// flag + QUEUED) for a run that can only land ERROR wastes the
		// operator's audited decision.
		masterKeyFromEnv();
		const ctx = await getServerContext();
		const row = await ctx.prisma.encodingJob.findUnique({
			where: { id },
			select: { ...watchJobFields, stepLog: true },
		});
		if (!row) {
			return jsonError(404, "Not found");
		}
		if (row.status !== "QC_FAILED") {
			return jsonError(
				409,
				`Only QC_FAILED jobs can be delivered anyway (status: ${row.status})`,
			);
		}
		// A QC_FAILED job with no deferred steps has nothing to deliver —
		// possible only for a corrupted log, but 409 beats a silent FINISH.
		const entries = Array.isArray(row.stepLog)
			? (row.stepLog as { phase?: string; status?: string }[])
			: [];
		if (!entries.some((entry) => entry.phase === "post-qc")) {
			return jsonError(409, "This job has no blocked manifest steps");
		}
		const overriddenAt = new Date();
		const claimed = await claimVodRecovery(ctx, row, "QC_FAILED", {
			status: "QUEUED",
			// The original Work Order acknowledgement cannot vouch for this enqueue.
			queueGeneration: { increment: 1 },
			error: null,
			qcOverriddenAt: overriddenAt,
		});
		if ("conflict" in claimed)
			return jsonError(409, watchRetryMessages[claimed.conflict], {
				code: claimed.conflict,
			});
		if (claimed.count === 0) {
			return jsonError(409, "Job is no longer in QC_FAILED state");
		}
		// The forced delivery is an audited decision: who forced what, when.
		// The actor comes from the request  — passing it is what
		// makes that true; the wrapper used to be handed no request at all and
		// this comment claimed attribution the row never got.
		await writeAuditLog(
			ctx,
			{
				method: "POST",
				path: `/api/encoding-jobs/${id}/qc-override`,
				statusCode: 200,
				response: { id, overriddenAt: overriddenAt.toISOString() },
			},
			req,
		);
		const delivery = recoveryDelivery(row, claimed.handoff);
		try {
			await getOrchestratorQueue().add(
				"orchestrate",
				delivery.data,
				// Unique per attempt — the /retry lesson: a completed BullMQ job
				// under the plain row id silently swallows the re-enqueue.
				{
					jobId: delivery.jobId,
					removeOnComplete: 1000,
					removeOnFail: 1000,
				},
			);
		} catch (enqueueErr) {
			const reverted = await ctx.prisma.encodingJob.updateMany({
				where: delivery.rollbackWhere,
				data: {
					...delivery.rollbackData,
					status: "QC_FAILED",
					error: "Enqueue failed — deliver anyway again",
					qcOverriddenAt: null,
				},
			});
			// The first audit records intent. A missing reply does not prove
			// that a worker failed to act on the override.
			await writeAuditLog(
				ctx,
				{
					method: "POST",
					path: `/api/encoding-jobs/${id}/qc-override`,
					statusCode: 500,
					response: {
						id,
						reverted: reverted.count === 1,
						error:
							reverted.count === 1
								? "enqueue failed — override rolled back"
								: "queue delivery unconfirmed — override not rolled back",
					},
				},
				req,
			);
			if (reverted.count === 0) return unconfirmedVodEnqueue();
			throw enqueueErr;
		}
		return NextResponse.json({
			id,
			status: "QUEUED",
			overriddenAt: overriddenAt.toISOString(),
		});
	} catch (err) {
		return routeError(err);
	}
}
