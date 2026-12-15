// Rounded cadence has its own version in observedVideoTimeline.
// Exact-clock publication and remediation still require v2 evidence.
export const FILE_QC_ALGORITHM_VERSION = "file-qc-v2";

/** Explicit scene intent can resolve a warning on intake. It never converts an
 * error to a warning or substitutes for the immutable report checks below. */
export function fileQcWarningAccepted(e: {
	documented: boolean;
	waivedOrFalsePositive: boolean;
	confirmed: boolean;
	intake: boolean;
	intentional: boolean;
	eligibleInterval: boolean;
}) {
	return (
		e.documented &&
		(e.waivedOrFalsePositive ||
			(e.confirmed && e.intake && e.intentional && e.eligibleInterval))
	);
}

export type FileQcStageEvidence = {
	full: boolean;
	finished: boolean;
	failed: boolean;
	versioned: boolean;
	current: boolean;
	complete: boolean;
	openWarning: boolean;
};

/** Per-report prerequisites. Storage, stage and plan bindings are additional gates. */
export function fileQcStageGateDecision(evidence: FileQcStageEvidence) {
	if (!evidence.full) return "INSPECTION_ONLY";
	if (evidence.failed) return "FAILED";
	if (!evidence.finished) return "INCOMPLETE";
	if (!evidence.versioned) return "UNVERSIONED";
	if (!evidence.current) return "OUTDATED";
	if (!evidence.complete) return "EVIDENCE_MISSING";
	if (evidence.openWarning) return "REVIEW_REQUIRED";
	return "PASSED";
}
export type FileQcReportGate = ReturnType<typeof fileQcStageGateDecision>;

/** Both pinned reports are terminal. A warning can be reviewed after the
 * worker first wakes. A failed binding or other missing evidence still blocks. */
export function fileQcPromotionReadiness({
	input,
	output,
	bindingsMatch,
}: {
	input: FileQcReportGate;
	output: FileQcReportGate;
	bindingsMatch: boolean;
}) {
	if (!bindingsMatch) return "BLOCK";
	if (input === "PASSED" && output === "PASSED") return "READY";
	const reviewable = (gate: FileQcReportGate) =>
		gate === "PASSED" || gate === "REVIEW_REQUIRED";
	return reviewable(input) && reviewable(output) ? "WAIT" : "BLOCK";
}
