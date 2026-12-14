import { getTenantPrisma } from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authError } from "@/lib/auth/route-context";
import { requireOrganizationAdmin } from "@/lib/auth/tenancy";
import { historyCursor, historyPosition } from "@/lib/server/history-cursor";

const querySchema = z.strictObject({
	cursor: historyCursor.optional(),
	limit: z.coerce.number().int().min(1).max(100).default(50),
});
export async function GET(req: Request) {
	try {
		const context = await requireOrganizationAdmin(req.headers);
		const query = querySchema.safeParse(
			Object.fromEntries(new URL(req.url).searchParams),
		);
		if (!query.success)
			return NextResponse.json(
				{ error: "Invalid pagination" },
				{ status: 400 },
			);
		const prisma = getTenantPrisma(context.organizationId);
		const { cursor, limit } = query.data;
		if (
			typeof cursor === "object" &&
			cursor.organizationId !== context.organizationId
		)
			return NextResponse.json({ error: "Not found" }, { status: 404 });
		const position =
			typeof cursor === "string"
				? await prisma.accessEvent.findUnique({
						where: { id: cursor },
						select: { id: true, createdAt: true },
					})
				: cursor && { id: cursor.id, createdAt: cursor.at };
		if (position === null)
			return NextResponse.json({ error: "Not found" }, { status: 404 });
		const rows = await prisma.accessEvent.findMany({
			take: limit + 1,
			where: position
				? {
						OR: [
							{ createdAt: { lt: position.createdAt } },
							{ createdAt: position.createdAt, id: { lt: position.id } },
						],
					}
				: {},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: {
				id: true,
				userDisplayName: true,
				userId: true,
				actor: true,
				method: true,
				path: true,
				clientIp: true,
				statusCode: true,
				createdAt: true,
			},
		});
		const events = rows.slice(0, limit);
		const last = events.at(-1);
		return NextResponse.json(
			{
				events,
				nextCursor:
					rows.length > limit && last
						? historyPosition(last.createdAt, last.id, context.organizationId)
						: null,
			},
			{ headers: { "cache-control": "private, no-store" } },
		);
	} catch (error) {
		return authError(error);
	}
}
