import { invalidIdResponse } from "@/lib/server/http";
import { generateVodClips } from "@/lib/server/vod-clipping";

type Context = { params: Promise<{ id: string; analysisTaskId: string }> };
export async function POST(req: Request, { params }: Context) {
	const { id, analysisTaskId } = await params;
	return (
		invalidIdResponse(id) ??
		invalidIdResponse(analysisTaskId) ??
		generateVodClips(req, id, analysisTaskId)
	);
}
