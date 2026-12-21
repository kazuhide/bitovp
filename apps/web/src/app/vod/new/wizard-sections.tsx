"use client";

import type { CredentialSummaryWire } from "@bitovp/core";
import {
	filterFamily,
	HE_AAC_MAX_BITRATE,
	isHeAac,
	outputKindHasAcl,
	QC_GATE_METRICS,
	qcRuleSeverity,
	supportsDolbyLoudness,
} from "@bitovp/core";
import { ChevronDown, Copy, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { InfrastructureIdPicker } from "@/components/infrastructure-pickers";
import { PrewarmedPoolPicker } from "@/components/prewarmed-pool-picker";
import { RegionSelect } from "@/components/region-select";
import { AddMenu } from "@/components/ui/add-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldRow, FieldRowAction } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { InfoHint } from "@/components/ui/info-hint";
import { Input, SelectNative } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { WizardSectionHeader } from "@/components/wizard-section-header";
import { useQcVmafEnabled } from "@/lib/feature-flags/context";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";
import { AisaScheduleEditor } from "./aisa-schedule";
import { AUDIO_CHANNEL_LAYOUTS } from "./audio-channel-layouts";
import { AudioMixEditor } from "./audio-mix-editor";
import type {
	WizardAudioCodec,
	WizardAudioRendition,
	WizardDashOptions,
	WizardDeinterlaceFilter,
	WizardExtraManifest,
	WizardHlsOptions,
	WizardJitPlacement,
	WizardKantar,
	WizardPerTitleCodec,
	WizardQc,
	WizardRenditionExtras,
	WizardStartOptions,
	WizardState,
	WizardSubtitle,
	WizardVideoCodec,
	WizardVideoRendition,
} from "./build-plan";
import {
	audioKeys,
	buildPlan,
	DEFAULT_WIZARD_QC,
	hevcPerTitleConflict,
	hevcV2StartModeConflict,
	isQcOnly,
	subtitleKeys,
	supportsWizardEncoderPsnr,
	videoKeys,
	WizardCodecError,
	wizardUsesCodecEncodingMode,
} from "./build-plan";
import { AudioCutoffEditor } from "./codec-detail-editor";
import {
	DolbyAtmosDrcEditor,
	DolbyDigitalMetadataEditor,
} from "./dolby-digital-metadata-editor";
import { sequenceLeavesOutAudio } from "./file-output";
import { editFilter } from "./filter-editing";
import {
	audioCodecLabel,
	audioProfileTransition,
	HeAacSignalingField,
	readAudioRate,
} from "./he-aac-fields";
import {
	AdaptationDetailEditor,
	defaultHlsConflicts,
	ManifestAdvancedEditor,
	manifestResources,
} from "./manifest-detail-editor";
import { MediaFilterEditor } from "./media-filter-editor";
import { NielsenWatermarking } from "./nielsen-watermarking";
import { XdcamFrameRateField } from "./packaging-compatibility-fields";
import { PerTitleSimulatorLauncher } from "./per-title-simulator-launcher";
import {
	audioCopyLabel,
	RenditionAddControls,
	videoCopyLabel,
} from "./rendition-add-controls";
import {
	AUDIO_CODECS,
	initialHevcV2Profile,
	VIDEO_CODECS,
} from "./rendition-codecs";
import {
	addVodAudio,
	addVodVideo,
	remapBifRenditions,
	updateVodVideoHeight,
	updateVodVideoModePaths,
} from "./rendition-copy";
import {
	Av1AdvancedEditor,
	ExtrasEditor,
	H264AdvancedEditor,
	H265AdvancedEditor,
	H265V2AdvancedEditor,
	LoudnessEditor,
	manifestPlacement,
	RenditionPlacement,
	Vp9AdvancedEditor,
} from "./rendition-editors";
import { renditionSourceOptions } from "./rendition-sources";
import { StandaloneVodAnalysisOptions } from "./standalone-vod-analysis-options";
import { StreamConditionEditor } from "./stream-condition-editor";
import { inputFileOptions } from "./stream-model";
import { SupplementalOutputs } from "./supplemental-outputs";
import type { TextFilterSourceRate } from "./text-filter-fields";
import { TrackMetadataFields } from "./track-metadata-fields";
import { VmafExecutionSettings } from "./vmaf-execution-settings";
import { WebVttOptions } from "./webvtt-options";
import {
	CodesInput,
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
	ResourceKeyInput,
	RowRemoveButton,
} from "./wizard-fields";

function hasCmafLeg(rendition: WizardVideoRendition | WizardAudioRendition) {
	return (
		rendition.muxing?.kind === "CMAF" ||
		rendition.extraMuxings?.some((muxing) => muxing.kind === "CMAF")
	);
}

type LadderSectionProps = {
	hevcV2Available?: boolean;
	textFilterSourceRate?: TextFilterSourceRate;
	audioGuardControl?: ReactNode;
	state: WizardState;
	otherFlow?: WizardState;
	credentials: CredentialSummaryWire[];
	onPatch: (partial: Partial<WizardState>) => void;
};

/**
 * VMAF models the worker can score with. Two families:
 *  - vmaf_v0.6.1 / neg / 4k: libvmaf built-ins — reachable on any worker.
 *  - "VMAF v1" (vmaf_v1.0.16_*, Netflix vmaf 3.2.0): NOT libvmaf built-ins and
 *    there is no plain `vmaf_v1.0.16` — each carries a viewing-distance suffix
 *    (_3d0h = 3.0 display-heights / standard, _5d0h = farther, _2160 = tuned for
 *    4k displays, _hfr = high frame rate). The Docker worker bundles their JSONs
 *    and the runner loads them by FILE (`model=path=`); they need no libvmaf
 *    upgrade. **`vmaf_v1.0.16_3d0h` is the default** (core's
 *    `DEFAULT_VMAF_MODEL`, owner directive 2026-08-16): v1's standard viewing
 *    condition. The v0.6.1 built-ins stay listed FIRST — they are the fallback
 *    for a worker image without the bundled model files.
 */
/*
 * Exported so `vmaf-models.test.ts` can check every entry against
 * `docker/vmaf-models.sha256`, the repo-side manifest of what the worker image
 * downloads. Nothing connected the two sides before, so a typo here would ship as
 * a live option that fails only after a full encode.
 */
export const VMAF_MODELS = [
	"vmaf_v0.6.1",
	"vmaf_v0.6.1neg",
	"vmaf_4k_v0.6.1",
	// VMAF v1 (bundled model files; Docker worker). All eight are offered because
	// all eight were MEASURED loading and scoring through the product's own command
	// builder on 2026-08-11 (scripts/vmaf-model-matrix.ts) — before that only
	// vmaf_v1.0.16_3d0h had ever produced a score and the other entries here were a
	// promise. Ordered close → far, sdr before hfr, so the list reads as the scale
	// it is.
	"vmaf_v1.0.16_1d5h_2160",
	"vmaf_v1.0.16_3d0h",
	"vmaf_v1.0.16_3d0h_2160",
	"vmaf_v1.0.16_5d0h",
	"vmaf_v1.0.16_hfr_1d5h_2160",
	"vmaf_v1.0.16_hfr_3d0h",
	"vmaf_v1.0.16_hfr_3d0h_2160",
	"vmaf_v1.0.16_hfr_5d0h",
	// Deliberately NOT offered: the float_ variants. Measured at ~4.4x the scoring
	// time (3.1s vs 0.7s on a 120-frame pair) for a ~0.02 score difference, which is
	// not a trade an operator would knowingly make. Still reachable via expert
	// raw-JSON — resolveModelPath finds any bundled <name>.json.
] as const;

const DEINTERLACE_FIELDS: OptionFieldSpec[] = [
	{
		key: "parity",
		labelKey: "wizard.parity",
		control: { options: ["AUTO", "TOP_FIELD_FIRST", "BOTTOM_FIELD_FIRST"] },
	},
	{
		key: "mode",
		labelKey: "wizard.mode",
		control: {
			options: ["FRAME", "FIELD", "FRAME_NOSPATIAL", "FIELD_NOSPATIAL"],
		},
	},
	{
		key: "frameSelectionMode",
		labelKey: "wizard.frameSelection",
		control: { options: ["ALL", "INTERLACED"] },
	},
	{
		key: "autoEnable",
		labelKey: "wizard.autoEnable",
		control: {
			options: ["ALWAYS_ON", "META_DATA_BASED", "META_DATA_AND_CONTENT_BASED"],
		},
	},
];

function isPerTitle(extras: WizardRenditionExtras | undefined): boolean {
	return extras?.mode !== undefined && extras.mode !== "STANDARD";
}

const VIDEO_SETTINGS_LABELS: Record<WizardVideoCodec, MessageKey> = {
	H264: "wizard.advancedH264",
	H265: "wizard.advancedH265",
	H265V2: "hevcV2.advanced",
	VP9: "wizard.advancedVp9",
	AV1: "wizard.advancedAv1",
	H262: "wizard.advanced",
};

const RENDITION_NUMBER_INPUT_CLASS =
	"appearance-none px-2 tabular-nums [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";

/** Ladder editor — full P2 codec families plus per-rendition extras. */
export function LadderSection({
	hevcV2Available = false,
	textFilterSourceRate,
	audioGuardControl,
	state,
	otherFlow,
	credentials,
	onPatch,
}: LadderSectionProps) {
	const { t, locale } = useT();
	const ja = locale === "ja";
	const [openVideo, setOpenVideo] = useState<number>();
	const [openAudio, setOpenAudio] = useState<number>();
	const [simulatorAlert, setSimulatorAlert] = useState<HTMLDivElement | null>(
		null,
	);
	const { videos, audios } = state;
	const perTitleSelected =
		videos.length > 0 && videos.every((video) => isPerTitle(video.extras));
	const vKeys = videoKeys(videos);
	const aKeys = audioKeys(audios);
	const subtitles = state.subtitles ?? [];
	const filters = state.filters ?? [];
	const sources = state.sources ?? {};
	const subtitleSources = (codec: WizardSubtitle["codec"]) => [
		...(sources.fileStreams ?? []).filter(
			(stream) =>
				(stream.fileType ?? "WEBVTT") ===
				(codec === "IMSC" ? "TTML" : "WEBVTT"),
		),
		...(codec === "IMSC" ? [] : (sources.captionStreams ?? [])),
	];
	const encodingKeys = (sources.encodings ?? []).map((e) => e.key);
	const filterKeys = filters.map((f) => f.key);
	let filterNumber = 1;
	while (filterKeys.includes(`deint${filterNumber}`)) filterNumber += 1;
	const visionMetadataKeys = (sources.dolbyStreams ?? [])
		.filter((s) => s.kind === "VISION_METADATA")
		.map((s) => s.key);
	const nexguardCredentials = credentials.filter(
		(c) => c.provider === "NEXGUARD",
	);
	// What the Manifests step declared — drives the conditional placement
	// guidance (HLS audio-group fields, declared DASH adaptation sets with
	// per-manifest context and cross-manifest type-conflict warnings).

	const { video: videoSources, audio: audioSources } = renditionSourceOptions(
		state,
		t,
	);

	const patchVideos = (
		next: WizardVideoRendition[],
		enableDefaults = false,
		activateHevcV2 = false,
		referencePatch: Partial<WizardState> = {},
	) => {
		const perTitle = { ...state.startOptions?.perTitle };
		let enteredPerTitle = false;
		const normalized = next.map((video, index) => {
			if (!isPerTitle(video.extras)) return video;
			const clearHeight =
				video.extras?.mode === "PER_TITLE_TEMPLATE" &&
				next.length === videos.length &&
				videos[index] !== undefined &&
				!isPerTitle(videos[index]?.extras);
			if (
				enableDefaults ||
				!isPerTitle(videos[index]?.extras) ||
				(video.codec === "H265V2" ? "H265" : (video.codec ?? "H264")) !==
					(videos[index]?.codec === "H265V2"
						? "H265"
						: (videos[index]?.codec ?? "H264"))
			) {
				const codec = (
					video.codec === "H265V2" ? "H265" : (video.codec ?? "H264")
				).toLowerCase() as keyof typeof perTitle;
				perTitle[codec] = { ...perTitle[codec], autoRepresentations: true };
				enteredPerTitle = true;
			}
			return {
				...video,
				bitrate: null,
				...(clearHeight ? { height: null } : {}),
			};
		});
		const modePaths = updateVodVideoModePaths(
			{ ...state, ...referencePatch, videos },
			normalized,
		);
		onPatch({
			...referencePatch,
			...modePaths,
			internal: normalized.some((video) => video.codec === "H265V2")
				? (state.internal ??
					(activateHevcV2
						? initialHevcV2Profile(state.encoderVersion)
						: undefined))
				: videos.some((video) => video.codec === "H265V2")
					? undefined
					: state.internal,
			...(enteredPerTitle
				? {
						startOptions: { ...state.startOptions, perTitle },
						timing: "POST_ENCODING" as const,
					}
				: {}),
		});
	};
	const patchVideo = (
		index: number,
		partial: Partial<WizardVideoRendition>,
	) => {
		const current = videos[index];
		if (!current) {
			return;
		}
		const heightPatch =
			partial.height !== undefined && partial.height !== current.height
				? updateVodVideoHeight(state, index, partial.height)
				: {};
		const next = [...(heightPatch.videos ?? videos)];
		const switchingV2 =
			partial.codec !== undefined &&
			partial.codec !== current.codec &&
			(partial.codec === "H265V2" || current.codec === "H265V2");
		next[index] = {
			...(next[index] ?? current),
			...partial,
			...(switchingV2
				? {
						h265: current.h265,
						encodingMode: partial.codec === "H265V2" ? "SMART_PASS" : undefined,
					}
				: {}),
		};
		patchVideos(
			next,
			false,
			partial.codec === "H265V2" && current.codec !== "H265V2",
			heightPatch,
		);
	};
	const patchAudio = (
		index: number,
		partial: Partial<WizardAudioRendition>,
	) => {
		const next = [...audios];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		onPatch({ audios: next });
	};
	const patchSubtitle = (index: number, partial: Partial<WizardSubtitle>) => {
		const next = [...subtitles];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		onPatch({ subtitles: next });
	};

	return (
		<div className="space-y-6">
			<div>
				<WizardSectionHeader
					title={t("wizard.videoRenditions")}
					secondaryAction={
						perTitleSelected ? (
							<PerTitleSimulatorLauncher
								state={state}
								onPatch={onPatch}
								hevcV2Available={hevcV2Available}
								alertContainer={simulatorAlert}
							/>
						) : null
					}
				>
					<RenditionAddControls
						kind="video"
						label={t("wizard.addVideo")}
						choices={videos.flatMap((video, index) =>
							video.codec === "H265V2" && !hevcV2Available
								? []
								: [
										{
											key: vKeys[index] ?? String(index),
											index,
											label: videoCopyLabel(video, index),
										},
									],
						)}
						onAdd={(index) => onPatch(addVodVideo(state, index))}
					/>
				</WizardSectionHeader>
				<fieldset className="mt-2 flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-2">
					<legend className="sr-only">{t("wizard.streamModeAll")}</legend>
					<span className="text-xs text-zinc-500">
						{ja ? "ラダー方式" : "Ladder strategy"}
					</span>
					{(
						[
							["STANDARD", t("wizard.modeStandard")],
							["PER_TITLE_TEMPLATE", t("wizard.modePerTitle")],
						] as const
					).map(([mode, label]) => {
						const modes = videos.map((v) => v.extras?.mode ?? "STANDARD");
						const allThis = modes.every((m) =>
							mode === "STANDARD"
								? m === "STANDARD"
								: m.startsWith("PER_TITLE"),
						);
						return (
							<label
								key={mode}
								className="flex items-center gap-1.5 text-xs text-zinc-300"
							>
								<input
									type="radio"
									name="wz-ladder-mode"
									className="h-3.5 w-3.5 accent-emerald-600"
									checked={videos.length > 0 && allThis}
									onChange={() =>
										patchVideos(
											videos.map((v) => ({
												...v,
												extras: {
													...v.extras,
													// review-255 119-A1: the radio sets the FAMILY — a
													// rendition already Per-Title keeps its more-specific
													// FIXED variant instead of a silent downgrade.
													mode:
														mode === "STANDARD"
															? undefined
															: v.extras?.mode?.startsWith("PER_TITLE")
																? v.extras.mode
																: mode,
												},
											})),
											mode !== "STANDARD",
										)
									}
								/>
								{label}
							</label>
						);
					})}
					{videos.length > 0 &&
					!videos.every((v) => (v.extras?.mode ?? "STANDARD") === "STANDARD") &&
					!videos.every((v) =>
						(v.extras?.mode ?? "STANDARD").startsWith("PER_TITLE"),
					) ? (
						<Badge tone="neutral">{t("wizard.modeMixed")}</Badge>
					) : null}
				</fieldset>
				{perTitleSelected ? <div ref={setSimulatorAlert} /> : null}
				<div className="mt-2 space-y-3">
					{videos.map((video, index) => {
						const codec = video.codec ?? "H264";
						const perTitle = isPerTitle(video.extras);
						const expanded = openVideo === index;
						const detailsId = `wz-v-${index}-details`;
						const duplicateLabel = ja
							? `映像 ${index + 1} を複製`
							: `Duplicate video ${index + 1}`;
						const detailsLabel = ja
							? `映像 ${index + 1} の詳細設定`
							: `Video ${index + 1} settings`;
						const codecSettingsLabel = t(VIDEO_SETTINGS_LABELS[codec]);
						return (
							<fieldset
								key={index}
								aria-label={`${t("uiX.videoRendition")} ${index + 1}`}
								className="@container min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
							>
								<FieldRow>
									<Field
										label={t("wizard.codec")}
										htmlFor={`wz-v-${index}-codec`}
									>
										<SelectNative
											id={`wz-v-${index}-codec`}
											className="w-28"
											value={codec}
											disabled={codec === "H262"}
											onChange={(e) =>
												patchVideo(index, {
													codec: e.target.value as WizardVideoCodec,
												})
											}
										>
											{[
												...VIDEO_CODECS,
												...(codec === "H262" ? ["H262" as const] : []),
												...(hevcV2Available ? ["H265V2" as const] : []),
											].map((c) => (
												<option key={c} value={c}>
													{c === "H265V2" ? "HEVCv2" : c}
												</option>
											))}
										</SelectNative>
									</Field>
									<Field
										label={t("wizard.encodingMode")}
										htmlFor={`wz-v-${index}-encoding-mode`}
									>
										<SelectNative
											id={`wz-v-${index}-encoding-mode`}
											className="max-w-full w-36"
											disabled={codec === "H265V2" || codec === "H262"}
											value={
												codec === "H265V2"
													? "SMART_PASS"
													: codec === "H262"
														? "STANDARD"
														: (video.encodingMode ?? "")
											}
											onChange={(event) =>
												patchVideo(index, {
													encodingMode:
														event.target.value === ""
															? undefined
															: (event.target
																	.value as WizardVideoRendition["encodingMode"]),
												})
											}
										>
											{codec === "H265V2" ? (
												<option value="SMART_PASS">SMART_PASS</option>
											) : (
												<>
													<option value="">{t("wizard.default")}</option>
													{[
														"STANDARD",
														"SINGLE_PASS",
														"TWO_PASS",
														"THREE_PASS",
													].map((mode) => (
														<option key={mode} value={mode}>
															{mode}
														</option>
													))}
												</>
											)}
										</SelectNative>
									</Field>
									<div className="min-w-16 flex-1">
										<Field
											label={t("wizard.heightP")}
											htmlFor={`wz-v-${index}-height`}
										>
											<Input
												id={`wz-v-${index}-height`}
												type="number"
												className={RENDITION_NUMBER_INPUT_CLASS}
												aria-label={t("wizardX.videoNHeight", { n: index + 1 })}
												value={video.height ?? ""}
												disabled={codec === "H262"}
												onChange={(e) =>
													patchVideo(index, {
														height:
															e.target.value === ""
																? null
																: Math.max(
																		0,
																		Math.round(Number(e.target.value)),
																	),
													})
												}
											/>
										</Field>
									</div>
									<div className="min-w-22 flex-1">
										<Field
											label={t("wizard.bitrateBps")}
											help={
												perTitle
													? t("wizard.perTitleLeavesBitrateToTheAlgorithm")
													: undefined
											}
											htmlFor={`wz-v-${index}-bitrate`}
											hint={
												codec === "AV1" && !perTitle && video.bitrate === null
													? t("vodFlow.av1BitrateHint")
													: undefined
											}
										>
											<Input
												id={`wz-v-${index}-bitrate`}
												type="number"
												className={RENDITION_NUMBER_INPUT_CLASS}
												aria-label={t("wizardX.videoNBitrate", {
													n: index + 1,
												})}
												placeholder={
													perTitle ? t("wizard.autoNull") : undefined
												}
												disabled={perTitle || codec === "H262"}
												value={perTitle ? "" : (video.bitrate ?? "")}
												onChange={(e) =>
													patchVideo(index, {
														bitrate:
															e.target.value === ""
																? null
																: Math.max(
																		0,
																		Math.round(Number(e.target.value)),
																	),
													})
												}
											/>
										</Field>
									</div>
									<FieldRowAction>
										<Button
											variant="destructive"
											size="sm"
											className="@max-lg:w-8 @max-lg:px-0"
											aria-label={t("wizardX.removeVideoN", { n: index + 1 })}
											title={t("wizard.remove")}
											onClick={() => {
												const next = videos.filter((_, i) => i !== index);
												setOpenVideo((current) =>
													current === index || current === undefined
														? undefined
														: current > index
															? current - 1
															: current,
												);
												patchVideos(
													next,
													false,
													false,
													remapBifRenditions(
														state,
														vKeys,
														videoKeys(next),
														index,
													),
												);
											}}
										>
											<Trash2 aria-hidden="true" className="@lg:hidden" />
											<span className="hidden @lg:inline">
												{t("wizard.remove")}
											</span>
										</Button>
									</FieldRowAction>
								</FieldRow>
								{codec === "H265V2" &&
									(video.h265?.accessUnitDelimiter !== undefined ||
										video.h265?.bPyramid !== undefined) && (
										<div className="flex flex-wrap items-center gap-2 text-amber-400 text-xs">
											<span role="alert">
												{t("hevcV2.incompatibleHeaders")}
											</span>
											<Button
												type="button"
												size="sm"
												variant="secondary"
												onClick={() => {
													const h265 = { ...video.h265 };
													delete h265.accessUnitDelimiter;
													delete h265.bPyramid;
													patchVideo(index, {
														h265: Object.keys(h265).length ? h265 : undefined,
													});
												}}
											>
												{t("hevcV2.clearHeaders")}
											</Button>
										</div>
									)}

								<div className="rounded-md border border-zinc-800 bg-zinc-900/40">
									<div className="flex items-center gap-1 pr-1">
										<button
											type="button"
											className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-3 py-2 text-left font-medium text-xs text-zinc-300 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-emerald-500"
											aria-label={`${codecSettingsLabel}, ${detailsLabel}`}
											aria-controls={detailsId}
											aria-expanded={expanded}
											onClick={() => setOpenVideo(expanded ? undefined : index)}
										>
											<ChevronDown
												aria-hidden="true"
												className={cn("size-3", !expanded && "-rotate-90")}
											/>
											{codecSettingsLabel}
										</button>
										<Button
											variant="secondary"
											size="icon"
											className="size-7"
											aria-label={duplicateLabel}
											title={duplicateLabel}
											disabled={codec === "H265V2" && !hevcV2Available}
											onClick={() => onPatch(addVodVideo(state, index))}
										>
											<Copy aria-hidden="true" />
										</Button>
									</div>
									<div
										id={detailsId}
										hidden={!expanded}
										className="space-y-3 border-zinc-800 border-t p-3"
									>
										{expanded &&
											(codec === "H262" ? (
												<XdcamFrameRateField
													id={`wz-v-${index}-xdcam-rate`}
													value={video.h262Rate}
													onChange={(h262Rate) =>
														patchVideo(index, { h262Rate })
													}
												/>
											) : codec === "H264" ? (
												<H264AdvancedEditor
													inline
													idBase={`wz-v-${index}-h264`}
													value={video.h264}
													onChange={(h264) => patchVideo(index, { h264 })}
												/>
											) : codec === "H265V2" ? (
												<H265V2AdvancedEditor
													inline
													idBase={`wz-v-${index}-h265v2`}
													qualityControlsAvailable={hevcV2Available}
													value={video.h265}
													onChange={(h265) => patchVideo(index, { h265 })}
												/>
											) : codec === "H265" ? (
												<H265AdvancedEditor
													inline
													idBase={`wz-v-${index}-h265`}
													value={video.h265}
													visionMetadataKeys={visionMetadataKeys}
													onChange={(h265) => patchVideo(index, { h265 })}
												/>
											) : codec === "VP9" ? (
												<Vp9AdvancedEditor
													inline
													idBase={`wz-v-${index}-vp9`}
													value={video.vp9}
													onChange={(vp9) => patchVideo(index, { vp9 })}
												/>
											) : (
												<Av1AdvancedEditor
													inline
													idBase={`wz-v-${index}-av1`}
													value={video.av1}
													onChange={(av1) => patchVideo(index, { av1 })}
												/>
											))}
									</div>
								</div>
								{hasCmafLeg(video) && !isQcOnly(state) ? (
									<TrackMetadataFields
										id={`wz-v-${index}-identity`}
										value={video.trackMetadata}
										showSwitchingSetId
										onChange={(trackMetadata) =>
											patchVideo(index, { trackMetadata })
										}
									/>
								) : null}
								<StreamConditionEditor
									idBase={`wz-v-${index}-condition`}
									media="video"
									showDisclosure
									value={video.conditions}
									onChange={(conditions) => patchVideo(index, { conditions })}
								/>
								<ExtrasEditor
									idBase={`wz-v-${index}-x`}
									family="video"
									videoWidth={video.width ?? undefined}
									onVideoWidthChange={(width) => patchVideo(index, { width })}
									onDefineDeinterlace={() => {
										// (b): one gesture — the plan-level resource is
										// created here (key din-N, first free) and the caller
										// attaches it. The definitions section beside the ladder
										// shows it immediately for parameter edits.
										let n = 1;
										while (filters.some((f) => f.key === `din-${n}`)) {
											n += 1;
										}
										const key = `din-${n}`;
										onPatch({
											filters: [...filters, { key }],
										});
										return key;
									}}
									inputFiles={inputFileOptions(state)}
									extras={video.extras}
									sourceOptions={videoSources}
									encodingKeys={encodingKeys}
									filterKeys={filters
										.filter(
											(f) => filterFamily(f.kind ?? "DEINTERLACE") !== "audio",
										)
										.map((f) => f.key)}
									nexguardCredentials={nexguardCredentials}
									onChange={(extras) =>
										patchVideo(index, {
											extras,
											// Switching into a per-title mode hands bitrate to the
											// algorithm — the plan carries an explicit null.
											...(isPerTitle(extras) && !isPerTitle(video.extras)
												? { bitrate: null }
												: {}),
										})
									}
								/>
							</fieldset>
						);
					})}
					{videos.length === 0 ? (
						<p className="text-xs text-zinc-500">
							{t("wizard.noVideoRenditionsAudioOnlyPlansAre")}
						</p>
					) : null}
				</div>
				<PerTitleConfiguration state={state} onPatch={onPatch} />
			</div>

			<div>
				<WizardSectionHeader title={t("wizard.audioRenditions")}>
					<RenditionAddControls
						kind="audio"
						label={t("wizard.addAudio")}
						choices={audios.map((audio, index) => ({
							key: aKeys[index] ?? String(index),
							index,
							label: audioCopyLabel(audio, index),
						}))}
						onAdd={(index) => onPatch(addVodAudio(state, index))}
					/>
				</WizardSectionHeader>
				{audioGuardControl ? (
					<div className="mt-2">{audioGuardControl}</div>
				) : null}
				<div className="@container mt-3 space-y-1.5">
					{audios.map((audio, index) => {
						const codec = audio.codec ?? "AAC";
						const expanded = openAudio === index;
						const detailsId = `wz-a-${index}-details`;
						const duplicateLabel = ja
							? `音声 ${index + 1} を複製`
							: `Duplicate audio ${index + 1}`;
						const detailsLabel = ja
							? `音声 ${index + 1} の詳細設定`
							: `Audio ${index + 1} settings`;
						return (
							<div
								key={index}
								className="min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
							>
								<div className="grid min-w-0 grid-cols-1 items-end gap-2 @min-[20rem]:grid-cols-2 @min-[29rem]:grid-cols-[9rem_minmax(0,1fr)_minmax(0,1fr)_auto]">
									<Field
										label={t("wizard.codec")}
										htmlFor={`wz-a-${index}-codec`}
										tooltip={
											codec === "OPUS"
												? ja
													? "WebMに出力します。DASHの音声コンテナもWEBMを選択してください。HLSにはAACなどの別トラックを使用してください。"
													: "Use WebM packaging and WEBM as the DASH audio muxing kind. Use a separate AAC or other supported track for HLS."
												: undefined
										}
									>
										<SelectNative
											id={`wz-a-${index}-codec`}
											className="w-full"
											value={codec}
											onChange={(e) =>
												patchAudio(index, {
													codec: e.target.value as WizardAudioCodec,
													...audioProfileTransition(e.target.value, audio),
													channelLayout: undefined,
													cutoffFrequency: undefined,
													...(e.target.value === "OPUS"
														? {
																rate: 48000,
																muxing: { ...audio.muxing, kind: "WEBM" },
															}
														: codec === "OPUS" ||
																(isHeAac(e.target.value) &&
																	audio.muxing?.kind &&
																	audio.muxing.kind !== "FMP4")
															? { muxing: { ...audio.muxing, kind: "FMP4" } }
															: {}),
												})
											}
										>
											{codec === "AC3" || codec === "EAC3" ? (
												<option value={codec} disabled>
													{audioCodecLabel(codec)} (
													{ja ? "提供終了" : "retired"})
												</option>
											) : null}
											{(codec === "PCM" ? ["PCM" as const] : AUDIO_CODECS).map(
												(c) => (
													<option key={c} value={c}>
														{audioCodecLabel(c)}
													</option>
												),
											)}
										</SelectNative>
									</Field>
									<div className="flex-1">
										<Field
											label={t("wizard.bitrateBps")}
											help={
												isHeAac(codec)
													? t("wizard.heAacBitrateLimit", {
															bps: HE_AAC_MAX_BITRATE[codec],
														})
													: undefined
											}
											htmlFor={`wz-a-${index}-bitrate`}
										>
											<Input
												id={`wz-a-${index}-bitrate`}
												type="number"
												min={1}
												max={
													isHeAac(codec) ? HE_AAC_MAX_BITRATE[codec] : undefined
												}
												aria-label={t("wizardX.audioNBitrate", {
													n: index + 1,
												})}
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
									<div className="flex-1">
										<Field
											label={t("wizard.sampleRateHz")}
											htmlFor={`wz-a-${index}-rate`}
										>
											<Input
												id={`wz-a-${index}-rate`}
												type="number"
												step={isHeAac(codec) ? "any" : undefined}
												aria-label={t("wizardX.audioNSampleRate", {
													n: index + 1,
												})}
												value={audio.rate ?? ""}
												placeholder={
													isHeAac(codec) ? t("wizard.default") : undefined
												}
												onChange={(e) =>
													patchAudio(index, {
														rate: readAudioRate(codec, e.target.value),
													})
												}
											/>
										</Field>
									</div>

									<Button
										variant="destructive"
										size="sm"
										className="justify-self-start"
										aria-label={t("wizardX.removeAudioN", { n: index + 1 })}
										title={t("wizard.remove")}
										onClick={() => {
											setOpenAudio((current) =>
												current === index || current === undefined
													? undefined
													: current > index
														? current - 1
														: current,
											);
											onPatch({
												audios: audios.filter((_, i) => i !== index),
											});
										}}
									>
										{t("wizard.remove")}
									</Button>
								</div>
								{codec !== "DOLBY_ATMOS" ? (
									<Field
										label={t("wizard.channelLayout")}
										htmlFor={`wz-a-${index}-cl`}
										help={
											isHeAac(codec)
												? undefined
												: t("wizard.clEnumEmptyClStereo")
										}
									>
										<SelectNative
											id={`wz-a-${index}-cl`}
											value={audio.channelLayout ?? ""}
											onChange={(e) =>
												patchAudio(index, {
													channelLayout: e.target.value || undefined,
												})
											}
										>
											<option value="">{t("wizard.default")}</option>
											{audio.channelLayout &&
											!AUDIO_CHANNEL_LAYOUTS[codec].includes(
												audio.channelLayout,
											) ? (
												<option value={audio.channelLayout}>
													{audio.channelLayout}
												</option>
											) : null}
											{AUDIO_CHANNEL_LAYOUTS[codec].map((layout) => (
												<option key={layout} value={layout}>
													{layout}
												</option>
											))}
										</SelectNative>
									</Field>
								) : null}
								<div className="flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/40 pr-1">
									<button
										type="button"
										className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-3 py-2 text-left font-medium text-xs text-zinc-300 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-emerald-500"
										aria-label={`${t("wizard.advanced")}, ${detailsLabel}`}
										title={detailsLabel}
										aria-controls={detailsId}
										aria-expanded={expanded}
										onClick={() => setOpenAudio(expanded ? undefined : index)}
									>
										<ChevronDown
											aria-hidden="true"
											className={cn("size-3", !expanded && "-rotate-90")}
										/>
										{t("wizard.advanced")}
									</button>
									<Button
										variant="secondary"
										size="icon"
										className="size-7"
										aria-label={duplicateLabel}
										title={duplicateLabel}
										onClick={() => onPatch(addVodAudio(state, index))}
									>
										<Copy aria-hidden="true" />
									</Button>
								</div>
								<div id={detailsId} hidden={!expanded} className="space-y-3">
									<TrackMetadataFields
										id={`wz-a-${index}-identity`}
										value={audio.trackMetadata}
										showSwitchingSetId={
											Boolean(hasCmafLeg(audio)) && !isQcOnly(state)
										}
										onChange={(trackMetadata) =>
											patchAudio(index, { trackMetadata })
										}
									/>
									{codec === "DOLBY_ATMOS" ? (
										<>
											<LoudnessEditor
												idBase={`wz-a-${index}-loud`}
												value={audio.loudness}
												onChange={(loudness) => patchAudio(index, { loudness })}
											/>
											<DolbyAtmosDrcEditor
												idBase={`wz-a-${index}-atmos-drc`}
												value={audio.atmosPreprocessing}
												onChange={(atmosPreprocessing) =>
													patchAudio(index, { atmosPreprocessing })
												}
											/>
										</>
									) : null}
									{codec !== "DOLBY_ATMOS" && (
										<AudioMixEditor
											state={state}
											index={index}
											sourceOptions={audioSources}
											onPatch={onPatch}
										/>
									)}
									{isHeAac(codec) ? (
										<HeAacSignalingField
											id={`wz-a-${index}-signaling`}
											codec={codec}
											value={audio.signaling}
											onChange={(signaling) => patchAudio(index, { signaling })}
										/>
									) : null}
									{codec === "DD" || codec === "DDPLUS" ? (
										<DolbyDigitalMetadataEditor
											idBase={`wz-a-${index}-dolby`}
											value={audio.dolbyDigitalMetadata}
											channelLayout={audio.channelLayout}
											onChange={(dolbyDigitalMetadata) =>
												patchAudio(index, { dolbyDigitalMetadata })
											}
										/>
									) : null}
									{(["AAC", "AC3", "EAC3"] as string[]).includes(codec) ? (
										<AudioCutoffEditor
											id={`wz-a-${index}-cutoff`}
											value={audio.cutoffFrequency}
											onChange={(cutoffFrequency) =>
												patchAudio(index, { cutoffFrequency })
											}
										/>
									) : null}
									<StreamConditionEditor
										idBase={`wz-a-${index}-condition`}
										media="audio"
										value={audio.conditions}
										onChange={(conditions) => patchAudio(index, { conditions })}
									/>
									<ExtrasEditor
										idBase={`wz-a-${index}-x`}
										family="audio"
										extras={audio.extras}
										sourceOptions={
											codec === "DOLBY_ATMOS"
												? audioSources.filter(
														(option) =>
															!sources.audioMixStreams?.some(
																(mix) => mix.key === option.value,
															),
													)
												: audioSources
										}
										encodingKeys={encodingKeys}
										filterKeys={filters
											.filter(
												(f) =>
													filterFamily(f.kind ?? "DEINTERLACE") !== "video" &&
													(f.kind !== "DOLBY_LOUDNESS" ||
														supportsDolbyLoudness(codec)),
											)
											.map((f) => f.key)}
										nexguardCredentials={nexguardCredentials}
										onChange={(extras) => patchAudio(index, { extras })}
									/>
								</div>
							</div>
						);
					})}
					{audios.length === 0 ? (
						<p className="text-xs text-zinc-500">
							{t("wizard.noAudioRenditionsVideoOnlyPlansSkip")}
						</p>
					) : null}
				</div>
			</div>

			<div>
				<WizardSectionHeader title={ja ? "字幕トラック" : "Subtitle tracks"}>
					<Button
						variant="secondary"
						size="sm"
						onClick={() =>
							onPatch({
								subtitles: [
									...subtitles,
									{ source: subtitleSources("WEBVTT")[0]?.key ?? "" },
								],
							})
						}
					>
						{t("wizard.addSubtitle")}
					</Button>
				</WizardSectionHeader>
				{subtitles.length > 0 ? (
					<div className="mt-2 space-y-3">
						{subtitles.map((subtitle, index) => (
							<div
								key={index}
								className="space-y-3 rounded-md border border-zinc-800 p-3"
							>
								<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<Field
										label={t("wizard.codec")}
										htmlFor={`wz-s-${index}-codec`}
										tooltip={
											ja
												? "TTMLファイルからIMSC字幕を生成し、DASHに追加します。"
												: "IMSC uses a TTML file input and is included in DASH."
										}
									>
										<SelectNative
											id={`wz-s-${index}-codec`}
											value={subtitle.codec ?? "WEBVTT"}
											onChange={(e) => {
												const codec = e.target.value as "WEBVTT" | "IMSC";
												patchSubtitle(index, {
													codec,
													source: subtitleSources(codec)[0]?.key ?? "",
													muxing: undefined,
													styling: undefined,
													webVtt: undefined,
												});
											}}
										>
											<option value="WEBVTT">WebVTT</option>
											<option value="IMSC">IMSC</option>
										</SelectNative>
									</Field>
									{subtitle.codec === "IMSC" ? (
										<Field
											label={ja ? "スタイル" : "Styling"}
											htmlFor={`wz-s-${index}-styling`}
										>
											<SelectNative
												id={`wz-s-${index}-styling`}
												value={subtitle.styling?.mode ?? ""}
												onChange={(e) =>
													patchSubtitle(index, {
														styling: e.target.value
															? {
																	mode: e.target.value as
																		| "PASSTHROUGH"
																		| "DROP_STYLING",
																}
															: undefined,
													})
												}
											>
												<option value="">{t("wizard.default")}</option>
												<option value="PASSTHROUGH">PASSTHROUGH</option>
												<option value="DROP_STYLING">DROP_STYLING</option>
											</SelectNative>
										</Field>
									) : null}
									<Field
										label={ja ? "字幕ソース" : "Subtitle source"}
										htmlFor={`wz-s-${index}-src`}
									>
										<SelectNative
											id={`wz-s-${index}-src`}
											value={subtitle.source}
											onChange={(e) =>
												patchSubtitle(index, { source: e.target.value })
											}
										>
											<option value="">
												{ja ? "字幕ソースを選択" : "Select a subtitle source"}
											</option>
											{subtitle.source &&
											!subtitleSources(subtitle.codec).some(
												(stream) => stream.key === subtitle.source,
											) ? (
												<option value={subtitle.source}>
													{subtitle.source} {t("wizardX.missingParen")}
												</option>
											) : null}
											{subtitleSources(subtitle.codec).map((stream) => (
												<option key={stream.key} value={stream.key}>
													{stream.key}
												</option>
											))}
										</SelectNative>
									</Field>
									<Field
										label={t("wizard.label")}
										htmlFor={`wz-s-${index}-label`}
										help={
											subtitle.codec === "IMSC"
												? undefined
												: t("uiX.defaultEnglishSample")
										}
										tooltip={
											subtitle.codec === "IMSC"
												? ja
													? "既定: 英語"
													: "Default: English"
												: undefined
										}
									>
										<Input
											id={`wz-s-${index}-label`}
											value={
												subtitle.trackMetadata?.label ?? subtitle.label ?? ""
											}
											onChange={(e) => {
												const label = e.target.value || undefined;
												const trackMetadata = {
													...subtitle.trackMetadata,
													label,
												};
												patchSubtitle(index, {
													label,
													trackMetadata: Object.values(trackMetadata).some(
														Boolean,
													)
														? trackMetadata
														: undefined,
												});
											}}
										/>
									</Field>
									<Field
										label={t("wizard.language")}
										htmlFor={`wz-s-${index}-lang`}
										help={t("uiX.defaultEn")}
									>
										<Input
											id={`wz-s-${index}-lang`}
											value={
												subtitle.trackMetadata?.language ??
												subtitle.language ??
												""
											}
											onChange={(e) => {
												const language = e.target.value || undefined;
												const trackMetadata = {
													...subtitle.trackMetadata,
													language,
												};
												patchSubtitle(index, {
													language,
													trackMetadata: Object.values(trackMetadata).some(
														Boolean,
													)
														? trackMetadata
														: undefined,
												});
											}}
										/>
									</Field>
									{subtitle.codec !== "IMSC" ? (
										<>
											{" "}
											<Field
												label={t("wizard.groupId")}
												htmlFor={`wz-s-${index}-group`}
												help={t("uiX.defaultSubtitle")}
											>
												<Input
													id={`wz-s-${index}-group`}
													value={subtitle.groupId ?? ""}
													onChange={(e) =>
														patchSubtitle(index, {
															groupId: e.target.value || undefined,
														})
													}
												/>
											</Field>
											<Field
												label={t("wizard.mediaUri")}
												htmlFor={`wz-s-${index}-uri`}
												help={t("uiX.defaultSubtitlesEnM3u8")}
											>
												<Input
													id={`wz-s-${index}-uri`}
													value={subtitle.uri ?? ""}
													onChange={(e) =>
														patchSubtitle(index, {
															uri: e.target.value || undefined,
														})
													}
												/>
											</Field>
										</>
									) : null}
								</div>
								<TrackMetadataFields
									subtitle
									id={`wz-s-${index}-identity`}
									value={subtitle.trackMetadata}
									onChange={(trackMetadata) =>
										patchSubtitle(index, { trackMetadata })
									}
								/>
								{subtitle.codec !== "IMSC" && (
									<WebVttOptions
										id={`wz-s-${index}-webvtt`}
										value={subtitle.webVtt}
										onChange={(webVtt) => patchSubtitle(index, { webVtt })}
									/>
								)}
								<StreamConditionEditor
									idBase={`wz-s-${index}-condition`}
									media="subtitle"
									value={subtitle.conditions}
									onChange={(conditions) =>
										patchSubtitle(index, { conditions })
									}
								/>
								<ExtrasEditor
									idBase={`wz-s-${index}-x`}
									family="subtitle"
									extras={subtitle.extras}
									sourceOptions={[]}
									encodingKeys={encodingKeys}
									filterKeys={[]}
									nexguardCredentials={nexguardCredentials}
									onChange={(extras) => patchSubtitle(index, { extras })}
								/>
								<RowRemoveButton
									label={t("wizardX.removeSubtitleN", { n: index + 1 })}
									onClick={() =>
										onPatch({
											subtitles: subtitles.filter((_, i) => i !== index),
										})
									}
								/>
							</div>
						))}
					</div>
				) : null}
			</div>

			<Collapsible
				summary={t("wizardX.deinterlaceFiltersCount", {
					count: filters.length,
				})}
				help={t("ui.planLevelFilterResourcesAttachThemPer")}
			>
				{filters.map((filter, index) => (
					<div
						key={index}
						className="space-y-3 rounded-md border border-zinc-800 p-3"
					>
						<div className="flex items-start gap-2">
							<div className="flex-1">
								<Field
									label={t("wizard.filterKey")}
									htmlFor={`wz-flt-${index}-key`}
								>
									<ResourceKeyInput
										id={`wz-flt-${index}-key`}
										value={filter.key}
										onCommit={(key) =>
											onPatch(
												editFilter(
													state,
													index,
													{ ...filter, key },
													{ manualKey: true },
												),
											)
										}
									/>
								</Field>
							</div>
							<FieldRowAction>
								<RowRemoveButton
									label={t("wizardX.removeFilterN", { n: index + 1 })}
									onClick={() =>
										onPatch({
											filters: filters.filter((_, i) => i !== index),
											manualFilterKeys: state.manualFilterKeys?.filter(
												(key) => key !== filter.key,
											),
										})
									}
								/>
							</FieldRowAction>
						</div>
						<MediaFilterEditor
							idBase={`wz-flt-${index}`}
							filter={filter}
							inputFiles={state.inputFiles}
							sourceFrameRate={textFilterSourceRate}
							onChange={(next, storageSelected) =>
								onPatch(
									editFilter(state, index, next, {
										storageSelected,
										otherFlow,
									}),
								)
							}
						/>
						{!filter.kind || filter.kind === "DEINTERLACE" ? (
							<OptionsGrid
								idBase={`wz-flt-${index}-deinterlace`}
								value={filter}
								fields={DEINTERLACE_FIELDS}
								onChange={(next: WizardDeinterlaceFilter) => {
									const list = [...filters];
									list[index] = next;
									onPatch({ filters: list });
								}}
							/>
						) : null}
					</div>
				))}
				<Button
					variant="secondary"
					size="sm"
					onClick={() =>
						onPatch({
							filters: [...filters, { key: `deint${filterNumber}` }],
						})
					}
				>
					{t("wizard.addDeinterlaceFilter")}
				</Button>
			</Collapsible>
		</div>
	);
}

const HLS_OPTION_FIELDS: OptionFieldSpec[] = [
	{
		key: "masterVersion",
		labelKey: "wizard.masterVersion",
		control: {
			options: ["HLS_V3", "HLS_V4", "HLS_V5", "HLS_V6", "HLS_V7", "HLS_V8"],
		},
	},
	{
		key: "mediaVersion",
		labelKey: "wizard.mediaVersion",
		control: {
			options: ["HLS_V3", "HLS_V4", "HLS_V5", "HLS_V6", "HLS_V7", "HLS_V8"],
		},
	},
	{ key: "audioGroupId", labelKey: "wizard.audioGroupId", control: "text" },
	{ key: "audioLanguage", labelKey: "wizard.audioLanguage", control: "text" },
	{ key: "closedCaptions", labelKey: "wizard.closedCaptions", control: "text" },
	{
		key: "videoMuxingKind",
		labelKey: "wizard.videoMuxingKind",
		control: { options: ["FMP4", "MP4", "TS"] },
		hintKey: "wizard.multiLegPlansWhichLegThisManifest",
	},
	{
		key: "audioMuxingKind",
		labelKey: "wizard.audioMuxingKind",
		control: { options: ["FMP4", "MP4", "TS", "PACKED_AUDIO"] },
	},
	{ key: "audioMediaUri", labelKey: "wizard.audioMediaUri", control: "text" },
	{
		key: "perTitleVariantUri",
		labelKey: "wizard.perTitleVariantUri",
		control: { options: ["AVG_BITRATE", "CODEC_BITRATE"] },
	},
	{
		key: "drmKind",
		labelKey: "wizard.drmKind",
		control: { options: ["CENC", "FAIRPLAY", "SPEKE", "AES"] },
	},
	{
		key: "variantsPerAudioGroup",
		labelKey: "wizard.variantsPerAudioGroup",
		control: "bool",
	},
	{
		key: "iframePlaylists",
		labelKey: "wizard.iFramePlaylists",
		control: "bool",
	},
	{
		key: "iframeFilename",
		labelKey: "wizard.iFrameFilename",
		control: "text",
	},
	{
		key: "audioVariantStreams",
		labelKey: "wizard.audioVariantStreams",
		control: "bool",
	},
];

function hlsOptionFields(
	options: WizardHlsOptions | undefined,
	iframeHint: string,
) {
	if (options?.generationMode === "DEFAULT")
		return HLS_OPTION_FIELDS.filter(
			(field) => field.key === "masterVersion" || field.key === "mediaVersion",
		);
	return HLS_OPTION_FIELDS.filter(
		(field) =>
			field.key !== "iframeFilename" ||
			(options?.iframePlaylists && options.variantsPerAudioGroup),
	).map((field) =>
		field.key === "iframeFilename" ? { ...field, help: iframeHint } : field,
	);
}

const DASH_OPTION_FIELDS: OptionFieldSpec[] = [
	{ key: "audioLanguage", labelKey: "wizard.audioLanguage", control: "text" },
	{
		key: "representationType",
		labelKey: "wizard.representationType",
		control: { options: ["TEMPLATE", "TIMELINE"] },
	},
	{
		key: "onDemand",
		labelKey: "wizard.onDemandProfile",
		control: "bool",
		hintKey: "wizard.singleMp4SegmentbaseRepresentationsDashOnDem",
	},
	{
		key: "videoMuxingKind",
		labelKey: "wizard.videoMuxingKind",
		control: { options: ["FMP4", "CMAF", "WEBM"] },
	},
	{
		key: "audioMuxingKind",
		labelKey: "wizard.audioMuxingKind",
		control: { options: ["FMP4", "CMAF", "WEBM"] },
	},
	{
		key: "drmKind",
		labelKey: "wizard.drmKind",
		control: { options: ["CENC", "SPEKE", "WIDEVINE", "PLAYREADY"] },
	},
];

export function DashAdaptationSetsEditor({
	idBase,
	value,
	onChange,
}: {
	idBase: string;
	value: WizardDashOptions;
	onChange: (next: WizardDashOptions) => void;
}) {
	const { t } = useT();
	const sets = value.adaptationSets ?? [];
	return (
		<Collapsible
			summary={t("wizardX.adaptationSetsCount", { count: sets.length })}
			help={t("wizard.renditionsJoinASetViaTheirDash")}
		>
			{sets.map((set, index) => (
				<div key={index} className="flex flex-wrap items-start gap-2">
					<Field label={t("wizard.key")} htmlFor={`${idBase}-as-${index}-key`}>
						<Input
							id={`${idBase}-as-${index}-key`}
							value={set.key}
							onChange={(e) => {
								const next = [...sets];
								next[index] = { ...set, key: e.target.value };
								onChange({ ...value, adaptationSets: next });
							}}
						/>
					</Field>
					<Field
						label={t("wizard.type")}
						htmlFor={`${idBase}-as-${index}-type`}
					>
						<SelectNative
							id={`${idBase}-as-${index}-type`}
							value={set.type}
							onChange={(e) => {
								const next = [...sets];
								next[index] = {
									...set,
									type: e.target.value as "VIDEO" | "AUDIO",
								};
								onChange({ ...value, adaptationSets: next });
							}}
						>
							<option value="VIDEO">VIDEO</option>
							<option value="AUDIO">AUDIO</option>
						</SelectNative>
					</Field>
					<Field
						label={t("wizard.lang")}
						htmlFor={`${idBase}-as-${index}-lang`}
					>
						<Input
							id={`${idBase}-as-${index}-lang`}
							className="w-20"
							value={set.lang ?? ""}
							onChange={(e) => {
								const next = [...sets];
								next[index] = { ...set, lang: e.target.value || undefined };
								onChange({ ...value, adaptationSets: next });
							}}
						/>
					</Field>
					<Field
						label={t("wizard.label")}
						htmlFor={`${idBase}-as-${index}-label`}
					>
						<Input
							id={`${idBase}-as-${index}-label`}
							value={set.label ?? ""}
							onChange={(e) => {
								const next = [...sets];
								next[index] = { ...set, label: e.target.value || undefined };
								onChange({ ...value, adaptationSets: next });
							}}
						/>
					</Field>
					<Collapsible summary={t("manifestDetail.title")}>
						<AdaptationDetailEditor
							idBase={`${idBase}-as-${index}-detail`}
							value={set}
							onChange={(attrs) =>
								onChange({
									...value,
									adaptationSets: sets.map((item, i) =>
										i === index
											? { key: set.key, type: set.type, ...attrs }
											: item,
									),
								})
							}
							resources={{
								muxings: [],
								keyframes: [],
								encodings: [],
								drm: [],
								sprites: [],
							}}
						/>
					</Collapsible>
					<FieldRowAction>
						<RowRemoveButton
							label={t("wizardX.removeAdaptationSetN", { n: index + 1 })}
							onClick={() =>
								onChange({
									...value,
									adaptationSets: sets.filter((_, i) => i !== index),
								})
							}
						/>
					</FieldRowAction>
				</div>
			))}
			<Button
				variant="secondary"
				size="sm"
				onClick={() =>
					onChange({
						...value,
						adaptationSets: [...sets, { key: "", type: "VIDEO" }],
					})
				}
			>
				{t("wizard.addAdaptationSet")}
			</Button>
		</Collapsible>
	);
}

const PER_TITLE_FIELDS: OptionFieldSpec[] = [
	{ key: "minBitrate", labelKey: "wizard.minBitrateBps", control: "num" },
	{ key: "maxBitrate", labelKey: "wizard.maxBitrateBps", control: "num" },
	{
		key: "targetQualityCrf",
		labelKey: "wizard.targetQualityCrf",
		control: "num",
	},
	{
		key: "complexityFactor",
		labelKey: "wizard.complexityFactor",
		control: "num",
	},
	{
		key: "minBitrateStepSize",
		labelKey: "wizard.minBitrateStepSize",
		control: "num",
	},
	{
		key: "maxBitrateStepSize",
		labelKey: "wizard.maxBitrateStepSize",
		control: "num",
	},
];

const PER_TITLE_FIXED_FIELDS: OptionFieldSpec[] = [
	{
		key: "forcedRenditionAboveHighestFixedRepresentation",
		labelKey: "wizard.forcedRenditionAboveHighest",
		control: "num",
	},
	{
		key: "forcedRenditionAboveHighestFixedRepresentationFactor",
		labelKey: "wizard.forcedRenditionFactor",
		control: "num",
	},
	{
		key: "forcedRenditionAboveHighestFixedRepresentationCalculationMode",
		labelKey: "wizard.forcedRenditionMode",
		control: {
			options: ["LAST_CALCULATED_BITRATE", "MINIMUM", "MAXIMUM", "AVERAGE"],
		},
	},
];

const PER_TITLE_CODEC_FACTOR_FIELDS: OptionFieldSpec[] = [
	{
		key: "codecMinBitrateFactor",
		labelKey: "wizard.codecMinBitrateFactor",
		control: "num",
	},
	{
		key: "codecMaxBitrateFactor",
		labelKey: "wizard.codecMaxBitrateFactor",
		control: "num",
	},
	{
		key: "codecBufsizeFactor",
		labelKey: "wizard.codecBufsizeFactor",
		control: "num",
	},
];

const PER_TITLE_CODEC_NAMES = {
	h264: "H.264",
	h265: "H.265",
	vp9: "VP9",
	av1: "AV1",
} as const;

type PerTitleCodec = keyof typeof PER_TITLE_CODEC_NAMES;

function PerTitleConfiguration({
	state,
	onPatch,
	savedOnly = false,
}: {
	state: WizardState;
	onPatch: (partial: Partial<WizardState>) => void;
	savedOnly?: boolean;
}) {
	const { t } = useT();
	const saved = state.startOptions?.perTitle;
	const active = new Set(
		state.videos
			.filter((video) => isPerTitle(video.extras))
			.map((video) =>
				video.codec === "H265V2"
					? "h265"
					: (video.codec ?? "H264").toLowerCase(),
			),
	);
	const visible = (
		Object.keys(PER_TITLE_CODEC_NAMES) as PerTitleCodec[]
	).filter((codec) =>
		savedOnly
			? saved?.[codec] !== undefined && !active.has(codec)
			: active.has(codec),
	);
	if (visible.length === 0) return null;

	return (
		<div className="mt-3">
			<Collapsible
				summary={t(
					savedOnly
						? "wizard.perTitleSavedConfiguration"
						: "wizard.perTitleConfiguration",
				)}
				help={t("wizard.startRequestPertitleBlocksPairThemWith")}
			>
				{visible.map((codec) => (
					<PerTitleCodecEditor
						key={codec}
						codec={codec}
						hevcV2={
							codec === "h265" &&
							state.videos.some((video) => video.codec === "H265V2")
						}
						value={saved?.[codec]}
						onChange={(next) =>
							onPatch({
								startOptions: {
									...state.startOptions,
									perTitle: { ...saved, [codec]: next },
								},
							})
						}
					/>
				))}
			</Collapsible>
		</div>
	);
}

function PerTitleCodecEditor({
	codec,
	hevcV2 = false,
	value,
	onChange,
}: {
	codec: PerTitleCodec;
	hevcV2?: boolean;
	value: WizardPerTitleCodec | undefined;
	onChange: (next: WizardPerTitleCodec | undefined) => void;
}) {
	const { t } = useT();
	const idBase = `wz-pt-${codec}`;
	const name = hevcV2 ? "HEVCv2" : PER_TITLE_CODEC_NAMES[codec];
	const automatic = t("wizard.perTitleAutoRepresentations");
	const conflict =
		codec === "h265" ? hevcPerTitleConflict(hevcV2, value) : undefined;
	const qp: OptionFieldSpec = {
		key: "targetQualityQp",
		labelKey: "wizard.targetQualityQp",
		control: "num",
	};
	return (
		<Collapsible summary={`${name}${value ? t("wizardX.onSuffix") : ""}`}>
			<label
				htmlFor={`${idBase}-enable`}
				className="flex items-center gap-2 text-xs text-zinc-300"
			>
				<input
					id={`${idBase}-enable`}
					type="checkbox"
					className="h-3.5 w-3.5 accent-emerald-600"
					checked={value !== undefined}
					onChange={(e) => onChange(e.target.checked ? {} : undefined)}
				/>
				{t("wizardX.enableCodecPerTitle", { codec: name })}
			</label>
			{value ? (
				<>
					<div className="flex items-center gap-2 text-xs text-zinc-300">
						<label
							htmlFor={`${idBase}-auto`}
							className="flex items-center gap-2"
						>
							<input
								id={`${idBase}-auto`}
								type="checkbox"
								className="h-3.5 w-3.5 accent-emerald-600"
								checked={value.autoRepresentations === true}
								onChange={(e) =>
									onChange({
										...value,
										autoRepresentations: e.target.checked ? true : undefined,
										adoptConfigurationThreshold: e.target.checked
											? value.adoptConfigurationThreshold
											: undefined,
									})
								}
							/>
							{automatic}
						</label>
						<HelpOverlay labelFor={automatic}>
							{t("wizard.perTitleAutoRepresentationsHelp")}
						</HelpOverlay>
					</div>
					{value.autoRepresentations ? (
						<Field
							label={t("wizard.adoptConfigurationThreshold")}
							htmlFor={`${idBase}-adopt`}
						>
							<Input
								id={`${idBase}-adopt`}
								type="number"
								step="any"
								value={value.adoptConfigurationThreshold ?? ""}
								onChange={(e) =>
									onChange({
										...value,
										adoptConfigurationThreshold:
											e.target.value === ""
												? undefined
												: Number(e.target.value),
									})
								}
							/>
						</Field>
					) : null}
					{conflict ? (
						<div className="flex flex-wrap items-center gap-2 text-amber-400 text-xs">
							<span role="alert">{t(`hevcV2.${conflict}`)}</span>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => {
									const next = { ...value };
									if (hevcV2) {
										delete next.targetQualityCrf;
										delete next.codecBufsizeFactor;
									} else delete next.targetQualityQp;
									onChange(next);
								}}
							>
								{t("hevcV2.clearPerTitle")}
							</Button>
						</div>
					) : null}
					<OptionsGrid
						idBase={idBase}
						value={value}
						fields={[
							...PER_TITLE_FIELDS.filter(
								(field) =>
									!hevcV2 ||
									field.key !== "targetQualityCrf" ||
									value.targetQualityCrf !== undefined,
							),
							...(hevcV2 || conflict === "incompatibleQp" ? [qp] : []),
							...(codec === "vp9" || codec === "av1"
								? []
								: PER_TITLE_CODEC_FACTOR_FIELDS.filter(
										(field) =>
											!hevcV2 ||
											field.key !== "codecBufsizeFactor" ||
											value.codecBufsizeFactor !== undefined,
									)),
						]}
						onChange={onChange}
						twoColumns
					/>
					<section className="space-y-2 border-zinc-800 border-t pt-3">
						<h4 className="font-medium text-sm">
							{t("wizard.perTitleFixedRules")}
						</h4>
						<OptionsGrid
							idBase={idBase}
							value={value}
							fields={PER_TITLE_FIXED_FIELDS}
							onChange={onChange}
							twoColumns
						/>
					</section>
				</>
			) : null}
		</Collapsible>
	);
}

