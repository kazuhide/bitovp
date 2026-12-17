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
import { stageWatchToken } from "@/lib/watch/aws-route-sync";
import { watchWebhookPath } from "@/lib/watch/cloud-events";
import {
	editWatchConfiguration,
	lockWatchRule,
} from "@/lib/watch/configuration";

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
				"Open watch folder settings to issue an event token",
			);

		return await editWatchConfiguration(prisma, async (tx, actions) => {
			await lockWatchRule(tx, id);
			const existing = await tx.watchRule.findUnique({ where: { id } });
			if (existing?.awsManagedEventRouting) {
				if (!!existing.s3EventTokenHash !== parsed.data.rotate)
					return jsonError(
						409,
						"Reload the watch folder before issuing its event token",
					);
				await stageWatchToken(tx, actions, existing);
				return NextResponse.json(
					{
						webhookPath: watchWebhookPath(existing.organizationId, id),
						managed: true,
					},
					{ status: 201, headers: { "cache-control": "private, no-store" } },
				);
			}
			const token = randomBytes(32).toString("base64url");
			const [rule] = await tx.watchRule.updateManyAndReturn({
				where: {
					id,
					triggerMode: { not: "POLL" },
					s3EventTokenHash: parsed.data.rotate ? { not: null } : null,
				},
				data: {
					s3EventTokenHash: createHash("sha256").update(token).digest("hex"),
				},
				select: { organizationId: true },
			});
			if (!rule) {
				const exists = await tx.watchRule.findFirst({
					where: { id, triggerMode: { not: "POLL" } },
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
				{ webhookPath: watchWebhookPath(rule.organizationId, id), token },
				{ status: 201, headers: { "cache-control": "private, no-store" } },
			);
		});
	} catch (error) {
		return routeError(error);
	}
}
