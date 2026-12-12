import { standardFileQcProfileSchema } from "@bitovp/core";
import { createQcProfile } from "@bitovp/db";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	createProfileSchema,
	publicFileQcProfile,
} from "@/lib/server/file-qc-profiles";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";

const noStore = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const rows = await auth.ctx.prisma.qcProfile.findMany({
			orderBy: [{ direction: "asc" }, { name: "asc" }, { id: "asc" }],
		});
		return NextResponse.json(
			{
				standards: standardFileQcProfileSchema.options,
				items: rows.map(publicFileQcProfile),
			},
			{ headers: noStore },
		);
	} catch (error) {
		return routeError(error);
	}
}

export async function POST(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req, "ADMIN");
		if (!auth.ok) return auth.response;
		const parsed = createProfileSchema.safeParse(await readJson(req));
		if (!parsed.success) return validationError(parsed.error);
		const profile = await createQcProfile(auth.ctx.prisma, parsed.data);
		return NextResponse.json(publicFileQcProfile(profile), {
			status: 201,
			headers: noStore,
		});
	} catch (error) {
		if ((error as { code?: string })?.code === "P2002")
			return jsonError(409, "A QC profile already uses this slug");
		return routeError(error);
	}
}
