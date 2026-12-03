import { vodClipIdSchema } from "@bitovp/core";
import { invalidIdResponse, jsonError } from "@/lib/server/http";
import { serveVodClipRender } from "@/lib/server/vod-clipping";

export const runtime = "nodejs";
type Context = {
	params: Promise<{ id: string; taskId: string; renderId: string }>;
};
export async function GET(req: Request, { params }: Context) {
	const { id, taskId, renderId } = await params;
	return (
		invalidIdResponse(id) ??
		invalidIdResponse(taskId) ??
		(vodClipIdSchema.safeParse(renderId).success
			? serveVodClipRender(req, id, taskId, renderId)
			: jsonError(400, "Invalid render ID"))
	);
}
export const HEAD = GET;
