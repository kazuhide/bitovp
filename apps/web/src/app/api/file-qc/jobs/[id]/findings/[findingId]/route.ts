import { reviewFileQcFinding } from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	authorizeFileQcRequest,
	fileQcMetadataText,
	publicFileQcFinding,
} from "@/lib/server/file-qc";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string; findingId: string }> };
const reviewSchema = z
	.strictObject({
		reviewStatus: z.enum(["OPEN", "CONFIRMED", "WAIVED", "FALSE_POSITIVE"]),
		reviewNote: fileQcMetadataText.trim().min(1).max(1000).optional(),
		confirmedIntentional: z.boolean().optional(),
		expectedReviewedAt: z.iso.datetime().nullable(),
	})
	.refine(
		({ reviewStatus, reviewNote }) =>
			reviewStatus !== "WAIVED" || Boolean(reviewNote),
		{
			path: ["reviewNote"],
			message: "A waiver requires a reason",
		},
	)
	.refine(
		({ confirmedIntentional, reviewStatus, reviewNote }) =>
			!confirmedIntentional ||
			(reviewStatus === "CONFIRMED" && Boolean(reviewNote)),
		{
			path: ["confirmedIntentional"],
			message: "An intentional finding requires confirmation and a reason",
		},
	);

export async function PATCH(req: Request, { params }: RouteParams) {
	const { id, findingId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(findingId);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const parsed = reviewSchema.safeParse(await readJson(req));
		if (!parsed.success) return validationError(parsed.error);
		const {
			reviewStatus,
			reviewNote,
			expectedReviewedAt,
			confirmedIntentional,
		} = parsed.data;
		const { prisma } = auth.ctx;
		const finding = await reviewFileQcFinding(prisma, id, findingId, {
			actor: auth.tenant.actor,
			reviewStatus,
			...(confirmedIntentional === undefined ? {} : { confirmedIntentional }),
			reason: reviewNote,
			expectedReviewedAt:
				expectedReviewedAt === null ? null : new Date(expectedReviewedAt),
		});
		if (!finding) {
			const exists = await prisma.fileQcFinding.findFirst({
				where: { id: findingId, qcJobId: id },
				select: { id: true },
			});
			return exists
				? jsonError(
						409,
						"Finding review could not be applied; reload the report",
					)
				: jsonError(404, "File QC finding not found");
		}
		return NextResponse.json(publicFileQcFinding(finding), {
			headers: { "Cache-Control": "no-store" },
		});
	} catch (error) {
		return routeError(error);
	}
}
