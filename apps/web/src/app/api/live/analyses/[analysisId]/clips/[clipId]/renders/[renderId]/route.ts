import { aisaClipRender } from "@/lib/server/aisa-live-clips";

export async function GET(
	req: Request,
	context: {
		params: Promise<{ analysisId: string; clipId: string; renderId: string }>;
	},
) {
	const { analysisId, clipId, renderId } = await context.params;
	return aisaClipRender(req, analysisId, clipId, renderId);
}
