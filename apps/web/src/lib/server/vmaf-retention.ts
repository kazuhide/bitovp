import { autoTriggerKey, type VmafJob } from "@bitovp/db";
import {
	isJobDeletionBlocked,
	JOB_STATUSES,
	type JobStatus,
} from "@/lib/job-status";

// Keep the current automatic measurement for delivery, override and retry.
// A superseded attempt's retry-history key no longer owns the gate.
export const VMAF_REQUIRED_PARENT_STATUSES = JOB_STATUSES.filter(
	(status) =>
		isJobDeletionBlocked(status) ||
		status === "QC_FAILED" ||
		status === "ERROR",
);

export function requiredForQc(
	report: Pick<VmafJob, "encodingJobId" | "mode" | "triggerKey">,
	status?: JobStatus,
) {
	return (
		report.mode === "VOD" &&
		report.encodingJobId !== null &&
		report.triggerKey === autoTriggerKey(report.encodingJobId) &&
		status !== undefined &&
		VMAF_REQUIRED_PARENT_STATUSES.includes(status)
	);
}
