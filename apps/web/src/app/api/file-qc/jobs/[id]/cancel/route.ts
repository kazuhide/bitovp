import { requestFileQcCancellation } from "@bitovp/db";
import { NextResponse } from "next/server";
import {
	authorizeFileQcRequest,
	publicFileQcListItem,
} from "@/lib/server/file-qc";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string }> };

export async function POST(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const row = await requestFileQcCancellation(auth.ctx.prisma, id);
		if (!row) return jsonError(404, "File QC not found");
		return NextResponse.json(
			publicFileQcListItem(row, auth.canReadPublicationStorage),
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}
