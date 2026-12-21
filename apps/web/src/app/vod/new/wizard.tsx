"use client";

import {
	BITMOVIN_CLOUD_REGIONS,
	type CredentialSummaryWire,
	checkDeliverySpec,
	type DeliveryConstraint,
	encodingPlanSchema,
	INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION,
	resolveStandaloneVodAnalysisTarget,
	standaloneVodAnalysisSchema,
	storedDeliveryPresetId,
} from "@bitovp/core";
import {
	MAX_VOD_TIMELINE_SOURCES,
	type VodInputTimelineSourceFacts,
	validateVodInputTimeline,
	vodInputTimelineNeedsPreparation,
} from "@bitovp/core/vod-input-timeline";
import { applyVodInputFavorite } from "@bitovp/core/wizard";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BitmovinAccountDto } from "@/app/settings/bitmovin/types";
import { EncodingCustomDataEditor } from "@/components/encoding-custom-data-editor";
import { StoragePicker } from "@/components/storage-picker";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Dialog } from "@/components/ui/dialog";
import { Field, FieldRowAction } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input, SelectNative } from "@/components/ui/input";
import {
	useWithheldSourceInputs,
	WithheldSourceInputs,
} from "@/components/withheld-source-inputs";
import { WizardDraftOffer } from "@/components/wizard-draft-offer";
import {
	useWizardPlanPlacement,
	WizardPlanLayout,
} from "@/components/wizard-plan-columns";
import { WizardSectionHeader } from "@/components/wizard-section-header";
import { WizardStepBar, WizardStepButtons } from "@/components/wizard-step-bar";
import { ApiError, apiFetch } from "@/lib/api";
import { useCreationSubmission } from "@/lib/creation-submission-hook";
import {
	useLocalGpuAllows,
	useVodClippingEnabled,
} from "@/lib/feature-flags/context";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import {
	joinOutputName,
	renameOutputBase,
	splitOutputFolder,
} from "@/lib/output-path";
import {
	type ProtectedVodCopyReplacements,
	protectedVodCopyLayout,
} from "@/lib/protected-vod-copy";
import { withReviewedAzureOutputs } from "@/lib/vod-azure-outputs";
import { type VodFlow, vodFlowHref } from "@/lib/vod-flow";
import { persistVodFlow } from "@/lib/vod-flow-preference";
import {
	draftFingerprint,
	legacyVodMetadataOnly,
	restoreVodWizardDraft,
} from "@/lib/wizard-draft";
import { useWizardDraft } from "@/lib/wizard-draft-hook";
import { useWizardSubmission } from "@/lib/wizard-submission-hook";
import {
	followRenamedAudioKeys,
	reconcileAutomaticAudioPackaging,
} from "./automatic-audio-packaging";
import {
	applyMirrorCredentialSelection,
	applyPreparedVodInputTimeline,
	buildPlan,
	canPrepareCloudVodInputTimeline,
	DEFAULT_WIZARD_STATE,
	hasInvalidHevcV2Ladder,
	hevcV2StartModeConflict,
	type WizardState,
	wizardUsesCodecEncodingMode,
} from "./build-plan";
import {
	bcfOverrideAlone,
	collapseToFileOutput,
	FILE_OUTPUT_DEFAULT_STATE,
	type FileJobWrite,
	type FileOutputBlocker,
	fileJobFolder,
	fileJobWrites,
	fileOutputBlockers,
	renameFileJob,
	withoutHevcV2Settings,
} from "./file-output";
import { FileOutputSection } from "./file-output-section";
import { VodFlowSwitch } from "./flow-switch";
import { HevcV2ProfileField } from "./hevc-v2-profile-field";
import { VodInputTimelineEditor } from "./input-timeline/input-timeline-editor";
import { timelinePreparationMessage } from "./input-timeline/preparation-labels";
import { importPreparedImageFile } from "./input-timeline/prepared-image-placement";
import {
	cloudTimelinePreparationKey,
	type TimelinePreparation,
	timelinePreparationKey,
} from "./input-timeline/timeline-preparation";
import { IntakeQcControl, pendingIntakeQc } from "./intake-qc";
import { MuxingsSection, revealMuxingIssue } from "./muxings-section";
import { NielsenWatermarking } from "./nielsen-watermarking";
import { PlaceholderRefsList } from "./placeholder-refs-list";
import {
	buildSubmissionPlan,
	collectPlaceholders,
	countPendingPlaceholders,
	type ImportedPlan,
	importedAccountId,
	parseImportedPlan,
} from "./plan-import";
import { PlanImportSection } from "./plan-import-section";
import { PlanPresetsPanel } from "./plan-presets-panel";
import {
	evaluatePlanDocument,
	evaluateWizardState,
	type MuxingFormTarget,
	PlanPreview,
	type PlanPreviewTab,
	useAzurePreview,
} from "./plan-preview";
import {
	type PresetFallbackReasonKey,
	plansDeepEqual,
	tryImportPresetIntoWizard,
} from "./plan-to-wizard";
import { PresetChecklist } from "./preset-checklist";
import {
	InputFilesEditor,
	KeyframesEditor,
	SourcesSection,
} from "./sources-section";
import { SpritesSection } from "./sprites-section";
import { StandaloneVodAnalysisOptions } from "./standalone-vod-analysis-options";
import {
	GcsRegionControl,
	StorageLocation,
	storageFieldTarget,
} from "./storage-location";
import {
	BROWSABLE_STORAGE_PROVIDERS,
	inputKindForProvider,
	isS3Credential,
	outputKindForProvider,
	outputKindHasAcl,
	outputKindIsBrowsable,
	outputNameForKind,
	reconcileHdr10PlusSidecars,
	reservedInputFileKeys,
	separateRestoredInputFiles,
	withOutputCredential,
} from "./stream-model";
import { SupplementalOutputs } from "./supplemental-outputs";
import { ThumbnailsSection } from "./thumbnails-section";
import { useVmafExecutionValidation } from "./vmaf-execution-settings";
import {
	VodPlanSummary,
	VodReviewFormChecks,
	vodFormChecks,
} from "./vod-review";
import { Collapsible, RowRemoveButton } from "./wizard-fields";
import {
	EncodingOptionsSection,
	LabelsAndInfrastructureSection,
	LadderSection,
	ManifestSection,
	measureOnlyLabel,
} from "./wizard-sections";

