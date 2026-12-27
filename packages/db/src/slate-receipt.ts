import { createHash } from "node:crypto";
import {
	type SlateSource,
	sameSlateSourceVersion,
	slateSourceIdentitySchema,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppPrismaClient } from "./client";

export const SLATE_INSPECTION_SELECT = {
	id: true,
	credentialId: true,
	bucket: true,
	objectKey: true,
	handoffKind: true,
	handoffFailure: true,
	verifyAudioCopy: true,
	slateSourceIdentity: true,
	sourceIdentity: true,
	status: true,
	updatedAt: true,
	createdAt: true,
	error: true,
	bytesRead: true,
	probe: true,
} as const;

export type SlateInspection = Prisma.StorageInspectionGetPayload<{
	select: typeof SLATE_INSPECTION_SELECT;
}>;
export type SlateReceipt = {
	kind: "SLATE_INSPECTION";
	requestKey: string;
	resourceId: string;
	requestSha256: string;
};

/** The worker may change status and observation metadata while a receipt
 * is pending. Freeze updatedAt when the terminal verdict is first observed. */
export function slateReceipt(
	requestKey: string,
	row: SlateInspection,
	pending = false,
): SlateReceipt {
	const identity = slateSourceIdentitySchema.parse(row.slateSourceIdentity);
	const terminal =
		!pending && (row.status === "FINISHED" || row.status === "ERROR");
	const requestSha256 = createHash("sha256")
		.update(
			JSON.stringify([
				row.id,
				row.createdAt,
				row.credentialId,
				row.bucket,
				row.objectKey,
				row.handoffKind,
				row.verifyAudioCopy,
				identity.size,
				identity.versionId,
				identity.generation,
				identity.etag,
				...(terminal ? [row.updatedAt, row.status, row.handoffFailure] : []),
			]),
		)
		.digest("hex");
	return {
		kind: "SLATE_INSPECTION",
		requestKey,
		resourceId: row.id,
		requestSha256,
	};
}

/** A mutable latest-by-key lookup cannot prove which bytes were checked.
 * Use this same test for inline and queued registration. */
export async function readCheckedSlate(
	prisma: AppPrismaClient,
	source: SlateSource,
	receipt: SlateReceipt,
) {
	const binding = await prisma.createRequest.findFirst({
		where: receipt,
		select: { resourceId: true },
	});
	if (!binding) return null;
	const row = await prisma.storageInspection.findUnique({
		where: { id: receipt.resourceId },
		select: SLATE_INSPECTION_SELECT,
	});
	if (
		!row ||
		row.id !== receipt.resourceId ||
		row.handoffKind !== "SLATE" ||
		row.verifyAudioCopy ||
		row.handoffFailure ||
		row.credentialId !== source.credentialId ||
		row.bucket !== source.bucket ||
		row.objectKey !== source.key ||
		!sameSlateSourceVersion(row.sourceIdentity, row.slateSourceIdentity) ||
		slateReceipt(receipt.requestKey, row).requestSha256 !==
			receipt.requestSha256
	)
		return null;
	return row;
}
