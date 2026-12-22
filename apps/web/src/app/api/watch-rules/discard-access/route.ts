import { NextResponse } from "next/server";
import { requireOrganizationAdmin } from "@/lib/auth/tenancy";
import { jsonError, routeError } from "@/lib/server/http";

/** The CLI also checks the AWS account, the SSM organization on every
 * matching route and the actual receipt handle. This grants no AWS access. */
export async function GET(req: Request) {
	try {
		const { organizationId, actor, platformOwner } =
			await requireOrganizationAdmin(req.headers);
		const arn = process.env.BITOVP_AWS_WATCH_LAMBDA_ARN;
		if (!arn) return jsonError(404, "AWS watch forwarding is disabled");
		return NextResponse.json(
			{ organizationId, actor, platformOwner, arn },
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (e) {
		return routeError(e);
	}
}
