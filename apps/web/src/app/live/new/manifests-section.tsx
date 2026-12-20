"use client";

import { liveChannelPlanSchema, liveManifestSegmentLists } from "@bitovp/core";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { COMPACT_NUMBER_INPUT_CLASS } from "@/app/vod/new/wizard-fields";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Collapsible } from "@/components/ui/collapsible";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";

import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type {
	LiveAdMarkerOptionsState,
	LiveHlsMarkerType,
	LivePdtPlacementMode,
	LivePdtSettingsState,
	LiveWizardState,
} from "./build-live-plan";
import { buildLiveChannelPlan, collapseGroup } from "./build-live-plan";
import { DvrGauge, type DvrLeg } from "./dvr-gauge";
import { LiveManifestDetailEditor } from "./live-manifest-detail-editor";
import { relayWindowSupported } from "./live-presets";

type ManifestsSectionProps = {
	relay?: boolean;
	state: LiveWizardState;
	onPatch: (partial: Partial<LiveWizardState>) => void;
	manifestKind?: "HLS" | "DASH";
	idPrefix?: string;
	outputSettings?: Partial<Record<"HLS" | "DASH", ReactNode>>;
};

const dvrSourceSchema = z.object({
	renditions: liveChannelPlanSchema.shape.renditions,
	muxings: liveChannelPlanSchema.shape.muxings,
	dvbSubtitles: liveChannelPlanSchema.shape.dvbSubtitles,
});
/** Use the same segment-list identities as plan validation and channel details. */
export function manifestLegs(
	state: LiveWizardState,
	kind: "HLS" | "DASH",
): DvrLeg[] {
	const plan = buildLiveChannelPlan(state);
	const source = dvrSourceSchema.safeParse(plan);
	const slot = kind === "HLS" ? "hls" : "dash";
	const key = state.manifests[slot].key ?? slot;
	const manifest = liveChannelPlanSchema.shape.liveManifests.element.safeParse(
		plan.liveManifests.find((row) => row.kind === kind && row.key === key),
	);
	return source.success && manifest.success
		? liveManifestSegmentLists(source.data, manifest.data)
		: [];
}

function numberOrUndefined(raw: string): number | undefined {
	return raw === "" ? undefined : Number(raw);
}

/** Placement modes whose interval the schema refine REQUIRES. */
const PDT_INTERVAL_MODES = new Set<LivePdtPlacementMode>([
	"SEGMENTS_INTERVAL",
	"SECONDS_INTERVAL",
]);

/** Canonical enum order — the emitted list is sorted so it stays stable. */
const markerNames: Record<LiveHlsMarkerType, string> = {
	EXT_X_DATERANGE: "#EXT-X-DATERANGE",
	EXT_X_CUE_OUT_IN: "#EXT-X-CUE-OUT / #EXT-X-CUE-IN",
	EXT_OATCLS_SCTE35: "#EXT-OATCLS-SCTE35",
	EXT_X_SPLICEPOINT_SCTE35: "#EXT-X-SPLICEPOINT-SCTE35",
	EXT_X_SCTE35: "#EXT-X-SCTE35",
};
const markerHints = {
	EXT_X_DATERANGE: "wizardGuide.dates",
	EXT_X_CUE_OUT_IN: "wizardGuide.cues",
	EXT_OATCLS_SCTE35: "wizardGuide.oatcls",
	EXT_X_SPLICEPOINT_SCTE35: "wizardGuide.splice",
	EXT_X_SCTE35: "wizardGuide.scteTag",
} as const;

const HLS_MARKER_TYPES: LiveHlsMarkerType[] = [
	"EXT_X_CUE_OUT_IN",
	"EXT_OATCLS_SCTE35",
	"EXT_X_SPLICEPOINT_SCTE35",
	"EXT_X_DATERANGE",
	"EXT_X_SCTE35",
];

function ManifestCard({
	kind,
	selected,
	label,
	children,
}: {
	kind: "HLS" | "DASH" | "PRIMARY";
	selected?: "HLS" | "DASH";
	label?: string;
	children: ReactNode;
}) {
	return !selected || kind === selected ? (
		<fieldset
			aria-label={label}
			className="min-w-0 rounded-md border border-zinc-800 p-3"
		>
			{children}
		</fieldset>
	) : null;
}

