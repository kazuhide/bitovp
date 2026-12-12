import { updateQcProfile } from "@bitovp/db";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	publicFileQcProfile,
	updateProfileSchema,
} from "@/lib/server/file-qc-profiles";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string }> };
const noStore = { "Cache-Control": "no-store" };

export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const profile = await auth.ctx.prisma.qcProfile.findUnique({
			where: { id },
		});
		if (!profile) return jsonError(404, "QC profile not found");
		return NextResponse.json(publicFileQcProfile(profile), {
			headers: noStore,
		});
	} catch (error) {
		return routeError(error);
	}
}

export async function PATCH(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "ADMIN");
		if (!auth.ok) return auth.response;
		const parsed = updateProfileSchema.safeParse(await readJson(req));
		if (!parsed.success) return validationError(parsed.error);
		const { prisma } = auth.ctx;
		const profile = await updateQcProfile(prisma, id, parsed.data);
		if (!profile) {
			const exists = await prisma.qcProfile.findUnique({
				where: { id },
				select: { id: true },
			});
			return exists
				? jsonError(
						409,
						"QC profile is read-only or was changed; reload the profile",
					)
				: jsonError(404, "QC profile not found");
		}
		return NextResponse.json(publicFileQcProfile(profile), {
			headers: noStore,
		});
	} catch (error) {
		return routeError(error);
	}
}
