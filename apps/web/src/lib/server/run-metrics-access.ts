import "server-only";
import { createHash } from "node:crypto";
import { hasAisaLiveBinding, isAisaManagedLivePlan } from "@bitovp/core";
import { z } from "zod";
import { roleAtLeast } from "@/lib/auth/roles";
import { aisaLiveAccessAllowed } from "./aisa-live-access";
import type { ServerContext } from "./context";
import { latestMetricObservation } from "./run-metric-samples";

type Principal = ServerContext["tenant"];

/** A page/session consistency check. This value can never grant access. */
export function metricScope(tenant: Principal): string {
	if (!tenant) return "";
	return createHash("sha256")
		.update(
			JSON.stringify([
				tenant.organizationId,
				tenant.actor,
				tenant.actorUserId,
				tenant.effectiveUserId,
				tenant.role,
				tenant.isImpersonating,
			]),
		)
		.digest("hex");
}

export function canReadRunMetrics(
	tenant: Principal,
	plan: unknown,
	channel?: unknown,
	run?: unknown,
): boolean {
	return Boolean(
		tenant &&
			roleAtLeast(tenant.role, "OPERATOR") &&
			(!(isAisaManagedLivePlan(plan) || hasAisaLiveBinding(channel, run)) ||
				aisaLiveAccessAllowed(tenant)),
	);
}

/** AISA-managed plans can have an observed HLS output without a manifest plan. */
export function hasHls(plan: unknown): boolean {
	if (isAisaManagedLivePlan(plan)) return true;
	const manifests = (plan as { liveManifests?: unknown } | null)?.liveManifests;
	return Array.isArray(manifests) && manifests.some((m) => m?.kind === "HLS");
}

/** Server-only projection for both the page and its API. The logs and AISA
 * binding fields are for hasAisaLiveBinding only, never part of the DTO. */
export function findMetricRun(
	ctx: ServerContext,
	channelId: string,
	runId: string,
) {
	return ctx.prisma.liveChannelRun.findFirst({
		where: { id: runId, liveChannelId: channelId },
		select: {
			id: true,
			liveChannelId: true,
			seq: true,
			status: true,
			createdAt: true,
			runningSince: true,
			endedAt: true,
			lastHeartbeat: true,
			lastHeartbeatPushAt: true,
			bitmovinEncodingId: true,
			stepLog: true,
			aisaAnalysisId: true,
			aisaStatus: true,
			aisaSnapshot: true,
			liveChannel: {
				select: { name: true, plan: true, origin: true, stepLog: true },
			},
		},
	});
}

const persistedHeartbeat = z.object({ at: z.iso.datetime({ offset: true }) });

/** Resolve only after the tenant and AISA checks. The display bound of a
 * legacy closed run does not establish an audited stop time. */
export async function metricWindowEnd(
	ctx: ServerContext,
	run: NonNullable<Awaited<ReturnType<typeof findMetricRun>>>,
	nowMs: number,
) {
	if (run.endedAt) return run.endedAt;
	if (run.status !== "STOPPED" && run.status !== "ERROR") return null;
	const start = run.runningSince ?? run.createdAt;
	const valid = (date: Date | null) =>
		date && date >= start && date.getTime() <= nowMs ? date : null;
	// Migration 20260817040152 also filled lastHeartbeatAt with its own
	// timestamp for silent runs. Only the saved sample proves a Poll clock.
	const saved = persistedHeartbeat.safeParse(run.lastHeartbeat);
	const poll = (saved.success && valid(new Date(saved.data.at))) || start;
	const push = valid(run.lastHeartbeatPushAt);
	const clock = push && push > poll ? push : poll;
	if (!ctx.tenant) return clock;

	// Poll can start before the provider observation and Push clocks may
	// truncate microseconds. Include later observations in either case.
	const latest = await latestMetricObservation(ctx.prisma, {
		organizationId: ctx.tenant.organizationId,
		channelId: run.liveChannelId,
		runId: run.id,
		encodingId: run.bitmovinEncodingId,
		fromMs: clock.getTime(),
		toMs: nowMs,
		nowMs,
	});
	const observed = valid(latest);
	return observed && observed > clock ? observed : clock;
}
