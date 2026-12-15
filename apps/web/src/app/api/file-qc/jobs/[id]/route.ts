import {
	FILE_QC_GATE_FINDING_SELECT,
	FILE_QC_GATE_SELECT,
	FILE_QC_INTAKE_REFERENCE_SELECT,
	fileQcReportGate,
	verifiedFileQcIntakeReference,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { roleAtLeast } from "@/lib/auth/roles";
import {
	authorizeFileQcRequest,
	FILE_QC_DETAIL_SELECT,
	FILE_QC_FINDING_SELECT,
	publicationStorageWithheld,
	publicFileQcDetail,
} from "@/lib/server/file-qc";
import {
	canPreviewFileQcFindings,
	FILE_QC_PLAYBACK_SOURCE_SELECT,
} from "@/lib/server/file-qc-playback";
import {
	readFileQcAudioReference,
	readFileQcAudioSeries,
} from "@/lib/server/file-qc-series";
import {
	invalidIdResponse,
	jsonError,
	routeError,
	validationError,
} from "@/lib/server/http";

type RouteParams = { params: Promise<{ id: string }> };
const FINDINGS_PER_PAGE = 100;
const cursorSchema = z.uuid().optional();

export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const { prisma } = auth.ctx;
		const query = new URL(req.url).searchParams;
		const cursor = cursorSchema.safeParse(
			query.get("findingCursor") ?? undefined,
		);
		if (!cursor.success) return validationError(cursor.error);
		if (query.has("series") || query.has("track")) {
			const track = query.get("track") ?? "0";
			const reference = query.get("series") === "reference";
			if (
				(!reference && query.get("series") !== "audio") ||
				(reference &&
					[...query.keys()].some(
						(key) => key !== "series" && key !== "track",
					)) ||
				query.getAll("series").length !== 1 ||
				query.getAll("track").length > 1 ||
				!/^(0|[1-9]\d{0,2})$/u.test(track) ||
				Number(track) >= 128 ||
				cursor.data
			)
				return jsonError(400, "Invalid audio series selection");
			const { organizationId } = auth.tenant;
			if (reference) {
				const result = await readFileQcAudioReference(
					prisma,
					organizationId,
					id,
					auth.canReadPublicationStorage,
					query.has("track") ? Number(track) : undefined,
				);
				if (!result) return jsonError(404, "File QC audio reference not found");
				return NextResponse.json(result, {
					headers: { "Cache-Control": "no-store" },
				});
			}
			const job = await prisma.fileQcJob.findUnique({
				where: { id, organizationId },
				select: {
					id: true,
					mode: true,
					status: true,
					triggerKey: true,
					signalSummary: true,
				},
			});
			const audio =
				job?.mode === "FULL" &&
				job.status === "FINISHED" &&
				!publicationStorageWithheld(job, auth.canReadPublicationStorage)
					? await readFileQcAudioSeries(
							prisma,
							organizationId,
							job,
							Number(track),
						)
					: null;
			if (!audio) return jsonError(404, "File QC audio series not found");
			return NextResponse.json(audio, {
				headers: { "Cache-Control": "no-store" },
			});
		}
		const row = await prisma.fileQcJob.findUnique({
			where: { id },
			select: {
				...FILE_QC_DETAIL_SELECT,
				...FILE_QC_GATE_SELECT,
				...FILE_QC_PLAYBACK_SOURCE_SELECT,
				...FILE_QC_INTAKE_REFERENCE_SELECT,
			},
		});
		if (!row) return jsonError(404, "File QC not found");
		if (
			cursor.data &&
			!(await prisma.fileQcFinding.findFirst({
				where: { id: cursor.data, qcJobId: id },
				select: { id: true },
			}))
		)
			return jsonError(404, "File QC finding cursor not found");
		const findings = await prisma.fileQcFinding.findMany({
			where: { qcJobId: id },
			select: { ...FILE_QC_FINDING_SELECT, ...FILE_QC_GATE_FINDING_SELECT },
			orderBy: [{ severity: "desc" }, { startSec: "asc" }, { id: "asc" }],
			take: FINDINGS_PER_PAGE + 1,
			...(cursor.data ? { cursor: { id: cursor.data }, skip: 1 } : {}),
		});
		const page = findings.slice(0, FINDINGS_PER_PAGE);
		const reference =
			roleAtLeast(auth.tenant.role, "OPERATOR") &&
			!auth.tenant.isImpersonating &&
			verifiedFileQcIntakeReference(row, auth.tenant.organizationId);
		const intentionalIntake = reference
			? {
					hasConfirmedFindings: Boolean(
						await prisma.fileQcFinding.findFirst({
							where: {
								qcJobId: id,
								organizationId: auth.tenant.organizationId,
								confirmedIntentional: true,
							},
							select: { id: true },
						}),
					),
				}
			: undefined;
		// The first page carries the gate decision only. Never expose reviewer
		// identifiers or treat the first page of a longer report as complete.
		let stageGate: ReturnType<typeof fileQcReportGate> | undefined;
		if (
			!cursor.data &&
			auth.canReadPublicationStorage &&
			row.organizationId === auth.tenant.organizationId
		) {
			const evidence =
				findings.length <= FINDINGS_PER_PAGE
					? findings
					: await prisma.fileQcFinding.findMany({
							where: {
								qcJobId: id,
								organizationId: auth.tenant.organizationId,
							},
							select: FILE_QC_GATE_FINDING_SELECT,
							take: 4002,
						});
			stageGate =
				evidence.length > 4001
					? "EVIDENCE_MISSING"
					: fileQcReportGate(row, evidence);
		}
		const canPreviewFindings = await canPreviewFileQcFindings(auth.ctx, row);
		return NextResponse.json(
			{
				...publicFileQcDetail(row, page, auth.canReadPublicationStorage),
				intentionalIntake,
				...(stageGate ? { stageGate } : {}),
				...(canPreviewFindings ? { canPreviewFindings: true } : {}),
				nextFindingCursor:
					findings.length > FINDINGS_PER_PAGE ? page.at(-1)?.id : undefined,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}
