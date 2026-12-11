import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { s3WatchWebhookPath } from "@/lib/watch/s3-events";

const bodySchema = z.strictObject({ rotate: z.boolean().default(false) });

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	const parsed = bodySchema.safeParse(await readJson(req));
	if (!parsed.success) return validationError(parsed.error);
	try {
		const { prisma, tenant } = await getServerContext(req.headers);
		if (
			!tenant ||
			tenant.isImpersonating ||
			tenant.role === "VIEWER" ||
			tenant.actor.startsWith("token:")
		)
			return jsonError(
				403,
				"Open watch folder settings to issue an S3 event token",
			);

		const token = randomBytes(32).toString("base64url");
		const [rule] = await prisma.watchRule.updateManyAndReturn({
			where: {
				id,
				triggerMode: "AWS_S3_EVENT",
				s3EventTokenHash: parsed.data.rotate ? { not: null } : null,
			},
			data: {
				s3EventTokenHash: createHash("sha256").update(token).digest("hex"),
			},
			select: { organizationId: true },
		});
		if (!rule) {
			const exists = await prisma.watchRule.findFirst({
				where: { id, triggerMode: "AWS_S3_EVENT" },
				select: { id: true },
			});
			return exists
				? jsonError(
						409,
						"Reload the watch folder before issuing its event token",
					)
				: jsonError(404, "Not found");
		}
		return NextResponse.json(
			{ webhookPath: s3WatchWebhookPath(rule.organizationId, id), token },
			{ status: 201, headers: { "cache-control": "private, no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}
