import {
	encodingPlanSchema,
	FILE_QC_UNAVAILABLE_MESSAGE,
	isLocalGpuEnabled,
	masterKeyFromEnv,
	planLocalGpuDisabledIssue,
	planRequestsFileQc,
	retainedVodOutputConflict,
	stepLogSchema,
	validatePlan,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { NextResponse } from "next/server";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	localGpuDisabledResponse,
	routeError,
} from "@/lib/server/http";
import {
	resolveAzureDeliveryPlan,
	serverPlanValidationOptions,
} from "@/lib/server/plan-validation";
import { getOrchestratorQueue } from "@/lib/server/queue";
import { unconfirmedVodEnqueue } from "@/lib/server/vod-enqueue";
import { validateVodInputPreparation } from "@/lib/server/vod-input-preparation";
import {
	claimVodRecovery,
	recoveryDelivery,
	watchJobFields,
	watchRetryMessages,
} from "@/lib/server/watch-upload";
import { azureOutputAccountError } from "@/lib/vod-azure-outputs";

type RouteParams = { params: Promise<{ id: string }> };

// Preserve the legacy recovery path for unrelated jobs. An unreadable
// plan cannot establish storage or QC ownership even if startup failed
// before the worker recorded its first successful step.
function needsOutputHistory(
	raw: unknown,
	entries: readonly { kind: string; step: string }[],
) {
	const document = raw as {
		qc?: unknown;
		inputs?: unknown;
		outputs?: unknown;
	} | null;
	return (
		document?.qc !== undefined ||
		[document?.inputs, document?.outputs].some(
			(rows) =>
				rows !== undefined &&
				(!Array.isArray(rows) ||
					rows.some(
						(io) =>
							io?.kind === "AZURE" || io?.expectedAccountName !== undefined,
					)),
		) ||
		entries.some(
			({ kind, step }) =>
				kind === "CREATE_INPUT_AZURE" ||
				kind === "CREATE_OUTPUT_AZURE" ||
				step.startsWith("qc-muxing:"),
		)
	);
}

/**
 * Re-enqueues an ERROR job. FAILED steps reset to PENDING; DONE steps keep
 * their resource ids, so the orchestrator resumes instead of recreating.
 */
