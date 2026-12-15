import { NextResponse } from "next/server";
import {
	QC_TRANSLATION_WAIT_MEDIA,
	translationBatch,
} from "@/lib/file-qc-translation";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	translateFileQcSpeech,
	waitForQcTranslation,
} from "@/lib/server/file-qc-translation";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";

const limiter = createFixedWindowLimiter({
	scope: "file-qc-speech-translation",
	limit: 60,
	windowMs: 60000,
});
export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const { organizationId, actor } = auth.tenant;
		const refusal = await limiter.refusal(`${organizationId}:${actor}`);
		if (refusal) return refusal;
		const body = await readBoundedJson(req, 16 * 1024);
		if (body.tooLarge) return jsonError(413, "Speech batch too large");
		const batch = translationBatch.safeParse(body.value);
		if (!batch.success) return jsonError(400, "Invalid speech batch");
		const job = await auth.ctx.prisma.fileQcJob.findUnique({
			where: { id, organizationId },
			select: { status: true, mode: true },
		});
		if (job?.status !== "FINISHED" || job.mode !== "FULL")
			return jsonError(404, "Finished File QC not found");
		if (req.headers.get("accept") === QC_TRANSLATION_WAIT_MEDIA) {
			return waitForQcTranslation(batch.data, organizationId, req.signal);
		}
		try {
			const result = await translateFileQcSpeech(
				batch.data,
				organizationId,
				AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]),
			);
			return NextResponse.json(result, {
				headers: { "Cache-Control": "private, no-store" },
			});
		} catch {
			// Neither source, model text nor engine failure details belong in the response or log.
			return jsonError(
				503,
				"Local subtitle translation unavailable or incomplete",
			);
		}
	} catch (e) {
		return routeError(e);
	}
}
