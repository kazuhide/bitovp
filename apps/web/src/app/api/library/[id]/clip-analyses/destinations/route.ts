import { invalidIdResponse } from "@/lib/server/http";
import { listVodClipDestinations } from "@/lib/server/vod-clipping";

type Context = { params: Promise<{ id: string }> };

export async function GET(req: Request, { params }: Context) {
	const { id } = await params;
	return invalidIdResponse(id) ?? listVodClipDestinations(req, id);
}
