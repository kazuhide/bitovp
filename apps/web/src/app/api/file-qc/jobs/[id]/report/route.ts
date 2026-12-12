import { NextResponse } from "next/server";
import { z } from "zod";
import {
	authorizeFileQcRequest,
	FILE_QC_DETAIL_SELECT,
	FILE_QC_FINDING_SELECT,
	publicFileQcDetail,
} from "@/lib/server/file-qc";
import { fileQcNotice, fileQcPdf } from "@/lib/server/file-qc-report";
import { readFileQcThumbnail } from "@/lib/server/file-qc-thumbnail";
import {
	invalidIdResponse,
	jsonError,
	routeError,
	validationError,
} from "@/lib/server/http";

export const runtime = "nodejs";
type RouteParams = { params: Promise<{ id: string }> };
const formatSchema = z
	.enum(["json", "pdf", "notice-ja", "notice-en"])
	.default("json");
const MAX_REPORT_FINDINGS = 4_001;
const MAX_REPORT_THUMBNAILS = 20;

export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		if (auth.tenant.isImpersonating)
			return jsonError(
				403,
				"Report export requires an active organization session",
			);
		const format = formatSchema.safeParse(
			new URL(req.url).searchParams.get("format") ?? undefined,
		);
		if (!format.success) return validationError(format.error);
		const row = await auth.ctx.prisma.fileQcJob.findUnique({
			where: { id },
			select: {
				...FILE_QC_DETAIL_SELECT,
				findings: {
					select: FILE_QC_FINDING_SELECT,
					orderBy: [{ severity: "desc" }, { startSec: "asc" }, { id: "asc" }],
					take: MAX_REPORT_FINDINGS + 1,
				},
			},
		});
		if (!row) return jsonError(404, "File QC not found");
		if (row.status !== "FINISHED")
			return jsonError(409, "The File QC report is not ready");
		if (row.mode === "FAST_STRUCTURAL" && format.data !== "json")
			return jsonError(
				409,
				"Structural inspection reports are available as JSON",
			);
		if (row.findings.length > MAX_REPORT_FINDINGS)
			return jsonError(409, "The File QC report exceeds the export limit");
		const report = publicFileQcDetail(
			row,
			row.findings,
			auth.canReadPublicationStorage,
		);
		const fileName = `file-qc-${id}`;
		const headers = {
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		};
		if (format.data === "json") {
			return NextResponse.json(
				{ reportVersion: 1, ...report },
				{
					headers: {
						...headers,
						"Content-Disposition": `attachment; filename="${fileName}.json"`,
					},
				},
			);
		}
		if (format.data === "pdf") {
			const entries = await Promise.all(
				row.findings
					.filter((finding) => finding.evidenceThumbnailKey !== null)
					.slice(0, MAX_REPORT_THUMBNAILS)
					.map(
						async (finding) =>
							[
								finding.id,
								await readFileQcThumbnail(
									auth.tenant.organizationId,
									id,
									finding.id,
									finding.evidenceThumbnailKey ?? "",
								),
							] as const,
					),
			);
			const thumbnails = new Map(
				entries.flatMap(([findingId, thumbnail]) =>
					thumbnail ? [[findingId, thumbnail] as const] : [],
				),
			);
			return new Response(Uint8Array.from(fileQcPdf(report, thumbnails)), {
				headers: {
					...headers,
					"Content-Type": "application/pdf",
					"Content-Disposition": `attachment; filename="${fileName}.pdf"`,
				},
			});
		}
		const language = format.data === "notice-ja" ? "ja" : "en";
		return new Response(fileQcNotice(report, language), {
			headers: {
				...headers,
				"Content-Type": "text/plain; charset=utf-8",
				"Content-Disposition": `attachment; filename="${fileName}-notice-${language}.txt"`,
			},
		});
	} catch (error) {
		return routeError(error);
	}
}
