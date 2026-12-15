import { fileQcPreviewResponse } from "@/lib/server/file-qc-preview-response";

export const runtime = "nodejs";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string; findingId: string }> },
) {
	const { id, findingId } = await params;
	return fileQcPreviewResponse(req, id, findingId);
}
