import {
	encodingPlanSchema,
	FILE_QC_UNAVAILABLE_MESSAGE,
	masterKeyFromEnv,
	outputFileCollisions,
	planRequestsFileQc,
	stepLogSchema,
	validatePlan,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { NextResponse } from "next/server";
import { getServerContext } from "@/lib/server/context";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import {
	resolveAzureDeliveryPlan,
	serverPlanValidationOptions,
} from "@/lib/server/plan-validation";
import { getOrchestratorQueue } from "@/lib/server/queue";
import { validateVodInputPreparation } from "@/lib/server/vod-input-preparation";
import { azureOutputAccountError } from "@/lib/vod-azure-outputs";

type RouteParams = { params: Promise<{ id: string }> };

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
		const row = await ctx.prisma.encodingJob.findUnique({ where: { id } });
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
		if (plan.success && planRequestsFileQc(plan.data.qc))
			return jsonError(409, FILE_QC_UNAVAILABLE_MESSAGE, {
				code: "FILE_QC_UNAVAILABLE",
			});
		// A retry keeps completed resources. Check the current accounts before
		// reuse, without relabelling old steps or changing a saved plan.
		if (plan.success) {
			const resolved = await resolveAzureDeliveryPlan(ctx.prisma, plan.data);
			if (!resolved.plan)
				return jsonError(409, azureOutputAccountError, {
					code: "AZURE_OUTPUT_ACCOUNT_CHANGED",
				});
			if (resolved.plan.outputs.some((output) => output.kind === "AZURE")) {
				// Keep legacy non-Azure whole-file warnings. Azure delivery and
				// generated QC files must not overwrite one another on a resume.
				const conflict = outputFileCollisions(resolved.plan, "warning").find(
					(issue) =>
						issue.level === "error" &&
						(issue.code === "PLAN_OUTPUT_FILE_COLLISION" ||
							issue.code === "PLAN_QC_MIRROR_OUTPUT_COLLISION" ||
							issue.code === "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION" ||
							issue.code === "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION" ||
							issue.code === "PLAN_AES_KEY_FILE_COLLISION"),
				);
				if (conflict)
					return jsonError(409, conflict.message, { code: conflict.code });
			}
		}
		if (plan.success && plan.data.inputTimelinePreparation) {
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
			(plan.data.internal?.hevcV2 || plan.data.concatenationStreams.length > 0)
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
		const entries = stepLogSchema
			.parse(row.stepLog)
			.map((entry) =>
				entry.status === "FAILED" || entry.status === "RUNNING"
					? { ...entry, status: "PENDING" as const, error: undefined }
					: entry,
			);
		// Atomic claim: only one concurrent retry can flip ERROR → QUEUED
		// (single-writer contract; the worker assumes one active job per row).
		const { count } = await ctx.prisma.encodingJob.updateMany({
			where: { id, status: "ERROR", remoteStopRequestedAt: null },
			data: {
				status: "QUEUED",
				// The original Work Order acknowledgement cannot vouch for this enqueue.
				queueGeneration: { increment: 1 },
				error: null,
				// rev431: a retry may RESUME the same encoding , so a
				// stop/CREATED confirmation for that pointer is stale from here.
				encoderStoppedConfirmedFor: null,
				stepLog: entries as unknown as Prisma.InputJsonValue,
			},
		});
		if (count === 0) {
			return jsonError(
				409,
				"Job changed or remote STOP was requested; refresh and use re-run-as-new if STOP was requested",
			);
		}
		try {
			await getOrchestratorQueue().add(
				"orchestrate",
				{ encodingJobId: id },
				// Unique per attempt: a completed BullMQ job with the same id
				// would otherwise swallow the re-enqueue.
				{
					jobId: `${id}-retry-${Date.now()}`,
					removeOnComplete: 1000,
					removeOnFail: 1000,
				},
			);
		} catch (enqueueErr) {
			// Leave the row recoverable instead of stranding it in QUEUED.
			await ctx.prisma.encodingJob.update({
				where: { id },
				data: { status: "ERROR", error: "Enqueue failed — retry again" },
			});
			throw enqueueErr;
		}
		return NextResponse.json({ id, status: "QUEUED" });
	} catch (err) {
		return routeError(err);
	}
}
