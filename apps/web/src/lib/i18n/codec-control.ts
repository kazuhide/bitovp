import type { Translator } from "./context";
import type { MessageKey } from "./index";

const messages: Record<string, MessageKey> = {
	PLAN_RETIRED_OUTPUT: "wizard.retiredSftp",
	PLAN_RETIRED_AUDIO_CODEC: "wizard.retiredDolby",
	PLAN_NIELSEN_NEEDS_AUDIO: "nielsen.needsAudio",
	PLAN_CODEC_BITRATE_RANGE: "wizard.codecBitrateRange",
	PLAN_CODEC_GOP_RANGE: "wizard.codecGopRange",
	PLAN_CODEC_SAR_PAIR: "wizard.codecSarPair",
	PLAN_CODEC_ASPECT_CONFLICT: "wizard.codecAspectConflict",
	PLAN_CODEC_QP_RANGE: "wizard.codecQpRange",
	PLAN_CODEC_STRICT_CBR_MODE: "wizard.codecStrictCbrMode",
	PLAN_AV1_MAX_LEVEL_DISABLED: "wizard.av1MaxLevelDisabled",
	PLAN_AV1_DETAIL_PRESERVATION_VERSION: "wizard.av1DetailPreservationVersion",
	PLAN_AV1_DETAIL_PRESERVATION_VERSION_UNRESOLVED:
		"wizard.av1DetailPreservationVersionUnresolved",
};

export function codecControlIssueMessage(
	code: string,
	t: Translator,
): string | undefined {
	const message = Object.hasOwn(messages, code) ? messages[code] : undefined;
	return message === undefined ? undefined : t(message);
}
