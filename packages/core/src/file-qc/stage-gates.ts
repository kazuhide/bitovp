// Rounded cadence has its own version in observedVideoTimeline.
// Exact-clock publication and remediation still require v2 evidence.
export const FILE_QC_ALGORITHM_VERSION = "file-qc-v2";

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
