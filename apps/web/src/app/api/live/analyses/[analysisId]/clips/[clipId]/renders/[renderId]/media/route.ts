import { aisaClipMedia } from "@/lib/server/aisa-live-clips";

export async function GET(
	req: Request,
	context: {
		params: Promise<{ analysisId: string; clipId: string; renderId: string }>;
	},
) {
	const { analysisId, clipId, renderId } = await context.params;
	return aisaClipMedia(req, analysisId, clipId, renderId);
}

export const HEAD = GET;