type ManifestSectionProps = {
	state: WizardState;
	onPatch: (partial: Partial<WizardState>) => void;
};

/**
 * JIT-only start-request placement select for an HLS/DASH manifest row.
 * Shown for JUST_IN_TIME and for repairing saved placements, never for
 * SMOOTH (the API has no smooth preview list). Unset = today's behavior
 * (the manifest rides the vod* list); explicit "VOD" is kept distinct so
 * a plan carrying it round-trips verbatim.
 */
function JitPlacementField({
	id,
	value,
	onChange,
}: {
	id: string;
	value: WizardJitPlacement | undefined;
	onChange: (next: WizardJitPlacement | undefined) => void;
}) {
	const { t } = useT();
	return (
		<Field
			label={t("wizard.startPlacement")}
			htmlFor={id}
			help={t("wizard.previewWatchWhileEncodingManifestListsOn")}
		>
			<SelectNative
				id={id}
				value={value ?? ""}
				onChange={(e) =>
					onChange(
						e.target.value === ""
							? undefined
							: (e.target.value as WizardJitPlacement),
					)
				}
			>
				{/* Default and explicit VOD options compile identically. Show one choice while preserving explicit VOD values on import and normalizing them in plan-to-wizard. */}
				<option value="">{t("wizard.vodDefault")}</option>
				<option value="PREVIEW">{t("wizard.preview")}</option>
				<option value="VOD_AND_PREVIEW">{t("wizard.vodPreview")}</option>
			</SelectNative>
		</Field>
	);
}

