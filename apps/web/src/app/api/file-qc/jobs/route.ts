import {
	deliverySpecMetaSchema,
	fileQcDirectionSchema,
	fileQcReferenceRule,
	fileQcReviewedInterval,
	pinFileQcRangeSource,
	qcProfileRulesSchema,
	standardFileQcProfileSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	createFileQcJob,
	type FileQcFinding,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	fileQcModes,
	isFastStructuralFileQcKey,
	isFastStructuralFileQcProvider,
	type Prisma,
	parseFileQcSourceIdentity,
} from "@bitovp/db";
import { UnsupportedBrowseError } from "@bitovp/storage";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { FileQcListItem } from "@/app/qc/files/file-qc-shared";
import {
	operationsListPath,
	parseOperationsFilter,
} from "@/lib/operations-filter";
import {
	authorizeFileQcRequest,
	FILE_QC_LIST_SELECT,
	fileQcMetadataText,
	publicFileQcListItem,
} from "@/lib/server/file-qc";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	operationsAllowed,
	operationsFileChecks,
} from "@/lib/server/operations-filter";
import { createFixedWindowLimiter } from "@/lib/server/rate-limit";
import {
	fileQcBrowserForCredentialId,
	storageErrorResponse,
} from "@/lib/server/storage";

const listSchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(30),
	cursor: z.uuid().optional(),
	includeSummary: z.literal("1").optional(),
	direction: fileQcDirectionSchema.optional(),
	mode: z.enum(fileQcModes).optional(),
	verdict: z
		.enum(["PASS", "PASS_WITH_WARNINGS", "NEEDS_REMEDIATION", "FAIL"])
		.optional(),
	encodingJobId: z.uuid().optional(),
	status: z
		.enum([
			"PENDING",
			"STAGING",
			"PROBING",
			"ANALYZING",
			"EVALUATING",
			"FINISHED",
			"ERROR",
			"CANCELED",
		])
		.optional(),
});

const startSchema = z
	.strictObject({
		credentialId: z.uuid(),
		bucket: z.string().regex(/^[a-zA-Z0-9_$][a-zA-Z0-9_.-]{0,254}$/u),
		objectKey: fileQcMetadataText
			.min(1)
			.max(1024)
			.refine(
				(key) =>
					key.trim() &&
					!key.endsWith("/") &&
					Buffer.byteLength(key, "utf8") <= 1024,
			),
		direction: fileQcDirectionSchema.default("INTAKE"),
		mode: z.enum(fileQcModes).optional(),
		standardProfile: standardFileQcProfileSchema.optional(),
		qcProfileId: z.uuid().optional(),
		presetId: z.uuid().optional(),
		referenceQcJobId: z.uuid().optional(),
		compareKnownIntakeFindings: z.boolean().optional(),
		fromInspectionId: z.uuid().optional(),
		checkVersionOnly: z.literal(true).optional(),
		expectedVersionDigest: z
			.string()
			.regex(/^[a-f0-9]{64}$/u)
			.optional(),
		requestKey: z.uuid().optional(),
	})
	.refine(
		({ standardProfile, qcProfileId }) => !standardProfile || !qcProfileId,
		{
			message: "Select one QC profile",
		},
	)
	.refine(
		({ direction, referenceQcJobId, presetId }) =>
			direction === "OUTPUT" || (!referenceQcJobId && !presetId),
		{
			message: "References and delivery presets are available for output QC",
		},
	)
	.refine(
		({ mode, objectKey }) =>
			mode !== "FAST_STRUCTURAL" || isFastStructuralFileQcKey(objectKey),
		{
			message: "Structural inspection supports MOV and MP4 files",
			path: ["objectKey"],
		},
	)
	.refine(
		({ mode, direction, referenceQcJobId, compareKnownIntakeFindings }) =>
			!compareKnownIntakeFindings ||
			(direction === "OUTPUT" &&
				mode !== "FAST_STRUCTURAL" &&
				referenceQcJobId !== undefined),
		{
			path: ["compareKnownIntakeFindings"],
			message:
				"Intentional intake comparison requires a full output check and an intake reference",
		},
	)
	.refine(
		({
			mode,
			presetId,
			standardProfile,
			qcProfileId,
			referenceQcJobId,
			fromInspectionId,
		}) =>
			mode !== "FAST_STRUCTURAL" ||
			(!presetId &&
				!standardProfile &&
				!qcProfileId &&
				!referenceQcJobId &&
				!fromInspectionId),
		{
			message:
				"Structural inspection does not accept QC profiles, delivery presets or references",
			path: ["mode"],
		},
	);