function WizardSubmissionError({
	error,
	fallback,
}: {
	error: unknown;
	fallback: string;
}) {
	const details = error instanceof ApiError ? error.details : null;
	const issues =
		details &&
		typeof details === "object" &&
		"issues" in details &&
		Array.isArray(details.issues)
			? (details.issues as unknown[])
			: [];
	const fields = [
		...new Set(
			issues.flatMap((issue) => {
				if (
					typeof issue !== "object" ||
					issue === null ||
					!("code" in issue) ||
					issue.code !== "PLAN_DELIVERY_DEVIATION" ||
					!("path" in issue) ||
					typeof issue.path !== "string" ||
					issue.path.length > 200 ||
					!/^[A-Za-z0-9_.-]+$/.test(issue.path)
				)
					return [];
				return [issue.path];
			}),
		),
	];
	return (
		<div role="alert" className="space-y-1 text-red-400 text-sm">
			<p>{error instanceof ApiError ? error.message : fallback}</p>
			{fields.length > 0 ? (
				<ul className="max-h-40 space-y-1 overflow-y-auto">
					{fields.map((field) => (
						<li key={field}>
							<code>{field}</code>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

const STEPS: MessageKey[] = [
	"wizard.basics",
	"wizard.sources",
	"wizard.ladder",
	"wizard.output",
	"wizard.packaging",
	"wizard.encoding",
	"wizard.manifests",
	"wizard.review",
];
const ALL_STEPS = STEPS.map((label, step) => ({ step, label }));

/**
 * The file-output flow's short view. Step numbers stay the full wizard's, so moving
 * between the two views never renumbers a draft: the two steps that describe a
 * streaming package are left out (Packaging, Manifests), two are named for what
 * they hold here, and Encoding follows the destination as it does in the full view.
 */
const FILE_STEPS: { step: number; label: MessageKey }[] = [
	{ step: 0, label: "wizard.basics" },
	{ step: 1, label: "wizard.sources" },
	{ step: 2, label: "vodFlow.stepFormat" },
	{ step: 3, label: "vodFlow.stepDestination" },
	{ step: 5, label: "wizard.encoding" },
	{ step: 7, label: "wizard.review" },
];
const FILE_FORMAT_STEP = 2;

/** What the Review step calls a write that is not one of the files. */
const WRITE_LABEL: Record<Exclude<FileJobWrite["kind"], "file">, MessageKey> = {
	analysis: "vodFlow.reviewAnalysis",
	qcMirror: "vodFlow.reviewQcMirrors",
	kantarReport: "vodFlow.reviewKantarReport",
};
const BLOCKER_STEP: Record<FileOutputBlocker, MessageKey> = {
	// The simple view has the Sources step too, so what it holds back is named.
	encodings: "vodFlow.blockerEncodings",
	ladder: "wizard.ladder",
	packaging: "wizard.packaging",
	// As is what it holds back from the Encoding step.
	perTitle: "vodFlow.blockerPerTitle",
	qualityGate: "vodFlow.blockerQualityGate",
	gateTargets: "vodFlow.blockerGateTargets",
	manifests: "wizard.manifests",
};

const ENCODER_VERSION_OPTIONS = ["STABLE", "BETA"] as const;

/**
 * Storage-picker target: an input file (by index), the primary output, or a
 * delivery mirror (by index — 's rows had no picker at all until
 * the owner asked for one).
 */
type PickerTarget =
	| "output"
	| { file: number }
	| { mirror: number }
	| { timelineAdd: true }
	| { hdr10PlusMetadata: string }
	| null;

// These inputs previously opened as verbatim JSON. Keep their original
// defaults for retries when the new form has not changed the plan.
function pinnedAzureSource(state: WizardState, raw: Record<string, unknown>) {
	return [state.output, ...state.additionalOutputs].some(
		(output) => output.kind === "AZURE" && output.expectedAccountName,
	)
		? raw
		: undefined;
}

function patchWizardState(
	prev: WizardState,
	partial: Partial<WizardState>,
	simple: boolean,
): WizardState {
	const changedAccount =
		partial.accountId !== undefined && partial.accountId !== prev.accountId;
	const next = {
		...prev,
		...partial,
		...(changedAccount
			? {
					internal: undefined,
					videos: (partial.videos ?? prev.videos).map((video) =>
						video.codec === "H265V2"
							? {
									...video,
									codec: "H265" as const,
									encodingMode: undefined,
									// The simple view has no panel to read the refusal in
									// that the settings only HEVCv2 has would bring.
									...(simple
										? { h265: withoutHevcV2Settings(video.h265) }
										: {}),
								}
							: video,
					),
				}
			: {}),
	};
	if (
		next.startOptions?.encodingMode &&
		!hevcV2StartModeConflict(next) &&
		(wizardUsesCodecEncodingMode(next) ||
			(prev.internal?.hevcV2 &&
				"bcfVersion" in prev.internal.hevcV2 &&
				prev.videos.some((video) => video.codec === "H265V2") &&
				!next.internal &&
				next.startOptions.encodingMode === "SMART_PASS"))
	) {
		next.startOptions = { ...next.startOptions, encodingMode: undefined };
	}
	if (
		next.intakeQc &&
		!partial.intakeQc &&
		(partial.inputFiles || partial.inputTimeline || partial.audioFile)
	) {
		// Keep the requirement, discard the selection. A stale report may not
		// silently follow a replacement file or disable the gate.
		next.intakeQc = pendingIntakeQc;
	}
	if (partial.inputFiles && next.audioFile?.mode === "COPY") {
		const before = prev.inputFiles[0],
			after = next.inputFiles[0];
		if (
			before?.credentialId !== after?.credentialId ||
			before?.kind !== after?.kind ||
			before?.bucket !== after?.bucket ||
			before?.path !== after?.path
		)
			next.audioFile = { ...next.audioFile, inspectionId: "" };
	}
	Object.assign(next, followRenamedAudioKeys(prev, next));
	next.audios = reconcileAutomaticAudioPackaging(next);
	return reconcileHdr10PlusSidecars(prev, next);
}

function carryFlowInputs(
	target: WizardState,
	source: WizardState,
	file: boolean,
	simpleFile: boolean,
): WizardState {
	const name = source.name;
	const renamed = file
		? renameFileJob(target, name)
		: {
				name,
				output: {
					...target.output,
					basePath: renameOutputBase(target.output.basePath, target.name, name),
				},
			};
	return patchWizardState(
		target,
		{
			...renamed,
			name,
			accountId: source.accountId,
			cloudRegion: source.cloudRegion,
			encoderVersion: source.encoderVersion,
			inputFiles: source.inputFiles,
			...(source.intakeQc ? { intakeQc: source.intakeQc } : {}),
		},
		simpleFile,
	);
}

function VodOutputAcl({
	output,
	onChange,
}: {
	output: WizardState["output"];
	onChange: (output: WizardState["output"]) => void;
}) {
	const { t } = useT();
	if (!outputKindHasAcl(output.kind)) return null;
	// Role-based S3 always writes an ACL, including on restored plans.
	const omitted =
		!output.publicRead &&
		output.kind !== "S3_ROLE_BASED" &&
		output.explicitPrivateAcl === false;
	function choose(publicRead: boolean) {
		onChange({
			...output,
			publicRead,
			explicitPrivateAcl: publicRead ? undefined : true,
		});
	}
	return (
		<div className="space-y-1">
			<CheckboxField
				id="wz-out-acl"
				label={t("wizard.aclPublicReadNeededForDirectPlayback")}
				hint={
					output.publicRead
						? t("wizardVod.publicRead")
						: omitted
							? t("wizardVod.aclOmitted")
							: t("wizardVod.privateAcl")
				}
				checked={output.publicRead}
				onChange={choose}
			/>
			{omitted ? (
				<Button
					type="button"
					variant="secondary"
					size="sm"
					className="ml-6"
					onClick={() => {
						choose(false);
						document.getElementById("wz-out-acl")?.focus();
					}}
				>
					{t("wizardVod.usePrivateAcl")}
				</Button>
			) : null}
		</div>
	);
}

type FlowSnapshot = { state: WizardState; step: number; expanded: boolean };

export function VodWizard({
	copiedJob,
	presetName,
	userPresetId,
	deliveryPresetId,
	editPresetId,
	submitLabel,
	timelinePreviewNotice,
	flow,
	replaceFlowHref,
}: {
	/**
	 * What a job started from nothing is for; shows the switch between the two.
	 * Absent when something else decides the form: a template, a delivery spec or a
	 * copied job brings its own plan and opens in the full wizard.
	 */
	flow?: VodFlow;
	replaceFlowHref?: (href: string) => void;
	copiedJob?: { id: string; plan: Record<string, unknown> };
	presetName?: string;
	userPresetId?: string;
	/** ?deliveryPreset=<id> — a shipped delivery spec . */
	deliveryPresetId?: string;
	/* Template edit mode loads through the same import path as userPreset. Its primary action updates the template with the loaded updatedAt concurrency token instead of submitting an encoding job. */
	editPresetId?: string;
	submitLabel?: string;
	timelinePreviewNotice?: string;
}) {
	const canRenderPreview = useLocalGpuAllows("PREVIEW");
	const { t, locale } = useT();
	const router = useRouter();
	const [activeFlow, setActiveFlow] = useState(flow);
	const [pendingFlow, setPendingFlow] = useState<VodFlow | null>(null);
	const flowTrigger = useRef<HTMLAnchorElement>(null);
	const [flowSnapshots, setFlowSnapshots] = useState<
		Partial<Record<VodFlow, FlowSnapshot>>
	>({});
	const fileFlow =
		activeFlow === "file" &&
		!copiedJob &&
		[presetName, userPresetId, deliveryPresetId, editPresetId].every(
			(source) => source === undefined,
		);
	const fresh = fileFlow ? FILE_OUTPUT_DEFAULT_STATE : DEFAULT_WIZARD_STATE;
	const [step, setStep] = useState(0);
	const [state, setState] = useState<WizardState>(fresh);
	const latestForm = useRef(state);
	latestForm.current = state;
	const inactiveFlowState =
		flowSnapshots[fileFlow ? "streaming" : "file"]?.state;
	const inactiveInputKeys = inactiveFlowState
		? reservedInputFileKeys(inactiveFlowState)
		: undefined;
	const timelineConflictMessage = state.sources?.hdr10PlusStreams?.length
		? "wizard.hdr10PlusTimelineConflict"
		: state.sources?.captionStreams?.length
			? "wizard.embeddedCaptionTimelineConflict"
			: undefined;
	const timelineSourcesSignature = JSON.stringify(
		state.inputFiles
			.filter((file) => file.purpose !== "FILTER_IMAGE")
			.map(({ key, credentialId, bucket, path, kind }) => ({
				key,
				credentialId,
				bucket,
				path,
				kind,
			})),
	);
	const [timelineReadiness, setTimelineReadiness] = useState<{
		ready: boolean;
		probeId?: string | null;
		facts: VodInputTimelineSourceFacts[];
		sourceSignature: string;
	}>({ ready: false, facts: [], sourceSignature: "" });
	const onTimelineReadiness = useCallback(
		(status: {
			ready: boolean;
			probeId?: string | null;
			facts: VodInputTimelineSourceFacts[];
		}) =>
			setTimelineReadiness({
				...status,
				sourceSignature: timelineSourcesSignature,
			}),
		[timelineSourcesSignature],
	);
	const [timelinePreparation, setTimelinePreparation] =
		useState<TimelinePreparation | null>(null);
	const preparationSettings = {
		encoderVersion: state.encoderVersion,
		outputKind: state.output.kind,
		cloudSupported:
			!!state.inputTimeline && canPrepareCloudVodInputTimeline(state),
	};
	const mediaKey = state.inputTimeline
		? timelinePreparationKey(
				state.inputTimeline,
				state.inputFiles,
				{
					credentialId: state.output.credentialId,
					bucket: state.output.bucket,
					prefix: state.output.basePath,
				},
				timelineReadiness.probeId,
				preparationSettings,
			)
		: null;
	const preparationKey =
		mediaKey && timelinePreparation?.task.result?.cloudConcatenation
			? cloudTimelinePreparationKey(mediaKey, preparationSettings)
			: mediaKey;
	const preparationRequired =
		!!state.inputTimeline &&
		vodInputTimelineNeedsPreparation(state.inputTimeline);
	const prepared =
		timelinePreparation?.key === preparationKey &&
		timelineReadiness.ready &&
		!timelineConflictMessage &&
		timelinePreparation.task.status === "SUCCEEDED" &&
		Date.parse(timelinePreparation.task.expiresAt) > Date.now()
			? timelinePreparation.task
			: null;
	// The editor unmounts on the other steps. Reverting a settings change
	// must not revive a previous receipt, even if its task is still valid.
	useEffect(() => {
		if (!timelinePreparation) return;
		const forget = () =>
			setTimelinePreparation((current) =>
				current === timelinePreparation ? null : current,
			);
		if (!prepared) return forget();
		const timer = setTimeout(
			forget,
			Math.max(0, Date.parse(prepared.expiresAt) - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [timelinePreparation, prepared]);
	let submissionState: WizardState = state;
	let preparationRejected = false;
	if (prepared && state.inputTimeline) {
		try {
			submissionState = applyPreparedVodInputTimeline(state, prepared);
		} catch {
			// The task may no longer fit the selected graph. Keep the edit
			// open for a new preparation and withhold submission.
			preparationRejected = true;
		}
	}
	const timeline = state.inputTimeline;
	const {
		docked,
		showPlan,
		setShowPlan,
		planTrigger,
		planColumn,
		inlinePreview,
		layoutFocus,
		goToWizardField,
		restorePlanFocus,
	} = useWizardPlanPlacement(
		step === 1 && Boolean(timeline) && !timelineConflictMessage,
	);
	const planPreviewTab = useState<PlanPreviewTab>("yaml");
	const videoClips =
		timeline?.schemaVersion === 1 ? timeline.clips : timeline?.videoClips;
	const videoClipSources = new Set(videoClips?.map((clip) => clip.sourceKey));
	const preparedRate = preparationRejected
		? undefined
		: prepared?.result?.preparation?.facts.video?.frameRate;
	const measuredRate =
		state.inputTimeline &&
		(!preparationRequired ||
			(!preparationRejected && prepared?.result?.cloudConcatenation)) &&
		timelineReadiness.ready &&
		timelineReadiness.sourceSignature === timelineSourcesSignature &&
		videoClipSources.size === 1
			? timelineReadiness.facts.find((fact) => videoClipSources.has(fact.key))
					?.video?.frameRate
			: undefined;
	const textFilterSourceRate = preparedRate
		? { ...preparedRate, kind: "prepared" as const }
		: measuredRate
			? { ...measuredRate, kind: "measured" as const }
			: undefined;
	const timelineBlocked = Boolean(
		state.inputTimeline &&
			(!timelineReadiness.ready ||
				(preparationRequired && (!prepared || preparationRejected)) ||
				timelineReadiness.sourceSignature !== timelineSourcesSignature ||
				validateVodInputTimeline(state.inputTimeline, timelineReadiness.facts, {
					requireVideo: true,
				}).length > 0),
	);
	const draftBase = useRef(fresh);
	const draftReplacements = useRef<ProtectedVodCopyReplacements | undefined>(
		undefined,
	);
	// The file flow opens on its short view; every step stays one click away.
	const [expanded, setExpanded] = useState(false);
	const simple = fileFlow && !expanded;
	const visibleSteps = state.audioFile || simple ? FILE_STEPS : ALL_STEPS;
	// Named only while it can be acted on: the full view of the file flow.
	const blockers = fileFlow && expanded ? fileOutputBlockers(state) : [];
	/**
	 * A state that arrives whole — a draft, a loaded plan — opens in the view that can
	 * show all of it, so nothing it sets is out of sight from the start.
	 */
	const openState = (next: WizardState, at: number) => {
		const hidden = fileFlow && fileOutputBlockers(next).length > 0;
		setExpanded(hidden);
		setState(fileFlow && !hidden ? collapseToFileOutput(next) : next);
		setStep(
			!fileFlow || hidden || FILE_STEPS.some((item) => item.step === at)
				? at
				: FILE_FORMAT_STEP,
		);
	};
	const [appliedDraftContext, setAppliedDraftContext] = useState<string | null>(
		null,
	);
	const [picker, setPicker] = useState<PickerTarget>(null);
	// Expert mode: an imported plan replaces the form-built one for preview
	// and submission until discarded. Only account bindings are added.
	const [imported, setImported] = useState<ImportedPlan | null>(null);
	const [mappedAzureSource, setMappedAzureSource] =
		useState<Record<string, unknown>>();
	const [showImport, setShowImport] = useState(false);
	const [jsonLoadedForEditing, setJsonLoadedForEditing] = useState(false);
	// ?preset=<name> loads a sample preset. When the wizard form can rebuild
	// the plan exactly (tryImportPresetIntoWizard), the fixture is mapped onto
	// the form steps so the user edits it the familiar way; otherwise it falls
	// back to the verbatim imported-plan path with a reason why.
	const [appliedPreset, setAppliedPreset] = useState<string | null>(null);
	const [appliedTemplateUpdatedAt, setAppliedTemplateUpdatedAt] =
		useState<string>();
	const [mappedPresetName, setMappedPresetName] = useState<string | null>(null);
	const [fallbackReason, setFallbackReason] =
		useState<PresetFallbackReasonKey | null>(null);
	// Delivery-spec drift : retained past the load so every later
	// edit is checked against the spec the operator started from. Dismissible
	// — drift is legitimate; silence about it is the only failure mode.
	const [driftSpec, setDriftSpec] = useState<{
		/** Shipped delivery spec ID or the UUID of a saved delivery preset. */
		id: string | null;
		name: string;
		constraints: DeliveryConstraint[];
	} | null>(null);
	const [driftOpen, setDriftOpen] = useState(false);
	// Only a new opt-in from this banner is cleared on dismissal. Mode edits
	// to an existing commitment keep its original ownership.
	const [chosenDeliveryCommitment, setChosenDeliveryCommitment] =
		useState<WizardState["delivery"]>();
	const activeSpecId = storedDeliveryPresetId(state) ?? state.delivery?.specId;
	const otherDeliveryCommitment =
		activeSpecId !== driftSpec?.id ? state.delivery : undefined;
	// Derived, not stored — survives drafts/presets setting the version
	// externally (P2) without a flag to keep in sync.
	const pinnedVersion = !ENCODER_VERSION_OPTIONS.some(
		(v) => v === state.encoderVersion,
	);
	const credentials = useQuery({
		queryKey: ["credentials"],
		queryFn: () => apiFetch<CredentialSummaryWire[]>("/api/credentials"),
	});
	const validationOptions = {
		azureOutputAccounts: new Map(
			(credentials.isError ? [] : (credentials.data ?? [])).flatMap(
				({ provider, id, config }) =>
					provider === "AZURE_BLOB" && typeof config?.accountName === "string"
						? [[id, config.accountName] as const]
						: [],
			),
		),
		credentialProviders: new Map(
			(credentials.data ?? []).map((c) => [c.id, c.provider]),
		),
	};
	const evaluation = useAzurePreview(
		imported
			? evaluatePlanDocument(imported.raw, t, validationOptions)
			: evaluateWizardState(submissionState, t, validationOptions),
		validationOptions.azureOutputAccounts,
	);
	const vodClipping = useVodClippingEnabled();
	const standaloneAnalysis =
		imported || editPresetId ? undefined : state.standaloneVodAnalysis;
	const analysisRequest = standaloneAnalysis
		? standaloneVodAnalysisSchema.safeParse(standaloneAnalysis)
		: undefined;
	let standaloneIssue: string | undefined;
	if (analysisRequest) {
		if (!vodClipping)
			standaloneIssue = t("wizard.standaloneVodAnalysisUnavailable");
		else if (state.intakeQc)
			standaloneIssue =
				locale === "ja"
					? "入力 QC を必須にするとクリップ API は使えません。クリップ API をオフにしてください。エンコード中の AISA 解析は利用できます。"
					: "The Clipping API cannot use an input QC capture. Turn off the Clipping API. You can still analyze within the main encoding.";
		else if (!analysisRequest.success)
			standaloneIssue = t("wizard.standaloneVodAnalysisPromptRequired");
		else if (
			evaluation.ok &&
			!resolveStandaloneVodAnalysisTarget(evaluation.plan)
		)
			standaloneIssue = t("wizard.standaloneVodAnalysisTargetRequired");
	}
	const muxingEditor = useRef<HTMLDivElement>(null);
	const [returnToReview, setReturnToReview] = useState(false);
	const openIssueStep = (
		target: number,
		muxing?: MuxingFormTarget,
		fieldId?: string,
	) => {
		const navigate = () => {
			if (!visibleSteps.some((item) => item.step === target) && fileFlow)
				setExpanded(true);
			if (step === 7) setReturnToReview(true);
			setStep(target);
		};
		goToWizardField(
			target === 4 && muxing
				? () => revealMuxingIssue(muxingEditor.current, muxing)
				: storageFieldTarget(fieldId ?? "wz-step"),
			step === target ? undefined : navigate,
		);
	};
	const formChecks = vodFormChecks(
		evaluation,
		state,
		simple || state.audioFile !== undefined,
		fileFlow,
		t,
		locale,
	).map((check) => ({
		...check,
		label: t(
			visibleSteps.find(({ step }) => step === check.step)?.label ??
				STEPS[check.step] ??
				"wizard.encoding",
		),
	}));
	if (standaloneIssue)
		formChecks.push({
			step: 5,
			label: t("wizard.encoding"),
			message: standaloneIssue,
		});
	if (!imported && preparationRequired && (!prepared || preparationRejected))
		formChecks.push({
			step: 1,
			label: t("wizard.sources"),
			message: timelinePreparationMessage(locale),
		});
	// Delivery-spec drift : the CURRENT plan — form-built or
	// verbatim-imported — checked against the spec the operator loaded. The
	// RAW plan object, deliberately not `evaluation.plan`: mapping a preset
	// clears its placeholder credentials, so the state is schema-INVALID
	// until the operator picks their own, and gating drift on a full parse
	// hid every deviation during exactly the editing window the banner
	// exists for. checkDeliverySpec path-reads unknown JSON by design.
	// Memoized (review-205 N7): buildPlan already runs once per render for
	// the preview; the drift check must not double it — and an imported
	// spec may carry up to 200 constraint rows.
	const driftDeviations = useMemo(
		() =>
			driftSpec &&
			(imported ||
				(!hasInvalidHevcV2Ladder(state) &&
					(!state.inputTimeline || evaluation.ok)))
				? checkDeliverySpec(
						imported ? imported.raw : buildPlan(submissionState),
						driftSpec,
					)
				: [],
		[driftSpec, imported, submissionState, state, evaluation.ok],
	);
	// Preset map-and-gate: a preset's sample-path tokens (<INSERT…>/{YOUR…})
	// prefill the form's path fields verbatim. They're valid strings, so they
	// pass schema validation — gate Start on them so the user can't submit a
	// placeholder. (Imported plans gate via countPendingPlaceholders instead.)
	// The REFS, not just their count : the import path
	// renders an actionable checklist while the form path told the user only
	// "N placeholder paths" — which fields, and which tokens, existed in the
	// data and were unreachable.
	const formPlaceholderRefs =
		!imported && evaluation.ok
			? collectPlaceholders(
					evaluation.plan as unknown as Record<string, unknown>,
				)
			: [];
	const formPlaceholders = formPlaceholderRefs.length;

	const accounts = useQuery({
		queryKey: ["bitmovin-accounts"],
		queryFn: () => apiFetch<BitmovinAccountDto[]>("/api/bitmovin-accounts"),
	});
	const preset = useQuery({
		queryKey: ["sample-preset", presetName],
		refetchOnMount: "always",
		enabled: presetName !== undefined && presetName !== appliedPreset,
		retry: false,
		queryFn: () =>
			apiFetch<Record<string, unknown>>(
				`/api/sample-presets/${encodeURIComponent(presetName ?? "")}`,
			),
	});
	// ?userPreset=<id> loads a SAVED user preset through the SAME import path
	// (its `body` is a secret-free EncodingPlan). Keyed `user:<id>` so it can't
	// collide with a sample name in the appliedPreset gate.
	// Edit mode rides the same load: one id, one import path, one gate key.
	const loadPresetId = userPresetId ?? editPresetId;
	const userPreset = useQuery({
		queryKey: ["user-preset", loadPresetId],
		refetchOnMount: "always",
		enabled:
			loadPresetId !== undefined && `user:${loadPresetId}` !== appliedPreset,
		retry: false,
		queryFn: () =>
			apiFetch<{
				id: string;
				name: string;
				body: Record<string, unknown>;
				spec?: { constraints: DeliveryConstraint[] } | null;
				updatedAt: string;
			}>(`/api/presets/${loadPresetId}`),
	});
	// ?deliveryPreset=<id> loads a code-shipped delivery spec
	// through the SAME import path; the constraints stay behind for the
	// drift banner. Keyed `delivery:<id>` in the appliedPreset gate.
	const deliveryPreset = useQuery({
		queryKey: ["delivery-preset", deliveryPresetId],
		refetchOnMount: "always",
		enabled:
			deliveryPresetId !== undefined &&
			`delivery:${deliveryPresetId}` !== appliedPreset,
		retry: false,
		queryFn: () =>
			apiFetch<{
				spec: {
					id: string;
					name: string;
					plan: Record<string, unknown>;
					constraints: DeliveryConstraint[];
				};
			}>(`/api/delivery-presets/${encodeURIComponent(deliveryPresetId ?? "")}`),
	});
	// Whichever param is set drives one apply. With the other params undefined
	// this is byte-equivalent to the sample-only path (presetBody =
	// preset.data, presetKey/label = presetName).
	const presetKey = copiedJob
		? `job:${copiedJob.id}`
		: deliveryPresetId
			? `delivery:${deliveryPresetId}`
			: loadPresetId
				? `user:${loadPresetId}`
				: presetName;
	const selectedPresetQuery = deliveryPresetId
		? deliveryPreset
		: loadPresetId
			? userPreset
			: preset;
	// A warm cache can contain an older body while a fresh read is in flight.
	// Finish that read before opening edits, rather than applying cached data.
	const presetReady =
		Boolean(copiedJob) ||
		(selectedPresetQuery.isSuccess &&
			selectedPresetQuery.isFetchedAfterMount &&
			selectedPresetQuery.fetchStatus === "idle");
	const presetUpdatedAt = loadPresetId ? userPreset.data?.updatedAt : undefined;
	const publicPresetBody: Record<string, unknown> | undefined = copiedJob
		? copiedJob.plan
		: deliveryPresetId
			? deliveryPreset.data?.spec.plan
			: loadPresetId
				? userPreset.data?.body
				: preset.data;
	const replacementVersion = `${presetKey ?? ""}:${presetUpdatedAt ?? ""}`;
	const replacement = useWithheldSourceInputs(
		publicPresetBody,
		replacementVersion,
	);
	const presetBody = replacement.body;
	const hasProtectedInputs = replacement.resolvedPaths !== undefined;
	const presetLabel = deliveryPresetId
		? deliveryPreset.data?.spec.name
		: loadPresetId
			? userPreset.data?.name
			: presetName;
	// A user preset saved FROM a delivery-preset import carries its spec
	// beside the plan; loading it re-arms the same drift banner.
	const savedPreset = userPreset.data;
	const loadedSpec = deliveryPresetId
		? deliveryPreset.data?.spec
		: loadPresetId && savedPreset?.spec
			? {
					id: savedPreset.id,
					name: savedPreset.name,
					constraints: savedPreset.spec.constraints,
				}
			: undefined;
	useEffect(() => {
		if (
			!presetReady ||
			presetKey === undefined ||
			presetKey === appliedPreset ||
			presetBody === undefined
		) {
			return;
		}
		const mapping = tryImportPresetIntoWizard(presetBody);
		draftReplacements.current = undefined;
		setAppliedPreset(presetKey);
		// Keep the CAS token with the body actually applied to this edit session.
		// Another reader refreshing React Query must not silently advance it.
		setAppliedTemplateUpdatedAt(presetUpdatedAt);
		// Delivery drift arms on ANY load that carried a spec .
		setDriftSpec(
			loadedSpec
				? {
						id: loadedSpec.id ?? null,
						name: loadedSpec.name,
						constraints: loadedSpec.constraints,
					}
				: null,
		);
		if (mapping.ok) {
			// Form-mappable: prefill the steps and stay in the normal wizard
			// (no imported-plan blob, no "Start (imported plan)"). Keep the source
			// URL so returning can offer its draft; appliedPreset prevents reapply.
			// Clear any prior imported/fallback state so switching FROM a fallback
			// preset TO a mappable one can't leave the stale verbatim plan winning
			// over the freshly mapped form (imported has render priority below).
			setImported(null);
			setShowImport(false);
			setFallbackReason(null);
			const protectedLayout = hasProtectedInputs
				? protectedVodCopyLayout(publicPresetBody, presetBody, mapping.state)
				: null;
			const appliedState = protectedLayout?.state ?? mapping.state;
			setState(appliedState);
			setMappedAzureSource(pinnedAzureSource(appliedState, presetBody));
			draftBase.current = appliedState;
			draftReplacements.current = protectedLayout?.replacements;
			setAppliedDraftContext(
				hasProtectedInputs && !protectedLayout
					? null
					: editPresetId
						? presetUpdatedAt
							? `edit:${editPresetId}:${presetUpdatedAt}`
							: null
						: `${presetKey}:${presetUpdatedAt ?? draftFingerprint(publicPresetBody)}`,
			);
			setStep(0);
			setMappedPresetName(presetLabel ?? null);
		} else {
			// Beyond the form's surface: load verbatim with the reason shown.
			// Drop a prior mapped-preset banner so the two paths stay exclusive.
			setMappedPresetName(null);
			const result = parseImportedPlan(JSON.stringify(presetBody), t);
			if (result.ok) {
				setImported(result.imported);
				setShowImport(true);
				setFallbackReason(mapping.reasonKey);
			}
		}
	}, [
		presetReady,
		presetUpdatedAt,
		presetBody,
		publicPresetBody,
		hasProtectedInputs,
		appliedPreset,
		presetKey,
		editPresetId,
		presetLabel,
		loadedSpec,
		t,
	]);

	const discardImport = () => {
		setImported(null);
		setFallbackReason(null);
		// Edit mode keeps its param here too (review-109pr1: the first guard
		// covered only the clean-import effect; this branch also stripped
		// ?editPreset= and silently degraded the mode).
		if (editPresetId) {
			return;
		}
		if (presetName || loadPresetId || deliveryPresetId) {
			// Drop the preset query param so a reload starts clean (not
			// re-import) — including ?deliveryPreset= (review-205 N2: the
			// third branch was omitted, so a discarded delivery preset
			// re-imported on every reload).
			router.replace("/vod/new");
		}
	};

	// A plan-carried account wins over the wizard selection and satisfies
	// the gate by itself. Otherwise inject the selected account.
	const planAccount = imported ? importedAccountId(imported) : undefined;
	const internalAllowed =
		accounts.data?.some(
			(account) =>
				account.id === (planAccount ?? state.accountId) &&
				account.internalHevcV2 === true,
		) ?? false;
	const hasInternalProfile = imported
		? imported.raw.internal !== undefined
		: !!state.internal ||
			state.videos.some((video) => video.codec === "H265V2");
	const internalBlocked = hasInternalProfile && !internalAllowed;
	// Imported plans submit verbatim, so placeholder credential ids and
	// <INSERT_*>/{YOUR *} tokens would reach Bitmovin as-is — Start stays
	// disabled until the checklist (or a re-import) resolves them. Same
	// detection as the checklist badge; C4 {uuid}/{bitrate} never count.
	const pendingPlaceholders = imported
		? countPendingPlaceholders(imported.raw)
		: 0;
	const draftSource = presetKey === undefined ? fresh : draftBase.current;
	const replacements =
		presetKey === undefined ? undefined : draftReplacements.current;
	const streamingDraft = useWizardDraft({
		kind: "vod",
		legacyCopiedJobId: replacements ? copiedJob?.id : undefined,
		context:
			imported || jsonLoadedForEditing
				? null
				: presetKey === undefined
					? "new"
					: appliedPreset === presetKey
						? appliedDraftContext
						: null,
		value: fileFlow
			? (flowSnapshots.streaming?.state ?? DEFAULT_WIZARD_STATE)
			: state,
		step: fileFlow ? (flowSnapshots.streaming?.step ?? 0) : step,
		canRestore: () => latestForm.current === state,
		onRestore: (saved) => {
			const restored = separateRestoredInputFiles(
				restoreVodWizardDraft(draftSource, saved, replacements),
				inactiveFlowState,
			);
			openState(restored, restored.inputTimeline ? 1 : saved.step);
		},
	});
	// Both slots stay mounted so a quick switch cannot cancel the outgoing
	// form's debounced save or replace the other flow's stored draft.
	const fileDraft = useWizardDraft({
		kind: "vod",
		context:
			flow !== undefined &&
			presetKey === undefined &&
			!imported &&
			!jsonLoadedForEditing
				? "new:file"
				: null,
		value: fileFlow
			? state
			: (flowSnapshots.file?.state ?? FILE_OUTPUT_DEFAULT_STATE),
		step: fileFlow ? step : (flowSnapshots.file?.step ?? 0),
		canRestore: () => latestForm.current === state,
		onRestore: (saved) => {
			const restored = separateRestoredInputFiles(
				restoreVodWizardDraft(FILE_OUTPUT_DEFAULT_STATE, saved),
				inactiveFlowState,
			);
			// Remount timeline preparation before a later step when restoring.
			openState(restored, restored.inputTimeline ? 1 : saved.step);
		},
	});
	const draft = fileFlow ? fileDraft : streamingDraft;

	const qcExecution = imported
		? evaluation.ok
			? evaluation.plan.qc?.execution
			: undefined
		: state.qc?.vmaf || state.qc?.psnr || state.qc?.banding
			? state.qc.execution
			: undefined;
	const qcExecutionValidation = useVmafExecutionValidation(
		qcExecution,
		qcExecution?.backend === "CLOUD",
	);
	const qcExecutionMessage = !qcExecutionValidation.invalid
		? ""
		: qcExecutionValidation.unavailableAuto
			? t("localGpu.auto")
			: qcExecutionValidation.profiles.isError
				? t("qc.executionProfilesUnavailable")
				: qcExecutionValidation.profiles.isFetching
					? t("common.loading")
					: qcExecutionValidation.missingProfile
						? t("qc.measureProfileMissing")
						: t("qc.executionBudgetInvalid");

	const creation = useCreationSubmission(
		"vod",
		presetKey === undefined
			? fileFlow
				? "wizard:new:file"
				: "wizard:new"
			: `wizard:${presetKey}:${presetUpdatedAt ?? ""}`,
	);
	function reviewedSubmission() {
		if (
			timelineBlocked ||
			(prepared && Date.parse(prepared.expiresAt) <= Date.now())
		)
			throw new Error(t("vodTimeline.notReady"));
		if (!evaluation.ok) throw new Error(evaluation.zodMessage);
		let authored = imported
			? buildSubmissionPlan(imported, state.accountId)
			: buildPlan(submissionState);
		if (!imported && mappedAzureSource) {
			const source = buildSubmissionPlan(
				{ raw: mappedAzureSource },
				state.accountId,
			);
			const original = encodingPlanSchema.safeParse(source);
			if (
				original.success &&
				plansDeepEqual(original.data, encodingPlanSchema.parse(authored))
			)
				authored = source;
		}
		return {
			authored,
			plan: withReviewedAzureOutputs(authored, evaluation.plan),
		};
	}
	const submit = useWizardSubmission(
		() => {
			if (internalBlocked) throw new Error(t("hevcV2.unavailable"));
			if (qcExecutionValidation.invalid) throw new Error(qcExecutionMessage);
			if (standaloneIssue) throw new Error(standaloneIssue);
			const { authored, plan } = reviewedSubmission();
			const request = {
				plan: authored,
				...(analysisRequest?.success
					? { standaloneVodAnalysis: analysisRequest.data }
					: {}),
			};
			// Keep one intent across credential refreshes. Pending starts from
			// before account binding can only be looked up, never re-posted.
			const args: Parameters<typeof creation.submit> =
				plan === authored
					? [request]
					: [
							{ ...request, bindAzureOutputs: true },
							() => ({ ...request, plan }),
							{
								legacy: {
									intent: request,
									request: () => ({ body: request, replayOnly: true }),
								},
							},
						];
			return () => creation.submit<{ id: string }>(...args);
		},
		() =>
			!imported && !jsonLoadedForEditing ? draft.afterSubmission() : undefined,
		(job) => router.push(`/vod/jobs/${job.id}`),
	);

	// Template re-edit : PATCH with the LOADED updatedAt as
	// the CAS token — a template edited elsewhere since this page loaded is a
	// 409, surfaced as "reload", never silently overwritten.
	const updateTemplate = useWizardSubmission(
		() => {
			if (internalBlocked) throw new Error(t("hevcV2.unavailable"));
			const path = `/api/presets/${editPresetId}`;
			const body = JSON.stringify({
				plan: reviewedSubmission().plan,
				expectedUpdatedAt: appliedTemplateUpdatedAt,
			});
			return () => apiFetch<{ id: string }>(path, { method: "PATCH", body });
		},
		() =>
			!imported && !jsonLoadedForEditing ? draft.afterSubmission() : undefined,
		() => router.push("/templates"),
	);

	const patch = (partial: Partial<WizardState>) =>
		setState((prev) => patchWizardState(prev, partial, simple));

	const updateDeliveryCommitment = (
		specId: string | null,
		onDeviation?: "WARN" | "REFUSE",
	) => {
		if (imported || specId === null || otherDeliveryCommitment) return;
		const previous = state.delivery;
		const delivery = onDeviation
			? { specId: previous?.specId ?? specId, onDeviation }
			: undefined;
		setState((prev) =>
			prev.delivery === previous
				? patchWizardState(prev, { delivery }, simple)
				: prev,
		);
		if (!previous || previous === chosenDeliveryCommitment)
			setChosenDeliveryCommitment(delivery);
	};

	const switchFlow = (next: VodFlow) => {
		if (!activeFlow || next === activeFlow) return;
		const previous = flowSnapshots[next];
		const nextFile = next === "file";
		const nextState = carryFlowInputs(
			previous?.state ??
				(nextFile ? FILE_OUTPUT_DEFAULT_STATE : DEFAULT_WIZARD_STATE),
			state,
			nextFile,
			nextFile && !previous?.expanded,
		);
		setFlowSnapshots((snapshots) => ({
			...snapshots,
			[activeFlow]: { state, step, expanded },
		}));
		setReturnToReview(false);
		setActiveFlow(next);
		setExpanded(
			nextFile &&
				(Boolean(previous?.expanded) ||
					fileOutputBlockers(nextState).length > 0),
		);
		latestForm.current = nextState;
		setState(nextState);
		setStep(0);
		setTimelineReadiness({ ready: false, facts: [], sourceSignature: "" });
		setTimelinePreparation(null);
		setPendingFlow(null);
		// Keep this form mounted while making the address reloadable and shareable.
		const href = vodFlowHref(next);
		if (replaceFlowHref) replaceFlowHref(href);
		else window.history.replaceState(null, "", href);
		persistVodFlow(next);
	};

	const requestFlow = (next: VodFlow, trigger: HTMLAnchorElement) => {
		const commonOnly = carryFlowInputs(fresh, state, fileFlow, simple);
		if (JSON.stringify(commonOnly) !== JSON.stringify(state)) {
			flowTrigger.current = trigger;
			setPendingFlow(next);
		} else switchFlow(next);
	};

	const collapse = () => {
		setState((prev) => collapseToFileOutput(prev));
		setExpanded(false);
		setStep((at) =>
			FILE_STEPS.some((item) => item.step === at) ? at : FILE_FORMAT_STEP,
		);
	};

	// Apply only on an explicit selection; drafts and imported plans keep their values.
	function selectAccount(accountId: string) {
		const account = accounts.data?.find((item) => item.id === accountId);
		patch({
			accountId,
			...(account
				? {
						cloudRegion:
							account.defaults?.cloudRegion ?? DEFAULT_WIZARD_STATE.cloudRegion,
						encoderVersion:
							account.defaults?.encoderVersion ??
							DEFAULT_WIZARD_STATE.encoderVersion,
					}
				: {}),
		});
	}

	// VMAF-only encode (qc.only) skips all delivery outputs: the Muxings /
	// Thumbnails / Sprites step and the Manifests step are disabled (the storage
	// output picker stays enabled — the qc mirrors write there). The toggle lives
	// in the Encoding-options step's Quality control (VMAF) section.
	const qcOnly = Boolean(
		state.qc?.only && (state.qc.vmaf || state.qc.psnr || state.qc.banding),
	);

	// The location the picker should open at, so an already-chosen credential is
	// never re-asked (it opens straight at the bucket instead).
	const pickerSeed =
		picker === "output"
			? state.output
			: picker === null
				? undefined
				: "mirror" in picker
					? state.additionalOutputs[picker.mirror]
					: "file" in picker
						? state.inputFiles[picker.file]
						: "hdr10PlusMetadata" in picker
							? state.inputFiles.find(
									(file) =>
										file.key ===
										state.sources?.hdr10PlusStreams?.find(
											(stream) => stream.key === picker.hdr10PlusMetadata,
										)?.videoInputFile,
								)
							: state.inputFiles.at(-1);

	const allCredentials = credentials.data ?? [];
	function listNotice(query: {
		isPending: boolean;
		isError: boolean;
		error: unknown;
	}) {
		if (query.isPending) return t("common.loading");
		if (query.isError)
			return t(
				query.error instanceof ApiError && query.error.status === 403
					? "wizardVod.listDenied"
					: "wizardVod.listError",
			);
		return undefined;
	}
	const credentialNotice = listNotice(credentials);
	const accountNotice = listNotice(accounts);
	const missingAccount =
		!!state.accountId &&
		!accounts.data?.some((account) => account.id === state.accountId);
	const outputSelectable = (provider: string) =>
		outputKindForProvider(provider) !== null;
	// "Bucket" / "Container" / "Host" depending on the output storage kind.
	const locationLabel = (kind: WizardState["output"]["kind"]) =>
		kind === "AZURE" ? t("wizard.container") : t("wizard.bucket");

	function selectOutputCredential(id: string) {
		const provider = allCredentials.find((c) => c.id === id)?.provider;
		// `outputSelectable` (the picker filter) and this provider→kind mapping are
		// the single source of truth for which providers are offered as encoding
		// I/O. AWS_S3→S3, Azure→AZURE, Akamai/OCI/GenericS3→GENERIC_S3
		// (C10), GCS-HMAC→GCS, GCS-service-account→GCS_SERVICE_ACCOUNT.
		// Role credentials map to their own kind and use manual bucket and path.
		const kind = outputKindForProvider(provider);
		if (kind === null) {
			console.warn(
				`[vod-wizard] Unsupported output provider "${provider}" is not selectable as encoding I/O; ignoring selection.`,
			);
			return;
		}
		setState((prev) => ({
			...prev,
			output: withOutputCredential(prev.output, kind, id),
		}));
	}

	// A selected template owns the initial form. Keep edits unavailable until
	// its plan is applied so a late response cannot replace user input.
	if (presetReady && presetKey !== appliedPreset && replacement.malformed)
		return (
			<p role="alert" className="text-rose-400 text-sm">
				{t("templates.notAPlan")}
			</p>
		);
	if (
		presetReady &&
		presetKey !== undefined &&
		presetKey !== appliedPreset &&
		replacement.pending
	)
		return (
			<WithheldSourceInputs
				key={replacementVersion}
				sources={replacement.pending}
				onResolve={replacement.resolve}
			/>
		);
	if (presetKey !== undefined && presetKey !== appliedPreset) {
		const requestedName =
			presetLabel ?? deliveryPresetId ?? loadPresetId ?? presetName ?? "";
		return (
			<section className="space-y-4">
				<h1 className="font-semibold text-xl text-zinc-50">
					{t("wizard.newVodJob")}
				</h1>
				{selectedPresetQuery.isError ? (
					<>
						<p role="alert" className="text-red-400 text-sm">
							{t("wizardX.couldNotLoadPresetNamed", { name: requestedName })}
						</p>
						<Button
							variant="secondary"
							onClick={() => selectedPresetQuery.refetch()}
						>
							{t("common.retry")}
						</Button>
						<Link href="/templates" className="block text-sm underline">
							{t("wizard.chooseFromTemplates")}
						</Link>
					</>
				) : (
					<p role="status" className="text-sm text-zinc-400">
						{t("wizardX.loadingPreset")} {requestedName}…
					</p>
				)}
			</section>
		);
	}

	const timelineAction = (
		<Button
			variant="secondary"
			size="sm"
			disabled={
				!state.inputTimeline &&
				((state.sources?.encodings?.length ?? 0) > 0 ||
					Boolean(timelineConflictMessage))
			}
			onClick={() =>
				patch(
					state.inputTimeline
						? { inputTimeline: undefined }
						: {
								inputTimeline: {
									schemaVersion: 2,
									id: crypto.randomUUID(),
									audioEnabled: state.audios.length > 0,
									durationMs: 0,
									videoClips: [],
									audioClips: [],
								},
							},
				)
			}
		>
			{t(state.inputTimeline ? "vodTimeline.ordinary" : "vodTimeline.edit")}
		</Button>
	);

	const nextCheck =
		!imported && step !== 7 && !evaluation.ok && evaluation.inputIssues?.length
			? formChecks[0]
			: undefined;
	const nextInput = nextCheck
		? {
				label: nextCheck.message,
				stepLabel: nextCheck.label,
				sameStep: step === nextCheck.step,
				onSelect: () =>
					openIssueStep(nextCheck.step, nextCheck.muxing, nextCheck.fieldId),
				summary: (
					<p className="text-zinc-300">
						{t(fileFlow ? "vodFlow.file" : "vodFlow.streaming")}
					</p>
				),
			}
		: undefined;
	const stepNavigation = {
		steps: visibleSteps.map(({ step, label }) => ({ step, label: t(label) })),
		currentStep: step,
		onStepChange: (target: number) => {
			setReturnToReview(false);
			setStep(target);
		},
		navigationDisabledReason:
			submit.isPaused || updateTemplate.isPaused
				? t("wizardVod.waiting")
				: submit.isPending
					? t("wizard.starting")
					: updateTemplate.isPending
						? t("wizard.saving")
						: undefined,
	};
	return (
		<WizardPlanLayout
			{...layoutFocus}
			previewRef={planColumn}
			preview={
				docked ? (
					<PlanPreview
						nextInput={nextInput}
						docked
						tabState={planPreviewTab}
						evaluation={evaluation}
						formErrorsInReview={!imported}
					/>
				) : undefined
			}
		>
			<div className="min-w-0">
				{copiedJob ? (
					<p role="status" className="mb-3 text-sm text-zinc-400">
						{t("wizard.copiedJobHint")}
					</p>
				) : null}
				{editPresetId ? (
					<p
						role="status"
						className="mb-3 rounded-md border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-amber-200 text-xs"
					>
						{t("templates.editingBanner", {
							name: userPreset.data?.name ?? "…",
						})}
					</p>
				) : null}
				<header className="flex flex-wrap items-center justify-between gap-3">
					<h1 className="font-semibold text-xl text-zinc-50">
						{t("wizard.newVodJob")}
					</h1>
					<div className="flex flex-wrap items-center gap-2">
						<Link
							href="/templates"
							className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-900 px-3 font-medium text-xs text-zinc-200 transition-colors hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-2"
						>
							{t("wizard.chooseFromTemplates")}
						</Link>
						{/* While a plan is imported, Discard import is the control. */}
						{!imported ? (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => setShowImport((v) => !v)}
							>
								{showImport
									? t("wizard.hideImport")
									: t("wizard.importPlanJson")}
							</Button>
						) : null}
					</div>
					<WizardDraftOffer
						compact
						{...draft}
						restore={() =>
							draft.restore(legacyVodMetadataOnly(draftSource, draft.pending))
						}
						retainedSettings={draft.retained?.value}
						legacyVersion={draft.pending?.legacyVodFilters}
						legacySettings={
							legacyVodMetadataOnly(draftSource, draft.pending)
								? draft.pending?.value
								: undefined
						}
					/>
				</header>

				{[
					{ query: accounts, message: t("wizard.accountsLoadFailed") },
					{ query: credentials, message: t("wizard.credentialsLoadFailed") },
				].map(({ query, message }) =>
					query.isError ? (
						<div
							key={message}
							role="alert"
							className="mt-3 flex flex-wrap items-center gap-2 text-red-400 text-sm"
						>
							<span>{message}</span>
							<Button
								variant="secondary"
								size="sm"
								disabled={query.isFetching}
								onClick={() => query.refetch()}
							>
								{t("common.retry")}
							</Button>
						</div>
					) : null,
				)}
				{!imported && (driftSpec || otherDeliveryCommitment) ? (
					<div className="flex flex-wrap items-center gap-3 rounded-md border border-zinc-800 bg-zinc-900/40 px-3 py-2">
						{driftSpec ? (
							<p className="text-sm text-zinc-300">
								{t("wizardX.deliverySpecLoaded", { name: driftSpec.name })}
							</p>
						) : null}
						{otherDeliveryCommitment ? (
							<p className="break-all text-xs text-zinc-400">
								{t("wizardX.deliveryActiveCommitment", {
									specId: otherDeliveryCommitment.specId,
									mode: otherDeliveryCommitment.onDeviation ?? "REFUSE",
								})}
							</p>
						) : driftSpec && driftSpec.id !== null ? (
							<span className="flex items-center gap-2 text-xs text-zinc-400">
								{/* htmlFor, not a wrapping label: with the select nested,
								    the label's accessible text swallows the option text and
								    the label query stops matching. */}
								<label htmlFor="wz-delivery-commit">
									{t("wizardX.deliveryCommitmentLabel")}
								</label>
								<SelectNative
									id="wz-delivery-commit"
									className="h-8 w-auto text-xs"
									value={
										state.delivery
											? (state.delivery.onDeviation ?? "REFUSE")
											: ""
									}
									onChange={(e) => {
										const mode = e.target.value;
										updateDeliveryCommitment(
											driftSpec.id,
											mode === "WARN" || mode === "REFUSE" ? mode : undefined,
										);
									}}
								>
									<option value="">{t("wizardX.deliveryCommitNone")}</option>
									<option value="WARN">
										{t("wizardX.deliveryCommitWarn")}
									</option>
									<option value="REFUSE">
										{t("wizardX.deliveryCommitRefuse")}
									</option>
								</SelectNative>
							</span>
						) : null}
					</div>
				) : null}
				{driftSpec && driftDeviations.length > 0 ? (
					<div className="rounded-md border border-amber-900/60 bg-amber-950/30 px-3 py-2">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-amber-200 text-sm">
								{t("wizardX.deliveryDrift", {
									name: driftSpec.name,
									count: driftDeviations.length,
								})}
							</p>
							<span className="flex items-center gap-2">
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setDriftOpen((open) => !open)}
								>
									{driftOpen
										? t("wizardX.deliveryDriftHide")
										: t("wizardX.deliveryDriftShow")}
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										setDriftSpec(null);
										setDriftOpen(false);
										if (
											state.delivery &&
											state.delivery === chosenDeliveryCommitment
										)
											updateDeliveryCommitment(driftSpec.id);
									}}
								>
									{t("wizardX.deliveryDriftDismiss")}
								</Button>
							</span>
						</div>
						{driftOpen ? (
							<div className="mt-2 overflow-x-auto">
								<table className="w-full text-left text-xs">
									<thead>
										<tr className="text-zinc-500">
											<th className="py-1 pr-3 font-medium">
												{t("wizardX.deliveryDriftRequirement")}
											</th>
											<th className="py-1 pr-3 font-medium">
												{t("wizardX.deliveryDriftFound")}
											</th>
										</tr>
									</thead>
									<tbody className="divide-y divide-zinc-800/70">
										{driftDeviations.map((deviation) => (
											<tr key={`${deviation.requirement}-${deviation.path}`}>
												<td className="py-1 pr-3 text-zinc-300">
													{deviation.requirement}
													<code className="ml-1 text-[10px] text-zinc-600">
														{deviation.path}
													</code>
												</td>
												<td className="py-1 pr-3 font-mono text-amber-300">
													{deviation.actual === undefined
														? t("wizardX.deliveryDriftAbsent")
														: JSON.stringify(deviation.actual)}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						) : null}
					</div>
				) : null}
				{jsonLoadedForEditing && !imported ? (
					<p
						role="status"
						className="mt-4 rounded-lg border border-emerald-900 bg-emerald-950/30 p-3 text-sm text-zinc-300"
					>
						{t("wizardX.importLoadedForEditing")}
					</p>
				) : null}
				{mappedPresetName && !imported ? (
					<div className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-emerald-900 bg-emerald-950/30 p-3">
						<p className="text-sm text-zinc-300">
							{t("wizardX.loadedPreset")}{" "}
							<span className="font-mono text-emerald-300">
								{mappedPresetName}
							</span>
							{t("wizardX.loadedPresetTail")}
						</p>
						<button
							type="button"
							aria-label={t("wizard.dismissPresetNotice")}
							className="shrink-0 rounded px-2 text-lg text-zinc-500 leading-none hover:text-zinc-300"
							onClick={() => setMappedPresetName(null)}
						>
							×
						</button>
					</div>
				) : null}
				{imported && fallbackReason ? (
					<p className="mt-4 rounded-lg border border-amber-900/60 bg-amber-950/20 p-3 text-amber-200/90 text-sm">
						{t("wizardX.importCannotEditWithoutLoss")}
					</p>
				) : null}
				{showImport || imported ? (
					<div className="mt-4">
						<PlanImportSection
							allowEdit
							imported={imported}
							onLoad={(loaded) => {
								const mapping = tryImportPresetIntoWizard(loaded.raw);
								if (mapping.ok) {
									draftBase.current = mapping.state;
									setMappedAzureSource(
										pinnedAzureSource(mapping.state, loaded.raw),
									);
									setJsonLoadedForEditing(true);
									openState(mapping.state, 0);
									setImported(null);
									setShowImport(false);
									setFallbackReason(null);
									setMappedPresetName(null);
								} else {
									setImported(loaded);
									setShowImport(true);
									setMappedPresetName(null);
									setFallbackReason(mapping.reasonKey);
								}
							}}
							onDiscard={discardImport}
						/>
					</div>
				) : null}
				{imported && (presetKey !== undefined || pendingPlaceholders > 0) ? (
					<div className="mt-4">
						<PresetChecklist
							imported={imported}
							credentials={allCredentials}
							onUpdate={setImported}
						/>
					</div>
				) : null}
				{internalBlocked ? (
					<p role="alert" className="mt-4 text-amber-400 text-sm">
						{t("hevcV2.unavailable")}
					</p>
				) : null}
				{qcExecutionValidation.invalid &&
				(imported || step === STEPS.length - 1) ? (
					<div role="alert" className="mt-4 space-y-2 text-amber-400 text-sm">
						<p>{qcExecutionMessage}</p>
						{qcExecutionValidation.profiles.isError ? (
							<Button
								variant="secondary"
								size="sm"
								disabled={qcExecutionValidation.profiles.isFetching}
								onClick={() => qcExecutionValidation.profiles.refetch()}
							>
								{t("common.retry")}
							</Button>
						) : null}
					</div>
				) : null}
				{imported ? (
					<div className="mt-6 space-y-3">
						{planAccount ? (
							<p className="text-sm text-zinc-400">
								{t("wizardX.bitmovinAccountFromPlan")}{" "}
								<span className="font-mono text-zinc-300">{planAccount}</span>
							</p>
						) : (
							<Field
								label={t("wizard.bitmovinAccount")}
								htmlFor="wz-import-account"
								help={t("wizard.injectedIntoBitmovinAccountidTheOneException")}
							>
								<SelectNative
									id="wz-import-account"
									value={state.accountId}
									onChange={(e) => patch({ accountId: e.target.value })}
								>
									<option value="">{t("wizard.selectAccount")}</option>
									{(accounts.data ?? []).map((account) => (
										<option key={account.id} value={account.id}>
											{account.label}
										</option>
									))}
								</SelectNative>
							</Field>
						)}
						{submit.isError ? (
							<WizardSubmissionError
								error={submit.error}
								fallback={t("wizard.submitFailed")}
							/>
						) : null}
						{pendingPlaceholders > 0 ? (
							<p role="alert" className="text-red-400 text-sm">
								{t("wizardX.placeholdersMustBeReplaced", {
									count: pendingPlaceholders,
								})}
							</p>
						) : null}
						{updateTemplate.isError ? (
							<p role="alert" className="text-red-400 text-sm">
								{updateTemplate.error instanceof ApiError &&
								updateTemplate.error.status === 409
									? t("templates.editConflict")
									: String(updateTemplate.error)}
							</p>
						) : null}
						{editPresetId ? (
							<Button
								disabled={
									internalBlocked ||
									timelineBlocked ||
									!evaluation.ok ||
									evaluation.issues.some((i) => i.level === "error") ||
									pendingPlaceholders > 0 ||
									updateTemplate.isPending
								}
								onClick={() => updateTemplate.mutate()}
							>
								{updateTemplate.isPending
									? t("templates.updating")
									: t("templates.updateTemplate")}
							</Button>
						) : (
							<Button
								disabled={
									internalBlocked ||
									qcExecutionValidation.invalid ||
									timelineBlocked ||
									!evaluation.ok ||
									(!state.accountId && !planAccount) ||
									evaluation.issues.some((i) => i.level === "error") ||
									pendingPlaceholders > 0 ||
									submit.isPending
								}
								onClick={() => submit.mutate()}
							>
								{submit.isPending
									? t("wizard.starting")
									: (submitLabel ?? t("wizard.startEncodingImportedPlan"))}
							</Button>
						)}
					</div>
				) : null}
				{imported ? <PlanPresetsPanel evaluation={evaluation} /> : null}
				{imported ? null : (
					<WizardStepBar
						{...stepNavigation}
						besidePlan={docked}
						actions={
							<>
								{state.audioFile ? null : simple ? (
									<Button
										variant="ghost"
										size="sm"
										onClick={() => setExpanded(true)}
									>
										{t("vodFlow.showAll")}
									</Button>
								) : fileFlow ? (
									<Button
										variant="ghost"
										size="sm"
										disabled={blockers.length > 0}
										aria-describedby={
											blockers.length > 0 ? "wz-simple-blocked" : undefined
										}
										onClick={collapse}
									>
										{t("vodFlow.backToSimple")}
									</Button>
								) : null}
								{step !== 7 && returnToReview ? (
									<Button
										variant="secondary"
										size="sm"
										onClick={() =>
											goToWizardField("wz-review", () =>
												stepNavigation.onStepChange(7),
											)
										}
									>
										{t("wizardGuide.backReview")}
									</Button>
								) : null}
								{step !== 7 && !docked ? (
									<Button
										ref={planTrigger}
										variant="secondary"
										size="sm"
										aria-label={t("wizard.showPlan")}
										onClick={() => setShowPlan(true)}
									>
										{t("wizard.showPlan")}
									</Button>
								) : null}
							</>
						}
					/>
				)}
				{blockers.length > 0 && !imported ? (
					<p
						id="wz-simple-blocked"
						className="mt-1 text-right text-xs text-zinc-500"
					>
						{t("vodFlow.simpleBlocked", {
							steps: new Intl.ListFormat(locale, {
								type: "conjunction",
							}).format(blockers.map((home) => t(BLOCKER_STEP[home]))),
						})}
					</p>
				) : null}

				<div
					className={`@container/wizard min-w-0 space-y-4 ${docked ? "mt-6" : "mt-2"}`}
					hidden={Boolean(imported)}
				>
					{step === 0 ? (
						<>
							<div
								className={
									docked
										? "space-y-4"
										: "flex flex-wrap items-start gap-x-4 gap-y-3"
								}
							>
								{activeFlow !== undefined &&
								presetKey === undefined &&
								!imported &&
								!jsonLoadedForEditing ? (
									<VodFlowSwitch flow={activeFlow} onChange={requestFlow} />
								) : null}
								<div className="min-w-0 flex-[2_1_17rem]">
									<Field label={t("wizard.jobName")} htmlFor="wz-name">
										<Input
											id="wz-name"
											value={state.name}
											placeholder="my-first-encoding"
											onChange={(e) => {
												const name = e.target.value;
												setState((prev) =>
													fileFlow
														? // File names follow the job name; the folder is used as given.
															{ ...prev, ...renameFileJob(prev, name) }
														: {
																...prev,
																name,
																// Keep the name-namespaced output base in sync (no-op
																// unless the base still follows the folder/name shape).
																output: {
																	...prev.output,
																	basePath: renameOutputBase(
																		prev.output.basePath,
																		prev.name,
																		name,
																	),
																},
															},
												);
											}}
										/>
									</Field>
								</div>

								<div className="min-w-0 flex-[1_1_14rem]">
									<Field
										label={t("wizard.bitmovinAccount")}
										htmlFor="wz-account"
										help={t("wizard.configuredInSettingsBitmovinAccounts")}
									>
										<SelectNative
											id="wz-account"
											value={state.accountId}
											onChange={(e) => selectAccount(e.target.value)}
										>
											<option value="">
												{accountNotice ?? t("wizard.selectAccount")}
											</option>
											{missingAccount ? (
												<option value={state.accountId} disabled>
													{accountNotice ?? t("wizardVod.savedAccount")}
												</option>
											) : null}
											{(accounts.data ?? []).map((account) => (
												<option key={account.id} value={account.id}>
													{account.label}
												</option>
											))}
										</SelectNative>
									</Field>
								</div>
							</div>

							<div
								className={
									docked
										? "grid min-w-0 grid-cols-1 items-start gap-4 @min-[30rem]/wizard:grid-cols-2"
										: "flex flex-wrap items-start gap-x-4 gap-y-3"
								}
							>
								<div className="min-w-0 max-w-full">
									<Field label={t("wizard.cloudRegion")} htmlFor="wz-region">
										<SelectNative
											id="wz-region"
											className={docked ? undefined : "w-52 max-w-full"}
											value={state.cloudRegion}
											onChange={(e) => patch({ cloudRegion: e.target.value })}
										>
											{!BITMOVIN_CLOUD_REGIONS.some(
												(region) => region === state.cloudRegion,
											) ? (
												<option value={state.cloudRegion}>
													{state.cloudRegion}
												</option>
											) : null}
											{BITMOVIN_CLOUD_REGIONS.map((region) => (
												<option key={region} value={region}>
													{region}
												</option>
											))}
										</SelectNative>
									</Field>
								</div>
								<div className="min-w-0 max-w-full">
									<Field
										label={t("wizard.encoderVersion")}
										htmlFor="wz-version"
										help={
											state.encoderVersion === "2.294.0"
												? t("wizard.encoderVersion2294Help")
												: pinnedVersion
													? t("wizard.pinnedVersionEG22660")
													: undefined
										}
									>
										<div className="flex flex-wrap gap-2">
											<SelectNative
												id="wz-version"
												className="w-52 max-w-full"
												value={pinnedVersion ? "PINNED" : state.encoderVersion}
												onChange={(event) =>
													patch({
														encoderVersion:
															event.target.value === "PINNED"
																? ""
																: event.target.value,
													})
												}
											>
												{ENCODER_VERSION_OPTIONS.map((version) => (
													<option key={version} value={version}>
														{version}
													</option>
												))}
												<option value="PINNED">
													{t("wizard.pinnedVersion")}
												</option>
											</SelectNative>
											{pinnedVersion ? (
												<Input
													aria-label={t("wizard.pinnedEncoderVersion")}
													className="w-32 max-w-full"
													placeholder="2.266.0"
													value={state.encoderVersion}
													onChange={(event) =>
														patch({ encoderVersion: event.target.value })
													}
												/>
											) : null}
										</div>
									</Field>
								</div>
							</div>
						</>
					) : null}

					{step === 1 && state.audioFile ? (
						<InputFilesEditor
							credentialNotice={credentialNotice}
							state={state}
							reservedKeys={inactiveInputKeys}
							credentials={allCredentials}
							onPatch={patch}
							onBrowse={(index) => setPicker({ file: index })}
						/>
					) : null}
					{step === 1 && !state.audioFile ? (
						<>
							{state.inputTimeline ? (
								<WizardSectionHeader
									title={t("vodTimeline.title")}
									headingClassName="text-base text-zinc-100"
									titleAccessory={
										timelinePreviewNotice === undefined ? (
											<HelpOverlay label={t("vodTimeline.title")}>
												<span className="whitespace-pre-line">
													{t(
														canRenderPreview
															? "vodTimeline.help"
															: "localGpu.timelineHelp",
													)}
												</span>
											</HelpOverlay>
										) : null
									}
								>
									{timelineAction}
								</WizardSectionHeader>
							) : null}
							{timelineConflictMessage ? (
								<p
									className="text-xs text-amber-300"
									role={state.inputTimeline ? "alert" : undefined}
								>
									{t(timelineConflictMessage)}
								</p>
							) : null}
							{state.inputTimeline && !timelineConflictMessage ? (
								<>
									<VodInputTimelineEditor
										document={state.inputTimeline}
										previewNotice={timelinePreviewNotice}
										onChange={(document) => patch({ inputTimeline: document })}
										sources={state.inputFiles}
										onAddSource={() => setPicker({ timelineAdd: true })}
										onUseFavorite={(favorite) => {
											const imported = applyVodInputFavorite(
												state,
												favorite,
												() => crypto.randomUUID().replaceAll("-", ""),
											);
											setState(imported.state);
											// An output logo is a filter of the Ladder step. The
											// simple view cannot show it, so the job goes on in
											// the view that can.
											if (
												simple &&
												fileOutputBlockers(imported.state).length > 0
											)
												setExpanded(true);
										}}
										canUseLogo={
											state.videos.length > 0 &&
											state.inputFiles.some(
												(file) => file.path && file.purpose !== "FILTER_IMAGE",
											)
										}
										canUseMedia={
											state.inputFiles.filter(
												(file) => file.path && file.purpose !== "FILTER_IMAGE",
											).length < MAX_VOD_TIMELINE_SOURCES
										}
										imageOutput={{
											credentialId: state.output.credentialId,
											bucket: state.output.bucket,
											prefix: state.output.basePath,
										}}
										imageCredentials={allCredentials}
										onImportPreparedSource={(file) =>
											patch({
												inputFiles: importPreparedImageFile(
													state.inputFiles,
													file,
												),
											})
										}
										onReadinessChange={onTimelineReadiness}
										preparationSettings={preparationSettings}
										preparationRejected={preparationRejected}
										onPreparationChange={setTimelinePreparation}
									/>
									<KeyframesEditor state={state} onPatch={patch} />
									<details className="rounded-md border border-zinc-800 p-3">
										<summary className="cursor-pointer text-sm text-zinc-400">
											{t("vodTimeline.sourceSettings")}
										</summary>
										<div className="mt-4">
											<InputFilesEditor
												credentialNotice={credentialNotice}
												state={state}
												reservedKeys={inactiveInputKeys}
												credentials={allCredentials}
												onPatch={patch}
												onBrowse={(index) => setPicker({ file: index })}
											/>
										</div>
									</details>
								</>
							) : (
								<>
									<InputFilesEditor
										credentialNotice={credentialNotice}
										state={state}
										reservedKeys={inactiveInputKeys}
										credentials={allCredentials}
										onPatch={patch}
										onBrowse={(index) => setPicker({ file: index })}
										headingAction={
											state.inputTimeline ? undefined : timelineAction
										}
									/>
									<SourcesSection
										state={state}
										onPatch={patch}
										fileView={simple}
										onBrowseHdr10PlusMetadata={(key) =>
											setPicker({ hdr10PlusMetadata: key })
										}
									/>
								</>
							)}
						</>
					) : null}

					{step === 1 || (step === 7 && state.intakeQc) ? (
						<IntakeQcControl
							key={timelineSourcesSignature}
							state={state}
							onChange={(intakeQc) =>
								setState((prev) =>
									prev.inputFiles === state.inputFiles &&
									prev.inputTimeline === state.inputTimeline
										? { ...prev, intakeQc }
										: prev,
								)
							}
						/>
					) : null}

					{step === 2 && (simple || state.audioFile) ? (
						<>
							{/* The files stay editable: their height, bitrate and codec
							    are what gets measured. */}
							{qcOnly ? (
								<p className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-amber-200/90 text-xs">
									{t("vodFlow.measureOnlyFormatNote", {
										option: t(measureOnlyLabel(state.qc, simple)),
									})}
								</p>
							) : null}
							<FileOutputSection
								state={state}
								hevcV2Available={internalAllowed}
								onPatch={patch}
							/>
						</>
					) : null}

					{step === 2 && !simple && !state.audioFile ? (
						<LadderSection
							hevcV2Available={internalAllowed}
							otherFlow={inactiveFlowState}
							textFilterSourceRate={
								timelineConflictMessage ? undefined : textFilterSourceRate
							}
							state={state}
							credentials={allCredentials}
							onPatch={patch}
							audioGuardControl={
								<label
									htmlFor="wz-audio-guard"
									className="flex items-center gap-2 text-sm text-zinc-300"
								>
									<input
										id="wz-audio-guard"
										type="checkbox"
										className="h-4 w-4 accent-emerald-600"
										checked={state.audioGuard}
										onChange={(e) => patch({ audioGuard: e.target.checked })}
									/>
									{t("ui.guardAudioRenditionsWithAudiostreamcountGt0")}
								</label>
							}
						/>
					) : null}

					{step === 2 && internalAllowed && hasInternalProfile ? (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => goToWizardField("wz-hevc-v2", () => setStep(5))}
						>
							{t("wizardVod.hevcSettings")}
						</Button>
					) : null}
					{step === 2 && !qcOnly ? (
						<SupplementalOutputs
							purpose="captions"
							state={state}
							onPatch={patch}
						/>
					) : null}

					{step === 5 ? (
						<>
							{internalAllowed && hasInternalProfile ? (
								<div className="space-y-2">
									<HevcV2ProfileField
										profile={state.internal?.hevcV2}
										encoderVersion={state.encoderVersion}
										profileAlone={bcfOverrideAlone(state)}
										onChange={(hevcV2) =>
											patch({ internal: hevcV2 ? { hevcV2 } : undefined })
										}
									/>

									{state.internal?.hevcV2 &&
									"useEncoderDefault" in state.internal.hevcV2 &&
									state.encoderVersion !==
										INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION ? (
										<Button
											variant="secondary"
											size="sm"
											onClick={() =>
												goToWizardField("wz-version", () => setStep(0))
											}
										>
											{t("wizardVod.changeVersion")}
										</Button>
									) : null}
								</div>
							) : null}
							{state.audioFile ? (
								<>
									<LabelsAndInfrastructureSection
										state={state}
										onPatch={patch}
									/>
									<NielsenWatermarking
										value={state.nielsen}
										hasAudio={state.audioFile.mode !== "COPY"}
										onChange={(nielsen) => patch({ nielsen })}
									/>
								</>
							) : (
								<EncodingOptionsSection
									state={state}
									onPatch={patch}
									credentials={allCredentials}
									fileView={simple}
									jobFolder={fileFlow ? fileJobFolder(state.name) : undefined}
									showStandaloneAnalysis={!editPresetId}
								/>
							)}
							{state.audioFile && standaloneAnalysis ? (
								<StandaloneVodAnalysisOptions
									value={standaloneAnalysis}
									canEnable={false}
									onChange={(standaloneVodAnalysis) =>
										patch({ standaloneVodAnalysis })
									}
								/>
							) : null}
							{state.audioFile && !qcOnly ? (
								<SupplementalOutputs
									purpose="adCues"
									state={state}
									onPatch={patch}
								/>
							) : null}
							<Collapsible
								summary={t("encodingCustomData.titleCount", {
									count: Object.keys(state.customData ?? {}).length,
								})}
							>
								<EncodingCustomDataEditor
									value={state.customData}
									onChange={(customData) => patch({ customData })}
									embedded
								/>
							</Collapsible>
						</>
					) : null}

					{step === 3 ? (
						<>
							<StorageLocation
								credentialNotice={credentialNotice}
								idBase="wz-out"
								credentials={allCredentials}
								selectable={outputSelectable}
								browsable={outputKindIsBrowsable(state.output.kind)}
								credentialId={state.output.credentialId}
								showBucket={
									state.output.kind !== "SFTP" &&
									state.output.kind !== "AKAMAI_NETSTORAGE"
								}
								bucket={state.output.bucket}
								bucketLabel={locationLabel(state.output.kind)}
								path={
									fileFlow
										? state.output.basePath
										: (splitOutputFolder(state.output.basePath, state.name) ??
											state.output.basePath)
								}
								pathLabel={t("uiX.outputFolderLabel")}
								pathPlaceholder="output"
								pathHelp={
									fileFlow
										? t("vodFlow.folderHelp")
										: t("uiX.jobOutputPathHint", {
												heightToken: "{height}",
												bitrateToken: "{bitrate}",
											})
								}
								onCredentialChange={(id) => {
									selectOutputCredential(id);
									if (id !== "" && isS3Credential(allCredentials, id)) {
										setPicker("output");
									}
								}}
								onChange={(p) =>
									patch({
										output: {
											...state.output,
											...(p.bucket !== undefined ? { bucket: p.bucket } : {}),
											...(p.path !== undefined
												? {
														basePath: fileFlow
															? p.path
															: joinOutputName(p.path, state.name),
													}
												: {}),
										},
									})
								}
								onBrowse={() => setPicker("output")}
							/>
							<GcsRegionControl
								idBase="wz-out"
								kind={state.output.kind}
								value={state.output.region}
								onChange={(region) =>
									patch({ output: { ...state.output, region } })
								}
							/>
							<VodOutputAcl
								output={state.output}
								onChange={(output) => patch({ output })}
							/>

							<Collapsible
								id="wz-mirrors"
								summary={
									state.additionalOutputs.length
										? t("wizardVod.configured", {
												title: t("wizard.deliveryMirrors"),
												count: state.additionalOutputs.length,
											})
										: t("wizardVod.optional", {
												title: t("wizard.deliveryMirrors"),
											})
								}
								initialOpen={state.additionalOutputs.length > 0}
								help={t("wizardX.deliveryMirrorsHint")}
							>
								<Button
									type="button"
									variant="secondary"
									size="sm"
									onClick={() =>
										patch({
											additionalOutputs: [
												...state.additionalOutputs,
												{
													credentialId: "",
													kind: "S3",
													bucket: "",
													name: "Mirror Output",
												},
											],
										})
									}
								>
									{t("wizard.addDeliveryMirror")}
								</Button>

								{/* The mirror row was a HAND-ROLLED subset of StorageLocation —
								    a provider select and a bare bucket text box — so it never
								    got the picker the primary output has had all along, and the
								    owner had to type bucket names from memory (2026-08-20).
								    Re-implementing part of a component is how the two drifted;
								    using the component is what keeps them together. */}
								{state.additionalOutputs.map((mirror, index) => (
									<div key={index} className="flex items-start gap-2">
										<div className="min-w-0 flex-1">
											<StorageLocation
												credentialNotice={credentialNotice}
												idBase={`wz-mirror-${index}`}
												credentials={allCredentials}
												selectable={outputSelectable}
												browsable={outputKindIsBrowsable(mirror.kind)}
												credentialId={mirror.credentialId}
												credentialLabelText={t("uiX.namedNField", {
													item: t("wizard.deliveryMirror"),
													n: index + 1,
													field: t("common.provider"),
												})}
												showBucket={
													mirror.kind !== "SFTP" &&
													mirror.kind !== "AKAMAI_NETSTORAGE"
												}
												bucket={mirror.bucket}
												bucketLabel={locationLabel(mirror.kind)}
												/**
												 * No per-mirror path, and this is the mirror
												 * SEMANTIC rather than a missing feature: the
												 * compiler emits one EncodingOutput per mirror
												 * beside every destination with the SAME path and
												 * acl (`mirrorOutputRefs`), and the plan's
												 * `deliveryMirrors` carries only an `outputKey`.
												 * A prefix box here would collect a value with
												 * nowhere to go.
												 */
												showPath={false}
												path=""
												pathLabel=""
												bucketHelp={t("prose.deliveryMirrorPathsFollowPrimary")}
												onCredentialChange={(id) => {
													const provider = allCredentials.find(
														(c) => c.id === id,
													)?.provider;
													const next = applyMirrorCredentialSelection(
														state.additionalOutputs,
														index,
														id,
														outputKindForProvider(provider),
													);
													if (next !== null) {
														patch({ additionalOutputs: next });
													}
													if (id !== "" && isS3Credential(allCredentials, id)) {
														setPicker({ mirror: index });
													}
												}}
												onChange={(p) => {
													if (p.bucket === undefined) {
														return;
													}
													const next = [...state.additionalOutputs];
													const current = next[index];
													if (!current) {
														return;
													}
													next[index] = { ...current, bucket: p.bucket };
													patch({ additionalOutputs: next });
												}}
												onBrowse={() => setPicker({ mirror: index })}
											/>
											<GcsRegionControl
												idBase={`wz-mirror-${index}`}
												kind={mirror.kind}
												value={mirror.region}
												onChange={(region) =>
													patch({
														additionalOutputs: state.additionalOutputs.map(
															(entry, i) =>
																i === index ? { ...entry, region } : entry,
														),
													})
												}
											/>
										</div>
										<FieldRowAction>
											<RowRemoveButton
												label={t("common.deleteAria", {
													resource: `${t("wizard.deliveryMirror")} ${index + 1}`,
												})}
												onClick={() =>
													patch({
														additionalOutputs: state.additionalOutputs.filter(
															(_, i) => i !== index,
														),
													})
												}
											/>
										</FieldRowAction>
									</div>
								))}
							</Collapsible>
							{fileFlow && !qcOnly ? (
								<SupplementalOutputs
									purpose="thumbnails"
									state={state}
									onPatch={patch}
								/>
							) : null}
						</>
					) : null}

					{step === 4 ? (
						<fieldset
							disabled={qcOnly}
							className={`space-y-6 ${qcOnly ? "opacity-50" : ""}`}
						>
							{qcOnly ? (
								<p className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-amber-200/90 text-xs">
									{t("uiX.vmafOnlyPackagingNote")}
								</p>
							) : null}
							<MuxingsSection
								state={state}
								credentials={allCredentials}
								editorRef={muxingEditor}
								flatFiles={fileFlow}
								onPatch={patch}
							/>
							<ThumbnailsSection state={state} onPatch={patch} />
							<SpritesSection state={state} onPatch={patch} />
							{fileFlow || qcOnly ? null : (
								<SupplementalOutputs
									purpose="thumbnails"
									state={state}
									onPatch={patch}
								/>
							)}
						</fieldset>
					) : null}

					{step === 6 ? (
						<ManifestSection state={state} onPatch={patch} />
					) : null}

					{step === 7 ? (
						<div id="wz-review" tabIndex={-1} className="space-y-3">
							{evaluation.ok ? (
								<VodPlanSummary
									plan={evaluation.plan}
									state={state}
									standaloneAnalysis={standaloneAnalysis}
								/>
							) : null}
							<VodReviewFormChecks
								checks={formChecks}
								onOpenStep={openIssueStep}
							/>
							{/* Shown while this list is all the job writes: the files,
							    and what the Encoding step adds to them. A hidden step in
							    use can add outputs of its own (encrypted copies,
							    thumbnails, an audio file), and the plan below
							    lists those. */}
							{fileFlow && blockers.length === 0 && evaluation.ok ? (
								<div>
									<h2 className="font-medium text-sm text-zinc-200">
										{t("vodFlow.reviewWrites")}
									</h2>
									{evaluation.plan.qc?.only ? (
										<p className="mt-1 text-amber-400 text-xs">
											{t("vodFlow.reviewMeasureOnly", {
												option: t(measureOnlyLabel(state.qc, simple)),
											})}
										</p>
									) : null}
									<ul className="mt-1 space-y-1 break-all font-mono text-xs text-zinc-300">
										{fileJobWrites(evaluation.plan).map((item, index) => (
											<li key={`${item.key}:${index}`}>
												{item.path}
												{item.kind === "file" ? null : (
													<span className="ml-2 font-sans text-zinc-500">
														{t(WRITE_LABEL[item.kind])}
													</span>
												)}
											</li>
										))}
									</ul>
									{/* The list is the first destination. The others get what
									    the encoder writes as a muxing, which the result of AI
									    Scene Analysis and the Kantar report are not. */}
									{(evaluation.plan.deliveryMirrors ?? []).length > 0 ? (
										<p className="mt-1 text-xs text-zinc-500">
											{t("vodFlow.reviewAlsoMirrored", {
												count: (evaluation.plan.deliveryMirrors ?? []).length,
											})}
											{evaluation.plan.aiSceneAnalysis || evaluation.plan.kantar
												? ` ${t("vodFlow.reviewNotMirrored")}`
												: ""}
										</p>
									) : null}
								</div>
							) : null}
							{docked || imported ? null : (
								<PlanPreview
									previewRef={inlinePreview}
									tabState={planPreviewTab}
									evaluation={evaluation}
									formErrorsInReview
								/>
							)}
							{!qcOnly &&
							evaluation.ok &&
							evaluation.plan.manifests.length === 0 &&
							evaluation.plan.muxings.some((muxing) =>
								["FMP4", "CMAF", "TS", "WEBM", "CHUNKED_TEXT"].includes(
									muxing.kind,
								),
							) ? (
								<p className="text-amber-400 text-xs">
									{t("wizard.noManifestsSelectedSegmentsWillBeWritten")}
								</p>
							) : null}
							{formPlaceholders > 0 ? (
								<div role="alert" className="space-y-1 text-amber-400 text-sm">
									<p>
										{t("wizardX.samplePlaceholderPaths", {
											count: formPlaceholders,
										})}
										{t("wizard.mustBeReplacedWithYourRealObject")}
									</p>
									{/* WHICH tokens, at WHICH plan paths — the #80 pattern:
									    the data existed and only the count rendered. */}
									<PlaceholderRefsList refs={formPlaceholderRefs} />
								</div>
							) : null}
							{submit.isError ? (
								<WizardSubmissionError
									error={submit.error}
									fallback={t("wizard.submitFailed")}
								/>
							) : null}
							{updateTemplate.isError ? (
								<p role="alert" className="text-red-400 text-sm">
									{updateTemplate.error instanceof ApiError &&
									updateTemplate.error.status === 409
										? t("templates.editConflict")
										: String(updateTemplate.error)}
								</p>
							) : null}
							{editPresetId ? (
								<Button
									disabled={
										internalBlocked ||
										timelineBlocked ||
										!evaluation.ok ||
										evaluation.issues.some((i) => i.level === "error") ||
										formPlaceholders > 0 ||
										updateTemplate.isPending
									}
									onClick={() => updateTemplate.mutate()}
								>
									{updateTemplate.isPending
										? t("templates.updating")
										: t("templates.updateTemplate")}
								</Button>
							) : (
								<Button
									disabled={
										internalBlocked ||
										qcExecutionValidation.invalid ||
										timelineBlocked ||
										!evaluation.ok ||
										!state.accountId ||
										Boolean(standaloneIssue) ||
										evaluation.issues.some((i) => i.level === "error") ||
										formPlaceholders > 0 ||
										submit.isPending
									}
									onClick={() => submit.mutate()}
								>
									{submit.isPending
										? t("wizard.starting")
										: (submitLabel ?? t("wizard.startEncoding"))}
								</Button>
							)}
							<Collapsible
								summary={t("ui.validateSaveAmpCompare")}
								deferContent
							>
								<PlanPresetsPanel evaluation={evaluation} embedded />
							</Collapsible>
						</div>
					) : null}
				</div>
				{docked && !imported ? (
					<div className="mt-8 flex gap-2">
						<WizardStepButtons {...stepNavigation} />
					</div>
				) : null}
			</div>
			{imported && !docked ? (
				<PlanPreview
					evaluation={evaluation}
					tabState={planPreviewTab}
					previewRef={inlinePreview}
				/>
			) : null}
			<Dialog
				open={showPlan && step !== 7 && !imported}
				onOpenChange={setShowPlan}
				onCloseAutoFocus={restorePlanFocus}
				title={t("wizard.planPreview")}
				placement="right"
			>
				<PlanPreview
					nextInput={nextInput}
					tabState={planPreviewTab}
					evaluation={evaluation}
					formErrorsInReview
					hideHeading
				/>
			</Dialog>
			<Dialog
				open={pendingFlow !== null}
				onOpenChange={(open) => {
					if (!open) setPendingFlow(null);
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					flowTrigger.current?.focus();
					flowTrigger.current = null;
				}}
				title={t("vodFlow.switchTitle")}
				description={t("vodFlow.switchExplanation")}
			>
				<div className="flex justify-end gap-2">
					<Button variant="secondary" onClick={() => setPendingFlow(null)}>
						{t("common.cancel")}
					</Button>
					<Button
						variant="secondary"
						onClick={() => pendingFlow && switchFlow(pendingFlow)}
					>
						{t("vodFlow.switchConfirm")}
					</Button>
				</div>
			</Dialog>

			<StoragePicker
				open={picker !== null}
				/*
				 * A mirror is a destination, so it browses like the output does
				 * (buckets offered for WRITING) rather than like an input file.
				 */
				mode={
					picker === "output" || (picker !== null && "mirror" in picker)
						? "prefix"
						: "object"
				}
				providers={[...BROWSABLE_STORAGE_PROVIDERS]}
				initialCredentialId={pickerSeed?.credentialId}
				initialBucket={pickerSeed?.bucket}
				fixedLocation={
					picker !== null &&
					typeof picker === "object" &&
					"hdr10PlusMetadata" in picker &&
					pickerSeed
						? {
								credentialId: pickerSeed.credentialId,
								bucket: pickerSeed.bucket,
								excludeObject:
									"path" in pickerSeed ? pickerSeed.path : undefined,
							}
						: undefined
				}
				onClose={() => setPicker(null)}
				onSelect={({ credentialId, bucket, path }) => {
					// Derive the storage kind from the SELECTED credential's provider —
					// never hard-code "S3", or browsing a GenericS3/GCS credential would
					// silently retarget the resource to an AWS S3 input/output.
					const provider = allCredentials.find(
						(c) => c.id === credentialId,
					)?.provider;
					if (picker === "output") {
						const kind = outputKindForProvider(provider) ?? "S3";
						setState((prev) => ({
							...prev,
							output: {
								...withOutputCredential(prev.output, kind, credentialId),
								bucket,
								// Picked prefix is the folder. A streaming package gets a
								// folder of its own under it, named after the job; files
								// are written into the picked folder itself.
								basePath: fileFlow ? path : joinOutputName(path, prev.name),
							},
						}));
					} else if (picker !== null && "mirror" in picker) {
						/*
						 * ONLY the bucket. A mirror writes the primary output's paths
						 * into a different bucket — `deliveryMirrors` carries an
						 * `outputKey` and nothing else, and the compiler emits one
						 * EncodingOutput per mirror with the same path and acl. So a
						 * prefix the operator happened to navigate into has nowhere to
						 * go, and the field's help says so rather than letting them
						 * think it was recorded.
						 */
						const index = picker.mirror;
						const kind = outputKindForProvider(provider) ?? "S3";
						setState((prev) => {
							const mirrors = applyMirrorCredentialSelection(
								prev.additionalOutputs,
								index,
								credentialId,
								kind,
							);
							const current = mirrors?.[index];
							if (!mirrors || !current) return prev;
							mirrors[index] = {
								...current,
								name: outputNameForKind(kind),
								bucket,
							};
							return { ...prev, additionalOutputs: mirrors };
						});
					} else if (picker !== null && "hdr10PlusMetadata" in picker) {
						setState((prev) => {
							const stream = prev.sources?.hdr10PlusStreams?.find(
								(row) => row.key === picker.hdr10PlusMetadata,
							);
							const video = prev.inputFiles.find(
								(file) => file.key === stream?.videoInputFile,
							);
							if (
								!stream ||
								!video ||
								video.credentialId !== credentialId ||
								video.bucket !== bucket
							)
								return prev;
							return {
								...prev,
								sources: {
									...prev.sources,
									hdr10PlusStreams: prev.sources?.hdr10PlusStreams?.map(
										(row) =>
											row.key === stream.key
												? { ...row, metadataInputPath: path }
												: row,
									),
								},
							};
						});
					} else if (picker !== null && "timelineAdd" in picker) {
						const kind = inputKindForProvider(provider);
						if (kind === null) return;
						setState((prev) => {
							if (
								prev.inputFiles.some(
									(file) =>
										file.credentialId === credentialId &&
										file.bucket === bucket &&
										file.path === path,
								)
							)
								return prev;
							if (
								prev.inputFiles.filter(
									(file) => file.path && file.purpose !== "FILTER_IMAGE",
								).length >= MAX_VOD_TIMELINE_SOURCES
							)
								return prev;
							const empty = prev.inputFiles.findIndex(
								(file) => !file.path && !file.credentialId,
							);
							const shared = prev.inputFiles.find(
								(file) =>
									file.kind === kind &&
									file.credentialId === credentialId &&
									file.bucket === bucket,
							);
							const key = `file_${crypto.randomUUID().replaceAll("-", "")}`;
							const file = {
								key,
								inputKey: shared?.inputKey ?? key,
								kind,
								credentialId,
								bucket,
								path,
							};
							const files = [...prev.inputFiles];
							const emptyFile = files[empty];
							if (empty >= 0 && emptyFile)
								files[empty] = {
									...file,
									key: emptyFile.key,
									inputKey: shared?.inputKey ?? emptyFile.inputKey,
								};
							else files.push(file);
							return { ...prev, inputFiles: files };
						});
					} else if (picker !== null) {
						const index = picker.file;
						const kind = inputKindForProvider(provider);
						setState((prev) => {
							const files = [...prev.inputFiles];
							const current = files[index];
							if (!current) {
								return prev;
							}
							files[index] = {
								...current,
								credentialId,
								bucket,
								path,
								// Keep the row's kind in sync with the picked credential.
								...(kind !== null ? { kind } : {}),
							};
							const sourceChanged =
								current.credentialId !== credentialId ||
								current.bucket !== bucket ||
								current.path !== path ||
								(kind && kind !== current.kind);
							return reconcileHdr10PlusSidecars(prev, {
								...prev,
								inputFiles: files,
								...(sourceChanged &&
									prev.audioFile?.mode === "COPY" && {
										audioFile: { ...prev.audioFile, inspectionId: "" },
									}),
							});
						});
					}
				}}
			/>
		</WizardPlanLayout>
	);
}
