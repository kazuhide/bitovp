import {
	deliverySpecMetaSchema,
	fileQcDirectionSchema,
	qcProfileRulesSchema,
	standardFileQcProfileSchema,
} from "@bitovp/core";
import {
	createFileQcJob,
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
import { createFixedWindowLimiter } from "@/lib/server/rate-limit";
import {
	fileQcBrowserForCredentialId,
	storageErrorResponse,
} from "@/lib/server/storage";

const listSchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(30),
	cursor: z.uuid().optional(),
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
		({ mode, presetId, standardProfile, qcProfileId, referenceQcJobId }) =>
			mode !== "FAST_STRUCTURAL" ||
			(!presetId && !standardProfile && !qcProfileId && !referenceQcJobId),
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

export async function GET(req: Request) {
	try {
		const auth = await authorizeFileQcRequest(req);
		if (!auth.ok) return auth.response;
		const { prisma } = auth.ctx;
		const parsed = listSchema.safeParse(
			Object.fromEntries(new URL(req.url).searchParams),
		);
		if (!parsed.success) return validationError(parsed.error);
		const { limit, cursor, ...filters } = parsed.data;
		let where: Prisma.FileQcJobWhereInput = filters;
		if (cursor) {
			const boundary = await prisma.fileQcJob.findUnique({
				where: { id: cursor },
				select: { createdAt: true },
			});
			if (!boundary) return jsonError(404, "File QC cursor not found");
			where = {
				...filters,
				OR: [
					{ createdAt: { lt: boundary.createdAt } },
					{ createdAt: boundary.createdAt, id: { lt: cursor } },
				],
			};
		}
		const rows = await prisma.fileQcJob.findMany({
			where,
			select: FILE_QC_LIST_SELECT,
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: limit + 1,
		});
		const page = rows.slice(0, limit);
		return NextResponse.json(
			{
				items: page.map((row) =>
					publicFileQcListItem(row, auth.canReadPublicationStorage),
				),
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
			rules.data.standardProfile !== "STRICT_DUAL_FULL"
		)
			return jsonError(
				400,
				"Intentional intake comparison requires the strict full profile",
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
