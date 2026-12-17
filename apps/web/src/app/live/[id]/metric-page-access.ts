import "server-only";
import type { ServerContext } from "@/lib/server/context";
import {
	canReadRunMetrics,
	metricScope,
} from "@/lib/server/run-metrics-access";
import { runPlaybackConfig } from "@/lib/server/run-playback-metrics";
import type { MetricAccess } from "./metric-window";

export function metricPageAccess(
	tenant: ServerContext["tenant"],
): MetricAccess | undefined {
	if (!tenant || !canReadRunMetrics(tenant, null)) return;
	return {
		scope: metricScope(tenant),
		actor: tenant.actorUserId,
		user: tenant.effectiveUserId,
		role: tenant.role,
		organizationId: tenant.organizationId,
		...runPlaybackConfig(tenant.organizationId),
	};
}
