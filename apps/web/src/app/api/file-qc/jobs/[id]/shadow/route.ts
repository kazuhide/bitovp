import { readFileQcShadowRun } from "@bitovp/db";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";

export const runtime = "nodejs";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "ADMIN");
		if (!auth.ok) return auth.response;
		const result = await readFileQcShadowRun(
			auth.ctx.prisma,
			auth.tenant.organizationId,
			id,
		);
		if (!result) return jsonError(404, "File QC not found");
		return NextResponse.json(result, {
			headers: { "Cache-Control": "private, no-store" },
		});
	} catch (error) {
		return routeError(error);
	}
}
