import { bearerToken } from "@/lib/auth/api-token-gate";
import { authError } from "@/lib/auth/route-context";
import {
	AuthContextError,
	resolveAuthenticatedContext,
} from "@/lib/auth/tenancy";
import {
	createActivityResponse,
	subscribeToActivity,
} from "@/lib/server/activity-stream";

export async function GET(req: Request) {
	try {
		if (bearerToken(req.headers.get("authorization")) !== null)
			throw new AuthContextError(403, "A browser session is required");
		const tenant = await resolveAuthenticatedContext(req.headers);
		const { payload } = tenant;
		const expiresAt = payload
			? Math.min(
					payload.exp,
					payload.abs,
					payload.mode === "users"
						? (payload.impersonationExpiresAt ?? Infinity)
						: Infinity,
				)
			: undefined;
		return createActivityResponse({
			signal: req.signal,
			expiresAt,
			authorize: async () => {
				const current = await resolveAuthenticatedContext(req.headers);
				return (
					current.organizationId === tenant.organizationId &&
					current.effectiveUserId === tenant.effectiveUserId &&
					!(current.user?.mustChangePassword ?? false)
				);
			},
			subscribe: (subscriber) =>
				subscribeToActivity(tenant.organizationId, subscriber),
		});
	} catch (error) {
		return authError(error);
	}
}
