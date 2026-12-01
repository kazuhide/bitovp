"use client";

import {
	type CredentialSummaryWire,
	isFileOnlyMuxingKind,
	isHeAac,
	isStandaloneDeliveryDrm,
	MUXING_CODEC_MATRIX,
	muxingKindCarriesAudio,
	outputKindHasAcl,
	physicalMuxingKind,
	supportsCencPlayReadyCustomAttributes,
	supportsFmp4SampleAesCodec,
	supportsProgressiveTsSampleAesCodec,
	VOD_DRM_MUXINGS,
	vodHlsAesMethodForMuxing,
} from "@bitovp/core";
import type { ReactNode, Ref } from "react";
import { AddMenu } from "@/components/ui/add-menu";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input, SelectNative } from "@/components/ui/input";
import type { Locale, MessageKey } from "@/lib/i18n";
import { type Translator, useT } from "@/lib/i18n/context";
import { reconcileAutomaticAudioPackaging } from "./automatic-audio-packaging";
import {
	audioKeys,
	audioMuxingRelPath,
	drmRequiresExplicitClearFile,
	protectedMuxingClearPath,
	subtitleKeys,
	videoKeys,
	videoMuxingRelPath,
	type WizardDrmRow,
	type WizardMuxing,
	type WizardMuxingKind,
	type WizardState,
	type WizardVideoCodec,
	wizardAudioLegs,
} from "./build-plan";
import { CMAF_CHUNK_FIELDS } from "./cmaf-fields";
import {
	blankDrmRow,
	type DrmAclPolicy,
	type DrmEntry,
	DrmRowEditor,
	drmEntriesFor,
	drmKindLabel,
	orphanDrmEntries,
} from "./drm-row-editor";
import { fileContainer } from "./file-output";
import {
	Fmp4CompatibilityFields,
	StreamConditionsModeField,
} from "./packaging-compatibility-fields";
import type { MuxingFormTarget } from "./plan-preview";
import { ProgressiveTsId3Editor } from "./progressive-ts-id3-editor";
import { TransportStreamFields } from "./transport-stream-fields";
import { muxingWithKind } from "./transport-track-keys";
import {
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
} from "./wizard-fields";

/**
 * Packaging step: one or more container outputs per rendition, with their
 * encryption (DRM) configured inline. MP4 byte-range HLS and fMP4 segments are
 * different muxing paths to the same manifest family — the kind select makes
 * that explicit instead of conflating them. DRM rows are keyed by the muxing
 * they protect, so they live right under that output.
 */

const VIDEO_KINDS: WizardMuxingKind[] = [
	"FMP4",
	"CMAF",
	"MP4",
	"TS",
	"WEBM",
	// Whole-file containers: one .ts / .mov / .webm per rendition, never a
	// manifest leg.
	"PROGRESSIVE_TS",
	"BROADCAST_TS",
	"MXF",
	"PROGRESSIVE_MOV",
	"PROGRESSIVE_WEBM",
];
// An audio rendition can be a `.ts` file of its own; the `.mov` and `.webm`
// files are offered to video rows, which carry their audio.
const AUDIO_KINDS: WizardMuxingKind[] = [
	"FMP4",
	"CMAF",
	"MP4",
	"TS",
	"PACKED_AUDIO",
	"SEGMENTED_RAW",
	"PROGRESSIVE_TS",
	"BROADCAST_TS",
];

const KIND_LABEL: Partial<Record<WizardMuxingKind, MessageKey>> = {
	PROGRESSIVE_TS: "vodTimeline.singleTs",
	BROADCAST_TS: "transportStream.broadcastFile",
	MXF: "transportStream.xdcamFile",
	PROGRESSIVE_MOV: "vodTimeline.singleMov",
	PROGRESSIVE_WEBM: "vodTimeline.singleWebm",
	PACKED_AUDIO: "vodFlow.packedAudio",
	SEGMENTED_RAW: "vodFlow.segmentedRaw",
};
const SUBTITLE_KINDS: WizardMuxingKind[] = ["CHUNKED_TEXT", "TEXT"];

export function muxingFieldLabel(
	path: string,
	locale: Locale,
	t: Translator,
): string {
	switch (path) {
		case "fragmentDuration":
			return t("wizard.fragmentDurationMs");
		case "minimumFragmentDuration":
			return locale === "ja"
				? "最小フラグメント長 (秒)"
				: "Minimum fragment duration (s)";
		case "segmentLength":
			return t("wizard.segmentLengthS");
		case "destination.path":
			return t("wizard.destinationPath");
		case "filename":
			return t("wizard.filename");
		default:
			return path;
	}
}

/**
 * The containers offered for a video rendition of this codec.
 *
 * CMAF keeps its H.264-only rule. The whole-file kinds are read off
 * `MUXING_CODEC_MATRIX` — the table the validator refuses mismatches with — so
 * the picker does not offer a pairing the preview is certain to reject: the
 * `.ts` and `.mov` files on H.264 and H.265 rows, the `.webm` file on VP9 and AV1. The
 * streaming kinds are deliberately NOT filtered through the matrix: that would
 * change what existing rows are offered, which is not this change's to decide.
 */
function videoKindsFor(
	codec: WizardVideoCodec | undefined,
): WizardMuxingKind[] {
	// The plan spells both HEVC encoders "H265".
	const planCodec =
		codec === undefined ? "H264" : codec === "H265V2" ? "H265" : codec;
	if (planCodec === "H262") return ["MXF"];
	return VIDEO_KINDS.filter((kind) =>
		kind === "CMAF"
			? planCodec === "H264"
			: isFileOnlyMuxingKind(kind)
				? MUXING_CODEC_MATRIX[kind].includes(planCodec)
				: true,
	);
}

const FMP4_FIELDS: OptionFieldSpec[] = [
	{
		key: "segmentNamingTemplate",
		labelKey: "wizard.segmentNamingTemplate",
		control: "text",
		hintKey: "wizard.segmentNamingTemplateHint",
	},
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.default6",
	},
	{
		key: "segmentNaming",
		labelKey: "wizard.segmentNaming",
		control: "text",
		hintKey: "wizard.defaultSegmentNumberM4s",
	},
	{
		key: "initSegmentName",
		labelKey: "wizard.initSegment",
		control: "text",
		hintKey: "wizard.defaultInitMp4",
	},
];