export function ManifestSection({ state, onPatch }: ManifestSectionProps) {
	const { t } = useT();
	const manifests = state.manifests;
	// Share one validated plan across primary and extra manifests. Codec
	// changes can leave incompatible Per-Title values until explicitly cleared.
	let plan: ReturnType<typeof buildPlan>;
	try {
		plan = buildPlan(state);
	} catch (error) {
		if (!(error instanceof WizardCodecError)) throw error;
		return (
			<p role="alert" className="text-amber-400 text-xs">
				{t(`hevcV2.${error.reason}`)}
			</p>
		);
	}
	const detailResources = manifestResources(plan);
	const extra = manifests.extra ?? [];
	const hasManifests = manifests.hls || manifests.dash || extra.length > 0;
	const patchManifests = (partial: Partial<WizardState["manifests"]>) =>
		onPatch({
			manifests: { ...manifests, ...partial },
			...(partial.hlsOptions?.generationMode === "DEFAULT" ||
			partial.dashOptions?.generationMode === "DEFAULT" ||
			partial.extra?.some((m) =>
				m.kind === "HLS"
					? m.hls?.generationMode === "DEFAULT"
					: m.kind === "DASH"
						? m.dash?.generationMode === "DEFAULT"
						: m.generationMode === "DEFAULT",
			)
				? { timing: "POST_ENCODING" as const }
				: {}),
		});
	const patchExtra = (index: number, next: WizardExtraManifest) => {
		const list = [...extra];
		list[index] = next;
		patchManifests({ extra: list });
	};
	const addExtra = (kind: WizardExtraManifest["kind"]) => {
		const used = new Set(["hls", "dash", ...extra.map((m) => m.key)]);
		let count = extra.filter((m) => m.kind === kind).length + 1;
		while (used.has(`${kind.toLowerCase()}${count}`)) count += 1;
		const key = `${kind.toLowerCase()}${count}`;
		patchManifests({ extra: [...extra, { kind, key }] });
	};

	// Per-rendition manifest placement (relocated from the Ladder): renditions
	// route into the DASH adaptation sets / HLS variant groups declared here.
	const placement = manifestPlacement(manifests);
	const { videos, audios } = state;
	const subtitles = state.subtitles ?? [];
	const vKeys = videoKeys(videos);
	const aKeys = audioKeys(audios);
	const sKeys = subtitleKeys(subtitles);
	const patchVideoExtras = (i: number, extras: WizardRenditionExtras) => {
		const next = [...videos];
		const cur = next[i];
		if (cur) next[i] = { ...cur, extras };
		onPatch({ videos: next });
	};
	const patchAudioExtras = (i: number, extras: WizardRenditionExtras) => {
		const next = [...audios];
		const cur = next[i];
		if (cur) next[i] = { ...cur, extras };
		onPatch({ audios: next });
	};
	const patchSubtitleExtras = (i: number, extras: WizardRenditionExtras) => {
		const next = [...subtitles];
		const cur = next[i];
		if (cur) next[i] = { ...cur, extras };
		onPatch({ subtitles: next });
	};

	// VMAF-only encode (qc.only) produces no manifests — disable the whole step
	// (a native <fieldset disabled> greys out + blocks every control inside,
	// including the HLS/DASH toggles, the muxing-kind selects and the Add
	// buttons) and explain why. The toggle itself lives in the Encoding-options
	// step's Quality control section.
	const qcOnly = Boolean(
		state.qc?.only && (state.qc.vmaf || state.qc.psnr || state.qc.banding),
	);

	// Start-placement (preview manifests) only exists on the START request —
	// POST_ENCODING plans have no start-time manifest lists. Keep a carried
	// placement editable so a timing change never hides its validation remedy.
	const jit = state.timing === "JUST_IN_TIME";
	const hasPreviewPlacement = [
		manifests.hls ? manifests.hlsOptions?.jitPlacement : undefined,
		manifests.dash ? manifests.dashOptions?.jitPlacement : undefined,
		...extra.map((m) =>
			m.kind === "HLS"
				? m.hls?.jitPlacement
				: m.kind === "DASH"
					? m.dash?.jitPlacement
					: undefined,
		),
	].some((p) => p === "PREVIEW" || p === "VOD_AND_PREVIEW");

	return (
		<fieldset
			disabled={qcOnly}
			className={`min-w-0 space-y-4 ${qcOnly ? "opacity-50" : ""}`}
		>
			{qcOnly ? (
				<p className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-amber-200/90 text-xs">
					{t("uiX.vmafOnlyManifestsNote")}
				</p>
			) : null}
			{hasManifests && !qcOnly ? (
				<Collapsible
					id="wz-timing"
					summary={t("wizardVod.setting", {
						title: t("wizardVod.optional", {
							title: t("wizard.generationTiming"),
						}),
						value: t(
							jit
								? "wizard.justInTimeWithTheEncodingStart"
								: "wizard.postEncodingAfterFinished",
						),
					})}
					help={t("wizard.perTitleAndMultiEncodingPlansMust")}
					expandOnError={
						!jit
							? hasPreviewPlacement
							: Boolean(
									state.startOptions?.perTitle ||
										state.sources?.encodings?.length,
								)
					}
				>
					<fieldset className="min-w-0">
						<legend className="sr-only">{t("wizard.generationTiming")}</legend>
						<div className="flex flex-wrap gap-x-6 gap-y-2">
							{(
								[
									["JUST_IN_TIME", t("wizard.justInTimeWithTheEncodingStart")],
									["POST_ENCODING", t("wizard.postEncodingAfterFinished")],
								] as const
							).map(([value, label]) => (
								<label
									key={value}
									className="flex items-center gap-2 text-sm text-zinc-300"
								>
									<input
										type="radio"
										name="wz-timing"
										className="h-4 w-4 shrink-0 accent-emerald-600"
										checked={state.timing === value}
										onChange={() => onPatch({ timing: value })}
									/>
									{label}
								</label>
							))}
						</div>
					</fieldset>
				</Collapsible>
			) : null}
			{!jit && !qcOnly && hasPreviewPlacement ? (
				<p role="alert" className="text-amber-400 text-xs">
					{t("wizard.previewPlacementNeedsJit")}
				</p>
			) : null}
			<div className="space-y-3">
				<section aria-labelledby="wz-hls-heading" className="min-w-0 space-y-3">
					<h2 id="wz-hls-heading" className="font-medium">
						<label
							htmlFor="wz-hls"
							className="flex items-center gap-2 text-sm text-zinc-300"
						>
							<input
								id="wz-hls"
								type="checkbox"
								className="h-4 w-4 accent-emerald-600"
								checked={manifests.hls}
								onChange={(e) => patchManifests({ hls: e.target.checked })}
							/>
							{t("wizard.hlsStreamM3u8")}
						</label>
					</h2>
					{manifests.hls ? (
						<div className="min-w-0 space-y-3">
							{jit || manifests.hlsOptions?.jitPlacement ? (
								<JitPlacementField
									id="wz-hls-jit"
									value={manifests.hlsOptions?.jitPlacement}
									onChange={(jitPlacement) =>
										patchManifests({
											hlsOptions: {
												...(manifests.hlsOptions ?? {}),
												jitPlacement,
											},
										})
									}
								/>
							) : null}
							<Collapsible summary={t("wizard.hlsOptions")}>
								<OptionsGrid
									idBase="wz-hlsopt"
									value={manifests.hlsOptions ?? {}}
									fields={hlsOptionFields(
										manifests.hlsOptions,
										t("wizard.iFrameFilenameHint", { token: "{rendition}" }),
									)}
									onChange={(hlsOptions: WizardHlsOptions) =>
										patchManifests({ hlsOptions })
									}
									twoColumns
								/>
							</Collapsible>
							<ManifestAdvancedEditor
								kind="HLS"
								defaultHlsConflicts={defaultHlsConflicts(plan, "hls")}
								idBase="wz-hls-detail"
								value={manifests.hlsOptions ?? {}}
								onChange={(hlsOptions) => patchManifests({ hlsOptions })}
								resources={detailResources}
							/>
						</div>
					) : null}
				</section>
				<section
					aria-labelledby="wz-dash-heading"
					className="min-w-0 space-y-3"
				>
					<h2 id="wz-dash-heading" className="font-medium">
						<label
							htmlFor="wz-dash"
							className="flex items-center gap-2 text-sm text-zinc-300"
						>
							<input
								id="wz-dash"
								type="checkbox"
								className="h-4 w-4 accent-emerald-600"
								checked={manifests.dash}
								onChange={(e) => patchManifests({ dash: e.target.checked })}
							/>
							{t("wizard.dashStreamMpd")}
						</label>
					</h2>
					{manifests.dash ? (
						<div className="min-w-0 space-y-3">
							{jit || manifests.dashOptions?.jitPlacement ? (
								<JitPlacementField
									id="wz-dash-jit"
									value={manifests.dashOptions?.jitPlacement}
									onChange={(jitPlacement) =>
										patchManifests({
											dashOptions: {
												...(manifests.dashOptions ?? {}),
												jitPlacement,
											},
										})
									}
								/>
							) : null}
							<Collapsible summary={t("wizard.dashOptions")}>
								<OptionsGrid
									idBase="wz-dashopt"
									value={manifests.dashOptions ?? {}}
									fields={
										manifests.dashOptions?.generationMode === "DEFAULT"
											? DASH_OPTION_FIELDS.filter(
													(field) => field.key === "onDemand",
												)
											: DASH_OPTION_FIELDS
									}
									onChange={(dashOptions: WizardDashOptions) =>
										patchManifests({ dashOptions })
									}
									twoColumns
								/>
								{manifests.dashOptions?.generationMode === "DEFAULT" ? null : (
									<DashAdaptationSetsEditor
										idBase="wz-dashopt"
										value={manifests.dashOptions ?? {}}
										onChange={(dashOptions) => patchManifests({ dashOptions })}
									/>
								)}
							</Collapsible>
							<ManifestAdvancedEditor
								kind="DASH"
								idBase="wz-dash-detail"
								value={manifests.dashOptions ?? {}}
								onChange={(dashOptions) => patchManifests({ dashOptions })}
								resources={detailResources}
							/>
						</div>
					) : null}
				</section>
			</div>

			<div>
				<WizardSectionHeader
					title={t("wizard.additionalManifests")}
					titleAccessory={
						<HelpOverlay
							label={t("uiX.moreInformationFor", {
								label: t("wizard.additionalManifests"),
							})}
						>
							{t("wizard.severalManifestsOfOneKindAreValid")}
						</HelpOverlay>
					}
				>
					<AddMenu
						label={t("wizardX.addManifest")}
						disabled={qcOnly}
						actions={(["HLS", "DASH", "SMOOTH"] as const).map((kind) => ({
							key: kind,
							label: kind === "SMOOTH" ? "Smooth Streaming" : kind,
							onSelect: () => addExtra(kind),
						}))}
					/>
				</WizardSectionHeader>
				<div className="mt-2 space-y-3">
					{extra.map((manifest, index) => (
						<div
							key={index}
							className="space-y-3 rounded-md border border-zinc-800 p-3"
						>
							<div className="flex items-start justify-between gap-2">
								<span className="rounded bg-zinc-800 px-2 py-1 font-mono text-xs text-zinc-300">
									{manifest.kind}
								</span>
								<RowRemoveButton
									label={t("wizardX.removeManifestN", { n: index + 1 })}
									onClick={() =>
										patchManifests({
											extra: extra.filter((_, i) => i !== index),
										})
									}
								/>
							</div>
							{manifest.kind === "SMOOTH" ? (
								<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<Field
										label={t("manifestDetail.generation")}
										htmlFor={`wz-xm-${index}-generation`}
									>
										<SelectNative
											id={`wz-xm-${index}-generation`}
											value={manifest.generationMode ?? "MANUAL"}
											onChange={(event) =>
												patchExtra(index, {
													...manifest,
													generationMode:
														event.currentTarget.value === "DEFAULT"
															? "DEFAULT"
															: undefined,
												})
											}
										>
											<option value="MANUAL">
												{t("manifestDetail.manual")}
											</option>
											<option
												value="DEFAULT"
												disabled={
													!!manifest.drmKind ||
													(!!manifest.language && manifest.language !== "en")
												}
											>
												{t("manifestDetail.default")}
											</option>
										</SelectNative>
									</Field>
									<Field
										label={t("wizard.serverManifest")}
										htmlFor={`wz-xm-${index}-server`}
										help={t("uiX.defaultStreamIsm")}
									>
										<Input
											id={`wz-xm-${index}-server`}
											value={manifest.serverManifestName ?? ""}
											onChange={(e) =>
												patchExtra(index, {
													...manifest,
													serverManifestName: e.target.value || undefined,
												})
											}
										/>
									</Field>
									<Field
										label={t("wizard.clientManifest")}
										htmlFor={`wz-xm-${index}-client`}
										help={t("uiX.defaultStreamIsmc")}
									>
										<Input
											id={`wz-xm-${index}-client`}
											value={manifest.clientManifestName ?? ""}
											onChange={(e) =>
												patchExtra(index, {
													...manifest,
													clientManifestName: e.target.value || undefined,
												})
											}
										/>
									</Field>
									<Field
										label={t("wizard.language")}
										htmlFor={`wz-xm-${index}-lang`}
									>
										<Input
											id={`wz-xm-${index}-lang`}
											disabled={manifest.generationMode === "DEFAULT"}
											value={manifest.language ?? ""}
											onChange={(e) =>
												patchExtra(index, {
													...manifest,
													language: e.target.value || undefined,
												})
											}
										/>
									</Field>
									<Field
										label={t("wizard.drmKind")}
										htmlFor={`wz-xm-${index}-drm`}
									>
										<SelectNative
											id={`wz-xm-${index}-drm`}
											disabled={manifest.generationMode === "DEFAULT"}
											value={manifest.drmKind ?? ""}
											onChange={(e) =>
												patchExtra(index, {
													...manifest,
													drmKind:
														e.target.value === "CENC" ? "CENC" : undefined,
												})
											}
										>
											<option value="">{t("wizard.none")}</option>
											<option value="CENC">CENC</option>
										</SelectNative>
									</Field>
								</div>
							) : (
								<>
									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
										<Field
											label={t("wizard.manifestFilename")}
											htmlFor={`wz-xm-${index}-file`}
											help={
												manifest.kind === "HLS"
													? 'Default "stream.m3u8"'
													: 'Default "stream.mpd"'
											}
										>
											<Input
												id={`wz-xm-${index}-file`}
												value={manifest.manifestName ?? ""}
												onChange={(e) =>
													patchExtra(index, {
														...manifest,
														manifestName: e.target.value || undefined,
													})
												}
											/>
										</Field>
										{jit ||
										(manifest.kind === "HLS"
											? manifest.hls?.jitPlacement
											: manifest.dash?.jitPlacement) ? (
											manifest.kind === "HLS" ? (
												<JitPlacementField
													id={`wz-xm-${index}-jit`}
													value={manifest.hls?.jitPlacement}
													onChange={(jitPlacement) =>
														patchExtra(index, {
															...manifest,
															hls: { ...(manifest.hls ?? {}), jitPlacement },
														})
													}
												/>
											) : (
												<JitPlacementField
													id={`wz-xm-${index}-jit`}
													value={manifest.dash?.jitPlacement}
													onChange={(jitPlacement) =>
														patchExtra(index, {
															...manifest,
															dash: { ...(manifest.dash ?? {}), jitPlacement },
														})
													}
												/>
											)
										) : null}
									</div>
									<div className="flex min-w-0 flex-wrap items-start gap-2 [&>details]:max-w-full [&>details[open]]:w-full">
										{manifest.kind === "HLS" ? (
											<Collapsible summary={t("wizard.hlsOptions")}>
												<OptionsGrid
													idBase={`wz-xm-${index}-hls`}
													value={manifest.hls ?? {}}
													fields={hlsOptionFields(
														manifest.hls,
														t("wizard.iFrameFilenameHint", {
															token: "{rendition}",
														}),
													)}
													onChange={(hls: WizardHlsOptions) =>
														patchExtra(index, { ...manifest, hls })
													}
													twoColumns
												/>
											</Collapsible>
										) : (
											<Collapsible summary={t("wizard.dashOptions")}>
												<OptionsGrid
													idBase={`wz-xm-${index}-dash`}
													value={manifest.dash ?? {}}
													fields={
														manifest.dash?.generationMode === "DEFAULT"
															? DASH_OPTION_FIELDS.filter(
																	(field) => field.key === "onDemand",
																)
															: DASH_OPTION_FIELDS
													}
													onChange={(dash: WizardDashOptions) =>
														patchExtra(index, { ...manifest, dash })
													}
													twoColumns
												/>
												{manifest.dash?.generationMode === "DEFAULT" ? null : (
													<DashAdaptationSetsEditor
														idBase={`wz-xm-${index}-dash`}
														value={manifest.dash ?? {}}
														onChange={(dash) =>
															patchExtra(index, { ...manifest, dash })
														}
													/>
												)}
											</Collapsible>
										)}
										{manifest.kind === "HLS" ? (
											<ManifestAdvancedEditor
												kind="HLS"
												defaultHlsConflicts={defaultHlsConflicts(
													plan,
													manifest.key,
												)}
												idBase={`wz-extra-${index}-detail`}
												value={manifest.hls ?? {}}
												onChange={(hls) =>
													patchExtra(index, { ...manifest, hls })
												}
												resources={detailResources}
											/>
										) : (
											<ManifestAdvancedEditor
												kind="DASH"
												idBase={`wz-extra-${index}-detail`}
												value={manifest.dash ?? {}}
												onChange={(dash) =>
													patchExtra(index, { ...manifest, dash })
												}
												resources={detailResources}
											/>
										)}
									</div>
								</>
							)}
						</div>
					))}
				</div>
			</div>

			{hasManifests && !qcOnly ? (
				<Collapsible
					summary={t("wizard.perRenditionPlacementHlsGroupsDashSets")}
					help={t("wizard.advancedNeededOnlyForMultiAudioGroup")}
				>
					{videos.map((video, index) => (
						<div key={`v-${index}`} className="space-y-1">
							<p className="font-mono text-xs text-zinc-400">
								{vKeys[index]} · {t("wizardX.videoWord")}
							</p>
							<RenditionPlacement
								idBase={`wz-mp-v-${index}`}
								family="video"
								value={video.extras ?? {}}
								placement={placement}
								onChange={(extras) => patchVideoExtras(index, extras)}
							/>
						</div>
					))}
					{audios.map((audio, index) => (
						<div key={`a-${index}`} className="space-y-1">
							<p className="font-mono text-xs text-zinc-400">
								{aKeys[index]} · {t("wizardX.audioWord")}
							</p>
							<RenditionPlacement
								idBase={`wz-mp-a-${index}`}
								family="audio"
								value={audio.extras ?? {}}
								placement={placement}
								onChange={(extras) => patchAudioExtras(index, extras)}
							/>
						</div>
					))}
					{subtitles.map((subtitle, index) => (
						<div key={`s-${index}`} className="space-y-1">
							<p className="font-mono text-xs text-zinc-400">
								{sKeys[index]} · {t("wizardX.subtitleWord")}
							</p>
							<RenditionPlacement
								idBase={`wz-mp-s-${index}`}
								family="subtitle"
								value={subtitle.extras ?? {}}
								placement={placement}
								onChange={(extras) => patchSubtitleExtras(index, extras)}
							/>
						</div>
					))}
				</Collapsible>
			) : null}
		</fieldset>
	);
}

