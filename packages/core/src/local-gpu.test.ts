import { describe, expect, it } from "vitest";
import { remediationRecipeSchema } from "./file-qc/remediation-recipes";
import { isLocalGpuEnabled } from "./local-avc";
import {
	localGpuAllows,
	localGpuAllowsMeasurement,
	localGpuAllowsRemediation,
	localGpuOperations,
} from "./local-gpu";
import { planLocalGpuDisabledIssue } from "./plan/submit";
import {
	vodInputPreviewRequestSchema,
	vodInputPreviewSubmissionSchema,
} from "./vod-input-timeline/contracts";

describe("local GPU admission", () => {
	it("keeps all existing operations when the setting is omitted or enabled", () => {
		for (const env of [
			{},
			{ BITOVP_LOCAL_GPU_ENABLED: "1" },
			{ BITOVP_LOCAL_GPU_ENABLED: "true" },
		]) {
			for (const op of localGpuOperations)
				expect(localGpuAllows(op, isLocalGpuEnabled(env)), op).toBe(true);
		}
	});
	it("allows inspection and non-image timeline preparation with both CPU flags", () => {
		for (const flag of ["0", "false"]) {
			const gpu = isLocalGpuEnabled({ BITOVP_LOCAL_GPU_ENABLED: flag });
			for (const schema of [
				vodInputPreviewRequestSchema,
				vodInputPreviewSubmissionSchema,
			]) {
				for (const variant of schema.options) {
					const kind = variant.shape.kind.value;
					expect(localGpuAllows(kind, gpu), kind).toBe(
						["PROBE", "TIMELINE_PREPARE"].includes(kind),
					);
				}
			}
		}
	});
	it("disallows native quality execution and clip planning on CPU hosts", () => {
		for (const op of ["NATIVE_QC_RUNTIME", "LOCAL_CLIP_PLANNING"] as const) {
			expect(localGpuAllows(op, false)).toBe(false);
			expect(localGpuAllows(op, true)).toBe(true);
		}
	});
	it("keeps every audio and remux recipe available without a GPU", () => {
		for (const option of remediationRecipeSchema.options) {
			const kind = option.shape.kind.value;
			expect(localGpuAllowsRemediation(kind, false), kind).toBe(
				[
					"LOUDNESS_2PASS_NORMALIZE",
					"REMUX_TIMECODE",
					"REMUX_AUDIO_PASSTHROUGH",
				].includes(kind),
			);
			expect(localGpuAllowsRemediation(kind, true), kind).toBe(true);
		}
	});
	it("keeps legacy or CPU measurements and defers cloud eligibility to the compute policy", () => {
		for (const execution of [
			undefined,
			{ backend: "LOCAL" },
			{ backend: "LOCAL", localMode: "CPU" },
			{ backend: "CLOUD" },
		] as const) {
			expect(localGpuAllowsMeasurement(execution, false)).toBe(true);
		}
		expect(
			localGpuAllowsMeasurement({ backend: "LOCAL", localMode: "AUTO" }, false),
		).toBe(false);
		expect(planLocalGpuDisabledIssue({}, false)).toBeNull();
	});
});