const MP4_FIELDS: OptionFieldSpec[] = [
	{
		key: "filename",
		labelKey: "wizard.filename",
		control: "text",
		hintKey: "wizard.requiredEGVideoMp4VideoIsmv",
	},
	{
		key: "fragmentDuration",
		labelKey: "wizard.fragmentDurationMs",
		control: "num",
		hintKey: "wizard.setWithManifestTypeForFragmentedMp4",
	},
	{
		key: "manifestType",
		labelKey: "wizard.manifestType",
		control: { options: ["HLS_BYTE_RANGES", "SMOOTH", "DASH_ON_DEMAND"] },
	},
	{
		key: "dolbyVisionTrackSampleEntryName",
		labelKey: "wizard.dolbyvisionBox",
		control: { options: ["DVHE", "DVH1"] },
		hintKey: "wizard.dvTrackSignalingOnTheMp4Box",
	},
];

const TS_FIELDS: OptionFieldSpec[] = [
	{
		key: "segmentNamingTemplate",
		labelKey: "wizard.segmentNamingTemplate",
		control: "text",
		hintKey: "wizard.segmentNamingTemplateHint",
	},
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.default6",
	},
	{
		key: "segmentNaming",
		labelKey: "wizard.segmentNaming",
		control: "text",
		hintKey: "wizard.defaultSegNumberTs",
	},
];

const PACKED_AUDIO_FIELDS: OptionFieldSpec[] = [
	...TS_FIELDS.map((field) =>
		field.key === "segmentNaming" ? { ...field, hintKey: undefined } : field,
	),
	{ key: "startOffset", labelKey: "wizard.startOffsetS", control: "num" },
];

const SEGMENTED_RAW_FIELDS: OptionFieldSpec[] = [
	{ key: "name", labelKey: "common.name", control: "text" },
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.default6",
	},
	{
		key: "segmentNaming",
		labelKey: "wizard.segmentNaming",
		control: "text",
		hintKey: "vodFlow.segmentedRawNaming",
	},
];

const WEBM_FIELDS: OptionFieldSpec[] = [
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.default6",
	},
	{
		key: "segmentNaming",
		labelKey: "wizard.segmentNaming",
		control: "text",
		hintKey: "wizard.defaultSegNumberChk",
	},
	{
		key: "initSegmentName",
		labelKey: "wizard.initSegment",
		control: "text",
		hintKey: "wizard.defaultInitHdr",
	},
	{
		key: "segmentNamingTemplate",
		labelKey: "wizard.segmentNamingTemplate",
		control: "text",
		hintKey: "wizard.segmentNamingTemplateHint",
	},
	{
		key: "initSegmentNameTemplate",
		labelKey: "wizard.initSegmentNameTemplate",
		control: "text",
	},
];

/**
 * One whole `.ts` file. Neither number has a default in this app — an empty
 * field leaves the choice to the encoder, and the hints say exactly that
 * rather than name a value nobody here has measured.
 */
const PROGRESSIVE_TS_FIELDS: OptionFieldSpec[] = [
	{
		key: "filename",
		labelKey: "wizard.filename",
		control: "text",
		hintKey: "wizard.defaultOutputTs",
	},
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.encoderDefaultWhenEmpty",
	},
	{
		key: "startOffset",
		labelKey: "wizard.startOffsetS",
		control: "num",
		hintKey: "wizard.startOffsetHint",
	},
];

const PROGRESSIVE_MOV_FIELDS: OptionFieldSpec[] = [
	{
		key: "filename",
		labelKey: "wizard.filename",
		control: "text",
		hintKey: "wizard.defaultOutputMov",
	},
];

const PROGRESSIVE_WEBM_FIELDS: OptionFieldSpec[] = [
	{
		key: "filename",
		labelKey: "wizard.filename",
		control: "text",
		hintKey: "wizard.defaultOutputWebm",
	},
	{
		key: "manifestType",
		labelKey: "wizard.manifestType",
		control: { options: ["NONE", "DASH_ON_DEMAND"] },
	},
];

const CHUNKED_TEXT_FIELDS: OptionFieldSpec[] = [
	{
		key: "segmentLength",
		labelKey: "wizard.segmentLengthS",
		control: "num",
		hintKey: "wizard.default10",
	},
	{
		key: "segmentNaming",
		labelKey: "wizard.segmentNaming",
		control: "text",
		hintKey: "wizard.defaultEnWebvttSegNumberVtt",
	},
];

function fieldsFor(
	kind: WizardMuxingKind,
	progressive = false,
): OptionFieldSpec[] {
	switch (kind) {
		case "CMAF":
			return [...FMP4_FIELDS, ...CMAF_CHUNK_FIELDS];
		case "TEXT":
			return [
				{ key: "filename", labelKey: "wizard.filename", control: "text" },
			];
		case "MP4":
			return MP4_FIELDS;
		case "TS":
			return TS_FIELDS;
		case "PACKED_AUDIO":
			return PACKED_AUDIO_FIELDS;
		case "SEGMENTED_RAW":
			return SEGMENTED_RAW_FIELDS;
		case "BROADCAST_TS":
		case "MXF":
			return [
				{ key: "filename", labelKey: "wizard.filename", control: "text" },
			];
		case "PROGRESSIVE_TS":
			return PROGRESSIVE_TS_FIELDS;
		case "PROGRESSIVE_MOV":
			return PROGRESSIVE_MOV_FIELDS;
		case "PROGRESSIVE_WEBM":
			return PROGRESSIVE_WEBM_FIELDS;
		case "WEBM":
			return [
				{
					key: "progressive",
					labelKey: "manifestDetail.progressiveWebm",
					control: "bool",
				},
				...(progressive
					? [
							{
								key: "filename",
								labelKey: "wizard.filename",
								control: "text",
							} as OptionFieldSpec,
						]
					: WEBM_FIELDS),
			];
		case "CHUNKED_TEXT":
			return CHUNKED_TEXT_FIELDS;
		default:
			return FMP4_FIELDS;
	}
}

type DrmApi = {
	credentials: CredentialSummaryWire[];
	aclPolicy: DrmAclPolicy;
	entriesFor: (muxingKey: string) => DrmEntry[];
	add: (
		row: WizardDrmRow,
		muxingPath: string,
		followsDefaultPath: boolean,
		replaceClearFile?: boolean,
	) => void;
	change: (index: number, next: WizardDrmRow) => void;
	remove: (index: number) => void;
};

