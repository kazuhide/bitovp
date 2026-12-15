import { fileQcReviewedInterval } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ruleSchema } from "@/lib/file-qc-assessment";
import {
	authorizeFileQcRequest,
	publicationStorageWithheld,
} from "@/lib/server/file-qc";
import {
	localSceneAdvice,
	previousDecisions,
	readObservations,
} from "@/lib/server/file-qc-assessment";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { readBoundedJson } from "@/lib/server/request-body";

const limiter = createFixedWindowLimiter({
	scope: "file-qc-scene",
	limit: 12,
	windowMs: 60000,
});
const duration = z.object({ durationMs: z.int().positive() });
type Params = { params: Promise<{ id: string; findingId: string }> };
export async function POST(req: Request, { params }: Params) {
	const { id, findingId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(findingId);
	if (invalid) return invalid;
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const { organizationId, actor } = auth.tenant;
		const body = await readBoundedJson(req, 180);
		if (body.tooLarge) return jsonError(413, "Assessment request too large");
		if (
			!z
				.strictObject({ organizationId: z.literal(organizationId) })
				.safeParse(body.value).success
		)
			return jsonError(400, "Invalid review scope");
		const refusal = await limiter.refusal(`${organizationId}:${actor}`);
		if (refusal) return refusal;
		const db = auth.ctx.prisma;
		const row = await db.fileQcFinding.findFirst({
			where: {
				id: findingId,
				qcJobId: id,
				organizationId,
				ignoredByRegion: false,
				qcJob: {
					organizationId,
					status: "FINISHED",
					mode: "FULL",
					cancelRequestedAt: null,
				},
			},
			select: {
				ruleId: true,
				category: true,
				streamIndex: true,
				startSec: true,
				endSec: true,
				measured: true,
				qcJob: {
					select: {
						triggerKey: true,
						direction: true,
						finishedAt: true,
						credentialId: true,
						bucket: true,
						objectKey: true,
						namespaceId: true,
						targetSha256: true,
						signalSummary: true,
						profileSnapshot: true,
					},
				},
			},
		});
		if (
			!row ||
			publicationStorageWithheld(row.qcJob, auth.canReadPublicationStorage)
		)
			return jsonError(404, "Scene unavailable");
		const { ruleId, streamIndex, category, startSec, endSec, qcJob } = row;
		const interval = fileQcReviewedInterval(startSec, endSec);
		const rule = ruleSchema.safeParse(ruleId).data;
		const {
			direction,
			finishedAt,
			targetSha256,
			namespaceId,
			bucket,
			objectKey,
			credentialId,
		} = qcJob;
		if (
			!interval ||
			streamIndex === null ||
			streamIndex < 0 ||
			!rule ||
			!finishedAt ||
			category !==
				(rule === "AUDIO_SILENCE" ? "AUDIO_DEFECT" : "VIDEO_DEFECT") ||
			!targetSha256 ||
			!/^[a-f0-9]{64}$/.test(targetSha256) ||
			!qcJob.profileSnapshot
		)
			return jsonError(404, "Scene unavailable");
		const [prior, related] = await Promise.all([
			db.fileQcFinding.findMany({
				where: {
					organizationId,
					qcJobId: { not: id },
					streamIndex,
					ruleId,
					category,
					startSec,
					endSec,
					ignoredByRegion: false,
					reviewStatus: { not: "OPEN" },
					reviewedAt: { not: null },
					reviewedBy: { not: null },
					qcJob: {
						organizationId,
						status: "FINISHED",
						mode: "FULL",
						direction,
						finishedAt: { lt: finishedAt },
						cancelRequestedAt: null,
						targetSha256,
						namespaceId,
						bucket,
						objectKey,
						credentialId,
						profileSnapshot: { equals: qcJob.profileSnapshot },
					},
				},
				select: {
					qcJobId: true,
					reviewedAt: true,
					confirmedIntentional: true,
					reviewStatus: true,
					qcJob: { select: { finishedAt: true } },
				},
				orderBy: [{ reviewedAt: "desc" }, { id: "asc" }],
				take: 21,
			}),
			db.fileQcFinding.findMany({
				where: {
					organizationId,
					qcJobId: id,
					id: { not: findingId },
					ignoredByRegion: false,
					ruleId: { in: ruleSchema.options },
					category: { in: ["VIDEO_DEFECT", "AUDIO_DEFECT"] },
					startSec: { lt: interval.endMs / 1000 },
					endSec: { gt: interval.startMs / 1000 },
				},
				select: { ruleId: true },
				orderBy: [{ startSec: "asc" }, { id: "asc" }],
				take: 10,
			}),
		]);
		const end = duration.safeParse(qcJob.signalSummary).data?.durationMs;
		const advice = await localSceneAdvice(
			{
				rule,
				durationMs: interval.endMs - interval.startMs,
				intake: direction === "INTAKE",
				edge: !end || interval.startMs === 0 || interval.endMs >= end,
				overlaps: related.flatMap(
					(r) => ruleSchema.safeParse(r.ruleId).data ?? [],
				),
				observations: readObservations(row.measured),
			},
			organizationId,
			req.signal,
		);
		return NextResponse.json(
			{
				organizationId,
				jobId: id,
				findingId,
				advice,
				previous: previousDecisions(prior),
			},
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (e) {
		return routeError(e);
	}
}
