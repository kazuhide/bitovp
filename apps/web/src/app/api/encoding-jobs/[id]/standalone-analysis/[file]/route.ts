import { getServerContext } from "@/lib/server/context";
import { invalidIdResponse, routeError } from "@/lib/server/http";
import { downloadStandaloneVodAnalysis } from "@/lib/server/standalone-vod-analysis";

type Params = { params: Promise<{ id: string; file: string }> };

export async function GET(req: Request, { params }: Params) {
	const { id, file } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		return await downloadStandaloneVodAnalysis(
			await getServerContext(),
			req,
			id,
			file,
		);
	} catch (error) {
		return routeError(error);
	}
}

export const HEAD = GET;
