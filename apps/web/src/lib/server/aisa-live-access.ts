import "server-only";
import { aisaLivePreviewEnabled } from "@bitovp/core/aisa-live-client";
import { z } from "zod";

const uuid = z.uuid();

/** Call only with the freshly authenticated server context's tenant. */
export function aisaLiveAccessAllowed(tenant: unknown): boolean {
	if (
		!aisaLivePreviewEnabled() ||
		!tenant ||
		typeof tenant !== "object" ||
		Array.isArray(tenant)
	)
		return false;
	const principal = tenant as Record<string, unknown>;
	const user = uuid.safeParse(principal.actorUserId);
	if (
		!user.success ||
		principal.effectiveUserId !== user.data ||
		principal.actor !== `user:${user.data}` ||
		principal.role !== "ADMIN" ||
		principal.actorRole !== "ADMIN" ||
		principal.isImpersonating !== false
	)
		return false;

	// An explicit organization policy replaces the single-user policy.
	// A typo must not partially enable a list or fall back to the old user.
	const configured = process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS?.trim();
	if (configured) {
		const ids = configured.split(",").map((id) => id.trim().toLowerCase());
		return (
			ids.every((id) => uuid.safeParse(id).success) &&
			typeof principal.organizationId === "string" &&
			ids.includes(principal.organizationId.toLowerCase())
		);
	}
	return process.env.BITOVP_AISA_LIVE_PREVIEW_USER_ID?.trim() === user.data;
}