// Bound manual job submissions independently of worker execution concurrency.
const startLimiter = createFixedWindowLimiter({
	scope: "file-qc-jobs-startLimiter",
	limit: 12,
	windowMs: 60_000,
});

const countsSchema = z.object({
	FATAL: z.int().nonnegative(),
	ERROR: z.int().nonnegative(),
	WARN: z.int().nonnegative(),
});
type Summary = NonNullable<FileQcListItem["queueSummary"]>;
type SummaryRow = Prisma.FileQcJobGetPayload<{
	select: typeof FILE_QC_LIST_SELECT & { findingCounts: true };
}>;

async function queueSummaries(
	prisma: AppPrismaClient,
	organizationId: string,
	page: SummaryRow[],
) {
	const summaries = new Map<string, Summary>();
	// The worker saves counts excluding ignored regions with the findings.
	// These are detections, not a count of open reviews.
	const candidates = new Map<
		string,
		{ count: number; intake: boolean; severity: string }
	>();
	for (const job of page) {
		if (
			job.mode !== "FULL" ||
			job.status !== "FINISHED" ||
			!job.finishedAt ||
			!(job.finishedAt >= job.createdAt) ||
			!job.verdict ||
			job.verdict === "PASS"
		)
			continue;
		const counts = countsSchema.safeParse(job.findingCounts).data;
		if (!counts) continue;
		const count = counts.FATAL + counts.ERROR + counts.WARN;
		if (Number.isSafeInteger(count) && count > 0)
			candidates.set(job.id, {
				count,
				intake: job.direction === "INTAKE",
				severity: counts.FATAL ? "FATAL" : counts.ERROR ? "ERROR" : "WARN",
			});
	}
	if (!candidates.size) return summaries;
	// One bounded projection per page. Prisma nested take can fetch the entire
	// findings history. Raw statements must carry the organization explicitly.
	type Lead = Omit<Summary, "count"> &
		Pick<FileQcFinding, "qcJobId" | "streamIndex" | "endSec">;
	const leads = await prisma.$queryRaw<Lead[]>`
		SELECT lead.* FROM unnest(${[...candidates.keys()]}::uuid[]) AS page(id)
		CROSS JOIN LATERAL (
			SELECT f."qcJobId", f."ruleId", f.category, f.severity, f."startSec", f."endSec",
				f."streamIndex", f."reviewStatus", f."confirmedIntentional",
				COALESCE(f.category = 'ARTIFACT_SPEC' AND f.measured->>'outcome' = 'unmeasuredFail', false) AS unmeasured
			FROM "FileQcFinding" f
			WHERE f."organizationId" = ${organizationId}::uuid AND f."qcJobId" = page.id
				AND NOT f."ignoredByRegion" AND f.severity IN ('FATAL','ERROR','WARN')
			ORDER BY f.severity DESC, (f."reviewStatus" = 'OPEN') DESC,
				f."startSec" ASC NULLS LAST, f.id ASC
			LIMIT 1
		) AS lead
	`;
	for (const f of leads) {
		const job = candidates.get(f.qcJobId);
		if (!job || f.severity !== job.severity) continue;
		const { ruleId, category, severity, reviewStatus, startSec, unmeasured } =
			f;
		summaries.set(f.qcJobId, {
			count: job.count,
			ruleId,
			category,
			severity,
			reviewStatus,
			unmeasured,
			startSec:
				!unmeasured &&
				startSec !== null &&
				startSec >= 0 &&
				Number.isSafeInteger(Math.round(startSec * 1000))
					? startSec
					: null,
			confirmedIntentional:
				job.intake &&
				f.confirmedIntentional &&
				reviewStatus === "CONFIRMED" &&
				(severity === "WARN" || severity === "ERROR") &&
				f.streamIndex !== null &&
				f.streamIndex >= 0 &&
				!!fileQcReferenceRule(ruleId, category) &&
				!!fileQcReviewedInterval(startSec, f.endSec),
		});
	}
	return summaries;
}

