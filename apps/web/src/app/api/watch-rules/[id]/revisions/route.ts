import { watchReplayDestinations } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	routeError,
	validationError,
} from "@/lib/server/http";
import { windowFor } from "@/lib/watch/managed-events";
import { watchOperator } from "@/lib/watch/replay";
import { watchEventTime } from "@/lib/watch/s3-events";

const query = z.union([
	z.strictObject({
		eventTime: watchEventTime,
		checkWindow: z.literal("1").optional(),
	}),
	z.strictObject({
		from: z.coerce.number().int().positive(),
		to: z.coerce.number().int().positive(),
	}),
]);
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	const input = query.safeParse(
		Object.fromEntries(new URL(req.url).searchParams),
	);
	if (!input.success) return validationError(input.error);
	try {
		const ctx = await getServerContext(req.headers);
		const denied = watchOperator(ctx);
		if (denied) return denied;
		return await ctx.prisma.$transaction(async (tx) => {
			const rule = await tx.watchRule.findFirst({
				where: { id, awsManagedEventRouting: true },
				select: {
					name: true,
					presetId: true,
					preset: { select: { revision: true, body: true } },
					outputCredentialId: true,
					outputBucket: true,
					outputBasePrefix: true,
					outputAzureAccountName: true,
					outputPrefixTemplate: true,
					outputCredential: { select: { provider: true } },
					eventEnabled: true,
					configRevision: true,
					syncVersion: true,
					organizationId: true,
				},
			});
			if (!rule) return jsonError(404, "Watch rule not found");
			const from =
				"from" in input.data
					? input.data.from
					: (await windowFor(tx, id, input.data.eventTime))?.configRevision;
			const to = "to" in input.data ? input.data.to : rule.configRevision;
			if (!from) {
				// A truncated SSM window list cannot distinguish OFF from an older
				// matching revision. Only the database can confirm an exclusion.
				if ("checkWindow" in input.data && input.data.checkWindow === "1")
					return NextResponse.json(
						{
							watchRuleId: id,
							configRevision: rule.configRevision,
							enabled: rule.eventEnabled,
							organizationId: rule.organizationId,
							syncVersion: rule.syncVersion,
							outsideWindow: true,
						},
						{ headers: { "Cache-Control": "private, no-store" } },
					);
				return jsonError(404, "No active window for this upload");
			}
			const load = (revision: number) =>
				tx.watchRuleConfigRevision.findUnique({
					where: { watchRuleId_revision: { watchRuleId: id, revision } },
					omit: { id: true, organizationId: true },
				});
			const [previous, current] = await Promise.all([load(from), load(to)]);
			if (!previous || !current) return jsonError(404, "Revision not found");
			const destinations =
				to === rule.configRevision &&
				current.presetId === rule.presetId &&
				current.presetRevision === rule.preset.revision
					? watchReplayDestinations(rule.preset.body, rule)
					: null;
			return NextResponse.json(
				{
					ruleName: rule.name,
					destinations,
					from: previous,
					to: current,
					enabled: rule.eventEnabled,
					organizationId: rule.organizationId,
					syncVersion: rule.syncVersion,
				},
				{ headers: { "Cache-Control": "private, no-store" } },
			);
		});
	} catch (e) {
		return routeError(e);
	}
}
