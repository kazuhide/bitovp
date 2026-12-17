import { createHash } from "node:crypto";
import { watchEventTriggerFor } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getWatchDeliveryContext } from "@/lib/server/context";
import { jsonError, routeError } from "@/lib/server/http";
import { clientKey, createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";
import { MAX_S3_WATCH_BODY_BYTES } from "@/lib/server/request-body-limits";
import { isWatchedObject, parseWatchEvents } from "@/lib/watch/cloud-events";
import { acceptManagedEvents } from "@/lib/watch/managed-events";
import { parseS3WatchEvents } from "@/lib/watch/s3-events";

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
		const context = await getWatchDeliveryContext(organizationId, id, hash);
		if (!context) return jsonError(404, "Not found");
		if (!context.awsManagedEventRouting && !context.enabled)
			return jsonError(409, "The watch folder is paused");

		const body = await readBoundedJson(req, MAX_S3_WATCH_BODY_BYTES);
		if (body.tooLarge) return jsonError(413, "Payload too large");
		const managed = context.awsManagedEventRouting
			? parseS3WatchEvents(body.value, true)
			: undefined;
		const events =
			managed === undefined
				? parseWatchEvents(context.triggerMode, body.value)
				: managed;
		if (!events) return jsonError(400, "Invalid storage event");
		if (events.length === 0) return accepted(0);

		return await context.prisma.$transaction(async (tx) => {
			// Recheck under the same rule lock used by claims. A token rotation
			// or pause completed while the body was being read wins.
			const [rule] = await tx.$queryRaw<
				{
					eventEnabled: boolean;
					awsManagedEventRouting: boolean;
					configRevision: number;
					bucket: string;
					prefix: string;
					extensions: string[];
					provider: string;
					accountName: string | null;
					azureAccountName: string | null;
				}[]
			>`SELECT rule."awsManagedEventRouting",rule."configRevision", rule."eventEnabled", rule.bucket, rule.prefix, rule.extensions,
					cred.provider, rule."azureAccountName", cred.config->>'accountName' AS "accountName"
				FROM "WatchRule" AS rule JOIN "Credential" AS cred ON cred.id = rule."credentialId"
					AND cred."organizationId" = rule."organizationId"
				WHERE rule.id = ${id}::uuid AND rule."organizationId" = ${context.organizationId}::uuid
					AND rule."triggerMode" = ${context.triggerMode}::"WatchTriggerMode"
					AND rule."s3EventTokenHash" = ${hash}
				FOR UPDATE OF rule`;

			if (!rule) return jsonError(404, "Not found");
			if (!rule.awsManagedEventRouting && !rule.eventEnabled)
				return jsonError(409, "The watch folder is paused");
			if (
				watchEventTriggerFor(rule.provider) !== context.triggerMode ||
				(rule.provider === "AZURE_BLOB" &&
					(!rule.azureAccountName ||
						rule.azureAccountName !== rule.accountName))
			)
				return jsonError(
					409,
					"The watch folder credential no longer matches its event source",
				);
			if (rule.awsManagedEventRouting) {
				if (!managed || context.triggerMode !== "AWS_S3_EVENT")
					return jsonError(400, "Invalid storage event");
				return acceptManagedEvents(tx, { id, ...rule }, managed);
			}
			const data = events
				.filter(
					({ s3Event }) =>
						!("accountName" in s3Event) ||
						s3Event.accountName === rule.accountName,
				)
				.filter((event) => isWatchedObject(event, rule))
				.map((event) => ({
					watchRuleId: id,
					objectKey: event.objectKey,
					// Event sources use a distinct key for each upload.
					// Overwrites cannot create a second automatic encoding for a key.
					contentId:
						context.triggerMode === "AWS_S3_EVENT"
							? "s3-upload"
							: "cloud-upload",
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
