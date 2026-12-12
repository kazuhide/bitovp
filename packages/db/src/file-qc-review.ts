import {
	fileQcDirectionSchema,
	fileQcReferenceRule,
	fileQcReviewedInterval,
	qcProfileRulesSchema,
	redactSecrets,
} from "@bitovp/core";
import type { FileQcDirection, FileQcReviewStatus } from "../generated/client";
import type { AppPrismaClient } from "./client";
import {
	FileQcInvalidRequest,
	isFileQcText,
	isStoredFileQcText,
	requireFileQcOrganization,
} from "./file-qc-admission";
import { fileQcDatabaseTime } from "./file-qc-jobs";

function profileRules(value: unknown) {
	const rules = qcProfileRulesSchema.safeParse(value);
	if (!rules.success)
		throw new FileQcInvalidRequest("Invalid QC profile rules");
	return rules.data;
}

function checkProfileText(name?: string, description?: string) {
	if (
		(name !== undefined && (!isFileQcText(name) || name.length > 120)) ||
		(description !== undefined &&
			(description.length > 2_000 || !isStoredFileQcText(description)))
	) {
		throw new FileQcInvalidRequest("Invalid QC profile metadata");
	}
}

export function createQcProfile(
	prisma: AppPrismaClient,
	input: {
		slug: string;
		name: string;
		description?: string;
		direction: FileQcDirection;
		rules: unknown;
	},
) {
	const organizationId = requireFileQcOrganization(prisma);
	const direction = fileQcDirectionSchema.safeParse(input.direction);
	if (!direction.success || !isFileQcText(input.slug) || input.slug.length > 80)
		throw new FileQcInvalidRequest("Invalid QC profile metadata");
	checkProfileText(input.name, input.description);
	return prisma.qcProfile.create({
		data: {
			organizationId,
			slug: input.slug,
			name: input.name,
			description: input.description,
			direction: direction.data,
			rules: profileRules(input.rules),
		},
	});
}

export async function updateQcProfile(
	prisma: AppPrismaClient,
	id: string,
	input: {
		expectedRevision: number;
		name?: string;
		description?: string;
		rules?: unknown;
	},
) {
	const organizationId = requireFileQcOrganization(prisma);
	if (
		!Number.isInteger(input.expectedRevision) ||
		input.expectedRevision < 1 ||
		input.expectedRevision >= 2_147_483_647 ||
		(input.name === undefined &&
			input.description === undefined &&
			input.rules === undefined)
	) {
		throw new FileQcInvalidRequest("Invalid QC profile update");
	}
	checkProfileText(input.name, input.description);
	const [profile] = await prisma.qcProfile.updateManyAndReturn({
		where: {
			id,
			organizationId,
			revision: input.expectedRevision,
			isBuiltIn: false,
		},
		data: {
			name: input.name,
			description: input.description,
			rules: input.rules === undefined ? undefined : profileRules(input.rules),
			revision: { increment: 1 },
		},
	});
	return profile ?? null;
}

export async function reviewFileQcFinding(
	prisma: AppPrismaClient,
	jobId: string,
	findingId: string,
	input: {
		actor: string;
		reviewStatus: FileQcReviewStatus;
		reason?: string;
		confirmedIntentional?: boolean;
		expectedReviewedAt: Date | null;
	},
) {
	const organizationId = requireFileQcOrganization(prisma);
	const {
		actor,
		reviewStatus,
		expectedReviewedAt,
		confirmedIntentional = false,
	} = input;
	const reason = input.reason?.trim();
	if (
		!isFileQcText(actor) ||
		(expectedReviewedAt !== null &&
			!Number.isFinite(expectedReviewedAt.getTime())) ||
		(reason && (!isFileQcText(reason) || reason.length > 2_000)) ||
		(reviewStatus === "WAIVED" && !reason) ||
		(confirmedIntentional && (reviewStatus !== "CONFIRMED" || !reason))
	) {
		throw new FileQcInvalidRequest("Invalid File QC finding review");
	}
	const reviewNote = reason ? redactSecrets(reason) : null;
	return prisma.$transaction(async (tx) => {
		const scope = {
			id: findingId,
			qcJobId: jobId,
			organizationId,
			reviewedAt: expectedReviewedAt,
			qcJob: {
				status: "FINISHED" as const,
				...(confirmedIntentional
					? { direction: "INTAKE" as const, mode: "FULL" as const }
					: {}),
			},
		};
		if (confirmedIntentional) {
			const measured = await tx.fileQcFinding.findFirst({
				where: scope,
				select: {
					ruleId: true,
					category: true,
					severity: true,
					streamIndex: true,
					startSec: true,
					endSec: true,
				},
			});
			if (
				!measured ||
				(measured.severity !== "WARN" && measured.severity !== "ERROR") ||
				measured.streamIndex === null ||
				measured.streamIndex < 0 ||
				!fileQcReferenceRule(measured.ruleId, measured.category) ||
				!fileQcReviewedInterval(measured.startSec, measured.endSec)
			)
				return null;
		}
		const now = await fileQcDatabaseTime(tx);
		// A repeat review must advance the CAS value, even within a single ms.
		const reviewedAt = new Date(
			Math.max(now.getTime(), (expectedReviewedAt?.getTime() ?? 0) + 1),
		);
		const [finding] = await tx.fileQcFinding.updateManyAndReturn({
			where: scope,
			data: {
				reviewStatus,
				reviewNote,
				reviewedAt,
				reviewedBy: actor,
				confirmedIntentional,
			},
		});
		if (!finding) return null;
		await tx.auditLog.create({
			data: {
				organizationId,
				actor,
				method: "PATCH",
				path: `/api/file-qc/jobs/${jobId}/findings/${findingId}`,
				request: {
					reviewStatus,
					reason: reviewNote,
					...(input.confirmedIntentional === undefined
						? {}
						: { confirmedIntentional }),
				},
				statusCode: 200,
			},
		});
		return finding;
	});
}
