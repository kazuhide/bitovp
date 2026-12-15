import type { CODEC_ENUM_VALUES, EncodingPlan } from "@bitovp/core";

type ExplicitLayout = Exclude<
	keyof typeof CODEC_ENUM_VALUES.AacChannelLayout,
	"NONE"
>;

// ffprobe names the rear and side variants differently even when counts agree.
const aacLayouts = {
	MONO: [1, "mono"],
	CL_STEREO: [2, "stereo"],
	CL_SURROUND: [3, "3.0"],
	CL_4_0: [4, "4.0"],
	CL_5_0_BACK: [5, "5.0"],
	CL_5_1_BACK: [6, "5.1"],
	CL_7_1: [8, "7.1"],
	CL_7_1_WIDE_BACK: [8, "7.1(wide)"],
} as const satisfies Record<ExplicitLayout, readonly [number, string]>;

export function matchesFileQcAac(
	selected: EncodingPlan["renditions"][number] | undefined,
	measured: Record<string, unknown> | undefined,
) {
	if (
		!selected ||
		(selected.codec !== "AAC" &&
			selected.codec !== "HE_AAC_V1" &&
			selected.codec !== "HE_AAC_V2") ||
		measured?.codec !== "aac" ||
		(selected.rate !== undefined && selected.rate !== measured.sampleRate)
	)
		return false;
	const name = selected.channelLayout;
	if (name === "NONE") return true;
	if (name === undefined)
		return selected.codec === "HE_AAC_V1" || selected.codec === "HE_AAC_V2";
	if (!Object.hasOwn(aacLayouts, name)) return false;
	const [channels, layout] = aacLayouts[name as ExplicitLayout];
	return measured.channels === channels && measured.channelLayout === layout;
}