function MuxingEditor({
	idBase,
	label,
	action,
	muxingKey,
	streamKey,
	inPlan = true,
	kinds,
	defaultKind,
	value,
	derivedPath,
	emptyPath,
	drm,
	audio,
	audioChoices,
	codec,
	webVtt,
	dvbSources,
	primaryCodec,
	conditional,
	carriedBySomething,
	onChange,
}: {
	idBase: string;
	label: string;
	action?: ReactNode;
	muxingKey: string;
	streamKey?: string;
	inPlan?: boolean;
	kinds: WizardMuxingKind[];
	defaultKind: WizardMuxingKind;
	value: WizardMuxing | undefined;
	derivedPath: string;
	/**
	 * What an emptied path field stores for a leg that writes one whole file. Unset
	 * means the derived folder. "" is the output folder itself, where the file-export
	 * flow writes: without it, a path typed there and deleted again would move the
	 * file into a derived subfolder. A segmented leg always gets the derived folder.
	 */
	emptyPath?: "";
	/** Inline encryption for this output; absent = not DRM-capable (subtitles). */
	drm?: DrmApi;
	/** Audio rows offer the placement choice; video and subtitle rows do not. */
	audio?: boolean;
	/** Audio renditions this VIDEO container may carry, for the picker. */
	audioChoices?: {
		key: string;
		label: string;
		conditional: boolean;
		codec: string;
	}[];
	codec?: WizardVideoCodec;
	webVtt?: boolean;
	dvbSources?: readonly string[];
	primaryCodec?: string;
	conditional?: boolean;
	/** AUDIO rows: is this track already carried by some container? */
	carriedBySomething?: boolean;
	onChange: (next: WizardMuxing) => void;
}) {
	const { locale, t } = useT();
	const muxing = value ?? {};
	const kind = muxing.kind ?? defaultKind;
	const fields = [...fieldsFor(kind, muxing.progressive)];
	if (kind === "MP4" && muxing.fragmentDuration !== undefined)
		fields.splice(2, 0, {
			key: "minimumFragmentDuration",
			label: muxingFieldLabel("minimumFragmentDuration", locale, t),
			control: "num",
		});
	if (kind === "PROGRESSIVE_WEBM" && muxing.manifestType === "DASH_ON_DEMAND")
		fields.push({
			key: "segmentLength",
			labelKey: "wizard.segmentLengthS",
			control: "num",
			hintKey: "wizard.encoderDefaultWhenEmpty",
		});
	if (webVtt && (kind === "TEXT" || kind === "CHUNKED_TEXT")) {
		fields.push({
			key: "startOffset",
			labelKey: "wizard.startOffsetS",
			control: "num",
			hintKey: "wizard.subtitleStartOffsetHint",
		});
		if (kind === "CHUNKED_TEXT")
			fields.push({
				key: "segmentNamingTemplate",
				labelKey: "wizard.segmentNamingTemplate",
				control: "text",
				hintKey: "wizard.segmentNamingTemplateHint",
			});
	}
	// A naming template takes precedence on the wire; retain the saved name for
	// editing if the template is removed.
	const visibleFields = fields.filter(
		({ key }) =>
			(key !== "initSegmentName" || !muxing.initSegmentNameTemplate) &&
			(key !== "segmentNaming" ||
				!muxing.segmentNamingTemplate ||
				kind === "SEGMENTED_RAW"),
	);
	const segmentFields = isFileOnlyMuxingKind(kind)
		? []
		: visibleFields.filter(({ key }) => key === "segmentLength");
	const basicFields = visibleFields.filter(
		({ key }) => key === "filename" || key === "progressive",
	);
	const detailFields = visibleFields.filter(
		(field) => !basicFields.includes(field) && !segmentFields.includes(field),
	);
	const updateOptions = (next: WizardMuxing) => {
		if (
			kind === "MP4" &&
			muxing.fragmentDuration !== undefined &&
			next.fragmentDuration === undefined
		)
			delete next.minimumFragmentDuration;
		if (
			kind === "PROGRESSIVE_WEBM" &&
			muxing.manifestType === "DASH_ON_DEMAND" &&
			next.manifestType !== "DASH_ON_DEMAND"
		)
			delete next.segmentLength;
		onChange(next);
	};

	// The output folder itself is a place for one whole file. Segmented legs emptied
	// to it would share the folder, and their segment names, with one another.
	const emptied = (of: WizardMuxingKind) =>
		fileContainer(of) ? emptyPath : undefined;
	const drmEntries = drm?.entriesFor(muxingKey) ?? [];
	const drmOwned = drmEntries.length > 0;
	// Only the kinds whose schema has `additionalStreamKeys` can carry a second
	// stream — one predicate, shared with `buildPlan` and the audio reconciler,
	// so the picker cannot offer a relation the builder would drop.
	const kindCanMux = muxingKindCarriesAudio(kind);
	const fileOnly = isFileOnlyMuxingKind(kind);
	const physicalKind = physicalMuxingKind({ ...muxing, kind });
	const fileProtected =
		drmOwned &&
		(muxing.clearFilePath !== undefined ||
			drmEntries.some(({ row }) =>
				drmRequiresExplicitClearFile(physicalKind, row.kind),
			));
	const clearFilePath = fileProtected
		? protectedMuxingClearPath(muxing)
		: undefined;
	const clearPathLabel =
		physicalKind === "FMP4"
			? locale === "ja"
				? "暗号化していない出力のパス"
				: "Clear output path"
			: locale === "ja"
				? "暗号化していないファイルのパス"
				: "Clear file path";
	const destinationHelp = fileProtected
		? clearFilePath === ""
			? t("wizardX.destinationBasePathHint")
			: locale === "ja"
				? "暗号化していない出力も書き出す場合に指定します。"
				: "Set a path only to write a clear copy as well."
		: drmOwned
			? t("wizard.anEncryptionRowTargetsThisOutputIts")
			: // The field is empty for both an unset path and "", and they
				// are different folders. The hint says which this one is.
				muxing.path === ""
				? t("wizardX.destinationBasePathHint")
				: t("wizardX.derivedPathHint", {
						path: derivedPath,
						uuidToken: "{uuid}",
						bitrateToken: "{bitrate}",
					});
	/**
	 * The selection, resolved against the renditions that CURRENTLY exist.
	 *
	 * The stored array can outlive its rendition — delete an audio rung and the
	 * key stays behind. Reading it raw made the hint claim "Carrying 2 track(s)"
	 * for a ladder holding one (owner report). `buildPlan` filters the same way,
	 * so this is the view agreeing with the builder rather than a second
	 * opinion about it.
	 */
	const eligibleAudio = (audioChoices ?? []).filter(
		(choice) => kind !== "MXF" || choice.codec === "PCM",
	);
	const selectedAudio = (muxing.muxedAudioKeys ?? []).find((key) =>
		eligibleAudio.some((choice) => choice.key === key),
	);
	const progressiveTs = physicalKind === "PROGRESSIVE_TS";
	const progressiveTsCodecs = [
		primaryCodec,
		...eligibleAudio
			.filter(({ key }) => muxing.muxedAudioKeys?.includes(key))
			.map(({ codec }) => codec),
	];
	const progressiveTsSampleAes =
		progressiveTs &&
		progressiveTsCodecs.every(supportsProgressiveTsSampleAesCodec);
	const fileAes =
		progressiveTs && drmEntries.some(({ row }) => row.kind === "AES");
	let aesMethod =
		physicalKind === "FMP4" && !supportsFmp4SampleAesCodec(primaryCodec)
			? undefined
			: vodHlsAesMethodForMuxing(physicalKind);
	if (progressiveTs) {
		const supportsAes =
			!fileAes &&
			!progressiveTsCodecs.some((codec) => codec === "AC3" || codec === "EAC3");
		aesMethod = supportsAes
			? progressiveTsSampleAes
				? "SAMPLE_AES"
				: "AES_128"
			: undefined;
	}
	const drmKinds = (
		[
			"CENC",
			"FAIRPLAY",
			"SPEKE",
			"AES",
			"CLEARKEY",
			"WIDEVINE",
			"PLAYREADY",
		] as const
	).filter((drmKind) =>
		drmKind === "AES"
			? aesMethod !== undefined
			: VOD_DRM_MUXINGS[drmKind].includes(physicalKind),
	);
	const drmOffered = drmKinds.length > 0;
	const conditionPolicyAvailable =
		kindCanMux &&
		selectedAudio !== undefined &&
		(conditional ||
			eligibleAudio.some(
				(choice) => choice.key === selectedAudio && choice.conditional,
			));
	const muxedIn =
		audio === true &&
		muxing.ownContainer === false &&
		carriedBySomething === true;
	return (
		<section
			id={idBase}
			data-muxing-key={inPlan ? muxingKey : undefined}
			data-muxing-stream-key={streamKey}
			aria-labelledby={`${idBase}-heading`}
			className="min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
		>
			<div className="flex flex-wrap items-center gap-2">
				<h3
					id={`${idBase}-heading`}
					className="wrap-anywhere font-mono font-medium text-sm text-zinc-200"
				>
					{muxingKey}
				</h3>
				<span className="text-xs text-zinc-500">{label}</span>
				{drmOwned && clearFilePath === undefined ? (
					<span className="rounded bg-amber-950 px-2 py-0.5 text-amber-400 text-xs">
						{t("wizard.drmOutputOwnsTheDestination")}
					</span>
				) : null}
				{action ? <div className="ml-auto">{action}</div> : null}
			</div>
			<div className="flex min-w-0 flex-wrap items-start gap-3">
				<Field
					label={t("wizard.container")}
					htmlFor={`${idBase}-kind`}
					tooltip={
						kinds.includes("CMAF") ? t("wizard.cmafCompatibility") : undefined
					}
				>
					<SelectNative
						id={`${idBase}-kind`}
						className="w-44 max-w-full"
						value={kind}
						onChange={(e) => {
							const next = e.target.value as WizardMuxingKind;
							onChange({
								...muxingWithKind(muxing, next),
								// A file that sat in the output folder becomes segments in a
								// folder of their own, as any other segmented leg has, and
								// goes back there when it becomes one whole file again. A
								// path that was typed stays.
								...(emptyPath === "" &&
								(muxing.path === "" ||
									(muxing.path === undefined && !fileContainer(kind)))
									? { path: emptied(next) }
									: {}),
							});
						}}
					>
						{kinds.map((k) => (
							<option key={k} value={k}>
								{KIND_LABEL[k] ? t(KIND_LABEL[k]) : k}
							</option>
						))}
					</SelectNative>
				</Field>
				{segmentFields.length > 0 && !muxedIn ? (
					<OptionsGrid
						idBase={idBase}
						value={muxing}
						fields={segmentFields}
						onChange={updateOptions}
					/>
				) : null}
				{muxedIn ? null : (
					<div className="min-w-0 grow basis-36">
						<Field
							label={
								fileProtected ? clearPathLabel : t("wizard.destinationPath")
							}
							htmlFor={`${idBase}-path`}
							help={destinationHelp}
						>
							<Input
								id={`${idBase}-path`}
								aria-describedby={`${idBase}-path-context`}
								placeholder={
									fileProtected || muxing.path === "" ? undefined : derivedPath
								}
								value={(fileProtected ? clearFilePath : muxing.path) ?? ""}
								onChange={(e) =>
									onChange(
										fileProtected
											? {
													...muxing,
													clearFilePath: e.target.value.trim()
														? e.target.value
														: null,
												}
											: {
													...muxing,
													path:
														e.target.value === ""
															? emptied(kind)
															: e.target.value,
													autoPath: undefined,
												},
									)
								}
							/>
							<span id={`${idBase}-path-context`} className="sr-only">
								{destinationHelp}
							</span>
							{clearFilePath === "" ? (
								<Button
									type="button"
									size="sm"
									variant="secondary"
									onClick={() => onChange({ ...muxing, clearFilePath: null })}
								>
									{locale === "ja"
										? "平文コピーを無効にする"
										: "Disable clear copy"}
								</Button>
							) : null}
						</Field>
					</div>
				)}
			</div>
			<div className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-2 empty:hidden">
				{/*
				 * THE RELATION, on the CARRIER , and AT MOST ONE.
				 *
				 * Two facts shape this control:
				 *
				 *  - it belongs to the CARRIER, because the relation is
				 *    many-to-many (videoA←audioA, videoB←audioB, videoC←audioA)
				 *    and a flag on the audio row can only broadcast;
				 *  - it is SINGLE, because a manifest references the CONTAINER,
				 *    not a track inside it. A second audio PID is encoded,
				 *    stored, delivered and unreachable. Checkboxes let an
				 *    operator ask for that; a select cannot (owner report).
				 *
				 * Reading through `audioChoices` rather than the stored array is
				 * what keeps this honest when a rendition is deleted from the
				 * ladder — a key with no rendition behind it is not a selection.
				 */}
				{!audio && kindCanMux && eligibleAudio.length > 0 ? (
					<Field
						label={t("wizard.muxedAudio")}
						htmlFor={`${idBase}-muxaudio`}
						hint={
							// The streaming copy talks about segments and EXT-X-MEDIA
							// groups; neither exists for a file nothing references.
							selectedAudio
								? t(
										fileOnly
											? "wizardX.muxedAudioCarryingFile"
											: "wizardX.muxedAudioCarrying",
										{ key: selectedAudio },
									)
								: t(
										fileOnly
											? "wizard.muxedAudioFileHint"
											: "wizard.muxedAudioHint",
									)
						}
					>
						<SelectNative
							id={`${idBase}-muxaudio`}
							className="w-60 max-w-full"
							value={selectedAudio ?? ""}
							onChange={(e) =>
								onChange({
									...muxing,
									muxedAudioKeys:
										e.target.value === "" ? undefined : [e.target.value],
								})
							}
						>
							<option value="">{t("wizard.muxedAudioNone")}</option>
							{eligibleAudio.map((choice) => (
								<option key={choice.key} value={choice.key}>
									{choice.key} · {choice.label}
								</option>
							))}
						</SelectNative>
					</Field>
				) : null}
				{/* And on the TRACK: does it also ship standalone? Independent of
				    the above, because a track can do both, either, or neither. */}
				{audio ? (
					<Field
						label={t("wizard.ownContainer")}
						htmlFor={`${idBase}-own`}
						hint={
							// An Opus track can be inside a video's WebM file now, so the
							// two "off" hints apply to a WebM row as to any other. The
							// "on" hint stays out of it: it describes an HLS audio group.
							muxing.ownContainer === false
								? carriedBySomething
									? t("wizard.ownContainerOffHint")
									: t("wizard.ownContainerOffUncarriedHint")
								: kind === "WEBM"
									? undefined
									: t("wizard.ownContainerOnHint")
						}
					>
						<label
							htmlFor={`${idBase}-own`}
							className="flex items-center gap-2 text-xs text-zinc-300"
						>
							<input
								id={`${idBase}-own`}
								type="checkbox"
								className="h-3.5 w-3.5 accent-emerald-600"
								checked={muxing.ownContainer !== false}
								onChange={(e) =>
									onChange({
										...muxing,
										ownContainer: e.target.checked,
										autoOwnContainer: undefined,
									})
								}
							/>
							{t("wizard.ownContainerLabel")}
						</label>
					</Field>
				) : null}
			</div>
			{basicFields.length > 0 && !muxedIn ? (
				<OptionsGrid
					idBase={idBase}
					value={muxing}
					fields={basicFields}
					onChange={updateOptions}
				/>
			) : null}

			{conditionPolicyAvailable ? (
				<StreamConditionsModeField
					id={`${idBase}-streamConditionsMode`}
					value={muxing.streamConditionsMode}
					allowDropTrack={kind !== "MXF" || !conditional}
					onChange={(streamConditionsMode) =>
						onChange({ ...muxing, streamConditionsMode })
					}
				/>
			) : null}
			<div className="flex min-w-0 flex-wrap items-start gap-2 empty:hidden [&>details]:max-w-full [&>details[open]]:w-full">
				{!muxedIn && (detailFields.length > 0 || kind === "FMP4") ? (
					<Collapsible
						summary={t(
							webVtt ? "wizard.subtitleMuxingDetails" : "wizardX.muxingDetails",
						)}
					>
						{detailFields.length > 0 ? (
							<OptionsGrid
								idBase={idBase}
								value={muxing}
								fields={detailFields}
								onChange={updateOptions}
							/>
						) : null}
						{kind === "FMP4" ? (
							<Fmp4CompatibilityFields
								inline
								idBase={idBase}
								value={muxing}
								allowInitTemplate
								alignVideoTimestamps={
									!audio &&
									(codec === undefined ||
										codec === "H264" ||
										codec === "H265" ||
										codec === "H265V2")
								}
								onChange={onChange}
							/>
						) : null}
					</Collapsible>
				) : null}
				{!muxedIn && streamKey && (kind === "TS" || kind === "BROADCAST_TS") ? (
					<TransportStreamFields
						idBase={idBase}
						kind={kind}
						value={muxing}
						trackKeys={[
							streamKey,
							...(muxing.muxedAudioKeys ?? []).filter((key) =>
								audioChoices?.some((choice) => choice.key === key),
							),
						]}
						trackCodecs={{
							[streamKey]: primaryCodec,
							...Object.fromEntries(
								(audioChoices ?? [])
									.filter((choice) =>
										muxing.muxedAudioKeys?.includes(choice.key),
									)
									.map((choice) => [choice.key, choice.codec]),
							),
						}}
						dvbSources={dvbSources}
						onChange={(patch) => onChange({ ...muxing, ...patch })}
					/>
				) : null}
				{!muxedIn && kind === "PROGRESSIVE_TS" ? (
					<ProgressiveTsId3Editor
						idBase={`${idBase}-id3`}
						value={muxing.id3Tags}
						onChange={(id3Tags) => onChange({ ...muxing, id3Tags })}
					/>
				) : null}
				{/* Existing rows stay reachable on a kind that offers none, so a row
			    left behind by a kind change can be removed instead of failing the
			    preview with nothing on screen to act on. */}
				{drm && !muxedIn && (drmOffered || drmEntries.length > 0) ? (
					<Collapsible
						summary={t("wizardX.encryptionDrmCount", {
							count: drmEntries.length,
						})}
						help={t("wizard.contentKeysStayInTheVaultA")}
					>
						{drmEntries.map(({ row, index }) => (
							<DrmRowEditor
								key={index}
								idBase={`${idBase}-drm-${index}`}
								row={row}
								drmCredentials={drm.credentials}
								aclPolicy={drm.aclPolicy}
								showPlayReadyWrm={supportsCencPlayReadyCustomAttributes(
									physicalKind,
									primaryCodec,
								)}
								savedKeyOnly={
									row.kind === "AES" &&
									(kind === "FMP4" || kind === "PACKED_AUDIO" || progressiveTs)
								}
								progressiveTsAes={
									progressiveTs && row.kind === "AES"
										? { sampleAes: progressiveTsSampleAes, emptyPath }
										: undefined
								}
								onChange={(next) => drm.change(index, next)}
								onRemove={() => {
									if (fileProtected && drmEntries.length === 1) {
										const { clearFilePath: _clearFilePath, ...unprotected } =
											muxing;
										onChange({
											...unprotected,
											path: clearFilePath ?? unprotected.path ?? emptied(kind),
											autoPath:
												clearFilePath === undefined
													? unprotected.autoPath
													: undefined,
										});
									}
									drm.remove(index);
								}}
							/>
						))}
						{drmOffered ? (
							<AddMenu
								label={t("wizardX.addDrm")}
								actions={drmKinds.map((drmKind) => ({
									key: drmKind,
									label:
										drmKind === "AES"
											? progressiveTs
												? t("wizardX.aesEncryption")
												: (aesMethod ?? "AES").replace("_", "-")
											: drmKindLabel(drmKind),
									onSelect: () =>
										drm.add(
											blankDrmRow(drmKind, muxingKey, aesMethod),
											muxing.path ?? derivedPath,
											muxing.path === undefined,
											progressiveTs && drmKind === "AES",
										),
								}))}
							/>
						) : null}
					</Collapsible>
				) : null}
			</div>
		</section>
	);
}

