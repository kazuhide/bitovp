import { fileQcPreviewResponse } from "@/lib/server/file-qc-preview-response";

export const runtime = "nodejs";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	return fileQcPreviewResponse(req, id, null);
}
