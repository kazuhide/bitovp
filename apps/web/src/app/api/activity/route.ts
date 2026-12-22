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

function browserContext(req: Request) {
	if (bearerToken(req.headers.get("authorization")) !== null)
		throw new AuthContextError(403, "A browser session is required");
	return resolveAuthenticatedContext(req.headers);
}

// Next's default HEAD would open an SSE subscription. The AWS evaluation
// gateway only credits successful receipts marked by the interactive page.
export async function HEAD(req: Request) {
	try {
		await browserContext(req);
		return new Response(null, {
			status: 204,
			headers: { "cache-control": "private, no-store" },
		});
	} catch (error) {
		return new Response(null, {
			status: authError(error).status,
			headers: { "cache-control": "private, no-store" },
		});
	}
}

export async function GET(req: Request) {
	try {
		const tenant = await browserContext(req);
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
