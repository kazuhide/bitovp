"use client";

import { CODEC_OPTIONS, HE_AAC_MAX_BITRATE, isHeAac } from "@bitovp/core";
import { AUDIO_CHANNEL_LAYOUTS } from "@/app/vod/new/audio-channel-layouts";
import {
	audioKeys,
	audioMuxingRelPath,
	videoKeys,
	videoMuxingRelPath,
} from "@/app/vod/new/build-plan";
import { AudioCutoffEditor } from "@/app/vod/new/codec-detail-editor";
import { DolbyDigitalMetadataEditor } from "@/app/vod/new/dolby-digital-metadata-editor";
import {
	audioCodecLabel,
	audioProfileTransition,
	HeAacSignalingField,
	readAudioRate,
} from "@/app/vod/new/he-aac-fields";
import { HlsVideoUriField } from "@/app/vod/new/hls-video-uri-field";
import {
	audioCopyLabel,
	RenditionAddControls,
	videoCopyLabel,
} from "@/app/vod/new/rendition-add-controls";
import { copyRendition } from "@/app/vod/new/rendition-copy";
import {
	H264AdvancedEditor,
	H265AdvancedEditor,
} from "@/app/vod/new/rendition-editors";
import { StreamConditionEditor } from "@/app/vod/new/stream-condition-editor";
import { TrackMetadataFields } from "@/app/vod/new/track-metadata-fields";
import { remapTransportTrackKeys } from "@/app/vod/new/transport-track-keys";
import {
	COMPACT_NUMBER_INPUT_CLASS,
	Collapsible,
} from "@/app/vod/new/wizard-fields";
import { Field, FieldRow, FieldRowAction } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { WizardSectionHeader } from "@/components/wizard-section-header";
import { useT } from "@/lib/i18n/context";
import type {
	LiveAudioRendition,
	LiveVideoRendition,
	LiveWizardState,
} from "./build-live-plan";
import { liveBasePath, liveVideoPreset } from "./build-live-plan";
import { LiveInputFields } from "./live-rendition-fields";

/**
 * Live ladder — the VOD ladder narrowed to the live codec rails
 * (H264/H265 video, AAC/DD/DDPLUS audio; VP9/Atmos/WebVTT are VOD-only)
 * with the shared H264/H265 advanced editors and one Live preset selector.
 * VOD choices retain their warning; other saved values remain visible for validation.
 */

const LIVE_PRESETS = CODEC_OPTIONS.PresetConfiguration.filter((preset) =>
	preset.startsWith("LIVE_"),
);
const VOD_PRESETS = [
	"VOD_HIGH_QUALITY",
	"VOD_QUALITY",
	"VOD_STANDARD",
	"VOD_SPEED",
	"VOD_HIGH_SPEED",
].filter((preset) => CODEC_OPTIONS.PresetConfiguration.includes(preset));
const PRESET_CHOICES = [...LIVE_PRESETS, ...VOD_PRESETS];
const H264_NO_PRESET = "__none__";

/** Retained unknown presets must not collide with the UI-only None value. */
function h264NoPresetOption(video: LiveVideoRendition): string {
	return liveVideoPreset(video) === H264_NO_PRESET
		? `${H264_NO_PRESET}_`
		: H264_NO_PRESET;
}

type LadderSectionProps = {
	state: LiveWizardState;
	onPatch: (partial: Partial<LiveWizardState>) => void;
};