type EncodingOptionsSectionProps = ManifestSectionProps & {
	showStandaloneAnalysis?: boolean;
	/**
	 * Vault credentials for the KANTAR picker (filtered here, mirroring how
	 * LadderSection filters NEXGUARD). Optional with a `[]` default so the
	 * section's many other controls stay renderable standalone in tests; the
	 * wizard always passes the live list.
	 */
	credentials?: CredentialSummaryWire[];
	/**
	 * The file flow's simple view. It leaves out the three settings that act on
	 * something the view does not have: the Per-Title configuration (a rendition
	 * enters Per-Title in the Ladder step), what a quality gate does when it fails
	 * (the choice is whether to hold the manifests back) and the renditions a rule
	 * of the gate is for (it names them by key). It names the files and the Format
	 * step where the full wizard names the ladder and the delivery outputs.
	 */
	fileView?: boolean;
	/**
	 * The file flow, in either of its views: the folder, relative to the base output
	 * path, that a job keeps what it writes besides its files in (`fileJobFolder`).
	 * AI Scene Analysis, the quality check and Kantar start there when they are
	 * switched on, because a file job writes its files straight into a folder other
	 * jobs use. Unset in the delivery flow, whose base output path is the job's own.
	 */
	jobFolder?: string;
};

/**
 * The label of the option that makes a job measure and write none of its delivery.
 * It is named for what is measured, and the file flow's simple view names the files
 * where the full wizard names the delivery outputs.
 */
