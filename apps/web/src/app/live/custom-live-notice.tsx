"use client";

import {
	isAisaManagedLivePlan,
	type LiveChannelPlan,
	type LiveEncodingOptionReasonCode,
	resolveLiveEncodingOption,
} from "@bitovp/core";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";

const REASON_KEYS: Readonly<Record<LiveEncodingOptionReasonCode, MessageKey>> =
	{
		CODEC_UNSUPPORTED: "liveWizard.customCodec",
		INPUT_PROTOCOL: "liveWizard.customInputProtocol",
		OUTPUT_PROTOCOL: "liveWizard.customOutputProtocol",
		INPUT_DEPENDENT: "liveWizard.customInput",
		VIDEO_COUNT: "liveWizard.customVideoCount",
		HD_VIDEO_COUNT: "liveWizard.customHdCount",
		VIDEO_LONG_EDGE: "liveWizard.customLongEdge",
		VIDEO_SHORT_EDGE: "liveWizard.customShortEdge",
		VIDEO_FRAME_RATE: "liveWizard.customFps",
		VIDEO_BITRATE: "liveWizard.customVideoBitrate",
		TOTAL_VIDEO_PIXELS: "liveWizard.customPixels",
		TOTAL_VIDEO_BITRATE: "liveWizard.customTotalBitrate",
		AUDIO_COUNT: "liveWizard.customAudioCount",
		AUDIO_BITRATE: "liveWizard.customAudioBitrate",
		AUDIO_SAMPLE_RATE: "liveWizard.customSampleRate",
		AUDIO_CHANNELS: "liveWizard.customChannels",
		ENCODING_MODE: "liveWizard.customMode",
		PRESET_UNSUPPORTED: "liveWizard.customPreset",
		MANIFEST_COUNT: "liveWizard.customManifests",
	};

const INPUT_KEYS: Readonly<Record<string, MessageKey>> = {
	width: "liveWizard.outputWidth",
	height: "ui.heightP",
	rate: "wizard.sampleRateHz",
	bitrate: "ui.bitrateBps",
	channelLayout: "ui.channelLayout",
	colorConfig: "wizard.colorConfig",
};

/** The normal HD path stays quiet. The same core policy selects the actual endpoint. */
export function CustomLiveNotice({ plan }: { plan: LiveChannelPlan }) {
	const { t, locale } = useT();
	if (isAisaManagedLivePlan(plan)) return null;
	const choice = resolveLiveEncodingOption(plan);
	if (choice.encodingOption === "HD") return null;
	if (choice.encodingOption === "CHANNEL")
		return (
			<div
				role="note"
				aria-label={t("liveWizard.liveChannel")}
				className="space-y-2 rounded-md border border-amber-800 bg-amber-950/20 p-3 text-amber-200 text-xs"
			>
				<p className="font-medium">{t("liveWizard.liveChannel")}</p>
				<p>{t("liveWizard.channelNotice")}</p>
			</div>
		);

	return (
		<div
			role="note"
			aria-label={t("liveWizard.customLiveNotice")}
			className="space-y-2 rounded-md border border-amber-800 bg-amber-950/20 p-3 text-amber-200 text-xs"
		>
			<p className="font-medium">{t("liveWizard.customLiveNotice")}</p>
			<p>{t("liveWizard.customLiveExplanation")}</p>
			<ul className="list-inside list-disc space-y-1">
				{choice.reasons.map((reason, index) => {
					const inputKey =
						reason.code === "INPUT_DEPENDENT" &&
						typeof reason.actual === "string" &&
						Object.hasOwn(INPUT_KEYS, reason.actual)
							? INPUT_KEYS[reason.actual]
							: undefined;
					const missingVideoRate =
						reason.code === "INPUT_DEPENDENT" &&
						reason.actual === "rate" &&
						plan.renditions.some(
							(r) => r.key === reason.renditionKey && r.codec === "H264",
						);
					const actual = inputKey
						? t(inputKey)
						: typeof reason.actual === "number"
							? reason.actual.toLocaleString(locale)
							: (reason.actual ?? "");
					return (
						<li
							key={`${reason.code}:${reason.renditionKey ?? "plan"}:${index}`}
						>
							{reason.renditionKey ? `${reason.renditionKey}: ` : ""}
							{missingVideoRate
								? t("liveWizard.customMissingFps")
								: t(REASON_KEYS[reason.code], {
										actual,
										limit: reason.limit?.toLocaleString(locale) ?? "",
									})}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
