import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import { readFileQcThumbnail } from "@/lib/server/file-qc-thumbnail";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";

export const runtime = "nodejs";
type RouteParams = { params: Promise<{ id: string; findingId: string }> };

export async function GET(req: Request, { params }: RouteParams) {
	const { id, findingId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(findingId);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		if (auth.tenant.isImpersonating)
			return jsonError(403, "Evidence requires an active organization session");
		const row = await auth.ctx.prisma.fileQcFinding.findFirst({
			where: { id: findingId, qcJobId: id, qcJob: { status: "FINISHED" } },
			select: { evidenceThumbnailKey: true },
		});
		const thumbnail = row?.evidenceThumbnailKey
			? await readFileQcThumbnail(
					auth.tenant.organizationId,
					id,
					findingId,
					row.evidenceThumbnailKey,
				)
			: null;
		if (!thumbnail) return jsonError(404, "File QC thumbnail not found");
		return new Response(
			req.method === "HEAD" ? null : Uint8Array.from(thumbnail.bytes),
			{
				headers: {
					"Cache-Control": "private, no-store",
					"Content-Type": "image/jpeg",
					"Content-Length": String(thumbnail.bytes.length),
					"X-Content-Type-Options": "nosniff",
				},
			},
		);
	} catch (error) {
		return routeError(error);
	}
}

export const HEAD = GET;
