import type { RemediationRecipe } from "./file-qc/remediation-recipes";
import { isGpuRemediationRecipe } from "./local-avc";
import type { VmafExecution } from "./vmaf/cloud";
import type {
	VodInputPreviewRequest,
	VodInputPreviewSubmission,
} from "./vod-input-timeline/contracts";

export type LocalGpuOperation =
	| VodInputPreviewRequest["kind"]
	| VodInputPreviewSubmission["kind"]
	| "NATIVE_QC_RUNTIME"
	| "LOCAL_CLIP_PLANNING"
	| "NORMALIZE"
	| "FEEDER_START"
	| "FEEDER_TAKEOVER"
	| "LIVE_CAPTURE_VMAF"
	| "VMAF_LOCAL_AUTO"
	| "VMAF_LOCAL_CPU"
	| "VMAF_LOCAL_DEFAULT"
	| "VMAF_CLOUD";

// Only the deployment's GPU gate. Authorization, input validation, cloud
// budgets and hardware readiness remain separate checks at their call sites.
const requiresLocalGpu = {
	PROBE: false,
	TIMELINE_PREPARE: false,
	PREVIEW: true,
	IMAGE_PREPARE: true,
	NATIVE_QC_RUNTIME: true,
	LOCAL_CLIP_PLANNING: true,
	NORMALIZE: true,
	FEEDER_START: true,
	FEEDER_TAKEOVER: true,
	LIVE_CAPTURE_VMAF: true,
	VMAF_LOCAL_AUTO: true,
	VMAF_LOCAL_CPU: false,
	VMAF_LOCAL_DEFAULT: false,
	VMAF_CLOUD: false,
} satisfies Record<LocalGpuOperation, boolean>;

export const localGpuOperations = Object.keys(
	requiresLocalGpu,
) as readonly LocalGpuOperation[];

export function localGpuAllows(
	operation: LocalGpuOperation,
	enabled: boolean,
): boolean {
	return enabled || requiresLocalGpu[operation] === false;
}

export function localGpuAllowsMeasurement(
	execution:
		| Extract<VmafExecution, { backend: "LOCAL" }>
		| Pick<Extract<VmafExecution, { backend: "CLOUD" }>, "backend">
		| null
		| undefined,
	enabled: boolean,
): boolean {
	if (execution?.backend === "CLOUD")
		return localGpuAllows("VMAF_CLOUD", enabled);
	if (execution?.localMode === "AUTO")
		return localGpuAllows("VMAF_LOCAL_AUTO", enabled);
	// Historical plans can defer to the worker's setting. Its boot-time
	// validation rejects any GPU-only configuration on a CPU-only deployment.
	return localGpuAllows(
		execution?.localMode === "CPU" ? "VMAF_LOCAL_CPU" : "VMAF_LOCAL_DEFAULT",
		enabled,
	);
}

export function localGpuAllowsRemediation(
	kind: RemediationRecipe["kind"],
	enabled: boolean,
): boolean {
	return enabled || !isGpuRemediationRecipe(kind);
}
