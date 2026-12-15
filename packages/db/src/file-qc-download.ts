import {
	compareFileQcVideoTimelines,
	deliverySpecMetaSchema,
	fileQcPromotionReadiness,
	fileQcVideoTimelineSchema,
	intakeQcSourceSchema,
	pinFileQcRangeSource,
	qcProfileRulesSchema,
	standardFileQcStageChecks,
	verificationRequestSha256,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	buildFileQcIntakeSnapshot,
	type FileQcProfileSnapshot,
	isRecord,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	prepareFileQcJobData,
} from "./file-qc-admission";
import {
	FILE_QC_GATE_SELECT,
	fileQcReportGate,
	verifiedFileQcTarget,
} from "./file-qc-gate";
import { tenantOrganizationId } from "./tenant-client";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const select = {
	...FILE_QC_GATE_SELECT,
	id: true,
	startedAt: true,
	updatedAt: true,
	requestHash: true,
	triggerKey: true,
	encodingJobId: true,
	referenceQcJobId: true,
	referenceSnapshot: true,
	qcProfileId: true,
	qcProfileRevision: true,
	qcProfile: {
		select: {
			id: true,
			organizationId: true,
			direction: true,
			revision: true,
			rules: true,
		},
	},
	presetId: true,
	presetRevision: true,
	preset: {
		select: {
			id: true,
			organizationId: true,
			kind: true,
			revision: true,
			spec: true,
		},
	},
	// Include the entire finding and decision, even for ignored intervals.
	findings: { orderBy: { id: "asc" } },
} satisfies Prisma.FileQcJobSelect;
type Report = Prisma.FileQcJobGetPayload<{ select: typeof select }>;
const hash = verificationRequestSha256;

function currentPolicy(row: Report, profile: FileQcProfileSnapshot) {
	const { qcProfile, preset } = row;
	if (
		standardFileQcStageChecks(profile.rules.standardProfile, row.direction)
			.signalScan !== "FULL"
	)
		return false;
	if (row.qcProfileId || row.qcProfileRevision !== null) {
		const rules = qcProfileRulesSchema.safeParse(qcProfile?.rules);
		if (
			!qcProfile ||
			qcProfile.id !== row.qcProfileId ||
			qcProfile.organizationId !== row.organizationId ||
			qcProfile.direction !== row.direction ||
			qcProfile.revision !== row.qcProfileRevision ||
			!rules.success ||
			hash(rules.data) !== hash(profile.rules)
		)
			return false;
	}
	if (!row.presetId)
		return row.presetRevision === null && !profile.artifactConstraints.length;
	// Preset.revision covers plan edits. Delivery metadata may change independently.
	const spec = deliverySpecMetaSchema.safeParse(preset?.spec).data;
	return (
		row.direction === "OUTPUT" &&
		!!preset &&
		preset.id === row.presetId &&
		preset.organizationId === row.organizationId &&
		preset.kind === "FULL_PLAN" &&
		preset.revision === row.presetRevision &&
		spec?.formatVersion === 2 &&
		(!spec.qcProfileId || spec.qcProfileId.toLowerCase() === row.qcProfileId) &&
		hash(spec.artifactConstraints) === hash(profile.artifactConstraints)
	);
}

function measuredMp4(row: Report) {
	const structure = row.structuralProbe;
	if (!isRecord(structure) || !/\.mp4$/iu.test(row.objectKey)) return false;
	const { container, video, audio } = structure;
	// MOV, MP4 and 3GP share a demuxer. Require the independent MediaInfo
	// observation as well. A full scan does not carry range inspection brands.
	return (
		isRecord(container) &&
		Array.isArray(container.formats) &&
		container.formats.includes("mp4") &&
		container.mediaInfoFormat === "MPEG-4" &&
		[
			null,
			"Base Media",
			"Base Media / Version 1",
			"Base Media / Version 2",
			"JVT",
		].some((profile) => profile === container.formatProfile) &&
		Array.isArray(video) &&
		video.length === 1 &&
		isRecord(video[0]) &&
		video[0].codec === "h264" &&
		Array.isArray(audio) &&
		audio.length > 0 &&
		audio.every((track) => isRecord(track) && track.codec === "aac")
	);
}