export function LiveManifestsSection({
	relay = false,
	state,
	onPatch,
	manifestKind,
	idPrefix = "lw",
	outputSettings,
}: ManifestsSectionProps) {
	const { t } = useT();
	const hls = state.manifests.hls;
	const dash = state.manifests.dash;
	const patchHls = (partial: Partial<typeof hls>) =>
		onPatch({ manifests: { ...state.manifests, hls: { ...hls, ...partial } } });
	const pdt = hls.programDateTimeSettings;
	const patchPdt = (partial: Partial<LivePdtSettingsState>) =>
		patchHls({
			programDateTimeSettings: collapseGroup({ ...pdt, ...partial }),
		});
	const placementMode = pdt?.placement?.mode;
	const patchPlacementMode = (raw: string) =>
		patchPdt({
			placement:
				raw === ""
					? undefined
					: {
							mode: raw as LivePdtPlacementMode,
							// The interval only means anything for the *_INTERVAL modes.
							...(PDT_INTERVAL_MODES.has(raw as LivePdtPlacementMode) &&
							pdt?.placement?.interval !== undefined
								? { interval: pdt.placement.interval }
								: {}),
						},
		});
	const [editTags, setEditTags] = useState(false);
	const showHls =
		hls.enabled || state.manifests.additionalHls?.some((item) => item.enabled);
	const showDash =
		dash.enabled ||
		state.manifests.additionalDash?.some((item) => item.enabled);
	const markerOptions = state.adMarkerOptions;
	const effectiveTags: LiveHlsMarkerType[] = markerOptions?.hlsMarkerTypes ?? [
		"EXT_X_DATERANGE",
	];
	const showMarkers =
		showHls ||
		showDash ||
		state.scte35AdMarkers ||
		state.output.kind !== "LIVE_MEDIA_INGEST";
	const patchMarkerOptions = (partial: Partial<LiveAdMarkerOptionsState>) =>
		onPatch({
			adMarkerOptions: collapseGroup({ ...markerOptions, ...partial }),
		});
	const toggleMarkerType = (type: LiveHlsMarkerType, on: boolean) => {
		const current = effectiveTags;
		const next = HLS_MARKER_TYPES.filter((candidate) =>
			candidate === type ? on : current.includes(candidate),
		);
		// Empty ⇒ unset ⇒ the C14 default [EXT_X_DATERANGE] (schema .min(1)).
		patchMarkerOptions({
			hlsMarkerTypes: next.length > 0 ? next : undefined,
		});
	};
	const patchDash = (partial: Partial<typeof dash>) =>
		onPatch({
			manifests: { ...state.manifests, dash: { ...dash, ...partial } },
		});

	return (
		<div className="space-y-4">
			<ManifestCard
				kind="HLS"
				selected={manifestKind}
				label={t("liveOutputs.manifestSettings", { kind: "HLS" })}
			>
				<label
					htmlFor={`${idPrefix}-hls-enabled`}
					className="flex items-center gap-2 font-medium text-sm text-zinc-200"
				>
					<input
						id={`${idPrefix}-hls-enabled`}
						type="checkbox"
						className="h-4 w-4 accent-emerald-600"
						checked={hls.enabled}
						onChange={(e) => patchHls({ enabled: e.target.checked })}
					/>
					{t("ui.hlsManifest")}
				</label>
				{hls.enabled ? (
					<div className="mt-3 space-y-3">
						<div className="grid min-w-0 grid-cols-1 items-start gap-3 @min-[34rem]/wizard:grid-cols-2">
							<Field
								label={t("ui.manifestName")}
								htmlFor={`${idPrefix}-hls-mname`}
								help={t("uiX.emptyStreamM3u8")}
							>
								<Input
									id={`${idPrefix}-hls-mname`}
									value={hls.manifestName}
									onChange={(e) => patchHls({ manifestName: e.target.value })}
								/>
							</Field>
							{outputSettings?.HLS}
							{state.drm?.length || hls.drmKind ? (
								<Field
									label={t("liveProtection.encryption")}
									htmlFor={`${idPrefix}-hls-drm`}
								>
									<SelectNative
										id={`${idPrefix}-hls-drm`}
										value={hls.drmKind ?? ""}
										onChange={(e) =>
											patchHls({
												drmKind:
													e.target.value === ""
														? undefined
														: (e.target.value as "CENC" | "FAIRPLAY" | "SPEKE"),
											})
										}
									>
										<option value="">{t("liveProtection.clear")}</option>
										{[
											...new Set([
												...(state.drm ?? []).map((d) => d.kind),
												...(hls.drmKind ? [hls.drmKind] : []),
											]),
										].map((kind) => (
											<option key={kind} value={kind}>
												{kind}
											</option>
										))}
									</SelectNative>
								</Field>
							) : null}
							<Field
								label={t("ui.timeshiftDvrWindowS")}
								htmlFor={`${idPrefix}-hls-timeshift`}
								help={t(
									relay
										? "live.setup.relayWindow"
										: "uiX.hlsTimeshiftDefaultHelp",
								)}
								error={
									relay && !relayWindowSupported(state)
										? t("live.setup.relayWindow")
										: undefined
								}
							>
								<Input
									id={`${idPrefix}-hls-timeshift`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={hls.timeshift ?? ""}
									onChange={(e) =>
										patchHls({ timeshift: numberOrUndefined(e.target.value) })
									}
								/>
							</Field>
						</div>
						<DvrGauge
							variant="note"
							label={t("ui.hlsDvrBudgetC8")}
							tooltip={t("uiX.dvrBudgetTooltip")}
							timeshiftSec={hls.timeshift}
							legs={manifestLegs(state, "HLS")}
						/>
						<div className="grid min-w-0 grid-cols-1 items-start gap-3 @min-[34rem]/wizard:grid-cols-2">
							<Field
								label={t("ui.liveEdgeOffsetS")}
								htmlFor={`${idPrefix}-hls-edge`}
								help={`${t("uiX.hlsLiveEdgeOffsetTooltip")} ${t("uiX.hlsLiveEdgeOffsetDefaultHint")}`}
							>
								<Input
									id={`${idPrefix}-hls-edge`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={hls.liveEdgeOffset ?? ""}
									onChange={(e) =>
										patchHls({
											liveEdgeOffset: numberOrUndefined(e.target.value),
										})
									}
								/>
							</Field>
							<Field
								label={t("ui.audioGroupId")}
								htmlFor={`${idPrefix}-hls-group`}
								help={t("uiX.emptyAudio")}
							>
								<Input
									id={`${idPrefix}-hls-group`}
									className="w-48 max-w-full"
									value={hls.audioGroupId}
									onChange={(e) => patchHls({ audioGroupId: e.target.value })}
								/>
							</Field>
						</div>
						<div className="grid min-w-0 items-start gap-3 @min-[28rem]/wizard:grid-cols-2 @min-[42rem]/wizard:grid-cols-3">
							<Field
								label={t("ui.audioLanguage")}
								htmlFor={`${idPrefix}-hls-lang`}
								help={t("uiX.emptyEnLang")}
							>
								<Input
									id={`${idPrefix}-hls-lang`}
									className="w-32 max-w-full"
									value={hls.audioLanguage}
									onChange={(e) => patchHls({ audioLanguage: e.target.value })}
								/>
							</Field>
							<Field
								label={t("ui.videoMuxingPin")}
								htmlFor={`${idPrefix}-hls-vpin`}
								help={t("ui.pinOneFamilyWhenRenditionsCarryFmp4")}
							>
								<SelectNative
									id={`${idPrefix}-hls-vpin`}
									value={hls.videoMuxingKind}
									onChange={(e) =>
										patchHls({
											videoMuxingKind: e.target
												.value as typeof hls.videoMuxingKind,
										})
									}
								>
									<option value="">{t("ui.allLegs")}</option>
									<option value="FMP4">fMP4</option>
									<option value="TS">{t("ui.ts")}</option>
								</SelectNative>
							</Field>
							<Field
								label={t("ui.audioMuxingPin")}
								htmlFor={`${idPrefix}-hls-apin`}
								help={t("ui.sameForAudioLegs")}
							>
								<SelectNative
									id={`${idPrefix}-hls-apin`}
									value={hls.audioMuxingKind}
									onChange={(e) =>
										patchHls({
											audioMuxingKind: e.target
												.value as typeof hls.audioMuxingKind,
										})
									}
								>
									<option value="">{t("ui.allLegs")}</option>
									<option value="FMP4">fMP4</option>
									<option value="TS">{t("ui.ts")}</option>
								</SelectNative>
							</Field>
						</div>
						<Field
							label={t("wizard.closedCaptions")}
							htmlFor={`${idPrefix}-hls-captions`}
							help={relay ? t("live.setup.relayTags") : undefined}
						>
							{relay ? (
								<SelectNative
									id={`${idPrefix}-hls-captions`}
									value={hls.closedCaptions || "NONE"}
									onChange={() => patchHls({ closedCaptions: "NONE" })}
								>
									{hls.closedCaptions && hls.closedCaptions !== "NONE" ? (
										<option disabled value={hls.closedCaptions}>
											{hls.closedCaptions}
										</option>
									) : null}
									<option value="NONE">NONE</option>
								</SelectNative>
							) : (
								<Input
									id={`${idPrefix}-hls-captions`}
									placeholder="NONE"
									value={hls.closedCaptions ?? ""}
									onChange={(e) => patchHls({ closedCaptions: e.target.value })}
								/>
							)}
						</Field>
						<label
							htmlFor={`${idPrefix}-hls-pdt`}
							className="flex items-center gap-2 text-sm text-zinc-300"
						>
							<input
								id={`${idPrefix}-hls-pdt`}
								type="checkbox"
								className="h-4 w-4 accent-emerald-600"
								checked={hls.insertProgramDateTime}
								onChange={(e) =>
									patchHls({ insertProgramDateTime: e.target.checked })
								}
							/>
							{t("ui.insertExtXProgramDateTimeTags")}
						</label>
						{hls.insertProgramDateTime || pdt ? (
							<div className="rounded-md border border-zinc-800 p-3">
								<div className="flex items-center gap-1.5">
									<h4 className="font-medium text-xs text-zinc-300">
										{t("ui.programDateTimeSettings")}
									</h4>
									<HelpOverlay
										label={t("uiX.moreInformationFor", {
											label: t("ui.programDateTimeSettings"),
										})}
									>
										{t("ui.whereThePdtWallClockComesFrom")}{" "}
										<code>clockSynchronizationMode</code>{" "}
										{t("ui.whenBothAreSetMismatchedModesFail")}
									</HelpOverlay>
								</div>
								<div className="mt-3 grid min-w-0 items-start gap-3 @min-[32rem]/wizard:grid-cols-2 @min-[44rem]/wizard:grid-cols-3">
									<Field
										label={t("ui.pdtSource")}
										htmlFor={`${idPrefix}-hls-pdt-source`}
										help={t("ui.systemClockTheEncoderClockEmbeddedTimestamps")}
									>
										<SelectNative
											id={`${idPrefix}-hls-pdt-source`}
											value={pdt?.source ?? ""}
											onChange={(e) =>
												patchPdt({
													source:
														(e.target
															.value as LivePdtSettingsState["source"]) ||
														undefined,
												})
											}
										>
											<option value="">{t("ui.default")}</option>
											<option value="SYSTEM_CLOCK">SYSTEM_CLOCK</option>
											<option value="EMBEDDED">EMBEDDED</option>
										</SelectNative>
									</Field>
									<Field
										label={t("ui.placementMode")}
										htmlFor={`${idPrefix}-hls-pdt-mode`}
										help={t("ui.oncePerPlaylistWritesOneTagPer")}
									>
										<SelectNative
											id={`${idPrefix}-hls-pdt-mode`}
											value={placementMode ?? ""}
											onChange={(e) => patchPlacementMode(e.target.value)}
										>
											<option value="">{t("ui.default")}</option>
											<option value="ONCE_PER_PLAYLIST">
												ONCE_PER_PLAYLIST
											</option>
											<option value="SEGMENTS_INTERVAL">
												SEGMENTS_INTERVAL
											</option>
											<option value="SECONDS_INTERVAL">SECONDS_INTERVAL</option>
										</SelectNative>
									</Field>
									{placementMode && PDT_INTERVAL_MODES.has(placementMode) ? (
										<Field
											label={
												placementMode === "SEGMENTS_INTERVAL"
													? t("ui.intervalSegments")
													: t("ui.intervalSeconds")
											}
											htmlFor={`${idPrefix}-hls-pdt-interval`}
											error={
												pdt?.placement?.interval === undefined
													? t("uiX.intervalRequiredFor", {
															mode: placementMode,
														})
													: undefined
											}
											help={t("ui.howOftenTheTagRepeats")}
										>
											<Input
												id={`${idPrefix}-hls-pdt-interval`}
												type="number"
												className={COMPACT_NUMBER_INPUT_CLASS}
												value={pdt?.placement?.interval ?? ""}
												onChange={(e) =>
													patchPdt({
														placement: {
															mode: placementMode,
															...(e.target.value === ""
																? {}
																: { interval: Number(e.target.value) }),
														},
													})
												}
											/>
										</Field>
									) : null}
								</div>
							</div>
						) : null}
						<LiveManifestDetailEditor
							kind="HLS"
							idBase={`${idPrefix}-hls-detail`}
							state={state}
							value={hls}
							onChange={(next) => patchHls(next)}
						/>
					</div>
				) : null}
			</ManifestCard>

			<ManifestCard
				kind="DASH"
				selected={manifestKind}
				label={t("liveOutputs.manifestSettings", { kind: "DASH" })}
			>
				<label
					htmlFor={`${idPrefix}-dash-enabled`}
					className="flex items-center gap-2 font-medium text-sm text-zinc-200"
				>
					<input
						id={`${idPrefix}-dash-enabled`}
						type="checkbox"
						className="h-4 w-4 accent-emerald-600"
						checked={dash.enabled}
						onChange={(e) => patchDash({ enabled: e.target.checked })}
					/>
					{t("ui.dashManifest")}
				</label>
				{dash.enabled ? (
					<div className="mt-3 space-y-3">
						<div className="grid min-w-0 grid-cols-1 items-start gap-3 @min-[34rem]/wizard:grid-cols-2">
							<Field
								label={t("ui.manifestName")}
								htmlFor={`${idPrefix}-dash-mname`}
								help={t("uiX.emptyStreamMpd")}
							>
								<Input
									id={`${idPrefix}-dash-mname`}
									value={dash.manifestName}
									onChange={(e) => patchDash({ manifestName: e.target.value })}
								/>
							</Field>
							{outputSettings?.DASH}
							{state.drm?.length || dash.drmKind ? (
								<Field
									label={t("liveProtection.encryption")}
									htmlFor={`${idPrefix}-dash-drm`}
								>
									<SelectNative
										id={`${idPrefix}-dash-drm`}
										value={dash.drmKind ?? ""}
										onChange={(e) =>
											patchDash({
												drmKind:
													e.target.value === ""
														? undefined
														: (e.target.value as "CENC" | "FAIRPLAY" | "SPEKE"),
											})
										}
									>
										<option value="">{t("liveProtection.clear")}</option>
										{[
											...new Set([
												...(state.drm ?? []).map((d) => d.kind),
												...(dash.drmKind ? [dash.drmKind] : []),
											]),
										].map((kind) => (
											<option key={kind} value={kind}>
												{kind}
											</option>
										))}
									</SelectNative>
								</Field>
							) : null}
							<Field
								label={t("ui.timeshiftDvrWindowS")}
								htmlFor={`${idPrefix}-dash-timeshift`}
								help={t("ui.emptyNoDvrWindowLiveEdgeOnly")}
							>
								<Input
									id={`${idPrefix}-dash-timeshift`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={dash.timeshift ?? ""}
									onChange={(e) =>
										patchDash({ timeshift: numberOrUndefined(e.target.value) })
									}
								/>
							</Field>
						</div>
						<DvrGauge
							variant="note"
							label={t("ui.dashDvrBudgetC8")}
							tooltip={t("uiX.dvrBudgetTooltip")}
							timeshiftSec={dash.timeshift}
							legs={manifestLegs(state, "DASH")}
						/>
						<div className="grid min-w-0 items-start gap-3 @min-[28rem]/wizard:grid-cols-2 @min-[42rem]/wizard:grid-cols-3">
							<Field
								label={t("ui.representationType")}
								htmlFor={`${idPrefix}-dash-rep`}
								help={t("ui.segmenttemplateVsSegmenttimeline")}
							>
								<SelectNative
									id={`${idPrefix}-dash-rep`}
									value={dash.representationType}
									onChange={(e) =>
										patchDash({
											representationType: e.target
												.value as typeof dash.representationType,
										})
									}
								>
									<option value="TEMPLATE">TEMPLATE</option>
									<option value="TIMELINE">TIMELINE</option>
								</SelectNative>
							</Field>
							<Field
								label={t("ui.liveEdgeOffsetS")}
								htmlFor={`${idPrefix}-dash-edge`}
								tooltip={t("uiX.liveEdgeOffsetTooltip")}
							>
								<Input
									id={`${idPrefix}-dash-edge`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={dash.liveEdgeOffset ?? ""}
									onChange={(e) =>
										patchDash({
											liveEdgeOffset: numberOrUndefined(e.target.value),
										})
									}
								/>
							</Field>
							<Field
								label={t("ui.audioLanguage")}
								htmlFor={`${idPrefix}-dash-lang`}
								help={t("uiX.emptyEnLang")}
							>
								<Input
									id={`${idPrefix}-dash-lang`}
									className="w-32 max-w-full"
									value={dash.audioLanguage}
									onChange={(e) => patchDash({ audioLanguage: e.target.value })}
								/>
							</Field>
						</div>
						<div className="grid min-w-0 items-start gap-3 @min-[28rem]/wizard:grid-cols-2 @min-[42rem]/wizard:grid-cols-3">
							<Field
								label={t("ui.suggestedPresentationDelayMs")}
								htmlFor={`${idPrefix}-dash-spd`}
								help={t("ui.unsetNotWrittenToTheMpd")}
							>
								<Input
									id={`${idPrefix}-dash-spd`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={dash.suggestedPresentationDelay ?? ""}
									onChange={(e) =>
										patchDash({
											suggestedPresentationDelay: numberOrUndefined(
												e.target.value,
											),
										})
									}
								/>
							</Field>
							<Field
								label={t("ui.minimumUpdatePeriodMs")}
								htmlFor={`${idPrefix}-dash-mup`}
								help={t("ui.unsetApiDefaultsToTheSegmentDuration")}
							>
								<Input
									id={`${idPrefix}-dash-mup`}
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={dash.minimumUpdatePeriod ?? ""}
									onChange={(e) =>
										patchDash({
											minimumUpdatePeriod: numberOrUndefined(e.target.value),
										})
									}
								/>
							</Field>
							<Field
								label={t("ui.availabilityStartTime")}
								htmlFor={`${idPrefix}-dash-astm`}
							>
								<SelectNative
									id={`${idPrefix}-dash-astm`}
									value={dash.availabilityStartTimeMode}
									onChange={(e) =>
										patchDash({
											availabilityStartTimeMode: e.target
												.value as typeof dash.availabilityStartTimeMode,
										})
									}
								>
									<option value="">{t("ui.default")}</option>
									<option value="ON_FIRST_SEGMENT">ON_FIRST_SEGMENT</option>
									<option value="ON_STREAM_INGEST">ON_STREAM_INGEST</option>
								</SelectNative>
							</Field>
						</div>
						<LiveManifestDetailEditor
							kind="DASH"
							idBase={`${idPrefix}-dash-detail`}
							state={state}
							value={dash}
							onChange={(next) => patchDash(next)}
						/>
					</div>
				) : null}
			</ManifestCard>

			{showMarkers ? (
				<ManifestCard kind="PRIMARY" selected={manifestKind}>
					<CheckboxField
						id={`${idPrefix}-scte35`}
						label={t("ui.enableScte35AdMarkers")}
						checked={state.scte35AdMarkers}
						onChange={(checked) => onPatch({ scte35AdMarkers: checked })}
						help={
							<>
								{t("ui.outputsScte35MarkersSoAnInserted")}{" "}
								<code>{t("ui.extXDaterange")}</code>{" "}
								{t("ui.playlistTagsAreWrittenAtTheManifest")}{" "}
								<code>{t("ui.emsg")}</code> {t("ui.carrierIsFmp4OnlyTsHasNo")}
							</>
						}
					/>
					{state.scte35AdMarkers && (
						<div className="mt-3 space-y-4">
							{showHls && (
								<div className="space-y-3 border-zinc-800 border-t pt-3">
									<h4 className="font-medium text-sm text-zinc-200">
										{t("wizardGuide.hlsTags")}
									</h4>
									<div className="flex flex-wrap items-baseline gap-2 text-sm">
										<code className="min-w-0 wrap-anywhere">
											{effectiveTags.map((tag) => markerNames[tag]).join(" · ")}
										</code>
										{!markerOptions?.hlsMarkerTypes && (
											<span className="text-xs text-zinc-400">
												{t("wizardGuide.defaults")}
											</span>
										)}
										<button
											className="ml-auto text-emerald-400 text-xs hover:underline"
											type="button"
											aria-expanded={editTags}
											onClick={() => setEditTags((v) => !v)}
										>
											{t("wizardGuide.changeFormat")}
										</button>
									</div>
									{editTags && (
										<div className="space-y-2 rounded-md border border-zinc-800 p-3">
											{HLS_MARKER_TYPES.map((type) => (
												<label
													key={type}
													className="flex items-start gap-2 text-xs text-zinc-300"
												>
													<input
														id={`lw-scte-type-${type}`}
														type="checkbox"
														checked={effectiveTags.includes(type)}
														onChange={(e) =>
															toggleMarkerType(type, e.target.checked)
														}
														className="mt-0.5 size-4 shrink-0 accent-emerald-600"
													/>
													<span className="min-w-0">
														<code className="wrap-anywhere">
															{markerNames[type]}
														</code>
														<span className="ml-2 text-zinc-400">
															{t(markerHints[type])}
														</span>
													</span>
												</label>
											))}
											<p className="text-xs text-zinc-400">
												{t("wizardGuide.lastTag")} {t("wizardGuide.checkTags")}
											</p>
											<button
												type="button"
												className="text-emerald-400 text-xs hover:underline"
												onClick={() =>
													patchMarkerOptions({ hlsMarkerTypes: undefined })
												}
											>
												{t("wizardGuide.defaultTags")}
											</button>
										</div>
									)}
									<CheckboxField
										id={`${idPrefix}-scte-preannounce`}
										checked={markerOptions?.hlsDisablePreannouncing === true}
										onChange={(checked) =>
											patchMarkerOptions({
												hlsDisablePreannouncing: checked ? true : undefined,
											})
										}
										label={t("ui.disablePreAnnouncing")}
										help={t("ui.byDefaultAMarkerAppearsInThe")}
									/>
								</div>
							)}
							{showDash && (
								<Collapsible
									summary={[
										t("uiX.dashSignalling"),
										t(
											markerOptions?.dashPeriodOption === "MULTI_PERIOD"
												? "wizardGuide.multiPeriod"
												: "wizardGuide.singlePeriod",
										),
										markerOptions?.dashEventStreamSignalling ?? "XML_BIN",
									].join(" · ")}
								>
									<div className="mt-3 grid min-w-0 items-start gap-3 @min-[34rem]/wizard:grid-cols-2">
										<Field
											label={t("ui.periodOption")}
											htmlFor={`${idPrefix}-scte-period`}
											help={t("ui.singlePeriodKeepsOneContinuousPeriodMulti")}
										>
											<SelectNative
												id={`${idPrefix}-scte-period`}
												value={markerOptions?.dashPeriodOption ?? ""}
												onChange={(e) =>
													patchMarkerOptions({
														dashPeriodOption:
															(e.target
																.value as LiveAdMarkerOptionsState["dashPeriodOption"]) ||
															undefined,
													})
												}
											>
												<option value="">{t("ui.defaultSinglePeriod")}</option>
												<option value="SINGLE_PERIOD">SINGLE_PERIOD</option>
												<option value="MULTI_PERIOD">MULTI_PERIOD</option>
											</SelectNative>
										</Field>
										<Field
											label={t("ui.eventStreamSignalling")}
											htmlFor={`${idPrefix}-scte-eventstream`}
											help={t("ui.xmlBinCarriesTheBinarySpliceInfo")}
										>
											<SelectNative
												id={`${idPrefix}-scte-eventstream`}
												value={markerOptions?.dashEventStreamSignalling ?? ""}
												onChange={(e) =>
													patchMarkerOptions({
														dashEventStreamSignalling:
															(e.target
																.value as LiveAdMarkerOptionsState["dashEventStreamSignalling"]) ||
															undefined,
													})
												}
											>
												<option value="">{t("ui.defaultXmlBin")}</option>
												<option value="XML">XML</option>
												<option value="XML_BIN">XML_BIN</option>
											</SelectNative>
										</Field>
									</div>
								</Collapsible>
							)}
						</div>
					)}
				</ManifestCard>
			) : null}

			{!manifestKind &&
			![
				hls,
				dash,
				...(state.manifests.additionalHls ?? []),
				...(state.manifests.additionalDash ?? []),
			].some((manifest) => manifest.enabled) ? (
				<p role="alert" className="text-amber-400 text-xs">
					{t("ui.aChannelWithoutAManifestHasNo")}
				</p>
			) : null}
		</div>
	);
}
