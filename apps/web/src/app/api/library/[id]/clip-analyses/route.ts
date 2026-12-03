import { invalidIdResponse } from "@/lib/server/http";
import { listVodClips, prepareVodClips } from "@/lib/server/vod-clipping";

type Context = { params: Promise<{ id: string }> };
export async function GET(req: Request, { params }: Context) {
	const { id } = await params;
	return invalidIdResponse(id) ?? listVodClips(req, id);
}
export async function POST(req: Request, { params }: Context) {
	const { id } = await params;
	return invalidIdResponse(id) ?? prepareVodClips(req, id);
}
