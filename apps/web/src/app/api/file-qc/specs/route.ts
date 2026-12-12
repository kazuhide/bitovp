import { deliverySpecMetaSchema } from "@bitovp/core";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import { routeError } from "@/lib/server/http";

/** Lean DeliverySpec v2 choices for standalone output QC. */
export async function GET(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const rows = await auth.ctx.prisma.preset.findMany({
			where: {
				kind: "FULL_PLAN",
				spec: { path: ["formatVersion"], equals: 2 },
			},
			orderBy: [{ name: "asc" }, { id: "asc" }],
			select: { id: true, name: true, spec: true },
		});
		const items = rows.flatMap(({ id, name, spec }) => {
			const parsed = deliverySpecMetaSchema.safeParse(spec);
			return parsed.success && parsed.data.formatVersion === 2
				? [{ id, name, qcProfileId: parsed.data.qcProfileId }]
				: [];
		});
		return NextResponse.json(
			{ items },
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}
