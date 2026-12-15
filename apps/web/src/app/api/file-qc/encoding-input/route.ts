import { intakeQcSourceSchema } from "@bitovp/core";
import { NextResponse } from "next/server";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { inspectEncodingInput } from "@/lib/server/intake-qc";

/** Read-only preflight, with the object path kept out of request URLs. */
export async function POST(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const parsed = intakeQcSourceSchema.safeParse(await readJson(req));
		if (!parsed.success) return validationError(parsed.error);
		try {
			return NextResponse.json(
				await inspectEncodingInput(auth.ctx, parsed.data),
				{ headers: { "Cache-Control": "private, no-store" } },
			);
		} catch {
			return jsonError(
				503,
				"Input QC could not verify the file. Check storage access and retry.",
			);
		}
	} catch (error) {
		return routeError(error);
	}
}