export function measureOnlyLabel(
	qc: Pick<WizardQc, "banding"> | undefined,
	fileView: boolean,
): MessageKey {
	if (qc?.banding) return fileView ? "vodFlow.qcOnly" : "banding.qcOnly";
	return fileView ? "vodFlow.vmafOnly" : "wizard.vmafOnlySkipDeliveryOutputs";
}

/**
 * Encoding start options (StartEncodingRequest): encoding mode, Per-Title
 * configuration and AI Scene Analysis. Split out of the Manifests step so
 * EncodingStartOptions and the manifest ManifestStartOptions (generation
 * timing) live in separate sections. Also hosts the encoding-level extras that
 * are not start-request fields — Labels & infrastructure, QC (VMAF) and Kantar
 * audio watermarking.
 */
/**
 * CSV → trimmed non-empty ids. PrewarmedPoolPicker normally emits normalized
 * output, so the trim/filter is defence-in-depth against a picker change —
 * unreachable through the rendered chain (review of PR #176, M10), hence
 * pinned as a pure function instead of a forced UI test.
 */
export function csvToPoolIds(csv: string): string[] {
	return csv
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
}

export function LabelsAndInfrastructureSection({
	state,
	onPatch,
}: Pick<EncodingOptionsSectionProps, "state" | "onPatch">) {
	const { t } = useT();
	// Infrastructure (Cloud Connect) — both fields required together by the
	// schema; both-empty collapses back to undefined so default plans emit
	// no bitmovin.infrastructure key. A half-filled pair is kept in state and
	// surfaces as a loud schema error in the preview (never a silent drop).
	const infrastructure = state.infrastructure;
	const patchInfrastructure = (
		partial: Partial<NonNullable<WizardState["infrastructure"]>>,
	) => {
		const next = {
			infrastructureId: infrastructure?.infrastructureId ?? "",
			cloudRegion: infrastructure?.cloudRegion ?? "",
			...partial,
		};
		const cleared = next.infrastructureId === "" && next.cloudRegion === "";
		onPatch({
			infrastructure: cleared ? undefined : next,
			// C18 auto-switch (C1 precedent): Cloud Connect encodings must run
			// with the TOP-LEVEL cloudRegion EXTERNAL — the in-infrastructure
			// region rides this block instead. Switching here (with the helper
			// copy below) beats a validator error after the fact. Clearing the
			// pair deliberately does NOT switch back — the rail guards the rest.
			...(!cleared && state.cloudRegion !== "EXTERNAL"
				? { cloudRegion: "EXTERNAL" }
				: {}),
		});
	};
	return (
		<Collapsible
			summary={
				t("wizardX.labelsAndInfrastructure") +
				((state.labels?.length ?? 0) > 0 || infrastructure
					? t("wizardX.setSuffix")
					: "")
			}
		>
			<Field
				label={t("wizard.labels")}
				htmlFor="wz-labels"
				help={t("wizard.commaSeparatedEncodingLabelsTagsThatGroup")}
			>
				<CodesInput
					id="wz-labels"
					placeholder={t("wizard.campaignAUhd")}
					value={state.labels}
					onChange={(labels) => onPatch({ labels })}
				/>
			</Field>
			<section className="@container min-w-0 space-y-3 rounded-md border border-zinc-800 p-3">
				<h3 className="font-medium text-sm text-zinc-300">
					{t("wizard.infrastructureAdvanced")}
				</h3>
				<div className="@min-[26rem]:grid-cols-2 grid min-w-0 gap-3">
					<Field
						label={t("wizard.infrastructureId")}
						htmlFor="wz-infra-id"
						help={t("ui.pinThisEncodingOntoACloudConnect")}
					>
						<InfrastructureIdPicker
							inputId="wz-infra-id"
							value={infrastructure?.infrastructureId ?? ""}
							onChange={(infrastructureId) =>
								patchInfrastructure({ infrastructureId })
							}
							bitmovinAccountId={state.accountId || undefined}
						/>
					</Field>
					<Field
						label={t("wizard.infrastructureRegion")}
						htmlFor="wz-infra-region"
					>
						<RegionSelect
							id="wz-infra-region"
							value={infrastructure?.cloudRegion ?? ""}
							onChange={(cloudRegion) => patchInfrastructure({ cloudRegion })}
						/>
					</Field>
				</div>
				{infrastructure ? (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => onPatch({ infrastructure: undefined })}
					>
						{t("wizardX.clearCloudConnect")}
					</Button>
				) : null}
				<Field
					label={t("ui.prewarmedPoolIds")}
					htmlFor="wz-pool-ids"
					help={
						state.prewarmedEncoderPoolIds?.length === 0
							? undefined
							: t("ui.perPlanPoolPinningHint")
					}
				>
					<PrewarmedPoolPicker
						accountId={state.accountId || undefined}
						csv={(state.prewarmedEncoderPoolIds ?? []).join(", ")}
						onChange={(csv) => {
							const ids = csvToPoolIds(csv);
							onPatch({
								prewarmedEncoderPoolIds: ids.length ? ids : undefined,
							});
						}}
						inputId="wz-pool-ids"
					/>
				</Field>
			</section>
		</Collapsible>
	);
}

