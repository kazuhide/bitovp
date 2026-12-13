import { publicStorageDiagnostic } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { aisaLiveAccessAllowed } from "@/lib/server/aisa-live-access";
import {
	AISA_AUDIT_PATH_PREFIXES,
	isAisaAuditPath,
} from "@/lib/server/aisa-live-audit-view";
import { getServerContext } from "@/lib/server/context";
import { historyCursor, historyPosition } from "@/lib/server/history-cursor";
import { jsonError, routeError, validationError } from "@/lib/server/http";

const querySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: historyCursor.optional(),
});

/**
 * List projection deliberately excludes request/response payloads — the
 * table never shows them, and `GET /api/audit-logs/[id]` is where a reader
 * who wants one asks for it by id.
 *
 * `actor` DOES belong here (re-audit HIGH-7): without it the list cannot say
 * WHO acted, so a verification run's row and its own audit rows had nothing to
 * join on. It is `token:<id>` / `user:<id>` / "session" — an identifier, never
 * a credential.
 */
export async function GET(req: Request) {
	const url = new URL(req.url);
	const parsed = querySchema.safeParse({
		limit: url.searchParams.get("limit") ?? undefined,
		cursor: url.searchParams.get("cursor") ?? undefined,
	});
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	const { limit, cursor } = parsed.data;
	try {
		const ctx = await getServerContext();
		const org = ctx.tenant?.organizationId;
		if (typeof cursor === "object" && cursor.organizationId !== org)
			return jsonError(404, "Not found");
		const aisaAllowed = aisaLiveAccessAllowed(ctx.tenant);
		const visibility = aisaAllowed
			? {}
			: {
					NOT: {
						OR: AISA_AUDIT_PATH_PREFIXES.map((prefix) => ({
							path: { startsWith: prefix },
						})),
					},
				};
		// The legacy UUID must still identify a visible row. New cursors retain
		// the full sort key even if retention removes the GET or HEAD boundary.
		const position =
			typeof cursor === "string"
				? await ctx.prisma.auditLog.findFirst({
						where: { ...visibility, id: cursor },
						select: { at: true, id: true },
					})
				: cursor;
		if (position === null) return jsonError(404, "Not found");
		const rows = await ctx.prisma.auditLog.findMany({
			where: {
				...visibility,
				...(position
					? {
							OR: [
								{ at: { lt: position.at } },
								{ at: position.at, id: { lt: position.id } },
							],
						}
					: {}),
			},
			orderBy: [{ at: "desc" }, { id: "desc" }],
			take: limit + 1,
			select: {
				id: true,
				at: true,
				actor: true,
				method: true,
				path: true,
				statusCode: true,
				durationMs: true,
				error: true,
				bitmovinAccountId: true,
			},
		});
		// Older registrar errors contain stringified receiver credentials that
		// the generic at-rest object redactor could not remove.
		const visibleRows = aisaAllowed
			? rows
			: rows.filter((row) => !isAisaAuditPath(row.path));
		const items = visibleRows.slice(0, limit).map((row) =>
			row.actor === "worker:webhook-registrar"
				? {
						...row,
						error:
							row.error === null ? null : "Webhook provider operation failed",
					}
				: { ...row, error: publicStorageDiagnostic(row.error) },
		);
		const last = items.at(-1);
		return NextResponse.json(
			{
				items,
				nextCursor:
					visibleRows.length > limit && last
						? historyPosition(last.at, last.id, org)
						: undefined,
			},
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (err) {
		return routeError(err);
	}
}
