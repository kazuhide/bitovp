"use client";

import {
	Fmp4CompatibilityFields,
	StreamConditionsModeField,
} from "@/app/vod/new/packaging-compatibility-fields";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import {
	collapseGroup,
	ingestInputPath,
	type LiveInputSelection,
	type LiveMuxingOptions,
	type LiveWizardState,
} from "./build-live-plan";
import { liveStorageOptionsAvailable } from "./live-rendition-options";

/** Source selection stays with the rendition's codec settings. */
export function LiveInputFields({
	idBase,
	state,
	input,
	audio = false,
	onInputChange,
}: {
	idBase: string;
	state: LiveWizardState;
	input?: LiveInputSelection;
	audio?: boolean;
	onInputChange: (input: LiveInputSelection | undefined) => void;
}) {
	const { locale, t } = useT();
	const relativeMode = audio ? "AUDIO_RELATIVE" : "VIDEO_RELATIVE";
	const relative = input?.selectionMode === relativeMode;
	const selectionModes = ["AUTO", "POSITION_ABSOLUTE", relativeMode] as const;
	const patchInput = (patch: Partial<LiveInputSelection>) => {
		// Editing a shared imported selection detaches only this rendition.
		const { key: _key, ...values } = input ?? {};
		onInputChange(collapseGroup({ ...values, ...patch }));
	};
	return (
		<div className="space-y-3">
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<Field
					label={t("wizard.selectionMode")}
					htmlFor={`${idBase}-input-selection-mode`}
				>
					<SelectNative
						id={`${idBase}-input-selection-mode`}
						value={input?.selectionMode ?? ""}
						onChange={(event) => {
							const selectionMode = selectionModes.find(
								(mode) => mode === event.currentTarget.value,
							);
							const resetPosition =
								selectionMode === "AUTO" ||
								(selectionMode === relativeMode) !== relative;
							patchInput({
								selectionMode,
								...(resetPosition ? { position: undefined } : {}),
							});
						}}
					>
						<option value="">{t("wizard.default")}</option>
						<option value="AUTO">
							{locale === "ja"
								? "トラックを自動選択"
								: "Select track automatically"}
						</option>
						<option value="POSITION_ABSOLUTE">
							{locale === "ja"
								? "全トラック内の位置"
								: "Position among all tracks"}
						</option>
						<option value={relativeMode}>
							{audio
								? locale === "ja"
									? "音声トラック内の位置"
									: "Position among audio tracks"
								: locale === "ja"
									? "映像トラック内の位置"
									: "Position among video tracks"}
						</option>
					</SelectNative>
				</Field>
				{input?.selectionMode !== "AUTO" && (
					<Field
						label={t("liveRendition.inputPosition")}
						htmlFor={`${idBase}-input-position`}
						help={
							relative
								? locale === "ja"
									? "同じ種類のトラック内で 0 から数えます。空欄は最初のトラックです。"
									: "Zero-based within this media type. Leave blank for the first track."
								: t("liveRendition.inputPositionHint")
						}
					>
						<Input
							id={`${idBase}-input-position`}
							type="number"
							min={0}
							step={1}
							placeholder={audio && !relative ? "1" : "0"}
							value={input?.position ?? ""}
							onChange={(event) =>
								patchInput({
									position:
										event.target.value === ""
											? undefined
											: Number(event.target.value),
								})
							}
						/>
					</Field>
				)}
				<Field
					label={t("liveRendition.inputPath")}
					htmlFor={`${idBase}-input-path`}
					help={t("liveRendition.inputPathHint")}
				>
					<Input
						id={`${idBase}-input-path`}
						placeholder={ingestInputPath(state.inputKind)}
						value={input?.inputPath ?? ""}
						onChange={(event) =>
							patchInput({ inputPath: event.target.value || undefined })
						}
					/>
				</Field>
			</div>
		</div>
	);
}