export function EncodingOptionsSection({
	state,
	onPatch,
	credentials = [],
	fileView = false,
	jobFolder,
	showStandaloneAnalysis = true,
}: EncodingOptionsSectionProps) {
	const qcVmafEnabled = useQcVmafEnabled();
	const xdcamOnly =
		state.videos.length > 0 &&
		state.videos.every((video) => video.codec === "H262");
	const { t, locale } = useT();
	const startOptions = state.startOptions ?? {};
	const usesCodecMode = wizardUsesCodecEncodingMode(state);
	const conflictingMode = hevcV2StartModeConflict(state);
	useEffect(() => {
		if (
			usesCodecMode &&
			!conflictingMode &&
			state.startOptions?.encodingMode !== undefined
		)
			onPatch({
				startOptions: { ...state.startOptions, encodingMode: undefined },
			});
	}, [usesCodecMode, conflictingMode, state.startOptions, onPatch]);
	const patchStart = (partial: Partial<WizardStartOptions>) =>
		onPatch({ startOptions: { ...startOptions, ...partial } });
	const ai = startOptions.aiSceneAnalysis;
	const standaloneAnalysis = showStandaloneAnalysis
		? state.standaloneVodAnalysis
		: undefined;
	// QC (VMAF) toggle — like AISA, "off" carries no state (buildPlan prunes
	// the plan.qc key when vmaf+psnr are both off, keeping default plans clean).
	const qc = state.qc ?? DEFAULT_WIZARD_QC;
	const qcOn = qc.vmaf || qc.psnr || qc.banding;
	const qcOnly = Boolean(qcOn && qc.only);
	const psnrVideos = state.videos.filter(supportsWizardEncoderPsnr);
	const psnrAvailable = !qcOnly && !state.audioFile && psnrVideos.length > 0;
	const psnrCount = psnrVideos.filter(
		(video) => state.encoderPsnr ?? video.extras?.createQualityMetaData,
	).length;
	const psnrLabel = t("wizard.providerQualityMetadata");
	const psnrId = useId();
	const patchQc = (partial: Partial<WizardQc>) =>
		onPatch({ qc: { ...qc, ...partial } });
	// Switching the first measure on is switching the quality check on.
	const qcFolderSeed: Partial<WizardQc> =
		jobFolder !== undefined && !qcOn && qc.mirrorPath === undefined
			? { mirrorPath: jobFolder }
			: {};
	// QC gate editor . Zero rules = no gate key at all — the
	// wizard never emits an empty gate the schema would reject (rules min 1).
	const gateRules = qc.gate?.rules ?? [];
	const gateOnFail = qc.gate?.onFail ?? "MARK_ONLY";
	const gateVideoKeys = videoKeys(state.videos);
	// review-204 N4: radio-group names are document-global; scope per mount.
	const qcGateGroupId = useId();
	const patchGate = (
		rules: NonNullable<WizardQc["gate"]>["rules"],
		onFail: NonNullable<WizardQc["gate"]>["onFail"],
	) =>
		patchQc({
			gate: rules.length === 0 ? undefined : { rules, onFail },
		});
	const patchGateRule = (
		index: number,
		partial: Partial<NonNullable<WizardQc["gate"]>["rules"][number]>,
	) =>
		patchGate(
			gateRules.map((rule, i) =>
				i === index
					? ({ ...rule, ...partial } as (typeof gateRules)[number])
					: rule,
			),
			gateOnFail,
		);
	// Kantar audio watermarking — an encoding-level SINGLETON, so it patches
	// state.kantar directly (unlike NexGuard, which attaches per rendition).
	// Enabling seeds a blank block that buildPlan emits verbatim, so the preview
	// rails every unfilled field loudly (the infrastructure precedent).
	const kantarCredentials = credentials.filter((c) => c.provider === "KANTAR");
	const kantar = state.kantar;
	const patchKantar = (partial: Partial<WizardKantar>) =>
		onPatch({
			kantar: {
				credentialId: "",
				channelName: "",
				contentReference: "",
				serverUrl: "",
				reportPath: "",
				...kantar,
				...partial,
			},
		});
	return (
		<div className="space-y-4">
			<Field
				label={t("wizard.encodingMode")}
				htmlFor="wz-encmode"
				error={conflictingMode ? t("hevcV2.startModeConflict") : undefined}
				trailing={
					conflictingMode ? (
						<Button
							type="button"
							size="sm"
							variant="secondary"
							onClick={() => patchStart({ encodingMode: undefined })}
						>
							{t("hevcV2.clearStartMode")}
						</Button>
					) : undefined
				}
				help={t(
					usesCodecMode
						? fileView
							? "vodFlow.encodingModeFromFilesHint"
							: "wizard.encodingModeFromLadderHint"
						: "wizard.startencodingrequestEncodingmodeEmptyApiDefa",
				)}
			>
				<SelectNative
					id="wz-encmode"
					disabled={usesCodecMode}
					value={
						usesCodecMode && !conflictingMode
							? ""
							: (startOptions.encodingMode ?? "")
					}
					onChange={(e) =>
						patchStart({
							encodingMode:
								e.target.value === ""
									? undefined
									: (e.target.value as WizardStartOptions["encodingMode"]),
						})
					}
				>
					<option value="">
						{t(
							usesCodecMode
								? fileView
									? "vodFlow.encodingModeFromFiles"
									: "wizard.encodingModeFromLadder"
								: "wizard.default",
						)}
					</option>
					{conflictingMode ? (
						<option value={startOptions.encodingMode}>
							{startOptions.encodingMode}
						</option>
					) : (
						["STANDARD", "SINGLE_PASS", "TWO_PASS", "THREE_PASS"].map(
							(mode) => (
								<option key={mode} value={mode}>
									{mode}
								</option>
							),
						)
					)}
				</SelectNative>
			</Field>
			<Collapsible summary={t("wizard.startOptionsAdvanced")}>
				<div className="min-w-0 space-y-3">
					{!state.audioFile ? (
						<Field
							label={t("jobDetail.decodingErrorPolicy")}
							htmlFor="wz-decode-error"
						>
							<SelectNative
								id="wz-decode-error"
								className="w-56 max-w-full"
								value={state.decodingErrorMode ?? ""}
								onChange={(event) => {
									const value = event.target.value;
									onPatch({
										decodingErrorMode:
											value === "FAIL_ON_ERROR" || value === "DUPLICATE_FRAMES"
												? value
												: undefined,
									});
								}}
							>
								<option value="">{t("wizard.default")}</option>
								<option value="FAIL_ON_ERROR">
									{t("jobDetail.decodeStop")}
								</option>
								<option value="DUPLICATE_FRAMES">
									{t("jobDetail.decodeDuplicateFrames")}
								</option>
							</SelectNative>
						</Field>
					) : null}
					<Field
						label={t("wizard.audioVideoSyncMode")}
						htmlFor="wz-avsync"
						help={t("wizard.startencodingrequestTweaksFailsWithDolbyDigi")}
					>
						<SelectNative
							id="wz-avsync"
							value={startOptions.audioVideoSyncMode ?? ""}
							onChange={(e) =>
								patchStart({
									audioVideoSyncMode:
										e.target.value === ""
											? undefined
											: (e.target
													.value as WizardStartOptions["audioVideoSyncMode"]),
								})
							}
						>
							<option value="">{t("wizard.default")}</option>
							{(
								[
									"STANDARD",
									"RESYNC_AT_START",
									"RESYNC_AT_START_AND_END",
								] as const
							).map((mode) => (
								<option key={mode} value={mode}>
									{mode}
								</option>
							))}
						</SelectNative>
					</Field>
				</div>
				<div className="flex items-center gap-1">
					<label
						htmlFor="wz-vfr"
						className="flex items-center gap-2 text-xs text-zinc-300"
					>
						<input
							id="wz-vfr"
							type="checkbox"
							className="h-3.5 w-3.5 accent-emerald-600"
							checked={startOptions.handleVariableInputFps ?? false}
							onChange={(e) =>
								// Unchecked = unset (no plan key) — the API default. An
								// imported explicit-false plan still round-trips at the
								// model level; ticking then unticking simply returns to unset.
								patchStart({
									handleVariableInputFps: e.target.checked ? true : undefined,
								})
							}
						/>
						{t("wizard.handleVariableInputFps")}
					</label>
					<InfoHint
						label={t("wizard.handleVariableInputFpsMoreInformation")}
						text={t("wizard.startencodingrequestHandlevariableinputfpsDr")}
					/>
				</div>
			</Collapsible>
			<LabelsAndInfrastructureSection state={state} onPatch={onPatch} />
			{fileView ? null : (
				<PerTitleConfiguration state={state} onPatch={onPatch} savedOnly />
			)}
			<Collapsible
				summary={
					t("wizardX.aiSceneAnalysis") +
					((ai || standaloneAnalysis) && !qcOnly ? t("wizardX.onSuffix") : "")
				}
			>
				{qcOnly ? (
					<p className="text-amber-400 text-xs">
						{t("wizard.skippedWhileMeasureOnly", {
							option: t(measureOnlyLabel(qc, fileView)),
							feature: t("wizardX.aiSceneAnalysis"),
						})}
					</p>
				) : null}
				<fieldset disabled={qcOnly} className="space-y-3">
					<div className="flex items-center gap-1">
						<label
							htmlFor="wz-ai-enable"
							className="flex items-center gap-2 text-xs text-zinc-300"
						>
							<input
								id="wz-ai-enable"
								type="checkbox"
								className="h-3.5 w-3.5 accent-emerald-600"
								checked={ai !== undefined}
								onChange={(e) =>
									patchStart({
										aiSceneAnalysis: e.target.checked
											? { filename: "analysis.json", path: jobFolder ?? "" }
											: undefined,
									})
								}
							/>
							{t("wizard.enableAiSceneAnalysis")}
						</label>
						<InfoHint
							labelFor={t("wizard.enableAiSceneAnalysis")}
							text={t("wizard.inlineVodAnalysisHelp")}
						/>
					</div>
					{ai ? (
						<div className="space-y-3">
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<Field
									label={t("wizard.assetDescriptionFilename")}
									htmlFor="wz-ai-filename"
								>
									<Input
										id="wz-ai-filename"
										placeholder={t("wizard.analysisJson")}
										value={ai.filename}
										onChange={(e) =>
											patchStart({
												aiSceneAnalysis: { ...ai, filename: e.target.value },
											})
										}
									/>
								</Field>
								<Field
									label={t("wizard.destinationPath")}
									htmlFor="wz-ai-path"
									help={t(
										fileView
											? "vodFlow.relativeToDestination"
											: "wizard.relativeToTheBaseOutputPath",
									)}
								>
									<Input
										id="wz-ai-path"
										placeholder={t("wizard.ai")}
										value={ai.path}
										onChange={(e) =>
											patchStart({
												aiSceneAnalysis: { ...ai, path: e.target.value },
											})
										}
									/>
								</Field>
							</div>
							<label
								htmlFor="wz-ai-adplacement"
								className="flex items-center gap-2 text-xs text-zinc-300"
							>
								<input
									id="wz-ai-adplacement"
									type="checkbox"
									className="h-3.5 w-3.5 accent-emerald-600"
									checked={ai.allSceneBoundaries !== undefined}
									onChange={(e) =>
										patchStart({
											aiSceneAnalysis: {
												...ai,
												allSceneBoundaries: e.target.checked
													? { isEnabled: true, insertCueTags: true }
													: undefined,
											},
										})
									}
								/>
								{t("wizard.automaticAdPlacementAllsceneboundaries")}
							</label>
							{ai.allSceneBoundaries ? (
								<div className="flex gap-6 pl-6">
									{(["isEnabled", "insertCueTags"] as const).map((flag) => (
										<label
											key={t(
												flag === "isEnabled"
													? "wizardX.adBoundaryEnabled"
													: "wizardX.adBoundaryCueTags",
											)}
											className="flex items-center gap-2 text-xs text-zinc-300"
										>
											<input
												type="checkbox"
												className="h-3.5 w-3.5 accent-emerald-600"
												checked={ai.allSceneBoundaries?.[flag] ?? false}
												onChange={(e) =>
													patchStart({
														aiSceneAnalysis: {
															...ai,
															allSceneBoundaries: ai.allSceneBoundaries
																? {
																		...ai.allSceneBoundaries,
																		[flag]: e.target.checked,
																	}
																: undefined,
														},
													})
												}
											/>
											{t(
												flag === "isEnabled"
													? "wizardX.adBoundaryEnabled"
													: "wizardX.adBoundaryCueTags",
											)}
										</label>
									))}
								</div>
							) : null}
							<AisaScheduleEditor
								value={ai.schedule}
								onChange={(schedule) =>
									patchStart({ aiSceneAnalysis: { ...ai, schedule } })
								}
							/>
							<div className="space-y-1.5">
								<label
									htmlFor="wz-ai-tobacco"
									className="flex items-center gap-2 text-xs text-zinc-300"
								>
									<input
										id="wz-ai-tobacco"
										type="checkbox"
										className="h-3.5 w-3.5 accent-emerald-600"
										aria-describedby="wz-ai-advisories-help"
										checked={
											ai.regulatoryAdvisories?.topics.includes("TOBACCO") ??
											false
										}
										onChange={(event) =>
											patchStart({
												aiSceneAnalysis: {
													...ai,
													regulatoryAdvisories: event.target.checked
														? { topics: ["TOBACCO"] }
														: undefined,
												},
											})
										}
									/>
									{t("wizard.aisaTobacco")}
								</label>
								<p id="wz-ai-advisories-help" className="text-xs text-zinc-500">
									{t("wizard.aisaAdvisoriesHelp")}
								</p>
							</div>
							<Field
								label={t("wizard.outputLanguageCodes")}
								htmlFor="wz-ai-langs"
								hint={t("wizard.aisaDefaultLanguage")}
								help={t("wizard.aisaAdditionalLanguagesHelp")}
							>
								<CodesInput
									id="wz-ai-langs"
									value={ai.outputLanguageCodes}
									onChange={(outputLanguageCodes) =>
										patchStart({
											aiSceneAnalysis: { ...ai, outputLanguageCodes },
										})
									}
								/>
							</Field>
						</div>
					) : null}
				</fieldset>
				{showStandaloneAnalysis ? (
					<StandaloneVodAnalysisOptions
						value={standaloneAnalysis}
						canEnable={!qcOnly}
						onChange={(standaloneVodAnalysis) =>
							onPatch({ standaloneVodAnalysis })
						}
					/>
				) : null}
			</Collapsible>
			{/* : hidden while QC/VMAF is off, so new plans carry no
			    qc block at all — the submit route refuses one that arrives by
			    another door (template, import, API client) rather than
			    stripping it silently. */}
			{/* review-265 131-A4: a plan loaded from a template or an import can
			    CARRY a qc block while the flag is off, and the section that
			    edits it is hidden — the submit 422 then names a remedy the UI
			    cannot perform. Say so, and offer the removal as an explicit
			    operator action: a visible strip is not a silent one. */}
			{!qcVmafEnabled && qcOn ? (
				<div
					role="alert"
					className="rounded-md border border-amber-900 bg-amber-950/30 p-3"
				>
					<p className="text-amber-300 text-xs">
						{t("wizardX.qcDisabledCarriedBlock")}
					</p>
					<Button
						variant="secondary"
						size="sm"
						className="mt-2"
						onClick={() => onPatch({ qc: undefined })}
					>
						{t("wizardX.qcDisabledRemoveBlock")}
					</Button>
				</div>
			) : null}
			{qcVmafEnabled && xdcamOnly ? (
				<Collapsible summary={t("wizardX.qualityControl")}>
					<p
						className="text-xs text-zinc-400"
						role={qcOn ? "alert" : undefined}
					>
						{t("packagingOptions.xdcamQcUnsupported")}
					</p>
					{qcOn ? (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => onPatch({ qc: undefined })}
						>
							{t("wizardX.qcDisabledRemoveBlock")}
						</Button>
					) : null}
				</Collapsible>
			) : null}
			{(qcVmafEnabled && !xdcamOnly) || psnrAvailable ? (
				<Collapsible
					summary={
						t("wizardX.qualityControl") +
						((qcVmafEnabled && qcOn) || (psnrAvailable && psnrCount > 0)
							? t("wizardX.onSuffix")
							: "")
					}
				>
					{psnrAvailable ? (
						<div className="flex items-center gap-1">
							<label
								htmlFor={psnrId}
								className="flex items-center gap-2 text-xs text-zinc-300"
							>
								<input
									id={psnrId}
									ref={(input) => {
										if (input)
											input.indeterminate =
												psnrCount > 0 && psnrCount < psnrVideos.length;
									}}
									type="checkbox"
									className="h-3.5 w-3.5 accent-emerald-600"
									checked={psnrCount === psnrVideos.length}
									onChange={(event) =>
										onPatch({ encoderPsnr: event.currentTarget.checked })
									}
								/>
								{psnrLabel}
							</label>
							<InfoHint
								labelFor={psnrLabel}
								text={t("wizard.providerQualityMetadataHelp")}
							/>
						</div>
					) : null}
					{qcVmafEnabled ? (
						<>
							{/* InfoHint sits beside the label (not inside it) so the toggle's
					    accessible name stays the plain text — mirrors Field's ⓘ row. */}
							<div className="flex items-center gap-1">
								<label
									htmlFor="wz-qc-vmaf"
									className="flex items-center gap-2 text-xs text-zinc-300"
								>
									<input
										id="wz-qc-vmaf"
										type="checkbox"
										className="h-3.5 w-3.5 accent-emerald-600"
										checked={qc.vmaf}
										onChange={(e) =>
											// Turning VMAF off while PSNR is on would leave a psnr-only
											// state; clear PSNR too so "off" is a clean default (PSNR
											// can't run without the libvmaf pass anyway).
											patchQc(
												e.target.checked
													? {
															vmaf: true,
															execution: qc.execution ?? {
																backend: "LOCAL",
																localMode: "CPU",
															},
															...qcFolderSeed,
														}
													: { vmaf: false, psnr: false },
											)
										}
									/>
									{t("wizard.runVmafQcAfterEncoding")}
								</label>
								<InfoHint
									label={t("wizard.runVmafQcAfterEncodingMoreInformation")}
									text={t(
										fileView
											? "vodFlow.qcHelp"
											: "wizard.addsAProgressiveMp4QcMirrorPer",
									)}
								/>
							</div>
							<div className="mt-2 space-y-1">
								<label
									htmlFor="wz-qc-banding"
									className="flex items-center gap-2 text-xs text-zinc-300"
								>
									<input
										id="wz-qc-banding"
										type="checkbox"
										className="h-3.5 w-3.5 accent-emerald-600"
										checked={qc.banding ?? false}
										onChange={(e) =>
											patchQc({
												banding: e.target.checked,
												...(e.target.checked && !qc.execution
													? {
															execution: { backend: "LOCAL", localMode: "CPU" },
														}
													: {}),
												...(e.target.checked ? qcFolderSeed : {}),
											})
										}
									/>
									{t("banding.toggle")}
								</label>
								<p className="text-xs text-zinc-500">{t("banding.hint")}</p>
							</div>
						</>
					) : null}
					{qcVmafEnabled && qcOn ? (
						<>
							<VmafExecutionSettings
								gateActive={gateRules.some(
									(rule) => rule.metric !== "CAMBI_MAX",
								)}
								banding={qc.banding}
								execution={qc.execution}
								onChange={(execution) => patchQc({ execution })}
							/>
							{qc.vmaf ? (
								<>
									<Field
										label={t("wizard.vmafModel")}
										htmlFor="wz-qc-model"
										tooltip={t("uiX.libvmafModelTooltip")}
									>
										<SelectNative
											id="wz-qc-model"
											value={qc.model}
											onChange={(e) => patchQc({ model: e.target.value })}
										>
											{VMAF_MODELS.map((model) => (
												<option key={model} value={model}>
													{model.startsWith("vmaf_v1")
														? t("wizardX.vmafV1DockerWorker", { model })
														: model}
												</option>
											))}
										</SelectNative>
									</Field>
									<div className="flex items-center gap-1">
										<label
											htmlFor="wz-qc-psnr"
											className="flex items-center gap-2 text-xs text-zinc-300"
										>
											<input
												id="wz-qc-psnr"
												type="checkbox"
												className="h-3.5 w-3.5 accent-emerald-600"
												checked={qc.psnr}
												onChange={(e) => patchQc({ psnr: e.target.checked })}
											/>
											{t("wizard.alsoComputePsnr")}
										</label>
										<InfoHint
											label={t("wizard.alsoComputePsnrMoreInformation")}
											text={t("wizard.psnrDbRidesTheSameLibvmafPass")}
										/>
									</div>
								</>
							) : null}
							<div className="flex items-center gap-1">
								<label
									htmlFor="wz-qc-only"
									className="flex items-center gap-2 text-xs text-zinc-300"
								>
									<input
										id="wz-qc-only"
										type="checkbox"
										className="h-3.5 w-3.5 accent-emerald-600"
										checked={qc.only ?? false}
										onChange={(e) => patchQc({ only: e.target.checked })}
									/>
									{t(measureOnlyLabel(qc, fileView))}
								</label>
								<InfoHint
									label={
										fileView
											? t("uiX.moreInformationFor", {
													label: t(measureOnlyLabel(qc, fileView)),
												})
											: t("wizard.vmafOnlySkipDeliveryOutputsMoreInformation")
									}
									text={t(
										fileView
											? "vodFlow.measureOnlyHelp"
											: "wizard.producesOnlyThePerVideoQcMirror",
									)}
								/>
							</div>
							{/* Where the measured copies go. A copy is named by its rendition
							    key and nothing else, so jobs whose renditions share an output
							    folder need a folder each. In the file view every file is
							    written to the one folder, so "beside the rendition" and "" are
							    one place and the field alone says it. */}
							{fileView ? (
								<Field
									label={t("wizard.qcMirrorFolder")}
									htmlFor="wz-qc-mirror-path"
									help={t("vodFlow.qcMirrorFolderHelp")}
								>
									<Input
										id="wz-qc-mirror-path"
										value={qc.mirrorPath ?? ""}
										onChange={(e) =>
											patchQc({
												mirrorPath:
													e.target.value === "" ? undefined : e.target.value,
											})
										}
									/>
								</Field>
							) : (
								<>
									<div className="flex items-center gap-1">
										<label
											htmlFor="wz-qc-mirror-own"
											className="flex items-center gap-2 text-xs text-zinc-300"
										>
											<input
												id="wz-qc-mirror-own"
												type="checkbox"
												className="h-3.5 w-3.5 accent-emerald-600"
												checked={qc.mirrorPath !== undefined}
												onChange={(e) =>
													patchQc({
														mirrorPath: e.target.checked ? "" : undefined,
													})
												}
											/>
											{t("wizard.qcMirrorOwnFolder")}
										</label>
										<InfoHint
											label={t("uiX.moreInformationFor", {
												label: t("wizard.qcMirrorOwnFolder"),
											})}
											text={t("wizard.qcMirrorOwnFolderHelp")}
										/>
									</div>
									{qc.mirrorPath !== undefined ? (
										<Field
											label={t("wizard.qcMirrorFolder")}
											htmlFor="wz-qc-mirror-path"
											help={t("wizard.qcMirrorFolderHelp")}
										>
											<Input
												id="wz-qc-mirror-path"
												value={qc.mirrorPath}
												onChange={(e) =>
													patchQc({ mirrorPath: e.target.value })
												}
											/>
										</Field>
									) : null}
								</>
							)}
							{/* No step sets this: it comes with a loaded plan, and it changes
							    how the job is scored. Shown so that it is not in the plan
							    unseen, with the one edit there is, which is taking it out. */}
							{qc.measurementMethod !== undefined ? (
								<Field
									label={t("qc.measureMethod")}
									htmlFor="wz-qc-method"
									help={t("wizard.qcMeasurementMethodHelp")}
								>
									<SelectNative
										id="wz-qc-method"
										value={qc.measurementMethod}
										onChange={(e) =>
											patchQc({
												measurementMethod:
													e.target.value === ""
														? undefined
														: qc.measurementMethod,
											})
										}
									>
										<option value="">{t("qc.measureMethodDefault")}</option>
										<option value="FRAME_INDEX_BT709_10BIT">
											{t("qc.measureMethodFrameIndex")}
										</option>
									</SelectNative>
								</Field>
							) : null}
							{/* QC gate editor : threshold rules that turn
							    the measurement into enforcement. Zero rules = no gate key;
							    the schema shape is carried VERBATIM into plan.qc.gate. */}
							<div className="mt-2 space-y-2 border-zinc-800 border-t pt-2">
								<div className="flex items-center gap-1">
									<span className="text-xs text-zinc-300">
										{t("jobDetail.qcGateTitle")}
									</span>
									<InfoHint
										label={t("wizardX.qcGateHintMoreInformation")}
										text={t(
											fileView ? "vodFlow.qcGateHint" : "wizardX.qcGateHint",
										)}
									/>
								</div>
								{gateRules.map((rule, index) => (
									<div
										// Index-only key (review-204 I1): embedding the mutable
										// metric remounted the row on every metric change and
										// dropped keyboard focus to <body>. Every field is
										// controlled from props, so the index is stable here.
										key={`gate-rule-${index}`}
										className="space-y-1 rounded-md border border-zinc-800 p-2"
									>
										<div className="flex flex-wrap items-center gap-2">
											<SelectNative
												aria-label={`${t("jobDetail.qcGateMetric")} ${index + 1}`}
												className="w-44"
												value={rule.metric}
												onChange={(e) => {
													const metric = e.target
														.value as (typeof gateRules)[number]["metric"];
													const targets = rule.renditions
														? { renditions: rule.renditions }
														: {};
													const next =
														metric === "CAMBI_MAX"
															? {
																	metric,
																	scope: "PER_RENDITION" as const,
																	lte: 5,
																	severity: "WARN" as const,
																	...targets,
																}
															: rule.metric === "CAMBI_MAX"
																? {
																		metric,
																		scope: "OVERALL" as const,
																		gte: 80,
																		...targets,
																	}
																: { ...rule, metric };
													patchGate(
														gateRules.map((r, i) => (i === index ? next : r)),
														gateOnFail,
													);
												}}
											>
												{QC_GATE_METRICS.map((metric) => (
													<option
														key={metric}
														value={metric}
														// review-204 N5: a PSNR rule with psnr off is a
														// C29 error downstream — say so at authoring
														// time instead of after.
														disabled={
															metric === "CAMBI_MAX"
																? !qc.banding
																: !qc.vmaf ||
																	(metric === "PSNR_MEAN" && !qc.psnr)
														}
													>
														{metric === "PSNR_MEAN" && !qc.psnr
															? t("wizardX.qcGatePsnrOffOption", { metric })
															: {
																	VMAF_HARMONIC_MEAN:
																		locale === "ja"
																			? "VMAF 調和平均"
																			: "Harmonic mean VMAF",
																	VMAF_P1_LOW:
																		locale === "ja"
																			? "VMAF 下位 1% の平均"
																			: "Lowest 1% mean VMAF",
																	VMAF_MIN:
																		locale === "ja"
																			? "VMAF 最小"
																			: "Minimum VMAF",
																	VMAF_MEAN:
																		locale === "ja" ? "VMAF 平均" : "Mean VMAF",
																	PSNR_MEAN:
																		locale === "ja" ? "PSNR 平均" : "Mean PSNR",
																	CAMBI_MAX:
																		locale === "ja"
																			? "CAMBI 最大"
																			: "Maximum CAMBI",
																}[metric]}
													</option>
												))}
											</SelectNative>
											<InfoHint
												labelFor={t("jobDetail.qcGateMetric")}
												text={
													locale === "ja"
														? "VMAF と PSNR は選んだ指標に下限を設定します。VMAF の調和平均は低い値の影響を強く受けます。下位 1% の平均や最小値で一時的な劣化を確認できます。階調の段差を測る CAMBI には上限を設定します。"
														: "Set a minimum for the selected VMAF or PSNR statistic. The harmonic mean gives low scores more weight. The lowest 1% mean and the minimum expose brief drops. For banding, set a ceiling on the maximum CAMBI."
												}
											/>
											<SelectNative
												aria-label={`${t("jobDetail.qcGateScope")} ${index + 1}`}
												className="w-40"
												value={rule.scope}
												disabled={rule.metric === "CAMBI_MAX"}
												onChange={(e) =>
													rule.metric !== "CAMBI_MAX" &&
													patchGateRule(index, {
														scope: e.target
															.value as (typeof gateRules)[number]["scope"],
													})
												}
											>
												<option value="PER_RENDITION">
													{locale === "ja"
														? fileView
															? "ファイルごと"
															: "画質ごと"
														: fileView
															? "Per file"
															: "Per rendition"}
												</option>
												<option value="OVERALL">
													{locale === "ja" ? "全体の平均" : "Overall mean"}
												</option>
											</SelectNative>
											<InfoHint
												labelFor={t("jobDetail.qcGateScope")}
												text={
													locale === "ja"
														? "個別に判定する場合はすべての対象で基準を満たす必要があります。全体の平均では、一部が基準を下回っても Pass になることがあります。"
														: "Per-file and per-rendition checks require every selected item to meet the threshold. The overall mean may hide a low individual score."
												}
											/>
											<label
												htmlFor={`wz-qc-gate-gte-${index}`}
												className="flex items-center gap-1 text-xs text-zinc-400"
											>
												{t(
													rule.metric === "CAMBI_MAX"
														? "banding.threshold"
														: "jobDetail.qcGateThreshold",
												)}
												<Input
													id={`wz-qc-gate-gte-${index}`}
													type="number"
													min={0}
													max={rule.metric === "CAMBI_MAX" ? undefined : 100}
													step={0.1}
													className="w-20"
													value={
														rule.metric === "CAMBI_MAX" ? rule.lte : rule.gte
													}
													onChange={(e) => {
														// review-204 I2: clearing the box used to snap to
														// gte 0 — a rule no measured value can fail. Keep
														// the LAST VALID threshold instead; the C29
														// warning below covers a deliberate 0.
														const parsed = Number(e.target.value);
														if (
															e.target.value !== "" &&
															Number.isFinite(parsed)
														) {
															patchGateRule(
																index,
																rule.metric === "CAMBI_MAX"
																	? { lte: parsed }
																	: { gte: parsed },
															);
														}
													}}
												/>
											</label>
											{rule.metric === "CAMBI_MAX" ? (
												<SelectNative
													aria-label={`${t("banding.severity")} ${index + 1}`}
													className="w-32"
													value={qcRuleSeverity(rule)}
													onChange={(e) =>
														patchGateRule(index, {
															severity: e.target.value as "WARN" | "FAIL",
														})
													}
												>
													<option value="WARN">{t("banding.warn")}</option>
													<option value="FAIL">{t("banding.fail")}</option>
												</SelectNative>
											) : null}
											<Button
												variant="ghost"
												size="sm"
												aria-label={`${t("wizardX.qcGateRemoveRule")} ${index + 1}`}
												onClick={() =>
													patchGate(
														gateRules.filter((_, i) => i !== index),
														gateOnFail,
													)
												}
											>
												{t("wizard.remove")}
											</Button>
										</div>
										{/* The simple view has no keys to name a file by, so there a
										    rule is for every file. */}
										{fileView ? null : (
											<div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
												<span>{t("wizardX.qcGateTargets")}</span>
												{/* review-204 N1: keys a ladder edit ORPHANED render as
											    checked boxes too — invisible-and-unclearable was the
											    only GUI recovery being rule deletion. The C29 rail
											    still blocks the plan; this gives the untick. */}
												{(rule.renditions ?? [])
													.filter((key) => !gateVideoKeys.includes(key))
													.map((orphan) => (
														<label
															key={orphan}
															className="flex items-center gap-1 text-amber-400 text-xs"
														>
															<input
																type="checkbox"
																className="h-3 w-3 accent-amber-500"
																checked
																onChange={() => {
																	const next = (rule.renditions ?? []).filter(
																		(k) => k !== orphan,
																	);
																	patchGateRule(index, {
																		renditions:
																			next.length > 0 ? next : undefined,
																	});
																}}
															/>
															{orphan}
														</label>
													))}
												{gateVideoKeys.map((key) => {
													const selected =
														rule.renditions?.includes(key) ?? false;
													return (
														<label
															key={key}
															className="flex items-center gap-1 text-xs text-zinc-300"
														>
															<input
																type="checkbox"
																className="h-3 w-3 accent-emerald-600"
																checked={selected}
																onChange={(e) => {
																	const current = rule.renditions ?? [];
																	const next = e.target.checked
																		? [...current, key]
																		: current.filter((k) => k !== key);
																	// Empty selection = rule.renditions ABSENT
																	// (= every measured-expected rendition).
																	patchGateRule(index, {
																		renditions:
																			next.length > 0 ? next : undefined,
																	});
																}}
															/>
															{key}
														</label>
													);
												})}
											</div>
										)}
									</div>
								))}
								<Button
									variant="secondary"
									size="sm"
									onClick={() =>
										patchGate(
											[
												...gateRules,
												qc.vmaf
													? { metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }
													: {
															metric: "CAMBI_MAX",
															scope: "PER_RENDITION",
															lte: 5,
															severity: "WARN",
														},
											],
											gateOnFail,
										)
									}
								>
									{t("wizardX.qcGateAddRule")}
								</Button>
								{gateRules.some((rule) => rule.metric === "CAMBI_MAX") ? (
									<InfoHint
										labelFor={t("banding.severity")}
										text={t(
											fileView ? "vodFlow.bandingGateHint" : "banding.gateHint",
										)}
									/>
								) : null}
								{gateRules.length > 0 && !fileView ? (
									<div className="space-y-1">
										<span className="inline-flex items-center gap-1 text-xs text-zinc-400">
											{t("wizardX.qcGateOnFail")}
											<InfoHint
												labelFor={t("wizardX.qcGateOnFail")}
												text={
													gateOnFail === "BLOCK_MANIFESTS"
														? t("wizardX.qcGateBlockNeedsPost")
														: t("wizardX.qcGateHint")
												}
											/>
										</span>
										{(["MARK_ONLY", "BLOCK_MANIFESTS"] as const).map((mode) => (
											<label
												key={mode}
												className="flex items-center gap-2 text-xs text-zinc-300"
											>
												<input
													type="radio"
													name={`wz-qc-gate-onfail-${qcGateGroupId}`}
													className="h-3 w-3 accent-emerald-600"
													checked={gateOnFail === mode}
													onChange={() => patchGate(gateRules, mode)}
												/>
												{mode === "MARK_ONLY"
													? t("jobDetail.qcGateMarkOnly")
													: t("jobDetail.qcGateBlocking")}
											</label>
										))}
									</div>
								) : null}
							</div>
						</>
					) : null}
				</Collapsible>
			) : null}
			{qcOnly ? null : (
				<SupplementalOutputs purpose="adCues" state={state} onPatch={onPatch} />
			)}
			{!qcOnly && (
				<NielsenWatermarking
					value={state.nielsen}
					hasAudio={state.audios.length > 0 && !sequenceLeavesOutAudio(state)}
					onChange={(nielsen) => onPatch({ nielsen })}
				/>
			)}
			<Collapsible
				summary={
					t("wizardX.kantarAudioWatermarking") +
					(kantar && !qcOnly ? t("wizardX.onSuffix") : "")
				}
				help={t(
					fileView
						? "vodFlow.kantarHelp"
						: "ui.embedsAnInaudibleKantarWatermarkInThe",
				)}
			>
				{/* A job that only measures encodes no audio, and Kantar marks audio
				    and nothing else: the block stays here and out of the plan. */}
				{qcOnly ? (
					<p className="text-amber-400 text-xs">
						{t("wizard.skippedWhileMeasureOnly", {
							option: t(measureOnlyLabel(qc, fileView)),
							feature: t("wizardX.kantarAudioWatermarking"),
						})}
					</p>
				) : null}
				<fieldset disabled={qcOnly} className="space-y-3">
					<label
						htmlFor="wz-kantar-enable"
						className="flex items-center gap-2 text-xs text-zinc-300"
					>
						<input
							id="wz-kantar-enable"
							type="checkbox"
							className="h-3.5 w-3.5 accent-emerald-600"
							checked={kantar !== undefined}
							onChange={(e) =>
								onPatch({
									kantar: e.target.checked
										? {
												credentialId: "",
												channelName: "",
												contentReference: "",
												serverUrl: "",
												reportPath: jobFolder ?? "",
											}
										: undefined,
								})
							}
						/>
						{t("wizard.enableKantarAudioWatermarking")}
					</label>
					{kantar ? (
						<div className="space-y-3">
							{!qcOnly && state.audios.length === 0 ? (
								<p className="text-amber-400 text-xs">
									{t(
										fileView
											? "vodFlow.kantarNeedsAudio"
											: "wizard.thisPlanHasNoAudioRenditionAdd",
									)}
								</p>
							) : null}
							<Field
								label={t("wizard.kantarCredential")}
								htmlFor="wz-kantar-cred"
								help={t("wizard.vaultCredentialTheServiceLoginPasswordNever")}
							>
								<SelectNative
									id="wz-kantar-cred"
									value={kantar.credentialId}
									onChange={(e) =>
										patchKantar({ credentialId: e.target.value })
									}
								>
									<option value="">{t("wizard.selectCredential")}</option>
									{kantarCredentials.map((credential) => (
										<option key={credential.id} value={credential.id}>
											{credential.label}
										</option>
									))}
								</SelectNative>
								<NewCredentialLink />
							</Field>
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<Field
									label={t("wizard.licenseId")}
									htmlFor="wz-kantar-license"
									help={t("wizard.kantarLicenseIdInteger")}
								>
									<Input
										id="wz-kantar-license"
										type="number"
										min={1}
										placeholder="4711"
										value={kantar.licenseId ?? ""}
										onChange={(e) =>
											// Blank stays blank (undefined) so the preview says
											// "expected number" rather than the form inventing a 0.
											patchKantar({
												licenseId:
													e.target.value === ""
														? undefined
														: Number(e.target.value),
											})
										}
									/>
								</Field>
								<Field
									label={t("wizard.channelName")}
									htmlFor="wz-kantar-channel"
									help={t("wizard.kantarChannelThisContentIsReportedUnder")}
								>
									<Input
										id="wz-kantar-channel"
										placeholder={t("wizard.demoChannelJp")}
										value={kantar.channelName}
										onChange={(e) =>
											patchKantar({ channelName: e.target.value })
										}
									/>
								</Field>
								<Field
									label={t("wizard.contentReference")}
									htmlFor="wz-kantar-content-ref"
									help={t("wizard.yourIdentifierForThisAssetInKantar")}
								>
									<Input
										id="wz-kantar-content-ref"
										placeholder="bbb-2026-08-06-ep01"
										value={kantar.contentReference}
										onChange={(e) =>
											patchKantar({ contentReference: e.target.value })
										}
									/>
								</Field>
								<Field
									label={t("wizard.serverUrl")}
									htmlFor="wz-kantar-server-url"
									help={t("wizard.kantarWatermarkingServiceEndpoint")}
								>
									<Input
										id="wz-kantar-server-url"
										placeholder="https://kantar.example.com/watermark"
										value={kantar.serverUrl}
										onChange={(e) => patchKantar({ serverUrl: e.target.value })}
									/>
								</Field>
							</div>
							<Field
								label={t("wizard.reportPath")}
								htmlFor="wz-kantar-report-path"
								help={t(
									fileView
										? "vodFlow.kantarReportPathHelp"
										: "wizard.relativeToTheBaseOutputPathWhere",
								)}
							>
								<Input
									id="wz-kantar-report-path"
									placeholder={t("wizard.reports")}
									value={kantar.reportPath}
									onChange={(e) => patchKantar({ reportPath: e.target.value })}
								/>
							</Field>
							{outputKindHasAcl(state.output.kind) ? (
								<div className="flex items-center gap-1">
									<label
										htmlFor="wz-kantar-report-private"
										className="flex items-center gap-2 text-xs text-zinc-300"
									>
										<input
											id="wz-kantar-report-private"
											type="checkbox"
											className="h-3.5 w-3.5 accent-emerald-600"
											checked={kantar.reportPrivate ?? false}
											onChange={(e) =>
												patchKantar({
													reportPrivate: e.target.checked ? true : undefined,
												})
											}
										/>
										{t("wizard.writeTheReportPrivatelyAclPrivate")}
									</label>
									<InfoHint
										label={t("wizard.writeTheReportPrivatelyAclPrivateMore")}
										text={t(
											fileView
												? "vodFlow.kantarReportPrivateHelp"
												: "wizard.theProcessingReportIsOperationalDataSo",
										)}
									/>
								</div>
							) : null}
						</div>
					) : null}
				</fieldset>
			</Collapsible>
		</div>
	);
}
