import {
	type EncodingJobCreateData,
	type FileQcPublicationAdmission,
	verificationRequestSha256,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	FileQcInvalidRequest,
	requireFileQcOrganization,
} from "./file-qc-admission";
import { prepareFileQcPublicationAdmission } from "./file-qc-publication";

type Submission = EncodingJobCreateData & { createdBy?: string | null };

/** Use inside the same tenant transaction as any request or verification receipt. */
export async function createAdmittedFileQcEncodingJobInTransaction(
	tx: AppTransactionClient,
	organizationId: string,
	data: Submission,
	admission: FileQcPublicationAdmission,
): Promise<{ id: string } | null> {
	try {
		const qualified = await prepareFileQcPublicationAdmission(
			tx,
			organizationId,
			data.plan,
			data.presetRevision,
			admission,
		);
		if (
			!qualified ||
			data.status !== "QUEUED" ||
			data.doneSteps !== 0 ||
			data.totalSteps !== qualified.stepLog.length ||
			data.bitmovinAccountId !== qualified.plan.bitmovin.accountId ||
			verificationRequestSha256(data.stepLog) !==
				verificationRequestSha256(qualified.stepLog) ||
			verificationRequestSha256(data.deliveryWarnings ?? []) !==
				verificationRequestSha256(qualified.warnings)
		)
			return null;
		const account = await tx.bitmovinAccount.findUnique({
			where: { id: data.bitmovinAccountId, organizationId },
			select: { id: true },
		});
		if (!account) return null;
		const [created] = await tx.encodingJob.createManyAndReturn({
			data: {
				organizationId,
				name: data.name,
				status: "QUEUED",
				plan: qualified.plan as unknown as Prisma.InputJsonValue,
				stepLog: qualified.stepLog as unknown as Prisma.InputJsonValue,
				bitmovinAccountId: account.id,
				region: data.region,
				labels: data.labels,
				...(qualified.warnings.length
					? { deliveryWarnings: qualified.warnings }
					: {}),
				totalSteps: qualified.stepLog.length,
				doneSteps: 0,
				presetId: data.presetId,
				presetRevision: data.presetRevision,
				createdBy: data.createdBy,
				fileQcPublicationPhase: "ADMITTED",
				fileQcPublicationContext: qualified.context,
			},
			select: { id: true },
			skipDuplicates: true,
		});
		return created ?? null;
	} catch (error) {
		if (error instanceof FileQcInvalidRequest) return null;
		throw error;
	}
}

/** Commit the admitted context and its queued job before returning an ID eligible for enqueue. */
export async function createAdmittedFileQcEncodingJob(
	prisma: AppPrismaClient,
	data: Submission,
	admission: FileQcPublicationAdmission,
): Promise<{ id: string } | null> {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction((tx) =>
		createAdmittedFileQcEncodingJobInTransaction(
			tx,
			organizationId,
			data,
			admission,
		),
	);
}