export async function GET(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const { prisma } = auth.ctx;
		const parsed = listSchema.safeParse(
			Object.fromEntries(new URL(req.url).searchParams),
		);
		if (!parsed.success) return validationError(parsed.error);
		const { limit, cursor, includeSummary, ...filters } = parsed.data;
		const showSummary =
			includeSummary === "1" && auth.canReadPublicationStorage;
		const scope = parseOperationsFilter(new URL(req.url).searchParams);
		if (scope === null || (scope && operationsListPath(scope) !== "/qc/files"))
			return jsonError(400, "Invalid dashboard selection");
		if (scope && !operationsAllowed(auth.tenant.organizationId))
			return jsonError(403, "Dashboard organization unavailable");
		const base: Prisma.FileQcJobWhereInput =
			scope?.ops === "qc"
				? { AND: [filters, operationsFileChecks(prisma, scope)] }
				: filters;
		let where: Prisma.FileQcJobWhereInput = base;
		if (cursor) {
			const boundary = await prisma.fileQcJob.findUnique({
				where: { id: cursor },
				select: { createdAt: true },
			});
			if (!boundary) return jsonError(404, "File QC cursor not found");
			where = {
				...base,
				OR: [
					{ createdAt: { lt: boundary.createdAt } },
					{ createdAt: boundary.createdAt, id: { lt: cursor } },
				],
			};
		}
		const rows = await prisma.fileQcJob.findMany({
			where,
			select: { ...FILE_QC_LIST_SELECT, findingCounts: showSummary },
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: limit + 1,
		});
		const page = rows.slice(0, limit);
		const summaries = showSummary
			? await queueSummaries(prisma, auth.tenant.organizationId, page)
			: undefined;
		return NextResponse.json(
			{
				items: page.map((row) => {
					const item = publicFileQcListItem(
						row,
						auth.canReadPublicationStorage,
					);
					// Match the verdict projected by bitovp_monitor_vod.file_qc
					// for every drill-down, including an unfiltered QC cohort.
					if (
						scope &&
						!(
							row.status === "FINISHED" &&
							row.finishedAt &&
							row.finishedAt >= row.createdAt
						)
					) {
						return { ...item, verdict: null };
					}
					const queueSummary = summaries?.get(row.id);
					return queueSummary ? { ...item, queueSummary } : item;
				}),
				nextCursor: rows.length > limit ? page.at(-1)?.id : undefined,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		return routeError(error);
	}
}

export async function POST(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return auth.response;
		const { ctx, tenant } = auth;
		const parsed = startSchema.safeParse(await readJson(req));
		if (!parsed.success) return validationError(parsed.error);
		const refusal = await startLimiter.refusal(
			`${tenant.organizationId}:${tenant.actor}`,
			"Too many File QC requests",
		);
		if (refusal) return refusal;

		const {
			credentialId,
			bucket,
			objectKey,
			direction,
			mode,
			standardProfile,
			qcProfileId,
			presetId,
			referenceQcJobId,
			compareKnownIntakeFindings,
			requestKey,
			fromInspectionId,
		} = parsed.data;
		const preset = presetId
			? await ctx.prisma.preset.findFirst({
					where: { id: presetId, kind: "FULL_PLAN" },
					select: { id: true, revision: true, spec: true },
				})
			: null;
		if (presetId && !preset) return jsonError(404, "Delivery preset not found");
		const metadata = preset
			? deliverySpecMetaSchema.safeParse(preset.spec)
			: null;
		if (metadata && (!metadata.success || metadata.data.formatVersion !== 2))
			return jsonError(
				409,
				"File QC requires DeliverySpec v2 for artifact checks",
			);
		const specification = metadata?.success ? metadata.data : null;
		const requiredProfileId = specification?.qcProfileId;
		if (
			requiredProfileId &&
			(standardProfile || (qcProfileId && qcProfileId !== requiredProfileId))
		)
			return jsonError(
				409,
				"Delivery preset requires its associated QC profile",
			);
		const effectiveProfileId = requiredProfileId ?? qcProfileId;
		const profile = effectiveProfileId
			? await ctx.prisma.qcProfile.findUnique({
					where: { id: effectiveProfileId },
					select: { id: true, revision: true, rules: true, direction: true },
				})
			: null;
		if (effectiveProfileId && !profile)
			return jsonError(404, "QC profile not found");
		if (profile && profile.direction !== direction)
			return jsonError(409, "QC profile is for a different direction");
		const rules = qcProfileRulesSchema.safeParse(
			profile?.rules ?? {
				formatVersion: 1,
				standardProfile: standardProfile ?? "STANDARD_FULL_GUARD",
			},
		);
		if (!rules.success) return jsonError(409, "QC profile cannot be used");
		if (
			compareKnownIntakeFindings &&
			rules.data.standardProfile !== "STRICT_DUAL_FULL" &&
			rules.data.standardProfile !== "FULL_SIGNAL_REVIEW"
		)
			return jsonError(
				400,
				"Intentional intake comparison requires a full input and output scan",
			);

		if (referenceQcJobId) {
			const reference = await ctx.prisma.fileQcJob.findUnique({
				where: { id: referenceQcJobId },
				select: { status: true, direction: true, mode: true, provenance: true },
			});
			if (!reference) return jsonError(404, "Reference QC not found");
			if (
				reference.mode === "FAST_STRUCTURAL" ||
				reference.direction !== "INTAKE" ||
				reference.status !== "FINISHED" ||
				!reference.provenance
			)
				return jsonError(409, "Reference QC must be a completed intake check");
		}

		let target: Awaited<ReturnType<typeof fileQcBrowserForCredentialId>>;
		try {
			target = await fileQcBrowserForCredentialId(ctx, credentialId);
		} catch (error) {
			return error instanceof UnsupportedBrowseError
				? storageErrorResponse(error)
				: routeError(error);
		}
		if (!target) return jsonError(404, "Storage credential not found");
		const { browser, namespaceId } = target;
		let head: Awaited<ReturnType<NonNullable<typeof browser.headObject>>>;
		try {
			if (
				mode === "FAST_STRUCTURAL" &&
				!isFastStructuralFileQcProvider(target.provider)
			)
				return jsonError(
					422,
					"Structural inspection requires an S3 credential",
				);
			if (!browser.headObject)
				return jsonError(
					422,
					"Storage cannot bind this file to an object version",
				);
			head = await browser.headObject({ bucket, key: objectKey });
		} catch (error) {
			return storageErrorResponse(error);
		} finally {
			browser.dispose?.();
		}
		let sourceIdentity: ReturnType<typeof parseFileQcSourceIdentity>;
		try {
			const { size, etag, generation, versionId } = head;
			sourceIdentity = parseFileQcSourceIdentity({
				size,
				etag,
				generation,
				versionId,
			});
		} catch {
			return jsonError(
				422,
				"Storage cannot bind this file to an object version",
			);
		}
		if (parsed.data.checkVersionOnly || parsed.data.expectedVersionDigest) {
			const digest = verificationRequestSha256({
				organizationId: tenant.organizationId,
				credentialId,
				namespaceId,
				bucket,
				objectKey,
				sourceIdentity,
			});
			if (parsed.data.checkVersionOnly) {
				const { versionId, generation } = sourceIdentity;
				return NextResponse.json(
					{
						digest,
						version:
							generation ??
							(versionId && versionId !== "null" ? versionId : null),
					},
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			if (parsed.data.expectedVersionDigest !== digest)
				return jsonError(409, "File QC source changed after the version check");
		}
		if (fromInspectionId) {
			// A structure-to-full transition must bind the same source. A
			// changed key or version requires an explicit fresh selection.
			const previous = await ctx.prisma.fileQcJob.findUnique({
				where: {
					id: fromInspectionId,
					organizationId: tenant.organizationId,
					mode: "FAST_STRUCTURAL",
					status: "FINISHED",
					credentialId,
					namespaceId,
					bucket,
					objectKey,
				},
				select: { sourceIdentity: true },
			});
			let matches = false;
			try {
				const retained =
					previous && parseFileQcSourceIdentity(previous.sourceIdentity);
				const prior =
					retained && !retained.generation && pinFileQcRangeSource(retained);
				const current =
					!sourceIdentity.generation && pinFileQcRangeSource(sourceIdentity);
				matches =
					!!prior &&
					!!current &&
					prior.size === current.size &&
					prior.versionId === current.versionId &&
					prior.etag === current.etag;
			} catch {
				// A retained malformed identity cannot prove continuity.
			}
			if (!matches)
				return jsonError(
					409,
					"The selected file no longer matches the inspection",
				);
		}
		const { job, replayed } = await createFileQcJob(ctx.prisma, {
			direction,
			...(mode === "FAST_STRUCTURAL" ? { mode } : {}),
			credentialId,
			namespaceId,
			bucket,
			objectKey,
			referenceQcJobId,
			...(compareKnownIntakeFindings ? { compareKnownIntakeFindings } : {}),
			presetId: preset?.id,
			presetRevision: preset?.revision,
			triggerKey: requestKey ? `manual:${requestKey}` : undefined,
			qcProfileId: profile?.id,
			qcProfileRevision: profile?.revision,
			sourceIdentity,
			profileSnapshot: {
				formatVersion: 1,
				rules: rules.data,
				artifactConstraints: specification?.artifactConstraints,
			},
		});
		return NextResponse.json(
			publicFileQcListItem(job, auth.canReadPublicationStorage),
			{
				status: replayed ? 200 : 201,
				headers: { "Cache-Control": "no-store" },
			},
		);
	} catch (error) {
		if (error instanceof FileQcInvalidRequest)
			return jsonError(400, "Invalid File QC request");
		if ((error as { code?: string })?.code === "P2003")
			return jsonError(
				409,
				"File QC dependencies changed; select the file again",
			);
		if (error instanceof FileQcRequestConflict)
			return jsonError(409, "File QC request changed before it could be saved");
		return routeError(error);
	}
}
