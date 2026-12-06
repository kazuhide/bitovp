import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import { readJson, routeError, validationError } from "@/lib/server/http";
import { diagnoseLocalSemanticReadiness } from "@/lib/server/local-semantic-readiness";
import { readLocalSemanticModelSelection } from "@/lib/server/local-semantic-selection";

import {
	clipMethodPreferences,
	patchClipMethod,
} from "@/lib/server/vod-clipping";

export const dynamic = "force-dynamic";
const response = (value: unknown) =>
	NextResponse.json(value, { headers: { "Cache-Control": "no-store" } });
export async function GET() {
	try {
		const ctx = await getServerContext();
		const [diagnostics, clipMethod, modelSelection] = await Promise.all([
			diagnoseLocalSemanticReadiness({
				organizationId: ctx.tenant?.organizationId,
			}),
			clipMethodPreferences(ctx),
			readLocalSemanticModelSelection(ctx.prisma),
		]);
		return response({ ...diagnostics, clipMethod, modelSelection });
	} catch (error) {
		return routeError(error);
	}
}
export async function POST(req: Request) {
	try {
		const ctx = await getServerContext();
		const body = z.strictObject({}).safeParse(await readJson(req));
		if (!body.success) return validationError(body.error);
		const diagnostics = await diagnoseLocalSemanticReadiness({
			diagnose: true,
			organizationId: ctx.tenant?.organizationId,
		});
		const clipMethod = await clipMethodPreferences(ctx);
		return response({ ...diagnostics, clipMethod });
	} catch (error) {
		return routeError(error);
	}
}

export const PATCH = patchClipMethod;
