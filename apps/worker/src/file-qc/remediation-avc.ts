import type { AvcHardware } from "@bitovp/core";
import type { NormalizedStructuralProbe } from "./structure";

type Order = "PROGRESSIVE" | "TFF" | "BFF";
export type RemediationAvcTarget = {
	pixelFormat: string;
	order: Order | null;
	range: "pc" | "tv" | null;
	intra: boolean;
};

/** The legacy JPEG names describe full-range samples in the same 8-bit layouts. */
export function canonicalAvcPixelFormat(pixelFormat: string) {
	return pixelFormat.replace(/^yuvj(420|422|444)p$/u, "yuv$1p");
}

function knownRange(
	value: string | null | undefined,
): RemediationAvcTarget["range"] {
	switch (value?.toLowerCase()) {
		case "pc":
		case "full":
		case "jpeg":
			return "pc";
		case "tv":
		case "limited":
		case "mpeg":
			return "tv";
		default:
			return null;
	}
}

/** Resolve paired evidence identically before encoding and on the output probe. */
export function remediationAvcRange(
	video: NormalizedStructuralProbe["video"][number] | undefined,
): RemediationAvcTarget["range"] | "conflict" {
	const range = video?.color.range;
	const container = knownRange(range?.container);
	const bitstream = knownRange(range?.bitstream);
	// MediaInfo compares raw labels. Only equivalent, recognized aliases can
	// resolve an explicit disagreement between the container and bitstream.
	if (range?.matches === false && (!container || !bitstream)) return "conflict";
	const format = video?.pixelFormat;
	let result: RemediationAvcTarget["range"] =
		format && canonicalAvcPixelFormat(format) !== format ? "pc" : null;
	for (const value of [knownRange(range?.ffprobe), container, bitstream]) {
		if (!value) continue;
		if (result && result !== value) return "conflict";
		result = value;
	}
	return result;
}

export type RemediationAvcRequest = {
	encoder: string;
	pixelFormat: string;
	interlaced: boolean;
	intra: boolean;
};

type Plan = {
	encoder: AvcHardware["encoder"];
	profile: "high" | "high422" | "high444p" | null;
	surface: "nv12" | "p010le" | "nv16" | "p210le" | "yuv444p" | "yuv444p10msble";
	intra: boolean;
};

/**
 * The requested pixel format describes the decoded result. The surface is
 * the layout handed to the hardware. Refuse formats without a lossless
 * layout mapping. Actual device and driver support is checked at execution.
 */
export function planRemediationAvc(
	request: RemediationAvcRequest,
): Plan | null {
	const { encoder, pixelFormat, interlaced, intra } = request;
	if (encoder === "h264_vaapi" || encoder === "h264_videotoolbox") {
		return !intra && !interlaced && pixelFormat === "yuv420p"
			? { encoder, surface: "nv12", profile: "high", intra }
			: null;
	}
	if (encoder !== "h264_nvenc") return null;
	if (pixelFormat === "yuv422p")
		return { encoder, surface: "nv16", profile: "high422", intra };
	if (pixelFormat === "yuv422p10le")
		return { encoder, surface: "p210le", profile: "high422", intra };
	if (intra) return null;
	switch (pixelFormat) {
		case "yuv420p":
			return { encoder, surface: "nv12", profile: "high", intra };
		case "yuv420p10le":
			// On the pinned NVENC build an explicit high10 can select the
			// multiview path. Require P010, then verify High 10 on the result.
			return { encoder, surface: "p010le", profile: null, intra };
		case "yuv444p":
			return interlaced
				? null
				: { encoder, surface: "yuv444p", profile: "high444p", intra };
		case "yuv444p10le":
			return interlaced
				? null
				: { encoder, surface: "yuv444p10msble", profile: "high444p", intra };
		default:
			return null;
	}
}

export type RemediationAvcOutput = {
	codec: string | null;
	profile: string | null;
	pixelFormat: string | null;
	range: string | null;
	orders: Order[];
};

function expectedProfile({ pixelFormat, intra }: RemediationAvcTarget) {
	switch (pixelFormat) {
		case "yuv422p":
		case "yuv422p10le":
			return intra ? "High 4:2:2 Intra" : "High 4:2:2";
		case "yuv420p":
			return intra ? null : "High";
		case "yuv420p10le":
			return intra ? null : "High 10";
		case "yuv444p":
		case "yuv444p10le":
			return intra ? null : "High 4:4:4 Predictive";
		default:
			return null;
	}
}

export function matchesRemediationAvc(
	target: RemediationAvcTarget,
	output: RemediationAvcOutput,
) {
	return (
		output.codec === "h264" &&
		output.profile !== null &&
		output.profile === expectedProfile(target) &&
		output.pixelFormat === target.pixelFormat &&
		(target.range === null || output.range === target.range) &&
		target.order !== null &&
		output.orders.length > 0 &&
		output.orders.every((order) => order === target.order)
	);
}