export function LiveLadderSection({ state, onPatch }: LadderSectionProps) {
	const { t } = useT();
	// Freeze all derived keys together before any edit can change the derivation
	// of a sibling. Archive and bundled-audio references keep their identities.
	const vKeys = videoKeys(state.videos);
	const aKeys = audioKeys(state.audios);
	const stableVideos: LiveVideoRendition[] = state.videos.map(
		(video, index) => ({
			...video,
			extras: { ...video.extras, key: vKeys[index] },
		}),
	);
	const stableAudios: LiveAudioRendition[] = state.audios.map(
		(audio, index) => ({
			...audio,
			extras: { key: aKeys[index] },
		}),
	);
	const patchLadder = (partial: Partial<LiveWizardState>) =>
		onPatch({ videos: stableVideos, audios: stableAudios, ...partial });
	const copyLive = <T extends LiveVideoRendition | LiveAudioRendition>(
		row: T,
		key: string,
		uris: Iterable<string | undefined> = [],
	): T => {
		const copy = copyRendition(row, key, uris);
		if (copy.muxing && row.extras?.key !== undefined)
			copy.muxing = remapTransportTrackKeys(
				copy.muxing,
				new Map([[row.extras.key, key]]),
			);
		if (copy.muxing?.path !== undefined) {
			const normalize = (path: string) =>
				path.split("/").filter(Boolean).join("/");
			const base = liveBasePath(state);
			const reserved = new Set(
				[
					...stableVideos.map(
						(video, index) =>
							video.muxing?.path ??
							`${base}/${videoMuxingRelPath({ ...video, extras: undefined }, vKeys[index] ?? "")}`,
					),
					...stableAudios.map(
						(audio, index) =>
							audio.muxing?.path ??
							`${base}/${audioMuxingRelPath({ ...audio, extras: undefined }, aKeys[index] ?? "")}`,
					),
				].map(normalize),
			);
			const prefix = `${copy.muxing.path.replace(/\/+$/, "") || "media"}-${key}`;
			let path = prefix,
				n = 2;
			while (reserved.has(normalize(path))) path = `${prefix}-${n++}`;
			copy.muxing = { ...copy.muxing, path };
		}
		return copy;
	};
	const nextKey = (prefix: "v" | "a") => {
		const reserved = new Set([
			...vKeys,
			...aKeys,
			...state.videos.flatMap((video) => video.muxedAudioKeys ?? []),
			state.archive?.muxing.streamKey,
			...(state.archive?.muxing.additionalStreamKeys ?? []),
		]);
		let n = 1;
		while (reserved.has(`${prefix}${n}`)) n += 1;
		return `${prefix}${n}`;
	};
	const patchVideo = (index: number, partial: Partial<LiveVideoRendition>) => {
		const next = [...stableVideos];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		patchLadder({ videos: next });
	};
	const patchPreset = (index: number, presetConfiguration: string) => {
		const video = stableVideos[index];
		if (!video) return;
		const noPreset =
			video.codec === "H264" &&
			presetConfiguration === h264NoPresetOption(video);
		const h264 = video.h264 ? { ...video.h264 } : undefined;
		const h265 = video.h265 ? { ...video.h265 } : undefined;
		if (h264) delete h264.presetConfiguration;
		if (h265) delete h265.presetConfiguration;
		patchVideo(index, {
			presetConfiguration: noPreset ? undefined : presetConfiguration,
			h264: noPreset ? { ...h264, presetConfiguration: null } : h264,
			h265,
		});
	};

	const patchAudio = (index: number, partial: Partial<LiveAudioRendition>) => {
		const next = [...stableAudios];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		patchLadder({ audios: next });
	};

	return (
		<div className="space-y-6">
			<div>
				<WizardSectionHeader title={t("wizard.videoRenditions")}>
					<RenditionAddControls
						kind="video"
						label={t("wizard.addVideo")}
						choices={state.videos.map((video, index) => ({
							key: vKeys[index] ?? String(index),
							index,
							label: videoCopyLabel(video, index),
						}))}
						onAdd={(index) =>
							patchLadder({
								videos: [
									...stableVideos,
									copyLive<LiveVideoRendition>(
										stableVideos[index ?? -1] ?? {
											codec: "H264",
											width: 1280,
											height: 720,
											bitrate: 1_500_000,
											presetConfiguration: "LIVE_STANDARD",
											h264: { rate: 30 },
										},
										nextKey("v"),
										[
											...stableVideos.map(
												(video) => video.extras?.hlsVariantUri,
											),
											state.manifests.hls.manifestName || "stream.m3u8",
											state.manifests.dash.manifestName,
											...(state.manifests.additionalHls ?? []).map(
												(manifest) => manifest.manifestName,
											),
											...(state.manifests.additionalDash ?? []).map(
												(manifest) => manifest.manifestName,
											),
										],
									),
								],
							})
						}
					/>
				</WizardSectionHeader>
				<div className="mt-2 space-y-3">
					{state.videos.map((video, index) => (
						<div
							key={vKeys[index]}
							className="space-y-3 rounded-md border border-zinc-800 p-3"
						>
							<FieldRow>
								<Field
									label={t("wizard.codec")}
									htmlFor={`lw-v-${index}-codec`}
								>
									<SelectNative
										id={`lw-v-${index}-codec`}
										className="w-24 max-w-full"
										value={video.codec}
										onChange={(e) =>
											patchVideo(index, {
												codec: e.target.value as "H264" | "H265",
											})
										}
									>
										<option value="H264">H264</option>
										<option value="H265">H265</option>
									</SelectNative>
								</Field>

								<div className="w-20 max-w-full">
									<Field
										label={t("liveWizard.outputWidth")}
										htmlFor={`lw-v-${index}-width`}
										tooltip={t("liveWizard.outputWidthHint")}
									>
										<Input
											id={`lw-v-${index}-width`}
											type="number"
											min={1}
											value={video.width ?? ""}
											onChange={(e) =>
												patchVideo(index, {
													width:
														e.target.value === ""
															? undefined
															: Number(e.target.value),
												})
											}
										/>
									</Field>
								</div>

								<div className="w-20 max-w-full">
									<Field
										label={t("wizard.heightP")}
										htmlFor={`lw-v-${index}-height`}
									>
										<Input
											id={`lw-v-${index}-height`}
											type="number"
											value={video.height ?? ""}
											onChange={(e) =>
												patchVideo(index, {
													height:
														e.target.value === ""
															? null
															: Math.max(0, Math.round(Number(e.target.value))),
												})
											}
										/>
									</Field>
								</div>
								<div className="w-32 max-w-full">
									<Field
										label={t("wizard.bitrateBps")}
										htmlFor={`lw-v-${index}-bitrate`}
										tooltip={t("ui.requiredForLiveFixedLaddersOnly")}
									>
										<Input
											id={`lw-v-${index}-bitrate`}
											type="number"
											value={video.bitrate ?? ""}
											onChange={(e) =>
												patchVideo(index, {
													bitrate:
														e.target.value === ""
															? null
															: Math.max(0, Math.round(Number(e.target.value))),
												})
											}
										/>
									</Field>
								</div>
								<div className="min-w-0 max-w-sm flex-[1_1_12rem]">
									<Field
										label={t("wizard.presetConfiguration")}
										htmlFor={`lw-v-${index}-preset`}
										help={
											liveVideoPreset(video) &&
											!PRESET_CHOICES.includes(liveVideoPreset(video) ?? "")
												? t("liveWizard.presetRetained")
												: t("ui.pickALivePresetTheValidatorWarns")
										}
									>
										<SelectNative
											id={`lw-v-${index}-preset`}
											value={
												video.codec === "H264" &&
												liveVideoPreset(video) === null
													? h264NoPresetOption(video)
													: (liveVideoPreset(video) ?? "")
											}
											onChange={(e) => patchPreset(index, e.target.value)}
										>
											<option value="">
												{video.codec === "H264"
													? t("ui.schemaDefaultVodWarns")
													: t("wizard.defaultApi")}
											</option>
											{video.codec === "H264" ? (
												<option value={h264NoPresetOption(video)}>
													{t("wizard.noPreset")}
												</option>
											) : null}
											{liveVideoPreset(video) &&
											!PRESET_CHOICES.includes(liveVideoPreset(video) ?? "") ? (
												<option value={liveVideoPreset(video) ?? ""}>
													{liveVideoPreset(video)}
												</option>
											) : null}
											<optgroup label={t("ui.livePresets")}>
												{LIVE_PRESETS.map((preset) => (
													<option key={preset} value={preset}>
														{preset}
													</option>
												))}
											</optgroup>
											<optgroup label={t("ui.vodPresetsLivePresetVodWarning")}>
												{VOD_PRESETS.map((preset) => (
													<option key={preset} value={preset}>
														{preset}
													</option>
												))}
											</optgroup>
										</SelectNative>
									</Field>
								</div>
								<FieldRowAction>
									<button
										type="button"
										aria-label={t("uiX.removeNamedN", {
											item: t("uiX.videoRendition"),
											n: index + 1,
										})}
										className="h-9 rounded-md border border-zinc-800 px-2 text-xs text-zinc-400 hover:border-red-900 hover:text-red-400"
										onClick={() =>
											patchLadder({
												videos: stableVideos.filter((_, i) => i !== index),
											})
										}
									>
										{t("ui.remove")}
									</button>
								</FieldRowAction>
							</FieldRow>
							<Collapsible
								deferContent
								summary={t(
									video.codec === "H264"
										? "wizard.advancedH264"
										: "wizard.advancedH265",
								)}
							>
								<Field
									htmlFor={`lw-v-${index}-name`}
									label={t("wizard.codecConfigurationName")}
								>
									<Input
										id={`lw-v-${index}-name`}
										value={video.name ?? ""}
										onChange={(e) =>
											patchVideo(index, { name: e.target.value || undefined })
										}
									/>
								</Field>
								{video.codec === "H264" ? (
									<H264AdvancedEditor
										inline
										allowCrf={false}
										showPreset={false}
										livePreset={liveVideoPreset(video)}
										idBase={`lw-v-${index}-h264`}
										value={video.h264}
										onChange={(h264) => patchVideo(index, { h264 })}
									/>
								) : (
									<H265AdvancedEditor
										inline
										allowCrf={false}
										showPreset={false}
										livePreset={liveVideoPreset(video)}
										idBase={`lw-v-${index}-h265`}
										value={video.h265}
										visionMetadataKeys={[]}
										onChange={(h265) => patchVideo(index, { h265 })}
									/>
								)}
								<section className="space-y-3 border-zinc-800 border-t pt-4">
									<h3 className="font-medium text-sm text-zinc-200">
										{t("wizard.sourceStream")}
									</h3>
									<LiveInputFields
										idBase={`lw-v-${index}`}
										state={state}
										input={video.input}
										onInputChange={(input) => patchVideo(index, { input })}
									/>
								</section>
								{video.container === "CMAF" ? (
									<TrackMetadataFields
										id={`lw-v-${index}-identity`}
										value={video.trackMetadata}
										showSwitchingSetId
										onChange={(trackMetadata) =>
											patchVideo(index, { trackMetadata })
										}
									/>
								) : null}
								<StreamConditionEditor
									idBase={`lw-v-${index}-condition`}
									media="video"
									live
									value={video.conditions}
									onChange={(conditions) => patchVideo(index, { conditions })}
								/>
								<div className="max-w-md">
									<HlsVideoUriField
										id={`lw-v-${index}-hls-video-uri`}
										live
										value={video.extras?.hlsVariantUri}
										onChange={(hlsVariantUri) =>
											patchVideo(index, {
												extras: {
													...stableVideos[index]?.extras,
													hlsVariantUri,
												},
											})
										}
									/>
								</div>
								{((state.inputKind === "ZIXI" && video.codec === "H264") ||
									video.dvbBurnInPosition !== undefined) && (
									<Collapsible summary={t("liveDvb.burnIn")}>
										<Field
											label={t("liveDvb.position")}
											htmlFor={`lw-v-${index}-dvb-burn-in`}
											help={t(
												state.inputKind === "ZIXI" && video.codec === "H264"
													? "liveDvb.burnInPositionHint"
													: "liveDvb.burnInEligibility",
											)}
										>
											<Input
												id={`lw-v-${index}-dvb-burn-in`}
												className={COMPACT_NUMBER_INPUT_CLASS}
												type="number"
												min={0}
												max={2147483647}
												step={1}
												value={video.dvbBurnInPosition ?? ""}
												onChange={(e) =>
													patchVideo(index, {
														dvbBurnInPosition:
															e.currentTarget.value === ""
																? undefined
																: Number(e.currentTarget.value),
													})
												}
											/>
										</Field>
									</Collapsible>
								)}
							</Collapsible>
						</div>
					))}
					{state.videos.length === 0 ? (
						<p className="text-xs text-zinc-500">
							{t("ui.noVideoRenditionsAudioOnlyChannelsAre")}
						</p>
					) : null}
				</div>
			</div>

			<div>
				<WizardSectionHeader title={t("wizard.audioRenditions")}>
					<RenditionAddControls
						kind="audio"
						label={t("wizard.addAudio")}
						choices={state.audios.map((audio, index) => ({
							key: aKeys[index] ?? String(index),
							index,
							label: audioCopyLabel(audio, index),
						}))}
						onAdd={(index) =>
							patchLadder({
								audios: [
									...stableAudios,
									copyLive<LiveAudioRendition>(
										stableAudios[index ?? -1] ?? {
											codec: "AAC",
											bitrate: 128_000,
											rate: 48_000,
										},
										nextKey("a"),
									),
								],
							})
						}
					/>
				</WizardSectionHeader>
				<div className="mt-2 space-y-3">
					{state.audios.map((audio, index) => (
						<div
							key={index}
							className="space-y-3 rounded-md border border-zinc-800 p-3"
						>
							<FieldRow>
								<Field
									label={t("wizard.codec")}
									htmlFor={`lw-a-${index}-codec`}
								>
									<SelectNative
										id={`lw-a-${index}-codec`}
										className="w-44 max-w-full"
										value={audio.codec}
										onChange={(e) =>
											patchAudio(index, {
												codec: e.target.value as LiveAudioRendition["codec"],
												...audioProfileTransition(e.target.value, audio),
												...(isHeAac(e.target.value) &&
												audio.container === "CMAF"
													? { container: "FMP4", cmaf: undefined }
													: {}),
												cutoffFrequency: undefined,
												channelLayout: undefined,
											})
										}
									>
										<option value="AAC">AAC</option>
										<option value="HE_AAC_V1">
											{audioCodecLabel("HE_AAC_V1")}
										</option>
										<option value="HE_AAC_V2">
											{audioCodecLabel("HE_AAC_V2")}
										</option>
										<option value="DDPLUS">{t("ui.dolbyDigital")}</option>
										<option value="DD">{t("ui.dolbyDigital2")}</option>
									</SelectNative>
								</Field>
								<div className="w-28 max-w-full">
									<Field
										label={t("wizard.bitrateBps")}
										help={
											isHeAac(audio.codec)
												? t("wizard.heAacBitrateLimit", {
														bps: HE_AAC_MAX_BITRATE[audio.codec],
													})
												: undefined
										}
										htmlFor={`lw-a-${index}-bitrate`}
									>
										<Input
											id={`lw-a-${index}-bitrate`}
											type="number"
											min={1}
											max={
												isHeAac(audio.codec)
													? HE_AAC_MAX_BITRATE[audio.codec]
													: undefined
											}
											value={audio.bitrate}
											onChange={(e) =>
												patchAudio(index, {
													bitrate: Math.max(
														0,
														Math.round(Number(e.target.value)),
													),
												})
											}
										/>
									</Field>
								</div>
								{/* Allow enough label width for the localized sampling-frequency label on one line. Let the outer flex row wrap on narrow screens instead of misaligning this control. */}
								<div className="w-36 max-w-full">
									<Field
										label={t("wizard.sampleRateHz")}
										htmlFor={`lw-a-${index}-rate`}
									>
										<Input
											id={`lw-a-${index}-rate`}
											type="number"
											step={isHeAac(audio.codec) ? "any" : undefined}
											value={audio.rate ?? ""}
											placeholder={
												isHeAac(audio.codec) ? t("wizard.default") : undefined
											}
											onChange={(e) =>
												patchAudio(index, {
													rate: readAudioRate(audio.codec, e.target.value),
												})
											}
										/>
									</Field>
								</div>
								<div className="min-w-0 max-w-xs flex-[1_1_10rem]">
									<Field
										label={t("wizard.channelLayout")}
										htmlFor={`lw-a-${index}-layout`}
										tooltip={
											isHeAac(audio.codec) ? undefined : t("ui.emptyClStereo")
										}
									>
										<SelectNative
											id={`lw-a-${index}-layout`}
											value={audio.channelLayout ?? ""}
											onChange={(e) =>
												patchAudio(index, {
													channelLayout:
														e.target.value === "" ? undefined : e.target.value,
												})
											}
										>
											<option value="">{t("wizard.default")}</option>
											{audio.channelLayout &&
											!AUDIO_CHANNEL_LAYOUTS[audio.codec].includes(
												audio.channelLayout,
											) ? (
												<option value={audio.channelLayout}>
													{audio.channelLayout}
												</option>
											) : null}
											{AUDIO_CHANNEL_LAYOUTS[audio.codec].map((layout) => (
												<option key={layout} value={layout}>
													{layout}
												</option>
											))}
										</SelectNative>
									</Field>
								</div>
								<FieldRowAction>
									<button
										type="button"
										aria-label={t("uiX.removeNamedN", {
											item: t("uiX.audioRendition"),
											n: index + 1,
										})}
										className="h-9 rounded-md border border-zinc-800 px-2 text-xs text-zinc-400 hover:border-red-900 hover:text-red-400"
										onClick={() =>
											patchLadder({
												audios: stableAudios.filter((_, i) => i !== index),
											})
										}
									>
										{t("ui.remove")}
									</button>
								</FieldRowAction>
							</FieldRow>
							<Collapsible summary={t("wizard.advanced")}>
								<div className="flex flex-wrap items-start gap-3">
									{isHeAac(audio.codec) ? (
										<HeAacSignalingField
											id={`lw-a-${index}-signaling`}
											codec={audio.codec}
											value={audio.signaling}
											onChange={(signaling) => patchAudio(index, { signaling })}
										/>
									) : null}
									<Field
										htmlFor={`lw-a-${index}-name`}
										label={t("wizard.codecConfigurationName")}
									>
										<Input
											id={`lw-a-${index}-name`}
											value={audio.name ?? ""}
											placeholder={aKeys[index]}
											onChange={(e) =>
												patchAudio(index, {
													name: e.target.value || undefined,
												})
											}
										/>
									</Field>
									{audio.codec === "AAC" ? (
										<AudioCutoffEditor
											id={`lw-a-${index}-cutoff`}
											value={audio.cutoffFrequency}
											onChange={(cutoffFrequency) =>
												patchAudio(index, { cutoffFrequency })
											}
										/>
									) : null}
								</div>
								<div className="w-full">
									<TrackMetadataFields
										id={`lw-a-${index}-identity`}
										value={audio.trackMetadata}
										showSwitchingSetId={
											audio.container === "CMAF" && audio.ownContainer !== false
										}
										onChange={(trackMetadata) =>
											patchAudio(index, { trackMetadata })
										}
									/>
								</div>
								{audio.codec === "DD" || audio.codec === "DDPLUS" ? (
									<div className="w-full">
										<DolbyDigitalMetadataEditor
											idBase={`lw-a-${index}-dolby`}
											value={audio.dolbyDigitalMetadata}
											channelLayout={audio.channelLayout}
											onChange={(dolbyDigitalMetadata) =>
												patchAudio(index, { dolbyDigitalMetadata })
											}
										/>
									</div>
								) : null}
								<StreamConditionEditor
									idBase={`lw-a-${index}-condition`}
									media="audio"
									live
									value={audio.conditions}
									onChange={(conditions) => patchAudio(index, { conditions })}
								/>
								<section className="space-y-3 border-zinc-800 border-t pt-4">
									<h3 className="font-medium text-sm text-zinc-200">
										{t("wizard.sourceStream")}
									</h3>
									<LiveInputFields
										idBase={`lw-a-${index}`}
										state={state}
										input={audio.input}
										audio
										onInputChange={(input) => patchAudio(index, { input })}
									/>
								</section>
							</Collapsible>
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
