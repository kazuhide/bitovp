import { createHash } from "node:crypto";
import { getIdentityPrisma, getTenantPrisma } from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, routeError } from "@/lib/server/http";
import { clientKey, createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";
import { MAX_S3_WATCH_BODY_BYTES } from "@/lib/server/request-body-limits";
import { isWatchedS3Object, parseS3WatchEvents } from "@/lib/watch/s3-events";

const paramsSchema = z.object({ organizationId: z.uuid(), id: z.uuid() });
const limiter = createFixedWindowLimiter({ limit: 600, windowMs: 60_000 });
const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/i;

function accepted(count: number) {
	return NextResponse.json({ accepted: count }, { status: 202 });
}

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ organizationId: string; id: string }> },
) {
	if (!limiter.check(clientKey(req)))
		return jsonError(429, "Too many requests");
	const parsed = paramsSchema.safeParse(await params);
	const token = bearerPattern.exec(req.headers.get("authorization") ?? "")?.[1];
	if (!parsed.success || !token) return jsonError(404, "Not found");
	const { organizationId, id } = parsed.data;
	const hash = createHash("sha256").update(token).digest("hex");
	try {
		// Only known tenants get a cached scoped client. The path is a lookup
		// key; the stored rule token grants access to this receiver alone.
		const org = await getIdentityPrisma().organization.findFirst({
			where: { id: organizationId, active: true },
			select: { id: true },
		});
		if (!org) return jsonError(404, "Not found");
		const prisma = getTenantPrisma(org.id);
		const where = {
			id,
			triggerMode: "AWS_S3_EVENT" as const,
			s3EventTokenHash: hash,
		};
		const permitted = await prisma.watchRule.findFirst({
			where,
			select: { eventEnabled: true },
		});
		if (!permitted) return jsonError(404, "Not found");
		if (!permitted.eventEnabled)
			return jsonError(409, "The watch folder is paused");

		const body = await readBoundedJson(req, MAX_S3_WATCH_BODY_BYTES);
		if (body.tooLarge) return jsonError(413, "Payload too large");
		const events = parseS3WatchEvents(body.value);
		if (!events) return jsonError(400, "Invalid S3 event");
		if (events.length === 0) return accepted(0);

		return await prisma.$transaction(async (tx) => {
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
				WHERE id = ${id}::uuid AND "organizationId" = ${org.id}::uuid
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
					contentId: event.contentId,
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
