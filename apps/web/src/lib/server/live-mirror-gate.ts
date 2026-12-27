import "server-only";
import { type LiveChannelPlan, liveMirrorAccess } from "@bitovp/core";
import { z } from "zod";
import type { AuthenticatedContext } from "../auth/tenancy";
import {
	type LiveMirrorAction,
	liveMirrorConfirmation,
} from "../live-mirror-confirmation";
import { jsonError } from "./http";

const confirmed = z.strictObject({
	mode: z.literal("confirmPublicLiveMirrors"),
	confirmation: z.string().regex(/^[0-9a-f]{64}$/),
	request: z.looseObject({ plan: z.unknown() }),
});

export function liveWriteEnvelope(raw: unknown) {
	const parsed = confirmed.safeParse(raw);
	if (parsed.success) return parsed.data;
	return { request: raw, confirmation: undefined };
}

/** Apply after receipt lookup and before any admission side effect. A rollback
 * must retain this gate (or a verified external write fence). Unknown settings
 * stop every new Live plan write, leaving receipt inspection available. */
export function liveMirrorWriteGate(
	tenant: AuthenticatedContext | undefined,
	plan: LiveChannelPlan,
	source: LiveMirrorAction,
	confirmation?: string,
) {
	const mode = process.env.BITOVP_LIVE_MIRROR_WRITES ?? "confirm";
	const paused = () =>
		jsonError(503, "Live plan writes are paused", {
			code: "LIVE_MIRROR_WRITES_PAUSED",
		});
	if (mode !== "confirm" && mode !== "private-only") return paused();
	const access = liveMirrorAccess(plan);
	if (access.issues.length)
		return jsonError(400, "Live mirror access conflict", {
			issues: access.issues,
		});
	if (!access.requiresConfirmation && !confirmation) return;
	if (mode !== "confirm") return paused();
	if (
		!tenant ||
		tenant.isImpersonating ||
		!confirmation ||
		confirmation !==
			liveMirrorConfirmation(
				plan,
				[tenant.organizationId, tenant.actor],
				source,
				access.writes,
			)
	) {
		const reason =
			!tenant || tenant.isImpersonating
				? "principal"
				: confirmation
					? "mismatch"
					: "missing";
		console.info("[live-mirror] confirmation rejected", {
			action: source.action,
			reason,
		});
		return jsonError(
			409,
			"Reload and confirm public Live mirror destinations before submitting",
			{ code: "LIVE_MIRROR_CONFIRMATION_REQUIRED", reason },
		);
	}
}
