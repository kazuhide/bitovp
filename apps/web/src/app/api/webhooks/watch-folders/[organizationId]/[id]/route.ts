import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getS3WatchDeliveryContext } from "@/lib/server/context";
import { jsonError, routeError } from "@/lib/server/http";
import { clientKey, createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";
import { MAX_S3_WATCH_BODY_BYTES } from "@/lib/server/request-body-limits";
import { isWatchedS3Object, parseS3WatchEvents } from "@/lib/watch/s3-events";

const paramsSchema = z.object({ organizationId: z.uuid(), id: z.uuid() });
const limiter = createFixedWindowLimiter({
	scope: "webhooks-watch-folders",
	limit: 600,
	windowMs: 60_000,
});
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/i;

function accepted(count: number) {
	return NextResponse.json({ accepted: count }, { status: 202 });
}

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ organizationId: string; id: string }> },
) {
	const refusal = await limiter.refusal(clientKey(req));
	if (refusal) return refusal;
	const parsed = paramsSchema.safeParse(await params);
	const token = bearerPattern.exec(req.headers.get("authorization") ?? "")?.[1];
	if (!parsed.success || !token) return jsonError(404, "Not found");
	const { organizationId, id } = parsed.data;
	const hash = createHash("sha256").update(token).digest("hex");
	try {
		const context = await getS3WatchDeliveryContext(organizationId, id, hash);
		if (!context) return jsonError(404, "Not found");
		if (!context.enabled) return jsonError(409, "The watch folder is paused");

		const body = await readBoundedJson(req, MAX_S3_WATCH_BODY_BYTES);
		if (body.tooLarge) return jsonError(413, "Payload too large");
		const events = parseS3WatchEvents(body.value);
		if (!events) return jsonError(400, "Invalid S3 event");
		if (events.length === 0) return accepted(0);

		return await context.prisma.$transaction(async (tx) => {
			// Recheck under the same rule lock used by claims. A token rotation
			// or pause completed while the body was being read wins.
			const [rule] = await tx.$queryRaw<
				{
					eventEnabled: boolean;
					bucket: string;
					prefix: string;
					extensions: string[];
				}[]
			>`SELECT "eventEnabled", bucket, prefix, extensions FROM "WatchRule"
				WHERE id = ${id}::uuid AND "organizationId" = ${context.organizationId}::uuid
				AND "triggerMode" = 'AWS_S3_EVENT' AND "s3EventTokenHash" = ${hash}
				FOR UPDATE`;
			if (!rule) return jsonError(404, "Not found");
			if (!rule.eventEnabled)
				return jsonError(409, "The watch folder is paused");
			const data = events
				.filter((event) => isWatchedS3Object(event, rule))
				.map((event) => ({
					watchRuleId: id,
					objectKey: event.objectKey,
					// Event sources use a distinct key for each upload.
					// Overwrites cannot create a second automatic encoding for a key.
					contentId: "s3-upload",
					size: BigInt(event.size),
					s3Event: event.s3Event,
					state: "STABLE" as const,
				}));
			if (data.length === 0) return accepted(0);
			const { count } = await tx.watchedObject.createMany({
				data,
				skipDuplicates: true,
			});
			return accepted(count);
		});
	} catch (error) {
		return routeError(error);
	}
}
