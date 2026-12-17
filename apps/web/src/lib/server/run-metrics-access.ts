import "server-only";
import { createHash } from "node:crypto";
import { hasAisaLiveBinding, isAisaManagedLivePlan } from "@bitovp/core";
import { roleAtLeast } from "@/lib/auth/roles";
import { aisaLiveAccessAllowed } from "./aisa-live-access";
import type { ServerContext } from "./context";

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
