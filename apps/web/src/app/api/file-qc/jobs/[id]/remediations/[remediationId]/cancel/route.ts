import { requestRemediationCancellation } from "@bitovp/db";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string; remediationId: string }> };

export async function POST(req: Request, { params }: RouteParams) {
	const { id, remediationId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(remediationId);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const owned = await auth.ctx.prisma.remediationJob.findUnique({
			where: { id: remediationId, sourceQcJobId: id },
			select: { id: true },
		});
		if (!owned) return jsonError(404, "Remediation not found");
		const job = await requestRemediationCancellation(
			auth.ctx.prisma,
			remediationId,
		);
		if (!job) return jsonError(404, "Remediation not found");
		return NextResponse.json(
			{ id: job.id, status: job.status },
			{
				headers: { "Cache-Control": "no-store" },
			},
		);
	} catch (error) {
		return routeError(error);
	}
}
