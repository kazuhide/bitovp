import { z } from "zod";
import { FILE_QC_DOWNLOAD_MAX_BYTES } from "@/app/qc/files/file-qc-shared";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import { acquireQcDownload } from "@/lib/server/file-qc-download";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const target = z.strictObject({
	organizationId: z.uuid(),
	inputId: z.uuid(),
	sha256: digest,
	size: z.int().positive().max(FILE_QC_DOWNLOAD_MAX_BYTES),
});
const schema = z.discriminatedUnion("action", [
	target.extend({ action: z.literal("DOWNLOAD") }),
	target.extend({ action: z.literal("CONFIRM"), receipt: digest }),
]);
const limiter = createFixedWindowLimiter({
	scope: "file-qc-download",
	limit: 24,
	windowMs: 60_000,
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
		const { ctx, tenant } = auth;
		const { organizationId, actorUserId, effectiveUserId } = tenant;
		if (
			tenant.payload?.mode !== "users" ||
			!actorUserId ||
			actorUserId !== effectiveUserId
		)
			return jsonError(403, "A personal operator session is required");
		if (req.signal.aborted) return jsonError(408, "Canceled");
		const body = await readBoundedJson(req, 2048);
		if (body.tooLarge) return jsonError(413, "Request too large");
		const value = schema.safeParse(body.value).data;
		if (!value || value.inputId === id || req.headers.has("range"))
			return jsonError(400, "Invalid File QC delivery request");
		if (value.organizationId !== organizationId)
			return jsonError(403, "Organization changed");
		const busy = await limiter.refusal(`${organizationId}:${actorUserId}`);
		if (busy) return busy;
		return await acquireQcDownload(ctx, req.signal, id, actorUserId, value);
	} catch (error) {
		return routeError(error);
	}
}
