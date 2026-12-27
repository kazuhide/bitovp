import { requestRecording } from "./handler";

export async function POST(
	req: Request,
	context: { params: Promise<{ id: string }> },
) {
	return requestRecording(req, context);
}