/** Output paths and file naming are edited in the Packaging step. */
export function LiveMuxingFields({
	idBase,
	state,
	muxing,
	container,
	ownsContainer = true,
	conditionalTracks,
	alignVideoTimestamps = false,
	onSegmentLengthChange,
	onMuxingChange,
}: {
	idBase: string;
	state: LiveWizardState;
	muxing?: LiveMuxingOptions;
	container: "FMP4" | "CMAF" | "TS";
	ownsContainer?: boolean;
	conditionalTracks?: boolean;
	alignVideoTimestamps?: boolean;
	onSegmentLengthChange: (segmentLength: number) => void;
	onMuxingChange: (muxing: LiveMuxingOptions | undefined) => void;
}) {
	const { t } = useT();
	const storage = liveStorageOptionsAvailable(state);
	const patchMuxing = (patch: Partial<LiveMuxingOptions>) =>
		onMuxingChange(collapseGroup({ ...muxing, ...patch }));
	const namingField = (key: "segmentNamingTemplate" | "segmentNaming") => (
		<Field
			label={t(
				key === "segmentNaming"
					? "liveRendition.segmentNaming"
					: "liveRendition.segmentTemplate",
			)}
			htmlFor={`${idBase}-media-${key}`}
			help={t(
				key === "segmentNaming"
					? "liveRendition.segmentNamingHint"
					: "liveRendition.segmentTemplateHint",
			)}
		>
			<Input
				id={`${idBase}-media-${key}`}
				value={muxing?.[key] ?? ""}
				disabled={
					key === "segmentNaming"
						? muxing?.segmentNamingTemplate !== undefined
						: muxing?.segmentNaming !== undefined
				}
				placeholder={`seg_${key === "segmentNamingTemplate" ? "{rand_chars:8}_" : ""}%number%.${container === "TS" ? "ts" : "m4s"}`}
				onChange={(event) =>
					patchMuxing({ [key]: event.target.value || undefined })
				}
			/>
		</Field>
	);
	return (
		<div className="space-y-3">
			{ownsContainer ? (
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					{storage ? namingField("segmentNamingTemplate") : null}
					<Field
						label={t("wizard.segmentLengthS")}
						htmlFor={`${idBase}-media-segmentLength`}
						hint={t("liveRendition.sharedSegmentLengthHint")}
					>
						<Input
							id={`${idBase}-media-segmentLength`}
							type="number"
							value={state.segmentLength}
							onChange={(event) =>
								onSegmentLengthChange(Math.max(0, Number(event.target.value)))
							}
						/>
					</Field>
					{storage ? namingField("segmentNaming") : null}
					{storage &&
					container === "FMP4" &&
					!muxing?.initSegmentNameTemplate ? (
						<Field
							label={t("liveRendition.initName")}
							htmlFor={`${idBase}-media-initSegmentName`}
						>
							<Input
								id={`${idBase}-media-initSegmentName`}
								placeholder="init.mp4"
								value={muxing?.initSegmentName ?? ""}
								onChange={(event) =>
									patchMuxing({
										initSegmentName: event.target.value || undefined,
									})
								}
							/>
						</Field>
					) : null}
				</div>
			) : null}
			{ownsContainer && container === "FMP4" ? (
				<Fmp4CompatibilityFields
					idBase={`${idBase}-media`}
					value={muxing ?? {}}
					allowInitTemplate={storage}
					alignVideoTimestamps={alignVideoTimestamps}
					onChange={patchMuxing}
				/>
			) : null}
			{ownsContainer && conditionalTracks ? (
				<StreamConditionsModeField
					id={`${idBase}-streamConditionsMode`}
					value={muxing?.streamConditionsMode}
					onChange={(streamConditionsMode) =>
						patchMuxing({ streamConditionsMode })
					}
				/>
			) : null}
			{storage && ownsContainer ? (
				<Field
					label={t("liveRendition.outputPath")}
					htmlFor={`${idBase}-media-path`}
					help={t("liveRendition.outputPathHint")}
				>
					<Input
						id={`${idBase}-media-path`}
						value={muxing?.path ?? ""}
						placeholder={t("wizard.default")}
						onChange={(event) =>
							patchMuxing({ path: event.target.value || undefined })
						}
					/>
				</Field>
			) : (
				<p className="text-xs text-zinc-500">
					{t(
						storage
							? "liveRendition.ownContainerRequired"
							: "liveRendition.storageRequired",
					)}
				</p>
			)}
			{muxing &&
			(!storage ||
				!ownsContainer ||
				(container !== "FMP4" && muxing.initSegmentName !== undefined)) ? (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => onMuxingChange(undefined)}
				>
					{t("liveRendition.clearMediaSettings")}
				</Button>
			) : null}
		</div>
	);
}
