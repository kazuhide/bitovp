import { aisaClips } from "@/lib/server/aisa-live-clips";

export async function GET(
	req: Request,
	context: { params: Promise<{ analysisId: string }> },
) {
	return aisaClips(req, (await context.params).analysisId);
}