function reportEvidence(row: Report, now: Date) {
	const { finishedAt } = row;
	if (
		row.mode !== "FULL" ||
		row.encodingJobId !== null ||
		(row.triggerKey !== null && !row.triggerKey.startsWith("manual:")) ||
		!row.startedAt ||
		!finishedAt ||
		row.startedAt < row.createdAt ||
		finishedAt < row.startedAt ||
		finishedAt > now ||
		row.findings.some(
			(f) =>
				f.organizationId !== row.organizationId ||
				f.qcJobId !== row.id ||
				(f.reviewedAt && (f.reviewedAt < finishedAt || f.reviewedAt > now)),
		)
	)
		return null;
	const sourceIdentity = parseFileQcSourceIdentity(row.sourceIdentity);
	const pinned = pinFileQcRangeSource(sourceIdentity);
	const target = verifiedFileQcTarget(row, sourceIdentity);
	if (
		!target ||
		sourceIdentity.generation ||
		!pinned?.etag ||
		!pinned.versionId
	)
		return null;
	const profile = parseFileQcProfileSnapshot(row.profileSnapshot);
	if (
		!currentPolicy(row, profile) ||
		prepareFileQcJobData(row.organizationId, {
			...row,
			sourceIdentity,
			compareKnownIntakeFindings: row.referenceSnapshot !== null,
		}).requestHash !== row.requestHash
	)
		return null;
	const timeline =
		isRecord(row.structuralProbe) &&
		fileQcVideoTimelineSchema.safeParse(
			row.structuralProbe.observedVideoTimeline,
		).data;
	if (!timeline) return null;
	return {
		timeline,
		target: {
			id: row.id,
			organizationId: row.organizationId,
			credentialId: row.credentialId,
			namespaceId: row.namespaceId,
			bucket: row.bucket,
			key: row.objectKey,
			size: pinned.size,
			versionId: pinned.versionId,
			etag: pinned.etag,
			sha256: target.sha256,
		},
		// Canonical JSON hashes do not serialize Date or bigint directly.
		digest: hash({
			...row,
			targetBytes: row.targetBytes?.toString(),
			createdAt: row.createdAt.toISOString(),
			updatedAt: row.updatedAt.toISOString(),
			startedAt: row.startedAt.toISOString(),
			finishedAt: finishedAt.toISOString(),
			findings: row.findings.map((f) => ({
				...f,
				createdAt: f.createdAt.toISOString(),
				reviewedAt: f.reviewedAt?.toISOString() ?? null,
			})),
		}),
	};
}

async function currentObject(tx: AppTransactionClient, row: Report) {
	const {
		organizationId,
		credentialId,
		namespaceId,
		bucket,
		objectKey,
		direction,
	} = row;
	const credential = await tx.credential.findUnique({
		where: { id: credentialId, organizationId },
		select: { id: true, organizationId: true, provider: true, updatedAt: true },
	});
	if (
		!credential ||
		credential.id !== credentialId ||
		credential.organizationId !== organizationId ||
		(credential.provider !== "AWS_S3" &&
			credential.provider !== "GENERIC_S3") ||
		!intakeQcSourceSchema.safeParse({
			kind: credential.provider === "AWS_S3" ? "S3" : "GENERIC_S3",
			credentialId,
			bucket,
			objectKey,
		}).success
	)
		return null;
	// A new run for the same key, even under another credential pointing to
	// the same namespace, supersedes this verdict. Ambiguous timestamps block.
	const newer = await tx.fileQcJob.findFirst({
		where: {
			organizationId,
			direction,
			mode: "FULL",
			bucket,
			objectKey,
			OR: [{ credentialId }, { namespaceId }],
			id: { not: row.id },
			createdAt: { gte: row.createdAt },
		},
		select: { id: true },
	});
	return newer
		? null
		: { ...credential, updatedAt: credential.updatedAt.toISOString() };
}

