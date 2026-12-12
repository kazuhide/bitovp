import { fileQcDeliveredReceiptSchema } from "@bitovp/core";
import {
	type AppPrismaClient,
	ENCODING_ATTEMPT_LEASE_MS,
	type FileQcPublicationLease,
	type FileQcPublicationPhase,
	type Prisma,
	updateFileQcPublicationAttempt,
} from "@bitovp/db";
import type { deliverFileQcPromotion } from "./file-qc-promotion";

type DeliveryPhase = Extract<
	FileQcPublicationPhase,
	"AWAITING_FILE_QC" | "PROMOTING"
>;
const deliveryPhases: DeliveryPhase[] = ["AWAITING_FILE_QC", "PROMOTING"];

export function isFileQcDeliveryPhase(
	phase: FileQcPublicationPhase | null,
): phase is DeliveryPhase {
	return phase === "AWAITING_FILE_QC" || phase === "PROMOTING";
}

export const outsideFileQcDeliveryWhere = {
	OR: [
		{ fileQcPublicationPhase: null },
		{ fileQcPublicationPhase: { notIn: deliveryPhases } },
	],
} satisfies Prisma.EncodingJobWhereInput;

/** true means that this delivery committed the terminal publication receipt. */
export type FileQcDeliveryHandler = (
	options: Pick<
		Parameters<typeof deliverFileQcPromotion>[0],
		"prisma" | "lease" | "settleFirstConflict" | "signal"
	>,
) => Promise<boolean>;

export async function runFileQcDeliveryAttempt({
	prisma,
	lease: initialLease,
	deliver,
	onRenewed,
}: {
	prisma: AppPrismaClient;
	lease: FileQcPublicationLease;
	deliver: FileQcDeliveryHandler;
	onRenewed(attemptClaimedAt: Date): void;
}): Promise<{
	status:
		| DeliveryPhase
		| "MISSING"
		| "LEASE_LOST"
		| "LEASE_HELD"
		| "CANCELED"
		| "FINISHED"
		| "QC_FAILED";
	event?: "JOB_CANCELED" | "JOB_FINISHED";
}> {
	const controller = new AbortController();
	let lease = initialLease;
	let renewing: Promise<void> | undefined;
	let renewalUnconfirmed = false;
	let settlingFirstConflict = false;
	const timer = setInterval(() => {
		if (renewing || settlingFirstConflict || controller.signal.aborted) return;
		renewing = updateFileQcPublicationAttempt(prisma, lease, "RENEW")
			.then((result) => {
				if (!result?.attemptClaimedAt) {
					controller.abort();
					return;
				}
				lease = { id: lease.id, attemptClaimedAt: result.attemptClaimedAt };
				onRenewed(lease.attemptClaimedAt);
			})
			.catch(() => {
				renewalUnconfirmed = true;
				controller.abort();
			})
			.finally(() => {
				renewing = undefined;
			});
	}, ENCODING_ATTEMPT_LEASE_MS / 6);
	timer.unref();

	let committed = false;
	try {
		committed = await deliver({
			prisma,
			lease: () => {
				controller.signal.throwIfAborted();
				return lease;
			},
			async settleFirstConflict(settle) {
				settlingFirstConflict = true;
				try {
					await renewing;
					controller.signal.throwIfAborted();
					return await settle(lease);
				} finally {
					settlingFirstConflict = false;
				}
			},
			signal: controller.signal,
		});
	} catch {
		// The destination or DB may already have committed the operation.
		// Recover from durable state before trying the external operation again.
	} finally {
		clearInterval(timer);
		await renewing;
	}

	const current = await prisma.encodingJob
		.findUnique({
			where: { id: lease.id },
			select: {
				status: true,
				fileQcPublicationPhase: true,
				fileQcPublicationReceipt: true,
				attemptClaimedAt: true,
			},
		})
		.catch(() => undefined);
	if (current === undefined) return { status: "LEASE_HELD" };
	if (!current) return { status: "MISSING" };
	if (
		current.status === "QC_FAILED" &&
		current.fileQcPublicationPhase === "BLOCKED" &&
		current.attemptClaimedAt === null
	)
		return { status: "QC_FAILED" };
	if (
		current.status === "FINISHED" &&
		current.fileQcPublicationPhase === "PUBLISHED" &&
		current.attemptClaimedAt === null
	) {
		const receipt = fileQcDeliveredReceiptSchema
			.loose()
			.safeParse(current.fileQcPublicationReceipt);
		if (receipt.success && receipt.data.ownerJobId === lease.id)
			return {
				status: "FINISHED",
				...(committed ? { event: "JOB_FINISHED" } : {}),
			};
	}

	const parked = await updateFileQcPublicationAttempt(
		prisma,
		lease,
		"PARK",
	).catch(() => undefined);
	if (parked === undefined || (!parked && renewalUnconfirmed))
		return { status: "LEASE_HELD" };
	if (!parked) return { status: "LEASE_LOST" };
	return {
		status: parked.phase,
		...(parked.phase === "CANCELED" ? { event: "JOB_CANCELED" } : {}),
	};
}
