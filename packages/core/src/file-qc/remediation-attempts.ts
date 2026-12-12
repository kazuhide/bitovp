type RemediationAttemptCounts = {
	attempts: number;
	recoveryAttempts: number;
};

export type RemediationAttemptReservation = RemediationAttemptCounts & {
	dstSha256: string | null;
};

export type RemediationCapacityInput = {
	current: RemediationAttemptReservation;
	maxAttempts: number;
	canceled: boolean;
	hasValidation: boolean;
	error: string;
	waitForCapacity: RemediationAttemptReservation | null;
};

const recoveryAttemptLimit = 3;

export function isValidRemediationRecoveryCount(count: number): boolean {
	return Number.isInteger(count) && count >= 0 && count <= recoveryAttemptLimit;
}

export function reserveRemediationRenderAttempt(
	{ attempts, recoveryAttempts }: RemediationAttemptCounts,
	maxAttempts: number,
): number | null {
	return isValidRemediationRecoveryCount(recoveryAttempts) &&
		attempts < maxAttempts
		? attempts + 1
		: null;
}

export function reserveRemediationAttempt(
	current: RemediationAttemptReservation,
	maxAttempts: number,
): RemediationAttemptCounts | null {
	const { attempts, recoveryAttempts, dstSha256 } = current;
	if (dstSha256 !== null) {
		return isValidRemediationRecoveryCount(recoveryAttempts) &&
			recoveryAttempts < recoveryAttemptLimit
			? { attempts, recoveryAttempts: recoveryAttempts + 1 }
			: null;
	}
	const next = reserveRemediationRenderAttempt(current, maxAttempts);
	return next === null ? null : { attempts: next, recoveryAttempts };
}

/** Evaluate a known pre-render wait against the row held by the live lease owner. */
export function refundRemediationCapacityWait({
	current,
	maxAttempts,
	canceled,
	hasValidation,
	error,
	waitForCapacity,
}: RemediationCapacityInput): RemediationAttemptCounts | null {
	const { attempts, recoveryAttempts, dstSha256 } = current;
	if (
		!isValidRemediationRecoveryCount(recoveryAttempts) ||
		canceled ||
		hasValidation ||
		waitForCapacity === null ||
		(error !== "FILE_QC_SCRATCH_FULL" &&
			error !== "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE") ||
		waitForCapacity.attempts !== attempts ||
		waitForCapacity.recoveryAttempts !== recoveryAttempts ||
		waitForCapacity.dstSha256 !== dstSha256
	) {
		return null;
	}
	if (dstSha256 === null) {
		return attempts > 0 ? { attempts: attempts - 1, recoveryAttempts } : null;
	}
	return recoveryAttempts > 0 && attempts < maxAttempts
		? { attempts, recoveryAttempts: recoveryAttempts - 1 }
		: null;
}