/**
 * One rendition's outputs: the primary container plus any extra containers from
 * the same stream (e.g. a TS container for HLS beside the fMP4 for DASH). Extra
 * containers each carry their own resource `key`; the streamKey stays the
 * rendition key. Each output configures its own encryption inline.
 */
function RenditionMuxings({
	idBase,
	label,
	muxingKey,
	usedMuxingKeys,
	kinds,
	derivedPath,
	emptyPath,
	drm,
	audio,
	audioChoices,
	codec,
	primaryCodec,
	dvbSources,
	conditional,
	carriedBySomething,
	isInPlan,
	muxing,
	extraMuxings,
	onChange,
}: {
	idBase: string;
	label: string;
	muxingKey: string;
	usedMuxingKeys: ReadonlySet<string>;
	kinds: WizardMuxingKind[];
	derivedPath: string;
	/** Forwarded to every leg — see MuxingEditor. */
	emptyPath?: "";
	drm: DrmApi;
	/** Audio rendition rows — see MuxingEditor's `audio`. */
	audio?: boolean;
	/** Forwarded to every leg — see MuxingEditor. */
	audioChoices?: {
		key: string;
		label: string;
		conditional: boolean;
		codec: string;
	}[];
	codec?: WizardVideoCodec;
	primaryCodec?: string;
	dvbSources?: readonly string[];
	conditional?: boolean;
	carriedBySomething?: boolean;
	isInPlan?: (muxing: WizardMuxing | undefined) => boolean;
	muxing: WizardMuxing | undefined;
	extraMuxings: WizardMuxing[] | undefined;
	onChange: (next: {
		muxing?: WizardMuxing;
		extraMuxings?: WizardMuxing[];
	}) => void;
}) {
	const { t } = useT();
	const extras = extraMuxings ?? [];
	const emit = (m: WizardMuxing | undefined, legs: WizardMuxing[]) =>
		onChange({
			...(m ? { muxing: m } : {}),
			...(legs.length > 0 ? { extraMuxings: legs } : {}),
		});
	const addContainer = () => {
		let n = extras.length + 1;
		while (usedMuxingKeys.has(`${muxingKey}-leg${n}`)) {
			n += 1;
		}
		emit(muxing, [...extras, { kind: "TS", key: `${muxingKey}-leg${n}` }]);
	};
	return (
		<div className="space-y-2">
			<MuxingEditor
				idBase={idBase}
				label={label}
				action={
					<Button variant="secondary" size="sm" onClick={addContainer}>
						{t("wizard.addContainerFormat")}
					</Button>
				}
				muxingKey={muxing?.key ?? muxingKey}
				streamKey={muxingKey}
				inPlan={isInPlan?.(muxing)}
				kinds={kinds}
				defaultKind={kinds[0] ?? "FMP4"}
				value={muxing}
				derivedPath={derivedPath}
				emptyPath={emptyPath}
				drm={drm}
				audio={audio}
				audioChoices={audioChoices}
				codec={codec}
				primaryCodec={primaryCodec}
				dvbSources={dvbSources}
				conditional={conditional}
				carriedBySomething={carriedBySomething}
				onChange={(m) => emit(m, extras)}
			/>
			{extras.map((leg, j) => (
				<div
					key={leg.key ?? `${muxingKey}-x${j}`}
					className="ml-4 space-y-1 border-zinc-800 border-l-2 pl-3"
				>
					<MuxingEditor
						idBase={`${idBase}-x${j}`}
						label={t("wizardX.extraContainerOf", { key: muxingKey })}
						action={
							<Button
								variant="secondary"
								size="sm"
								onClick={() =>
									emit(
										muxing,
										extras.filter((_, k) => k !== j),
									)
								}
							>
								{t("wizard.removeContainer")}
							</Button>
						}
						// Mirror buildPlan's muxKey fallback (m.key ?? key): extras always
						// carry a key today, but a keyless one must bind its DRM to the
						// same key buildPlan emits — the rendition key, not a synthetic.
						muxingKey={leg.key ?? muxingKey}
						streamKey={muxingKey}
						inPlan={isInPlan?.(leg)}
						kinds={kinds}
						defaultKind="TS"
						value={leg}
						derivedPath={derivedPath}
						emptyPath={emptyPath}
						drm={drm}
						audio={audio}
						audioChoices={audioChoices}
						codec={codec}
						primaryCodec={primaryCodec}
						dvbSources={dvbSources}
						conditional={conditional}
						carriedBySomething={carriedBySomething}
						onChange={(m) => {
							const next = [...extras];
							next[j] = m;
							emit(muxing, next);
						}}
					/>
				</div>
			))}
		</div>
	);
}

