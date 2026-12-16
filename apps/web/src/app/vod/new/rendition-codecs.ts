import {
	INTERNAL_HEVC_V2_BCF_VERSION,
	INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION,
} from "@bitovp/core";
import type {
	WizardAudioCodec,
	WizardState,
	WizardVideoCodec,
} from "./build-plan";

/** Only used on first selection. Version edits must preserve the operator's profile. */
export function initialHevcV2Profile(
	encoderVersion: string,
): NonNullable<WizardState["internal"]> {
	return {
		hevcV2:
			encoderVersion === INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION
				? { useEncoderDefault: true }
				: { bcfVersion: INTERNAL_HEVC_V2_BCF_VERSION },
	};
}

/**
 * The codecs a rendition can be given, in the order a select lists them. The ladder
 * step and the format step of the file-output flow both read these, so neither can
 * come to offer a codec the other does not have.
 *
 * HEVCv2 is not in the list: it is offered beside these, in both steps, only to an
 * account that may use it.
 */
export const VIDEO_CODECS: readonly WizardVideoCodec[] = [
	"H264",
	"H265",
	"VP9",
	"AV1",
];

export const AUDIO_CODECS: readonly WizardAudioCodec[] = [
	"AAC",
	"HE_AAC_V1",
	"HE_AAC_V2",
	"OPUS",
	"DOLBY_ATMOS",
	"DDPLUS",
	"DD",
];