/** Manual delivery only. Re-read after the storage preflight and compare
 * receipts before handing off bytes. Neither call authorizes publication. */
export async function readFileQcDownload(
	prisma: AppPrismaClient,
	outputId: string,
	inputId: string,
) {
	const organizationId = tenantOrganizationId(prisma);
	if (
		!organizationId ||
		!uuid.test(inputId) ||
		!uuid.test(outputId) ||
		inputId === outputId
	)
		return null;
	return prisma.$transaction(
		async (tx) => {
			const [clock] = await tx.$queryRaw<{ active: boolean; now: Date }[]>`
				SELECT public.bitovp_lock_file_qc_publication_active_org() AS active,
					   (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS "now"
			`;
			if (!clock?.active) return null;
			const rows = await tx.fileQcJob.findMany({
				where: {
					organizationId,
					id: { in: [inputId, outputId] },
					mode: "FULL",
					publicationFor: { none: {} },
					validations: { none: {} },
				},
				select,
			});
			const input = rows.find(
				(row) => row.id === inputId && row.direction === "INTAKE",
			);
			const output = rows.find(
				(row) => row.id === outputId && row.direction === "OUTPUT",
			);
			if (
				!input ||
				!output ||
				input.organizationId !== organizationId ||
				output.organizationId !== organizationId ||
				input.referenceQcJobId !== null ||
				output.referenceQcJobId !== input.id ||
				!input.finishedAt ||
				input.finishedAt > output.createdAt ||
				((input.namespaceId === output.namespaceId ||
					input.credentialId === output.credentialId) &&
					input.bucket === output.bucket &&
					input.objectKey === output.objectKey) ||
				!measuredMp4(output)
			)
				return null;
			let inputProof: ReturnType<typeof reportEvidence>;
			let outputProof: ReturnType<typeof reportEvidence>;
			try {
				if (output.referenceSnapshot !== null) {
					if (
						parseFileQcProfileSnapshot(output.profileSnapshot).rules
							.standardProfile !== "FULL_SIGNAL_REVIEW"
					)
						return null;
					const findings = input.findings.filter((f) => f.confirmedIntentional);
					if (
						findings.some(
							(f) =>
								!f.reviewedAt ||
								f.reviewedAt > output.createdAt ||
								f.reviewStatus !== "CONFIRMED",
						)
					)
						return null;
					const snapshot = buildFileQcIntakeSnapshot(
						{ ...input, findings },
						organizationId,
					);
					if (!snapshot || hash(snapshot) !== hash(output.referenceSnapshot))
						return null;
				}
				inputProof = reportEvidence(input, clock.now);
				outputProof = reportEvidence(output, clock.now);
			} catch {
				// Malformed historical snapshots cannot authorize a download.
				return null;
			}
			if (
				!inputProof ||
				!outputProof ||
				fileQcPromotionReadiness({
					input: fileQcReportGate(input, input.findings),
					output: fileQcReportGate(output, output.findings),
					bindingsMatch:
						compareFileQcVideoTimelines({
							expected: inputProof.timeline,
							output: outputProof.timeline,
							outputToExpectedOffsetSeconds: { num: 0, den: 1 },
						}).status === "MATCH",
				}) !== "READY"
			)
				return null;
			const source = await currentObject(tx, input);
			const destination = await currentObject(tx, output);
			if (!source || !destination) return null;
			return {
				input: inputProof.target,
				output: outputProof.target,
				receipt: hash({
					input: inputProof.digest,
					output: outputProof.digest,
					source,
					destination,
				}),
			};
		},
		{ isolationLevel: "RepeatableRead" },
	);
}
