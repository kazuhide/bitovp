import { NextResponse } from "next/server";
import { clientKey, createFixedWindowLimiter } from "@/lib/server/rate-limit";
import {
	readVodInputPreviewJson,
	vodInputPreviewRouteError,
} from "@/lib/server/vod-input-preview-http";
import { createVodInputPreviewTask } from "@/lib/server/vod-input-previews";

const limiter = createFixedWindowLimiter({
	scope: "vod-input-previews",
	limit: 30,
	windowMs: 60_000,
});
export async function POST(req: Request) {
	const refusal = await limiter.refusal(clientKey(req));
	if (refusal) return refusal;
	try {
		const task = await createVodInputPreviewTask(
			await readVodInputPreviewJson(req),
		);
		return NextResponse.json(
			{ task },
			{
				status: task.status === "SUCCEEDED" ? 200 : 202,
				headers: { "Cache-Control": "private, no-store" },
			},
		);
	} catch (error) {
		return vodInputPreviewRouteError(error);
	}
}