type MuxingsSectionProps = {
	state: WizardState;
	credentials: CredentialSummaryWire[];
	editorRef?: Ref<HTMLDivElement>;
	/**
	 * The job writes its files into the output folder itself (the file-export flow):
	 * an emptied path of a video output means that folder, not a derived subfolder.
	 */
	flatFiles?: boolean;
	onPatch: (partial: Partial<WizardState>) => void;
};

export function MuxingsSection({
	state,
	credentials,
	editorRef,
	flatFiles,
	onPatch,
}: MuxingsSectionProps) {
	const { t } = useT();
	const aKeys = audioKeys(state.audios);

	const subtitles = state.subtitles ?? [];
	const vKeys = videoKeys(state.videos);
	const sKeys = subtitleKeys(subtitles);
	const firstEncoding = state.sources?.encodings?.[0]?.key;
	const dvbSourcesFor = (key: string | undefined) =>
		(state.sources?.captionStreams ?? [])
			.filter(
				(source) =>
					source.kind === "DVB" &&
					(source.encodingKey ?? firstEncoding) === (key ?? firstEncoding),
			)
			.map((source) => source.key);
	const drmRows = state.drm ?? [];
	// Existing extra keys survive rendition changes and can still own DRM.
	const usedMuxingKeys = new Set([
		...vKeys,
		...aKeys,
		...sKeys,
		...drmRows.map(({ muxingKey }) => muxingKey),
		...[...state.videos, ...state.audios]
			.flatMap(({ muxing, extraMuxings }) => [muxing, ...(extraMuxings ?? [])])
			.concat(subtitles.map(({ muxing }) => muxing))
			.flatMap((muxing) => (muxing?.key ? [muxing.key] : [])),
	]);
	const aclPolicy = !outputKindHasAcl(state.output.kind)
		? "unsupported"
		: state.output.kind === "S3_ROLE_BASED"
			? "role"
			: "supported";

	const attachDrm = (row: WizardDrmRow, nextRows: WizardDrmRow[]) => {
		const existing = drmEntriesFor(drmRows, row.muxingKey);
		const protect = (
			muxing: WizardMuxing,
			fallbackKey: string | undefined,
			defaultKind: WizardMuxingKind,
		): WizardMuxing => {
			const kind = muxing.kind ?? defaultKind;
			return (muxing.key ?? fallbackKey) === row.muxingKey &&
				muxing.ownContainer !== false &&
				muxing.clearFilePath === undefined &&
				drmRequiresExplicitClearFile(kind, row.kind) &&
				!existing.some(({ row }) =>
					drmRequiresExplicitClearFile(kind, row.kind),
				)
				? { ...muxing, clearFilePath: null }
				: muxing;
		};
		const protectRendition = <
			T extends { muxing?: WizardMuxing; extraMuxings?: WizardMuxing[] },
		>(
			rendition: T,
			key: string | undefined,
			defaultKind: WizardMuxingKind,
		): T => {
			const muxing =
				rendition.muxing && protect(rendition.muxing, key, defaultKind);
			const extraMuxings = rendition.extraMuxings?.map((leg) =>
				protect(leg, key, defaultKind),
			);
			return muxing !== rendition.muxing ||
				extraMuxings?.some(
					(leg, index) => leg !== rendition.extraMuxings?.[index],
				)
				? { ...rendition, muxing, extraMuxings }
				: rendition;
		};
		const videos = state.videos.map((video, index) =>
			protectRendition(video, vKeys[index], "FMP4"),
		);
		const audios = state.audios.map((audio, index) =>
			protectRendition(
				audio,
				aKeys[index],
				audio.codec === "OPUS" ? "WEBM" : "FMP4",
			),
		);
		onPatch({
			drm: nextRows,
			...(videos.some((row, index) => row !== state.videos[index]) && {
				videos,
			}),
			...(audios.some((row, index) => row !== state.audios[index]) && {
				audios,
			}),
		});
	};
	const drm: DrmApi = {
		aclPolicy,
		credentials: credentials.filter(
			(c) =>
				c.provider === "DRM_CENC" ||
				c.provider === "DRM_SPEKE" ||
				c.provider === "DRM_PLAYREADY_KEY_SEED",
		),
		entriesFor: (key) => drmEntriesFor(drmRows, key),
		add: (row, muxingPath, followsDefaultPath, replaceClearFile) => {
			if (row.kind === "CLEARKEY" && aclPolicy !== "unsupported")
				row.acl = "PRIVATE";
			if (isStandaloneDeliveryDrm(row.kind)) {
				row.path = replaceClearFile
					? muxingPath
					: [muxingPath.replace(/\/+$/, ""), row.kind.toLowerCase()]
							.filter(Boolean)
							.join("/");
				if (followsDefaultPath) row.autoPath = row.path;
			}
			attachDrm(row, [...drmRows, row]);
		},
		change: (index, next) => {
			const list = [...drmRows];
			list[index] = next;
			if (drmRows[index]?.muxingKey === next.muxingKey) onPatch({ drm: list });
			else attachDrm(next, list);
		},
		remove: (index) => onPatch({ drm: drmRows.filter((_, i) => i !== index) }),
	};

	// Every packaging output key (primary + extra containers); DRM rows whose
	// muxingKey matches none of these are "orphaned" (e.g. a rendition's key
	// changed after the row was added) — surface them so they can be retargeted
	// or removed instead of silently failing the preview as an unresolved ref.
	const audioLegsInPlan = new Set(wizardAudioLegs(state).map(({ leg }) => leg));
	const allKeys = [
		...state.videos.flatMap((v, i) => [
			v.muxing?.key ?? vKeys[i],
			...(v.extraMuxings ?? []).map((m) => m.key),
		]),
		...wizardAudioLegs({ videos: state.videos, audios: state.audios }).map(
			({ key, leg, primary }) => (primary ? (leg?.key ?? key) : leg?.key),
		),
	].filter((k): k is string => typeof k === "string");
	const orphans = orphanDrmEntries(drmRows, new Set(allKeys));

	/**
	 * The audio renditions a video container may carry, and which tracks are
	 * already carried .
	 *
	 * Both are derived from the SAME state the builder reads, so the picker
	 * cannot offer a key the plan will not have and the standalone toggle
	 * cannot claim a track is covered when it is not.
	 *
	 * One exception to "a key the plan has": while a track's key is another
	 * row's too, its containers go on naming it as they did (`carriedAs`), and
	 * that name is what is offered. The shared key showed every such file as
	 * carrying nothing, and a track picked then was stored under a key that no
	 * later edit could tell apart.
	 */
	const carriedNames = state.audios.map(
		(audio, index) =>
			audio.carriedAs ?? aKeys[index] ?? `a${Math.round(audio.bitrate / 1000)}`,
	);
	const audioChoices = state.audios.map((audio, index) => ({
		key: carriedNames[index] ?? "",
		label: `${audio.codec ?? "AAC"} ${Math.round(audio.bitrate / 1000)}k`,
		conditional: Boolean(audio.conditions || state.audioGuard),
		codec: audio.codec ?? "AAC",
	}));
	const carriedAudioKeys = new Set(
		state.videos.flatMap((video) =>
			[video.muxing, ...(video.extraMuxings ?? [])].flatMap((leg) =>
				leg && muxingKindCarriesAudio(leg.kind ?? "FMP4")
					? (leg.muxedAudioKeys ?? [])
					: [],
			),
		),
	);

	return (
		<div ref={editorRef} className="space-y-3">
			<div className="flex items-center gap-1.5">
				<h2 className="font-medium text-sm text-zinc-200">
					{t("wizardX.renditionOutputs")}
				</h2>
				<HelpOverlay labelFor={t("wizardX.renditionOutputs")}>
					{t("wizard.oneOrMoreContainerOutputsPerRendition")}
				</HelpOverlay>
			</div>
			{state.videos.map((video, index) => {
				const key = vKeys[index] ?? `v${video.height}`;
				return (
					<RenditionMuxings
						key={`v-${index}`}
						idBase={`wz-mx-v-${index}`}
						label={`video · ${video.codec ?? "H264"}`}
						muxingKey={key}
						usedMuxingKeys={usedMuxingKeys}
						kinds={videoKindsFor(video.codec)}
						codec={video.codec}
						primaryCodec={video.codec ?? "H264"}
						dvbSources={dvbSourcesFor(video.extras?.encodingKey)}
						conditional={Boolean(video.conditions)}
						derivedPath={videoMuxingRelPath(video, key)}
						emptyPath={flatFiles ? "" : undefined}
						drm={drm}
						audioChoices={audioChoices}
						muxing={video.muxing}
						extraMuxings={video.extraMuxings}
						onChange={(next) => {
							const videos = [...state.videos];
							videos[index] = {
								...video,
								muxing: next.muxing,
								extraMuxings: next.extraMuxings,
							};
							const audios = reconcileAutomaticAudioPackaging({
								...state,
								videos,
							});
							onPatch({ videos, audios });
						}}
					/>
				);
			})}
			{state.audios.map((audio, index) => {
				const key = aKeys[index] ?? `a${Math.round(audio.bitrate / 1000)}`;
				return (
					<RenditionMuxings
						key={`a-${index}`}
						idBase={`wz-mx-a-${index}`}
						label={`audio · ${audio.codec ?? "AAC"}`}
						muxingKey={key}
						usedMuxingKeys={usedMuxingKeys}
						primaryCodec={audio.codec ?? "AAC"}
						isInPlan={(leg) => audioLegsInPlan.has(leg)}
						dvbSources={dvbSourcesFor(audio.extras?.encodingKey)}
						kinds={
							isHeAac(audio.codec)
								? ["FMP4"]
								: audio.codec === "PCM"
									? ["MXF"]
									: audio.codec === "OPUS"
										? ["WEBM"]
										: audio.codec === "EAC3"
											? ["FMP4", "MP4"]
											: audio.codec === undefined || audio.codec === "AAC"
												? AUDIO_KINDS
												: AUDIO_KINDS.filter(
														(kind) =>
															kind !== "CMAF" &&
															kind !== "PACKED_AUDIO" &&
															kind !== "SEGMENTED_RAW" &&
															// A whole file is offered where its row of the
															// table holds the codec, as to a video row.
															(!isFileOnlyMuxingKind(kind) ||
																MUXING_CODEC_MATRIX[kind].includes(
																	audio.codec ?? "AAC",
																)),
													)
						}
						derivedPath={audioMuxingRelPath(audio, key)}
						drm={drm}
						audio
						carriedBySomething={carriedAudioKeys.has(
							carriedNames[index] ?? key,
						)}
						muxing={audio.muxing}
						extraMuxings={audio.extraMuxings}
						onChange={(next) => {
							const audios = [...state.audios];
							audios[index] = {
								...audio,
								muxing: next.muxing,
								extraMuxings: next.extraMuxings,
							};
							onPatch({ audios });
						}}
					/>
				);
			})}
			{subtitles.map((subtitle, index) => {
				const key = sKeys[index] ?? "vtt";
				return (
					<MuxingEditor
						key={`s-${index}`}
						idBase={`wz-mx-s-${index}`}
						label={
							subtitle.codec === "IMSC" ? "IMSC" : t("wizard.subtitleWebvtt")
						}
						muxingKey={subtitle.muxing?.key ?? key}
						streamKey={key}
						kinds={subtitle.codec === "IMSC" ? ["TEXT"] : SUBTITLE_KINDS}
						webVtt={subtitle.codec !== "IMSC"}
						defaultKind={subtitle.codec === "IMSC" ? "TEXT" : "CHUNKED_TEXT"}
						value={subtitle.muxing}
						derivedPath={`subtitles/${key}`}
						onChange={(muxing) => {
							const next = [...subtitles];
							next[index] = { ...subtitle, muxing };
							onPatch({ subtitles: next });
						}}
					/>
				);
			})}

			{orphans.length > 0 ? (
				<div className="space-y-3 rounded-md border border-amber-900/60 bg-amber-950/20 p-3">
					<p className="text-amber-400 text-xs">
						{t("wizard.theseEncryptionRowsTargetAnOutputKey")}
					</p>
					{orphans.map(({ row, index }) => (
						<div key={index} className="space-y-2">
							<Field
								label={t("wizard.rePointToOutput")}
								htmlFor={`wz-drm-orphan-${index}-mux`}
							>
								<SelectNative
									id={`wz-drm-orphan-${index}-mux`}
									value={row.muxingKey}
									onChange={(e) =>
										drm.change(index, { ...row, muxingKey: e.target.value })
									}
								>
									<option value={row.muxingKey}>
										{row.muxingKey || "—"} {t("wizardX.missingParen")}
									</option>
									{allKeys.map((key) => (
										<option key={key} value={key}>
											{key}
										</option>
									))}
								</SelectNative>
							</Field>
							<DrmRowEditor
								idBase={`wz-drm-orphan-${index}`}
								row={row}
								drmCredentials={drm.credentials}
								aclPolicy={drm.aclPolicy}
								onChange={(next) => drm.change(index, next)}
								onRemove={() => drm.remove(index)}
							/>
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}

export function revealMuxingIssue(
	editor: HTMLElement | null,
	target: MuxingFormTarget,
) {
	// Match the occurrence within a rendition's outputs. The plan and the
	// editor both put the primary container before the extra containers.
	const matching = Array.from(
		editor?.querySelectorAll<HTMLElement>("[data-muxing-key]") ?? [],
	).filter(
		(row) =>
			row.dataset.muxingKey === target.key &&
			(target.streamKey === undefined ||
				row.dataset.muxingStreamKey === target.streamKey),
	);
	const row = matching[target.occurrence];
	if (!row || matching.length !== target.matchCount) return;

	const fieldPath = target.field.map(String);
	const path = fieldPath.join(".");
	const suffix =
		path === "destination.path"
			? "path"
			: path === "dolbyVisionConfiguration.trackSampleEntryName"
				? "dolbyVisionTrackSampleEntryName"
				: fieldPath[0] === "additionalStreamKeys"
					? "muxaudio"
					: fieldPath[0] === "configuration"
						? `transport-${fieldPath.slice(1).join("-")}`
						: fieldPath.join("-");
	const field = row.ownerDocument.getElementById(`${row.id}-${suffix}`);
	const destination = field && row.contains(field) ? field : row;
	for (
		let details = destination.closest("details");
		details && row.contains(details);
		details = details.parentElement?.closest("details") ?? null
	)
		details.open = true;
	destination.scrollIntoView?.({ block: "center" });
}
