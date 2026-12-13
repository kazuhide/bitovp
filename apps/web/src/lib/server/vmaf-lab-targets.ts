import "server-only";
import {
	type EncodingPlan,
	enumerateBandingTargets,
	enumerateExistingHlsQcTargets,
	enumerateExistingMp4Targets,
	enumerateExistingQcMirrorTargets,
	hdrModelFrameRateMatches,
	sameQcTargetPopulation,
	type VmafExecution,
	vmafSourceFor,
} from "@bitovp/core";

export function validHdrLabIntent(
	hdr: boolean,
	execution: VmafExecution,
	params: {
		source?: unknown;
		kind?: unknown;
		hdrReferenceColor?: unknown;
		psnr?: unknown;
		measurementMethod?: unknown;
		referencePreparation?: unknown;
	},
) {
	if (
		!hdr &&
		params.source !== "OUTPUT_HLS" &&
		params.hdrReferenceColor === undefined
	)
		return true;
	return (
		hdr &&
		params.source === "OUTPUT_HLS" &&
		execution.backend === "LOCAL" &&
		execution.localMode === "CPU" &&
		params.kind !== "BANDING" &&
		params.psnr !== true &&
		params.measurementMethod === undefined &&
		params.referencePreparation === undefined &&
		(params.hdrReferenceColor === undefined ||
			params.hdrReferenceColor === "P3_D65_PQ_RGB_FULL")
	);
}

/** Manual retries read the same retained media as their original request.
 * A CAMBI-only run reads no input. Combined VMAF + CAMBI still needs every
 * comparison reference and the two output populations must agree. */
export function labMeasurementTargets(
	plan: EncodingPlan,
	{
		source,
		bandingOnly,
		banding,
		hdrModel,
	}: {
		source: "OUTPUT_HLS" | "OUTPUT_MP4" | "QC_MIRROR";
		bandingOnly: boolean;
		banding: boolean;
		hdrModel?: string;
	},
):
	| { status: 400 | 409; error: string }
	| {
			accounts: { inputs: ReadonlySet<string>; outputs: ReadonlySet<string> };
	  } {
	const comparisonTargets = bandingOnly
		? []
		: source === "OUTPUT_HLS"
			? enumerateExistingHlsQcTargets(plan)
			: source === "OUTPUT_MP4"
				? enumerateExistingMp4Targets(plan)
				: enumerateExistingQcMirrorTargets(plan);
	const bandingTargets = banding
		? source === "OUTPUT_HLS"
			? comparisonTargets
			: enumerateBandingTargets(
					plan,
					source === "OUTPUT_MP4" ? "EXISTING_MP4" : source,
				)
		: [];
	const selectedTargets = bandingOnly ? bandingTargets : comparisonTargets;
	if (selectedTargets.length === 0) {
		return {
			error: bandingOnly
				? "This job has no usable clear QC mirror or fixed-ladder MP4 target for Banding measurement"
				: "This job has no usable QC mirror or complete clear fixed-ladder MP4 outputs with a direct full-length source",
			status: 409,
		};
	}
	if (
		source === "OUTPUT_HLS" &&
		selectedTargets.some((target) => {
			const output = plan.outputs.find(
				(item) => item.key === target.distorted.outputKey,
			);
			return output?.kind !== "S3" && output?.kind !== "GENERIC_S3";
		})
	)
		return {
			error:
				"Retained HLS QC currently requires S3-compatible output storage with upload support",
			status: 409,
		};
	if (
		selectedTargets.some((target) => {
			const output = plan.outputs.find(
				(item) => item.key === target.distorted.outputKey,
			);
			return !output || !vmafSourceFor(output).streamable;
		}) ||
		comparisonTargets.some((target) => {
			const input = plan.inputs.find(
				(item) => item.key === target.reference.inputKey,
			);
			return !input || !vmafSourceFor(input).streamable;
		})
	)
		return {
			error:
				"This measurement requires readable encoded outputs and, for VMAF, readable comparison references",
			status: 409,
		};
	if (
		banding &&
		!bandingOnly &&
		!sameQcTargetPopulation(comparisonTargets, bandingTargets)
	)
		return {
			error:
				"Combined measurement requires the same complete output population for VMAF and Banding; comparison references are missing for one or more targets",
			status: 409,
		};
	if (
		hdrModel &&
		selectedTargets.some((target) => {
			const rendition = plan.renditions.find(
				(item) => item.key === target.renditionKey,
			);
			const rate =
				rendition && "rate" in rendition ? rendition.rate : undefined;
			return rate != null && !hdrModelFrameRateMatches(hdrModel, rate);
		})
	)
		return {
			error: "The HDR model does not match the selected rendition frame rate",
			status: 400,
		};
	return {
		accounts: {
			outputs: new Set(
				selectedTargets.map((target) => target.distorted.outputKey),
			),
			inputs: new Set(
				comparisonTargets.map((target) => target.reference.inputKey),
			),
		},
	};
}