export async function POST(_req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		// Fail fast before flipping state: a broken MASTER_KEY means the
		// worker cannot process the re-queued job (see POST route).
		masterKeyFromEnv();
		const ctx = await getServerContext();
		const row = await ctx.prisma.encodingJob.findUnique({
			where: { id },
			include: { watchedObjects: watchJobFields.watchedObjects },
		});
		if (!row) {
			return jsonError(404, "Not found");
		}
		if (row.status !== "ERROR") {
			return jsonError(
				409,
				`Only ERROR jobs can be retried (status: ${row.status})`,
			);
		}
		if (row.remoteStopRequestedAt) {
			return jsonError(
				409,
				"Remote STOP was requested; use re-run-as-new instead of reusing these resources",
			);
		}
		// Retained steps resume unchanged. Block the confirmed SMART_PASS conflict
		// and unqualified paired AV concatenation, without migrating or rejecting
		// saved jobs for unrelated historical configuration rules.
		const plan = encodingPlanSchema.safeParse(row.plan);
		if (
			plan.success &&
			planLocalGpuDisabledIssue(plan.data, isLocalGpuEnabled())
		)
			return localGpuDisabledResponse();
		if (plan.success && planRequestsFileQc(plan.data.qc))
			return jsonError(409, FILE_QC_UNAVAILABLE_MESSAGE, {
				code: "FILE_QC_UNAVAILABLE",
			});
		const saved = stepLogSchema.safeParse(row.stepLog);
		if (
			!saved.success ||
			(!plan.success && needsOutputHistory(row.plan, saved.data))
		) {
			return jsonError(
				409,
				"The saved output settings cannot be verified. Review the plan and use re-run-as-new.",
				{
					code: "RETRY_OUTPUT_HISTORY_INVALID",
				},
			);
		}
		if (plan.success) {
			// Inspect the actual saved state first. Current credentials cannot
			// identify an Azure resource already created by an older attempt.
			const conflict = retainedVodOutputConflict(plan.data, saved.data);
			if (conflict)
				return jsonError(409, conflict.message, { code: conflict.code });
		}
		// A retained START can already be running at Bitmovin. Let the worker
		// reconcile that exact encoding before checking mutable inputs. It
		// revalidates Azure pins and the receipt before every actual send.
		const cloud =
			plan.success &&
			plan.data.inputTimelinePreparation?.mode === "CLOUD_CONCATENATION";
		const starts = saved.data.filter(
			(entry) => entry.kind === "START_ENCODING",
		);
		const start = starts[0];
		const reconcileCloudStart =
			cloud &&
			starts.length === 1 &&
			start &&
			(start.status === "DONE" || !!start.startedAt) &&
			saved.data.some(
				(entry) =>
					entry.kind === "CREATE_ENCODING" &&
					entry.status === "DONE" &&
					entry.step === start.refs.encodingId &&
					!!entry.resourceId,
			);
		if (plan.success && !reconcileCloudStart) {
			const resolved = await resolveAzureDeliveryPlan(ctx.prisma, plan.data);
			if (!resolved.plan)
				return jsonError(409, azureOutputAccountError, {
					code: "AZURE_OUTPUT_ACCOUNT_CHANGED",
				});
		}
		if (
			plan.success &&
			plan.data.inputTimelinePreparation &&
			!reconcileCloudStart
		) {
			try {
				await validateVodInputPreparation(plan.data, true);
			} catch {
				return jsonError(
					409,
					"The prepared timeline is unavailable or changed. Prepare a new input before retrying.",
					{ code: "INPUT_PREPARATION_INVALID" },
				);
			}
		}
		if (
			plan.success &&
			(cloud ||
				plan.data.internal?.hevcV2 ||
				plan.data.concatenationStreams.length > 0)
		) {
			const issues = validatePlan(plan.data, serverPlanValidationOptions());
			const conflict = issues.find(
				(issue) => issue.code === "PLAN_INTERNAL_HEVC_V2_MULTIPLE_MUXINGS",
			);
			if (conflict)
				return jsonError(
					409,
					`Create a corrected new job instead of repeating this saved SMART_PASS muxing conflict. ${conflict.message}`,
					{ code: conflict.code },
				);
			const unqualified = issues.find(
				(issue) => issue.code === "PLAN_CONCATENATION_AV_UNQUALIFIED",
			);
			if (unqualified)
				return jsonError(
					409,
					`Create a corrected new job instead of repeating this saved unqualified AV concatenation. ${unqualified.message}`,
					{ code: unqualified.code },
				);
		}
		const entries = saved.data.map((entry) =>
			entry.status === "FAILED" || entry.status === "RUNNING"
				? { ...entry, status: "PENDING" as const, error: undefined }
				: entry,
		);
		// Claim the same attempt we inspected. Another retry could have already
		// reached ERROR again with newly created resources in its step log.
		const claimed = await claimVodRecovery(ctx, row, "ERROR", {
			status: "QUEUED",
			error: null,
			// A retry may resume the same encoding. Discard stale STOP evidence.
			encoderStoppedConfirmedFor: null,
			confirmedTerminalEncodingIds: [],
			confirmedNeverStartedEncodingIds: [],
			stepLog: entries as unknown as Prisma.InputJsonValue,
		});
		if ("conflict" in claimed)
			return jsonError(409, watchRetryMessages[claimed.conflict], {
				code: claimed.conflict,
			});
		if (claimed.count === 0) {
			return jsonError(
				409,
				"Job changed or remote STOP was requested; refresh and use re-run-as-new if STOP was requested",
			);
		}
		const delivery = recoveryDelivery(row, claimed.handoff);
		try {
			await getOrchestratorQueue().add(
				"orchestrate",
				delivery.data,
				// Unique per attempt: a completed BullMQ job with the same id
				// would otherwise swallow the re-enqueue.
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
					status: "ERROR",
					error: "Enqueue failed — retry again",
				},
			});
			if (reverted.count === 0) return unconfirmedVodEnqueue();
			throw enqueueErr;
		}
		return NextResponse.json({ id, status: "QUEUED" });
	} catch (err) {
		return routeError(err);
	}
}
