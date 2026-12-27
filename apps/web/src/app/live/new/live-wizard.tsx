"use client";

import {
	BITMOVIN_CLOUD_REGIONS,
	CREDENTIAL_PROVIDER_LABELS,
	type CredentialProviderId,
	type CredentialSummaryWire,
	historicalLiveChannelPlanSchema,
	isAisaManagedLivePlan,
	isHeAac,
	type LiveChannelPlan,
	liveChannelPlanSchema,
	liveOriginPlaybackSchema,
	moqDraftVersionSchema,
} from "@bitovp/core";
import { plansDeepEqual } from "@bitovp/core/wizard";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { z } from "zod";
import { CustomLiveNotice } from "@/app/live/custom-live-notice";
import type { BitmovinAccountDto } from "@/app/settings/bitmovin/types";
import { NielsenWatermarking } from "@/app/vod/new/nielsen-watermarking";
import {
	buildSubmissionPlan,
	importedAccountId,
} from "@/app/vod/new/plan-import";
import {
	BROWSABLE_STORAGE_PROVIDERS,
	liveOutputKindForProvider,
	outputKindIsBrowsable,
} from "@/app/vod/new/stream-model";
import { Collapsible } from "@/app/vod/new/wizard-fields";
import { EncodingCustomDataEditor } from "@/components/encoding-custom-data-editor";
import { SaveAsTemplateButton } from "@/components/save-as-template";
import { StoragePicker } from "@/components/storage-picker";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { WizardDraftOffer } from "@/components/wizard-draft-offer";
import {
	useWizardPlanPlacement,
	WizardPlanLayout,
} from "@/components/wizard-plan-columns";
import { WizardStepBar, WizardStepButtons } from "@/components/wizard-step-bar";
import { ApiError, apiFetch } from "@/lib/api";
import type { SessionDto } from "@/lib/auth/dto";
import { RoleAccess } from "@/lib/auth/use-role-access";
import type { LiveReceiptMetadata } from "@/lib/creation-submission";
import {
	type LiveWizardReceiptStatus,
	useCreationSubmission,
} from "@/lib/creation-submission-hook";
import { localizedCustomerError } from "@/lib/customer-error";
import type { MessageKey } from "@/lib/i18n";
import { type Translator, useT } from "@/lib/i18n/context";
import {
	joinOutputName,
	liveOutputName,
	renameLiveOutputBase,
	splitLiveOutputFolder,
} from "@/lib/output-path";
import {
	draftFingerprint,
	draftIdentity,
	legacyLiveMetadataOnly,
	restoreLiveWizardDraft,
} from "@/lib/wizard-draft";
import { useWizardDraft } from "@/lib/wizard-draft-hook";
import { useWizardSubmission } from "@/lib/wizard-submission-hook";
import {
	MoqPreviewReadiness,
	useMoqPreviewReadiness,
} from "../moq-preview-readiness";
import { AisaOutputSection } from "./aisa-output-section";
import { setAisaLiveEnabled } from "./aisa-settings-model";
import {
	AisaManagedGraphNotice,
	AisaSettingsSection,
} from "./aisa-settings-section";
import { AisaStartSection } from "./aisa-start-section";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
	streamKeyManagedByIngestPoint,
	withMslStreamFormat,
} from "./build-live-plan";
import { LiveDvbSubtitlesSection } from "./dvb-subtitles-section";
import {
	evaluationStorageKind,
	generatedParent,
	markParentUsed,
	outsideArchivePaths,
	parentAlreadyUsed,
	validEvaluationStorage,
	withEvaluationFolder,
	withEvaluationStorage,
} from "./evaluation-output";
import { isEvaluationPreset, isStorageLivePreset } from "./evaluation-presets";
import { LiveFallbackRegions } from "./fallback-regions-section";
import { InputSection } from "./input-section";
import { LiveLadderSection } from "./ladder-section";
import { useLiveMirrorReview } from "./live-mirror-review";
import {
	clearUnsupportedLiveDrmAcls,
	liveMirrorEntries,
	syncArchivePath,
} from "./live-output-model";
import {
	Id3Forwarding,
	id3WithoutParent,
	LiveOutputOptions,
} from "./live-output-options";
import {
	type ImportedLivePlan,
	importLivePlanDocument,
	parseImportedLivePlan,
} from "./live-plan-import";
import {
	evaluateLivePlanDocument,
	evaluateLiveWizardState,
	LivePlanDiagnostics,
	LivePlanPreview,
	type LivePlanPreviewTab,
	LivePlanSummary,
} from "./live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import {
	type LivePresetHistory,
	livePresetContext,
	useLivePresetHistory,
} from "./live-preset-history";
import { LivePresetSelect } from "./live-preset-select";
import { useLivePresetSwitch } from "./live-preset-switch";
import {
	atCmafIngestRoot,
	hasRelayLayout,
	type LivePreset,
	MAX_RELAY_BASE,
	newLiveState,
	PRESET_PROVIDER,
	relayLayoutSupported,
	relayPrefixState,
	relayTagsSupported,
	relayWindowSupported,
	validRelayBucket,
	validRelayPrefix,
} from "./live-presets";
import { LiveManifestListSection } from "./manifest-list-section";
import { LiveMirrorListSection } from "./mirror-list-section";
import { LivePackagingSection } from "./packaging-section";
import { missingPoisCredential } from "./pois-credential-select";
import { useReservationReview } from "./reservation-review";
import { ReviewTiming } from "./review-timing";
import { useRtmpSelection } from "./rtmp-input";
import { RtmpInputPicker, RtmpReplacement } from "./rtmp-input-picker";
import {
	EMPTY_SCHEDULE_DRAFT,
	type ScheduleDraft,
	scheduleFromDraft,
} from "./schedule-section";
import { LiveStartSection } from "./start-section";
import {
	clearReservedKeySelection,
	reservations,
	selectedKeys,
} from "./static-key-choice";

// Review keeps its stored step ID so earlier drafts still open on Review.
const REVIEW_STEP = 8;
const PREVIOUS_SCHEDULE_STEP = 7;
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

const ENCODER_VERSION_OPTIONS = ["STABLE", "BETA"] as const;

class LocalizedWizardError extends Error {
	constructor(readonly customerMessage: string) {
		super("Local wizard validation failed");
	}
}

function wizardSubmitError(t: Translator, error: unknown): string {
	if (
		error instanceof ApiError &&
		error.status === 410 &&
		error.message === t("liveKeys.removedReceipt")
	)
		return error.message;
	return error instanceof LocalizedWizardError
		? error.customerMessage
		: localizedCustomerError(t, error, "ui.createFailed");
}

function hasNewlyEditableAudio(state: LiveWizardState) {
	return state.audios.some(
		(audio) => audio.name !== undefined && !isHeAac(audio.codec),
	);
}

function hasVideoOnlyArchive(state: LiveWizardState) {
	return !!state.archive && !state.archive.muxing.additionalStreamKeys?.length;
}

type EditablePlanSource = {
	fillImportedAccount: boolean;
	duplicateFrom: string | undefined;
	raw: Record<string, unknown>;
};

function liveWizardIntent(
	state: LiveWizardState,
	imported: ImportedLivePlan | null,
	source: EditablePlanSource | null,
	duplicateFrom: string | undefined,
	normalized: LiveChannelPlan,
	schedule?: Extract<
		ReturnType<typeof scheduleFromDraft>,
		{ ok: true }
	>["schedule"],
) {
	const slot = schedule ? { schedule } : {};
	const plan = imported
		? buildSubmissionPlan(imported, state.accountId)
		: buildLiveChannelPlan(state);
	const request = { plan, ...slot };
	// A retry must match the earlier wire request, including explicit defaults.
	// MoQ used the original document. Video-only MP4 imports used both JSON
	// and rebuilt form requests. Only offer both for the same unchanged plan.
	const videoOnly = hasVideoOnlyArchive(state);
	if (
		!imported &&
		(state.output.kind === "MOQ" || videoOnly) &&
		source &&
		source.duplicateFrom === duplicateFrom
	) {
		const original = buildSubmissionPlan(source, state.accountId);
		const parsed = liveChannelPlanSchema.safeParse(original);
		if (parsed.success && plansDeepEqual(parsed.data, normalized))
			return {
				request: { plan: original, ...slot },
				equivalentLiveRequest: videoOnly ? request : undefined,
			};
	}
	return { request, equivalentLiveRequest: undefined };
}

// Copying opens the original JSON for repair. Creating a channel and saving
// a template still require the current plan to pass every validation check.
function canCopyLiveJson({ raw, evaluation }: ImportedLivePlan) {
	if (!evaluation.ok) {
		// Only the retired video constraints differ in the historical schema.
		return historicalLiveChannelPlanSchema.safeParse(raw).success;
	}
	return (
		!evaluation.issues.some((issue) => issue.level === "error") ||
		evaluation.issues.some(
			(issue) =>
				issue.code === "PLAN_RETIRED_AUDIO_CODEC" ||
				issue.code === "PLAN_RETIRED_OUTPUT",
		)
	);
}

function chooseLiveEditor(
	raw: unknown,
	receipt: LiveWizardReceiptStatus,
):
	| { mode: "wait" }
	| { mode: "form"; state: LiveWizardState }
	| {
			mode: "json";
			reasonKey: MessageKey;
			fields?: string[];
			detailKey?: MessageKey;
			rawNoticeKey?: MessageKey;
	  } {
	const form = tryImportLiveChannelIntoWizard(raw);
	if (!form.ok) return { mode: "json", ...form };
	if (!hasNewlyEditableAudio(form.state) || receipt === "clear")
		return { mode: "form", state: form.state };
	if (receipt === "checking" || receipt === "unavailable")
		return { mode: "wait" };
	// Released versions edited these documents as JSON. A receipt only stores
	// the digest, so retain that editor's exact representation for a retry.
	return {
		mode: "json",
		reasonKey: "wizardX.importPendingCreation",
		rawNoticeKey: "wizardX.importPendingCreation",
	};
}

type LiveWizardProps = {
	draftsPaused?: boolean;
	initialPreset?: LivePreset;
	initialRelayPrefix?: string;
	initialOutputPrefix?: string;
	duplicateFrom?: string;
	submitLabel?: string;
	aisaPreviewEnabled?: boolean;
	aisaFeatureUserId?: string;
	aisaFeatureOrganizationId?: string;
	initialAisaEnabled?: boolean;
	demo?: boolean;
	replacePresetHrefAction?: (href: string) => void;
};

export function LiveWizard(props: LiveWizardProps = {}) {
	const history = useLivePresetHistory(
		props.initialPreset,
		props.replacePresetHrefAction,
	);
	return (
		<LiveWizardForm
			key={JSON.stringify([history.preset, history.owner])}
			{...props}
			initialPreset={history.preset}
			history={history}
		/>
	);
}

function LiveWizardForm({
	history,
	demo = false,
	draftsPaused = false,
	initialPreset,
	initialRelayPrefix,
	initialOutputPrefix,
	duplicateFrom,
	submitLabel,
	aisaPreviewEnabled: configuredAisa = false,
	aisaFeatureUserId,
	aisaFeatureOrganizationId,
	initialAisaEnabled = false,
}: LiveWizardProps & { history: LivePresetHistory }) {
	const { t } = useT();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [initialSessionUpdateCount] = useState(
		() => queryClient.getQueryState(["auth", "session"])?.dataUpdateCount ?? 0,
	);
	const featureSession = useQuery({
		queryKey: ["auth", "session"],
		queryFn: () =>
			apiFetch<SessionDto>("/api/auth/session", { cache: "no-store" }),
		enabled: configuredAisa && Boolean(aisaFeatureUserId),
		staleTime: 0,
		refetchOnMount: "always",
	});
	const session = featureSession.data;
	const principal = draftIdentity(session);
	const identity = principal
		? JSON.stringify([...principal, session?.role])
		: "";
	const [savedPin, setSavedPin] = useState<{
		account: string;
		id: string;
		identity: string;
	}>();
	const aisaPreviewEnabled =
		configuredAisa &&
		Boolean(aisaFeatureUserId) &&
		(queryClient.getQueryState(["auth", "session"])?.dataUpdateCount ?? 0) >
			initialSessionUpdateCount &&
		featureSession.status === "success" &&
		featureSession.fetchStatus === "idle" &&
		!featureSession.isRefetchError &&
		session?.mode === "users" &&
		session.authenticated === true &&
		session.role === "ADMIN" &&
		Boolean(aisaFeatureOrganizationId) &&
		session.organizationId === aisaFeatureOrganizationId &&
		session.isImpersonating === false &&
		session.actorUserId === aisaFeatureUserId &&
		session.effectiveUserId === aisaFeatureUserId;
	const [step, setStep] = useState(0);
	const [returnToReview, setReturnToReview] = useState(false);
	const [disclosures, rememberDisclosure] = useState<
		Partial<Record<"metadata" | "playback", boolean>>
	>({});
	const [estimate, setEstimate] = useState<string>();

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
	} = useWizardPlanPlacement();
	const planPreviewTab = useState<LivePlanPreviewTab>("json");
	const formSchedule = useState<ScheduleDraft>(
		history.current?.schedule ?? EMPTY_SCHEDULE_DRAFT,
	);
	const nameEdited = useRef(history.current?.nameEdited ?? false);
	const livePresetDraft = useRef({ resume: history.current?.revision });
	// Draft restoration preserves excluded fields from its base. Undo may
	// contain a different account and in-memory keys, so use it only for display.
	const [pristine] = useState<LiveWizardState>(() => {
		const initial = newLiveState(
			initialPreset,
			history.current?.initialPrefix ??
				(isStorageLivePreset(initialPreset)
					? initialOutputPrefix
					: initialRelayPrefix),
		);
		return initialAisaEnabled && configuredAisa && aisaFeatureUserId
			? setAisaLiveEnabled({ ...initial, inputKind: "RTMP" }, true)
			: initial;
	});
	const [state, setFormState] = useState(history.current?.state ?? pristine);
	const setState = useCallback((update: SetStateAction<LiveWizardState>) => {
		setFormState((previous) =>
			clearUnsupportedLiveDrmAcls(
				syncArchivePath(
					typeof update === "function" ? update(previous) : update,
				),
			),
		);
	}, []);
	const draftBase = useRef(pristine);
	const [appliedDraftContext, setAppliedDraftContext] = useState<string | null>(
		null,
	);
	// Plans the form cannot round-trip remain in expert mode for verbatim
	// preview and submission until edited as JSON or discarded.
	const [imported, setImported] = useState<ImportedLivePlan | null>(null);
	// A JSON document has its own program slot. Editing it must not discard
	// the intended stop, or replace the form's slot if the import is discarded.
	const jsonSchedule = useState<ScheduleDraft>(EMPTY_SCHEDULE_DRAFT);
	const [scheduleDraft, setScheduleDraft] = imported
		? jsonSchedule
		: formSchedule;
	const [jsonSlot, setJsonSlot] = jsonSchedule;
	const [, setFormSlot] = formSchedule;
	const [showImport, setShowImport] = useState(false);
	const [importGeneration, setImportGeneration] = useState(0);
	const [fileToLoad, setFileToLoad] = useState<ImportedLivePlan | null>(null);
	const [importText, setImportText] = useState("");
	const [importError, setImportError] = useState<string | null>(null);
	const [importLoadedForEditing, setImportLoadedForEditing] = useState(false);
	// Output storage browser (S3 prefix picker) — segments/manifests land here.
	const [browseOutput, setBrowseOutput] = useState(false);
	const pickerGeneration = useRef(0);
	const [currentGeneration, setCurrentGeneration] = useState(0);
	function browse(open: boolean) {
		pickerGeneration.current++;
		setCurrentGeneration(pickerGeneration.current);
		setBrowseOutput(open);
	}

	const [confirmation, setConfirmation] = useState<string>();

	// Duplicate: ?from=<id> prefills the form from an existing channel's plan
	// (the clean retry for a failed channel — a fresh provision, no stale ids).
	const [appliedDuplicate, setAppliedDuplicate] = useState<string | null>(null);
	const editablePlanSource = useRef<EditablePlanSource | null>(null);
	const [copiedPrefix, setCopiedPrefix] = useState<string>();
	const [duplicatedFrom, setDuplicatedFrom] = useState<string | null>(null);
	const [duplicateError, setDuplicateError] = useState<string | null>(null);
	const [duplicateAwaitingReceipt, setDuplicateAwaitingReceipt] =
		useState(false);
	const validDuplicate = z.uuid().safeParse(duplicateFrom).success;

	const pinnedVersion = !ENCODER_VERSION_OPTIONS.some(
		(v) => v === state.encoderVersion,
	);
	const credentials = useQuery({
		queryKey: ["credentials"],
		queryFn: () => apiFetch<CredentialSummaryWire[]>("/api/credentials"),
	});
	const accounts = useQuery({
		queryKey: ["bitmovin-accounts"],
		queryFn: () => apiFetch<BitmovinAccountDto[]>("/api/bitmovin-accounts"),
	});
	const newDraftContext = livePresetContext(initialPreset);
	const creation = useCreationSubmission(
		"live",
		`wizard:${duplicateFrom ?? newDraftContext}`,
		false,
		finishLiveReceipt,
	);
	const duplicate = useQuery({
		queryKey: ["live-channel-duplicate", duplicateFrom],
		refetchOnMount: "always",
		enabled: validDuplicate && duplicateFrom !== appliedDuplicate,
		retry: false,
		queryFn: () =>
			apiFetch<{ name?: string; plan: unknown }>(
				`/api/live-channels/${duplicateFrom}`,
			),
	});
	useEffect(() => {
		if (
			!validDuplicate ||
			duplicateFrom === undefined ||
			duplicateFrom === appliedDuplicate
		) {
			return;
		}
		// A failed read remains retryable; only a completed read is applied.
		if (duplicate.fetchStatus !== "idle" || !duplicate.isFetchedAfterMount)
			return;
		if (duplicate.isError) {
			setDuplicateError(
				t("uiX.couldNotLoadChannelToDuplicate", { id: duplicateFrom }),
			);
			return;
		}
		if (duplicate.data === undefined || duplicate.fetchStatus !== "idle") {
			return;
		}
		setDuplicateError(null);
		if (
			configuredAisa &&
			aisaFeatureUserId &&
			(featureSession.status === "pending" ||
				featureSession.fetchStatus !== "idle")
		)
			return;
		if (!aisaPreviewEnabled && isAisaManagedLivePlan(duplicate.data.plan)) {
			setAppliedDuplicate(duplicateFrom);
			setDuplicateError(t("aisaLive.previewUnavailable"));
			return;
		}
		const form = chooseLiveEditor(
			duplicate.data.plan,
			creation.liveReceiptStatus,
		);
		if (form.mode === "wait") {
			setDuplicateAwaitingReceipt(true);
			return;
		}
		setDuplicateAwaitingReceipt(false);
		setAppliedDuplicate(duplicateFrom);
		const name = duplicate.data.name ?? duplicateFrom;
		// A saved input belongs to the fetched channel, regardless of whether its
		// plan can round-trip through the form. File edits never acquire this trust.
		const original = liveChannelPlanSchema.safeParse(duplicate.data.plan);
		const pinned = original.success ? original.data : undefined;
		setSavedPin(
			identity &&
				pinned?.bitmovin.accountId &&
				pinned.liveInput.kind === "RTMP" &&
				pinned.liveInput.inputId
				? {
						account: pinned.bitmovin.accountId,
						id: pinned.liveInput.inputId,
						identity,
					}
				: undefined,
		);

		if (form.mode === "form") {
			editablePlanSource.current = {
				duplicateFrom,
				raw: duplicate.data.plan as Record<string, unknown>,
				fillImportedAccount:
					!form.state.accountId &&
					(hasNewlyEditableAudio(form.state) ||
						hasVideoOnlyArchive(form.state)),
			};
			if (hasRelayLayout(form.state))
				setCopiedPrefix(form.state.output.basePath);
			const cloned = clearReservedKeySelection(form.state);
			setState(cloned);
			setImported(null);
			draftBase.current = cloned;
			setAppliedDraftContext(
				`from:${duplicateFrom}:${draftFingerprint(duplicate.data.plan)}`,
			);
			setStep(0);
		} else {
			// If the form cannot round-trip the plan, keep the original JSON.
			const expert = importLivePlanDocument(duplicate.data.plan, t);
			if (!expert.ok || !canCopyLiveJson(expert.imported)) {
				setDuplicateError(t(form.reasonKey, { name }));
				return;
			}
			setImported({
				...expert.imported,
				formFields: form.fields,
				formDetailKey: form.detailKey,
				rawNoticeKey: form.rawNoticeKey,
			});
		}
		// Keep the source URL so refreshing repeats the copy. appliedDuplicate
		// keeps refetches from overwriting the edits in this session.
		setDuplicatedFrom(name);
	}, [
		// `t` formats the two duplicate-failure messages this effect can set; it is
		// stable per locale, so listing it does not re-run the duplication.
		t,
		duplicate.data,
		identity,
		creation.liveReceiptStatus,
		duplicate.fetchStatus,
		duplicate.isFetchedAfterMount,
		validDuplicate,
		duplicate.isError,
		duplicateFrom,
		appliedDuplicate,
		aisaPreviewEnabled,
		configuredAisa,
		aisaFeatureUserId,
		featureSession.status,
		featureSession.fetchStatus,
		setState,
	]);
	useEffect(() => {
		if (!fileToLoad) return;
		setSavedPin(undefined);
		const editor = chooseLiveEditor(fileToLoad.raw, creation.liveReceiptStatus);
		if (editor.mode === "wait") return;
		if (editor.mode === "form") {
			editablePlanSource.current = {
				duplicateFrom,
				raw: fileToLoad.raw,
				fillImportedAccount:
					!editor.state.accountId &&
					(hasNewlyEditableAudio(editor.state) ||
						hasVideoOnlyArchive(editor.state)),
			};
			setState(editor.state);
			draftBase.current = editor.state;
			setFormSlot(imported ? jsonSlot : EMPTY_SCHEDULE_DRAFT);
			setStep(0);
			setImported(null);
			setImportLoadedForEditing(true);
		} else {
			if (!imported) setJsonSlot(EMPTY_SCHEDULE_DRAFT);
			setImported({
				...fileToLoad,
				formFields: editor.fields,
				formDetailKey: editor.detailKey,
				rawNoticeKey: editor.rawNoticeKey,
			});
		}
		setEstimate(undefined);
		rememberDisclosure({});
		setFileToLoad(null);
		setShowImport(false);
	}, [
		fileToLoad,
		creation.liveReceiptStatus,
		duplicateFrom,
		setState,
		imported,
		jsonSlot,
	]);
	const allCredentials = credentials.data ?? [];
	const isMoq = state.output.kind === "MOQ";
	const hasStorageMirrors = Boolean(
		state.mirror || state.additionalMirrors?.length,
	);
	const validationOptions = {
		credentialProviders: new Map(
			(credentials.data ?? []).map((c) => [c.id, c.provider]),
		),
	};
	const rawEvaluation = imported
		? evaluateLivePlanDocument(imported.raw, t, validationOptions)
		: evaluateLiveWizardState(state, t, allCredentials, validationOptions);
	const aisaRequested = imported
		? rawEvaluation.ok && isAisaManagedLivePlan(rawEvaluation.plan)
		: state.aisaLive?.enabled === true;
	const aisaEnabled = aisaPreviewEnabled && aisaRequested;
	const aisaBlocked =
		aisaRequested && (!aisaPreviewEnabled || scheduleDraft.enabled);
	const preset =
		!imported && !importLoadedForEditing && !aisaRequested && !duplicateFrom
			? initialPreset
			: undefined;
	const relay =
		preset === "mediapackage-v1" ||
		(!imported &&
			!importLoadedForEditing &&
			!aisaRequested &&
			copiedPrefix !== undefined);
	const storagePreset = isStorageLivePreset(preset);
	const evaluationPreset = isEvaluationPreset(preset);
	const parent = storagePreset ? generatedParent(state) : undefined;
	const [usedParent, setUsedParent] = useState<string>();
	useEffect(() => {
		const refresh = () =>
			setUsedParent(parent && parentAlreadyUsed(parent) ? parent : undefined);
		refresh();
		window.addEventListener("pageshow", refresh);
		return () => window.removeEventListener("pageshow", refresh);
	}, [parent]);
	const currentStorageCredentials = storagePreset
		? allCredentials.filter((c) => evaluationStorageKind(c.provider) !== null)
		: allCredentials;
	const requiredProvider = relay
		? "GENERIC_S3"
		: preset
			? PRESET_PROVIDER[preset]
			: undefined;
	const providerMatches = (provider: string) =>
		storagePreset
			? evaluationStorageKind(provider) !== null
			: !requiredProvider ||
				liveOutputKindForProvider(provider) === requiredProvider;
	const pickerProviders = BROWSABLE_STORAGE_PROVIDERS.filter(providerMatches);
	const prefixError =
		relay &&
		(!validRelayPrefix(state.output.basePath) ||
			state.output.basePath === copiedPrefix)
			? t("live.setup.invalidPrefix")
			: undefined;
	const bucketError =
		relay && state.output.bucket && !validRelayBucket(state.output.bucket)
			? t("live.setup.invalidBucket")
			: undefined;
	const providerProblem =
		storagePreset &&
		state.output.credentialId &&
		!allCredentials.some(
			(c) =>
				c.id === state.output.credentialId &&
				evaluationStorageKind(c.provider) === state.output.kind,
		)
			? t("liveEvaluation.chooseStorage")
			: requiredProvider &&
					state.output.credentialId &&
					!allCredentials.some(
						(entry) =>
							entry.id === state.output.credentialId &&
							providerMatches(entry.provider),
					)
				? t("live.setup.selectProvider", {
						provider: CREDENTIAL_PROVIDER_LABELS[requiredProvider],
					})
				: undefined;
	const presetProblem =
		providerProblem ??
		bucketError ??
		prefixError ??
		(relay && !relayLayoutSupported(state)
			? t(
					!relayWindowSupported(state)
						? "live.setup.relayWindow"
						: !relayTagsSupported(state)
							? "live.setup.relayTags"
							: "live.setup.invalidRelay",
				)
			: undefined);
	const evaluation = presetProblem
		? { ok: false as const, zodMessage: presetProblem }
		: aisaBlocked
			? {
					ok: false as const,
					zodMessage: t(
						!aisaPreviewEnabled
							? "aisaLive.previewUnavailable"
							: "aisaLive.managedSchedule",
					),
				}
			: rawEvaluation;
	const importedSubmission =
		imported && evaluation.ok && evaluation.plan.deliveryMirrors?.length
			? liveChannelPlanSchema.safeParse(
					buildSubmissionPlan(imported, state.accountId),
				)
			: null;
	const mirrorReview = useLiveMirrorReview(
		importedSubmission?.success
			? importedSubmission.data
			: evaluation.ok
				? evaluation.plan
				: null,
		{ action: "create" },
	);
	const validDestinations =
		!storagePreset ||
		(credentials.isSuccess && validEvaluationStorage(state, allCredentials));
	const reviewPaths =
		storagePreset && evaluation.ok && evaluation.ops.length
			? outsideArchivePaths(state, evaluation.plan)
			: undefined;
	const confirmedPaths = reviewPaths
		? JSON.stringify([
				state.output.credentialId,
				state.output.bucket,
				state.output.basePath,
				reviewPaths,
			])
		: undefined;
	const confirmationPending =
		!!confirmedPaths && confirmation !== confirmedPaths;
	const reuse = !!parent && usedParent === parent;
	const changeParent = () =>
		setState(withEvaluationFolder(state, `live/${crypto.randomUUID()}`));
	const planAccount = imported ? importedAccountId(imported) : undefined;
	const rawInput =
		imported && rawEvaluation.ok ? rawEvaluation.plan.liveInput : undefined;
	const rtmp = useRtmpSelection({
		active:
			!aisaRequested &&
			(imported ? rawInput?.kind === "RTMP" : state.inputKind === "RTMP"),
		identity,
		account: planAccount || state.accountId,
		id: imported
			? rawInput?.kind === "RTMP"
				? (rawInput.inputId ?? "")
				: ""
			: state.rtmp.inputId,
		source: importGeneration,
		saved: savedPin,
	});
	const keyReview = useReservationReview(
		planAccount || state.accountId,
		imported
			? reservations(rawEvaluation.ok ? rawEvaluation.plan : null)
			: selectedKeys(state),
		Boolean(imported || importLoadedForEditing),
		JSON.stringify([
			duplicateFrom,
			importGeneration,
			imported ? "json" : importLoadedForEditing ? "file" : "form",
		]),
	);
	const reservationNames = keyReview.names;
	const moqOutput = evaluation.ok
		? evaluation.plan.outputs.find((output) => output.kind === "MOQ")
		: undefined;
	const moqReadiness = useMoqPreviewReadiness(
		moqOutput
			? {
					credentialId: moqOutput.credentialId,
					draftVersion: moqOutput.draftVersion,
					namespaceComponents: moqOutput.trackNamespace.length,
				}
			: undefined,
	);

	/**
	 * the auto-shutdown that will actually be POSTed, from
	 * whichever half is authoritative. The imported plan wins when one is
	 * loaded (its payload is the import, verbatim); otherwise the FORM state,
	 * not `evaluation.plan` — a half-built wizard has no valid plan yet, and
	 * reading the evaluation would have kept the schedule step silent for
	 * exactly as long as the operator was still filling it in.
	 */
	const submittedAutoShutdown = imported
		? imported.evaluation.ok
			? imported.evaluation.plan.start.autoShutdown
			: null
		: state.start.autoShutdown;
	// : one derivation for the section, the review summary and the
	// submit body — they can never disagree about what will be scheduled.
	const scheduleVerdict = scheduleFromDraft(
		scheduleDraft,
		submittedAutoShutdown,
	);
	const liveDraftContext =
		duplicateFrom === undefined
			? newDraftContext
			: appliedDuplicate === duplicateFrom && !duplicateError
				? appliedDraftContext
				: null;
	const normalWizard =
		duplicateFrom === undefined &&
		!imported &&
		!importLoadedForEditing &&
		!aisaRequested &&
		!initialAisaEnabled;
	const [restoredDraft, setRestoredDraft] = useState(false);
	const recheckAccount = normalWizard && (restoredDraft || !!history.current);
	const accountMissing =
		recheckAccount &&
		!!state.accountId &&
		accounts.isSuccess &&
		accounts.fetchStatus === "idle" &&
		!accounts.data.some((entry) => entry.id === state.accountId);
	const liveRestoreBase = {
		...draftBase.current,
		schedule: EMPTY_SCHEDULE_DRAFT,
	};
	const draft = useWizardDraft({
		liveRestoreBase,
		livePreset: normalWizard ? livePresetDraft.current : undefined,
		kind: "live",
		context:
			draftsPaused || imported || importLoadedForEditing
				? null
				: liveDraftContext,
		liveRecoveryContext: draftsPaused ? null : liveDraftContext,
		value: { ...state, schedule: scheduleDraft },
		step,
		onRestore: (saved) => {
			const { schedule, ...restored } = restoreLiveWizardDraft(
				liveRestoreBase,
				saved,
			);
			if (!aisaPreviewEnabled && restored.aisaLive?.enabled) return;
			const mirrors = liveMirrorEntries(restored);
			if (restored.invalidMirrorDraft || mirrors.length) {
				const status = restored.invalidMirrorDraft
					? "invalid"
					: mirrors.some(({ output }) => output.mirrorReview === "required")
						? "review"
						: "ready";
				performance.mark?.(`bitovp.live.mirror.restore.${status}`);
			}
			setSavedPin(undefined);
			setState(restored);
			setRestoredDraft(true);
			nameEdited.current = restored.name !== newLiveState(preset).name;
			setScheduleDraft(schedule);
			setStep(saved.step === PREVIOUS_SCHEDULE_STEP ? REVIEW_STEP : saved.step);
		},
	});
	async function finishLiveReceipt(
		receipt: LiveReceiptMetadata,
		otherContext?: string,
	) {
		const originalParent =
			receipt.generatedParent ??
			(receipt.matchesLegacyWizard ? parent : undefined);
		if (originalParent) {
			markParentUsed(originalParent);
			if (originalParent === parent) setUsedParent(originalParent);
		}
		// Two form snapshots can produce the same wire payload. A legacy
		// receipt cannot authorize clearing a draft without its original digest.
		if (receipt.draftDigest)
			await draft.finishRecoveredLive(receipt.draftDigest, otherContext);
	}
	const restoredIntent = () =>
		evaluation.ok && scheduleVerdict.ok
			? liveWizardIntent(
					state,
					imported,
					editablePlanSource.current,
					duplicateFrom,
					evaluation.plan,
					scheduleVerdict.schedule,
				)
			: undefined;
	const switching = useLivePresetSwitch({
		draftsPaused,
		restoredIntent,
		enabled: normalWizard,
		history,
		creation,
		draft,
		finish: finishLiveReceipt,
		snapshot: {
			preset,
			state,
			schedule: scheduleDraft,
			nameEdited: nameEdited.current,
		},
	});
	const legacyReservation =
		creation.canInspectSingleLegacyWizard ||
		(creation.hasLegacyLiveReceipt && keyReview.required);
	const recovery = useWizardSubmission(
		() => {
			// An old ordinary creation has no wire digest. Inspect its original
			// key even if the open form can no longer reproduce its exact body.
			const single =
				creation.canInspectSingleLegacyWizard &&
				!creation.hasReservationReceipt &&
				!keyReview.required;
			const receipts = single
				? creation.liveWizardRequests()?.filter((r) => r.kind === "legacy")
				: undefined;
			const requestKey =
				receipts?.length === 1 ? receipts[0]?.requestKey : undefined;
			const legacy =
				requestKey ||
				((creation.hasLegacyLiveReceipt || creation.hasReservationReceipt) &&
					keyReview.required)
					? restoredIntent()
					: undefined;
			return async () => {
				const channel = await creation.recoverReservedLive(
					legacy?.request,
					undefined,
					legacy?.equivalentLiveRequest,
					undefined,
					requestKey,
				);
				await finishLiveReceipt(channel);
				return channel;
			};
		},
		() => undefined,
		(channel) => {
			history.forget();
			router.push(`/live/${channel.id}`);
		},
	);
	const submit = useWizardSubmission(
		() => {
			if (!mirrorReview.ready)
				throw new LocalizedWizardError(t("liveMirror.confirm"));
			if (!keyReview.ready)
				throw new LocalizedWizardError(t("liveKeys.unavailable"));
			if (fileToLoad)
				throw new LocalizedWizardError(t("wizardX.importReceiptChecking"));
			if (presetProblem) throw new LocalizedWizardError(presetProblem);
			if (!imported && !aisaRequested) {
				if (id3WithoutParent(state))
					throw new LocalizedWizardError(t("wizardGuide.id3Error"));
				const fresh = queryClient.getQueryState<CredentialSummaryWire[]>([
					"credentials",
				]);
				if (
					missingPoisCredential(
						state.start.esam?.poisCredentialId,
						fresh?.status === "success" ? fresh.data : undefined,
					)
				)
					throw new LocalizedWizardError(t("wizardPois.unavailable"));
			}
			// The query cache can change before React repaints the review.
			const latestCredentials = storagePreset
				? queryClient.getQueryState<CredentialSummaryWire[]>(["credentials"])
				: undefined;
			if (
				!validDestinations ||
				(storagePreset &&
					(latestCredentials?.status !== "success" ||
						!validEvaluationStorage(state, latestCredentials.data ?? [])))
			)
				throw new LocalizedWizardError(t("liveEvaluation.chooseStorage"));
			if (confirmationPending)
				throw new LocalizedWizardError(t("liveEvaluation.confirm"));
			if (parent && parentAlreadyUsed(parent))
				throw new LocalizedWizardError(t("liveEvaluation.reuse"));
			if (aisaBlocked)
				throw new LocalizedWizardError(
					evaluation.ok ? t("ui.blocked") : evaluation.zodMessage,
				);
			const current = imported
				? evaluateLivePlanDocument(imported.raw, t, validationOptions)
				: evaluateLiveWizardState(state, t, allCredentials, validationOptions);
			if (!current.ok) throw new LocalizedWizardError(current.zodMessage);
			if (current.issues.some((i) => i.level === "error"))
				throw new LocalizedWizardError(t("ui.blocked"));
			const verdict = scheduleFromDraft(scheduleDraft, submittedAutoShutdown);
			if (!verdict.ok) {
				throw new LocalizedWizardError(
					t(verdict.errorKey as MessageKey, verdict.params),
				);
			}
			const { request, equivalentLiveRequest } = liveWizardIntent(
				state,
				imported,
				editablePlanSource.current,
				duplicateFrom,
				current.plan,
				verdict.schedule,
			);
			return async () => {
				const checkInput = () => {
					if (recheckAccount) {
						const latest = queryClient.getQueryState<BitmovinAccountDto[]>([
							"bitmovin-accounts",
						]);
						if (
							latest?.status !== "success" ||
							latest.fetchStatus !== "idle" ||
							latest.isInvalidated
						)
							throw new LocalizedWizardError(t("wizard.accountsLoadFailed"));
						if (!latest.data?.some((entry) => entry.id === state.accountId))
							throw new LocalizedWizardError(t("ui.selectAccount"));
					}
					if (rtmp.active && !rtmp.current())
						throw new LocalizedWizardError(t("wizardGuide.recheck"));
				};
				if (rtmp.active && !(await rtmp.verify(request.plan)))
					throw new LocalizedWizardError(t("wizardGuide.recheck"));
				const channel = await creation.submit<{ id: string }>(
					request,
					undefined,
					imported?.rawNoticeKey &&
						!keyReview.required &&
						!mirrorReview.confirmation
						? undefined
						: {
								liveMirrorConfirmation: mirrorReview.confirmation,
								...(!imported?.rawNoticeKey && {
									currentLiveWizard: true as const,
								}),
								...(equivalentLiveRequest && { equivalentLiveRequest }),
								...(normalWizard && { protectWizard: true as const }),
								...((normalWizard ||
									keyReview.required ||
									mirrorReview.confirmation) && {
									reservedLive:
										keyReview.required ||
										(!normalWizard && !!mirrorReview.confirmation),
									generatedParent: parent,
									draftDigest: await draft.liveSubmissionDigest(),
								}),
							},
					rtmp.active || recheckAccount ? checkInput : undefined,
				);
				if (parent) {
					markParentUsed(parent);
					setUsedParent(parent);
				}
				return channel;
			};
		},
		() =>
			!creation.needsReservationLookup && !imported && !importLoadedForEditing
				? draft.afterSubmission()
				: undefined,
		(channel) => {
			history.forget();
			router.push(`/live/${channel.id}`);
		},
	);

	const patch = (partial: Partial<LiveWizardState>) =>
		setState((prev) => ({ ...prev, ...partial }));

	function selectAccount(accountId: string) {
		if (accountId === state.accountId) return;
		setSavedPin(undefined);

		const change = (partial: Partial<LiveWizardState>) =>
			setState((prev) => ({
				...clearReservedKeySelection(prev),
				// Binding an accountless import for the first time must not turn its
				// explicit ID into an implicit input. Validate it under that account.
				rtmp: prev.accountId ? { inputId: "" } : prev.rtmp,
				...partial,
				accountId,
			}));
		const source = editablePlanSource.current;
		if (
			source?.duplicateFrom === duplicateFrom &&
			source?.fillImportedAccount &&
			(state.accountId || accountId)
		) {
			source.fillImportedAccount = false;
			if (!state.accountId) {
				change({});
				return;
			}
		}
		const account = accounts.data?.find((item) => item.id === accountId);
		change({
			...(account
				? {
						cloudRegion:
							account.defaults?.cloudRegion ??
							DEFAULT_LIVE_WIZARD_STATE.cloudRegion,
						encoderVersion:
							account.defaults?.encoderVersion ??
							(evaluationPreset
								? "STABLE"
								: DEFAULT_LIVE_WIZARD_STATE.encoderVersion),
					}
				: {}),
		});
	}

	// Live segment outputs: S3 / GenericS3 (Akamai/OCI) / GCS (HMAC + service
	// account) / Azure / SFTP per the plan output union.
	const outputSelectable = (provider: string) =>
		requiredProvider
			? providerMatches(provider)
			: liveOutputKindForProvider(provider) !== null;

	function patchMoqOutput(
		partial: Partial<NonNullable<LiveWizardState["output"]["moq"]>>,
	) {
		patch({
			output: {
				...state.output,
				moq: {
					key: "origin",
					draftVersion: "DRAFT_16",
					trackNamespace: [],
					...state.output.moq,
					...partial,
				},
			},
		});
	}

	function selectOutputCredential(id: string) {
		const nextKind = liveOutputKindForProvider(
			allCredentials.find((c) => c.id === id)?.provider,
		);
		if (
			id &&
			state.output.id3Passthrough &&
			nextKind &&
			nextKind !== "LIVE_MEDIA_INGEST" &&
			!window.confirm(t("wizardGuide.id3Question"))
		)
			return;
		if (storagePreset) {
			const provider = allCredentials.find((c) => c.id === id)?.provider;
			if (id && !evaluationStorageKind(provider)) return;
			setState((prev) => withEvaluationStorage(prev, allCredentials, id));
			browse(!!id && BROWSABLE_STORAGE_PROVIDERS.some((p) => p === provider));
			return;
		}
		if (!id) {
			setState((prev) => ({
				...prev,
				output: { ...prev.output, credentialId: "" },
			}));
			setBrowseOutput(false);
			return;
		}
		const provider = allCredentials.find((c) => c.id === id)?.provider;
		// Shared provider→kind mapping (see stream-model). A provider with no I/O
		// kind (role-based, DRM, live-ingest) is skipped — never collapsed to S3.
		const kind = liveOutputKindForProvider(provider);
		if (kind === null || (requiredProvider && kind !== requiredProvider)) {
			console.warn(
				`[live-wizard] Unsupported output provider "${provider}" is not selectable as live I/O; ignoring selection.`,
			);
			return;
		}
		setState((prev) => {
			const withOutput: typeof prev = {
				...prev,
				/*
				 * Clearing the MSL delivery format when the destination stops being
				 * MSL. This line used to read `akamaiMsl: undefined`, which was a
				 * NO-OP: the same refactor that made MSL a credential renamed the
				 * field to `mslStreamFormat`, and an object spread takes an unknown
				 * key without complaint, so the comment above it claimed the clearing
				 * mattered while nothing was being cleared.
				 */
				output: {
					...prev.output,
					credentialId: id,
					kind,
					...(kind !== "LIVE_MEDIA_INGEST" && {
						id3Passthrough: undefined,
						scte35Passthrough: undefined,
					}),
					...(kind === "AKAMAI_MSL"
						? {}
						: { mslStreamFormat: undefined, mslVersion: undefined }),
				},
			};
			/*
			 * apply the MSL format normalization
			 * on CREDENTIAL SELECT, not only when the operator touches the format
			 * dropdown.
			 *
			 * The dropdown displays `mslStreamFormat ?? "HLS"`, so selecting an MSL
			 * credential shows HLS immediately — but the ladder stayed on its fMP4
			 * default until the dropdown's onChange ran `withMslStreamFormat`. The
			 * shortest normal path (pick MSL, leave the default HLS, submit) then
			 * built a plan whose DISPLAY said HLS over an fMP4 ladder — a C31 error
			 * at save the operator never touched. Running it here makes the ladder
			 * (TS for HLS) and the manifest families agree with the display without
			 * a click. Re-selecting an MSL credential keeps the current format;
			 * arriving fresh takes the same "HLS" the display defaults to.
			 */
			if (kind === "AKAMAI_MSL") {
				return withMslStreamFormat(
					withOutput,
					prev.output.mslStreamFormat ?? "HLS",
				);
			}
			if (kind === "LIVE_MEDIA_INGEST")
				return {
					...withOutput,
					output: { ...withOutput.output, publicRead: false },
					videos: withOutput.videos.map((v) => ({
						...v,
						container: v.codec === "H264" ? "CMAF" : "FMP4",
						muxedAudioKeys: [],
					})),
					audios: withOutput.audios.map((a) => ({
						...a,
						container: a.codec === "AAC" ? "CMAF" : "FMP4",
						ownContainer: true,
					})),
				};
			return withOutput;
		});
		// Owner request 2026-09-06: browsable destinations open the prefix picker
		// on selection, as the VOD output step does — no extra "browse" click.
		if (
			!relay &&
			provider !== undefined &&
			(BROWSABLE_STORAGE_PROVIDERS as readonly string[]).includes(provider)
		) {
			setBrowseOutput(true);
		}
	}

	/**
	 * . Output kind used to be derived ONLY from the chosen
	 * credential's provider, which made a credential-less destination
	 * unreachable — not because the API needs one (it does not: MSL
	 * authenticates with the account API key and its body carries streamId,
	 * eventName, streamFormat, mslVersion) but because that was how we happened
	 * to have built the step. The owner pointed this out; it was our
	 * implementation choice quietly acting as a constraint.
	 */

	const id3Blocked = !imported && !aisaRequested && id3WithoutParent(state);
	const poisBlocked =
		!imported &&
		!aisaRequested &&
		missingPoisCredential(
			state.start.esam?.poisCredentialId,
			credentials.isSuccess ? credentials.data : undefined,
		);
	const submitDisabled =
		id3Blocked ||
		poisBlocked ||
		!rtmp.valid ||
		!keyReview.ready ||
		!mirrorReview.ready ||
		!validDestinations ||
		confirmationPending ||
		reuse ||
		!scheduleVerdict.ok ||
		fileToLoad !== null ||
		!evaluation.ok ||
		(!state.accountId && !planAccount) ||
		(recheckAccount &&
			(accountMissing ||
				!accounts.isSuccess ||
				accounts.fetchStatus !== "idle")) ||
		evaluation.issues.some((i) => i.level === "error") ||
		moqReadiness.checking ||
		submit.isPending;

	const timing = aisaRequested ? (
		scheduleDraft.enabled ? (
			<Button
				variant="secondary"
				onClick={() =>
					setScheduleDraft((prev) => ({ ...prev, enabled: false }))
				}
			>
				{t("aisaLive.clearSchedule")}
			</Button>
		) : null
	) : (
		<ReviewTiming
			draft={scheduleDraft}
			onPatch={(partial) =>
				setScheduleDraft((prev) => ({ ...prev, ...partial }))
			}
			shutdown={submittedAutoShutdown}
			onCap={imported ? undefined : () => editFromReview(5, "lw-as-stream")}
		/>
	);
	const submitButton = (label: string) => (
		<>
			{(creation.hasReservationReceipt || legacyReservation) && (
				<>
					<Button
						disabled={switching.busy || recovery.isPending || submit.isPending}
						onClick={() =>
							switching.lock((release) => recovery.mutate(release))
						}
					>
						{t("liveKeys.checkReceipt")}
					</Button>
					{recovery.isError && (
						<p role="alert">{t("liveKeys.pendingReceipt")}</p>
					)}
				</>
			)}
			{recovery.error instanceof ApiError && recovery.error.status === 410 && (
				<p role="alert">{t("liveKeys.removedReceipt")}</p>
			)}
			{!creation.needsReservationLookup && (
				<>
					{switching.canSubmit && (
						<p
							data-schedule-note="provisions"
							className="basis-full font-medium text-amber-400 text-sm"
						>
							{t(demo ? "wizardGuide.demo" : "wizardGuide.cost")}
						</p>
					)}
					<Button
						disabled={
							!switching.canSubmit || recovery.isPending || submitDisabled
						}
						onClick={() => switching.lock((release) => submit.mutate(release))}
					>
						{submit.isPending ? t("ui.creating") : (submitLabel ?? label)}
					</Button>
				</>
			)}
		</>
	);

	const receiptNotice =
		creation.liveReceiptStatus === "checking" ||
		creation.liveReceiptStatus === "unavailable" ? (
			<div className="space-y-2">
				<p role="status" className="text-sm text-zinc-400">
					{t(
						creation.liveReceiptStatus === "checking"
							? "wizardX.importReceiptChecking"
							: "wizardX.importReceiptUnavailable",
					)}
				</p>
				{creation.liveReceiptStatus === "unavailable" && (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => void creation.retryLiveReceipt()}
					>
						{t("common.retry")}
					</Button>
				)}
			</div>
		) : null;

	if (
		duplicateFrom !== undefined &&
		(!validDuplicate || duplicateError || duplicateFrom !== appliedDuplicate)
	) {
		return (
			<section className="space-y-4">
				<h1 className="font-semibold text-xl text-zinc-50">
					{t("live.duplicate")}
				</h1>
				{!validDuplicate || duplicateError ? (
					<p role="alert" className="text-red-400 text-sm">
						{duplicateError ??
							t("uiX.couldNotLoadChannelToDuplicate", { id: duplicateFrom })}
					</p>
				) : duplicateAwaitingReceipt && receiptNotice ? (
					receiptNotice
				) : (
					<p role="status" className="text-sm text-zinc-400">
						{t("common.loading")}
					</p>
				)}
				{validDuplicate && duplicate.isError ? (
					<Button
						variant="secondary"
						disabled={duplicate.isFetching}
						onClick={() => duplicate.refetch()}
					>
						{t("common.retry")}
					</Button>
				) : null}
			</section>
		);
	}

	const missing = [
		!state.name.trim() && {
			step: 0,
			id: "lw-name",
			label: t("ui.channelName"),
		},
		(!state.accountId || accountMissing) && {
			step: 0,
			id: "lw-account",
			label: t("wizard.bitmovinAccount"),
		},
		!rtmp.valid &&
			!rtmp.replacement &&
			!!state.accountId && {
				step: 1,
				id: "lw-rtmp-choice",
				label: t("wizardGuide.choose"),
			},
		state.inputKind === "REDUNDANT_RTMP" &&
			state.redundantRtmp.pointsMode === "STATIC" &&
			state.redundantRtmp.staticIngestPoints.length === 0 && {
				step: 1,
				id: "lw-rr-add",
				label: t("wizardGuide.add"),
			},
		!streamKeyManagedByIngestPoint(state) &&
			!state.start.streamKey && {
				step: 1,
				id: "lw-streamkey",
				label: t("ui.streamKey"),
			},
		(!state.output.credentialId || providerProblem) && {
			step: 3,
			id: "lw-out-cred",
			label: t("wizard.credential"),
		},
		((state.output.kind !== "AKAMAI_MSL" &&
			outputKindIsBrowsable(state.output.kind)) ||
			state.output.kind === "AZURE") &&
			state.output.credentialId &&
			(!state.output.bucket || bucketError) && {
				step: 3,
				id: "lw-out-bucket",
				label: t(
					state.output.kind === "AZURE" ? "wizard.container" : "wizard.bucket",
				),
			},
		id3Blocked && {
			step: 3,
			id: "lw-id3-conflict",
			label: t("wizardGuide.id3Error"),
		},
		poisBlocked && {
			step: 5,
			id: "lw-esam-cred",
			label: t("wizardPois.unavailable"),
		},
		!isMoq &&
			state.originPlayback &&
			!liveOriginPlaybackSchema.safeParse(state.originPlayback).success && {
				step: 3,
				id: "lw-playback",
				label: t("wizardGuide.playback"),
			},
		prefixError && {
			step: 3,
			id: "lw-out-base",
			label: t("live.setup.prefix"),
		},
	].filter((field) => typeof field === "object");
	const initialMissing = !imported && !aisaRequested ? missing[0] : undefined;
	const activeSubmission = submit.isPending || recovery.isPending;
	function editFromReview(target: number, id: string) {
		if (activeSubmission) return;
		setReturnToReview(true);
		goToWizardField(id, () => setStep(target));
	}
	function toReview() {
		setReturnToReview(false);
		goToWizardField("lw-review", () => setStep(REVIEW_STEP));
	}
	const note =
		scheduleDraft.enabled &&
		!imported &&
		!aisaRequested &&
		step !== REVIEW_STEP ? (
			<button
				type="button"
				className="text-left text-emerald-400 text-xs hover:underline"
				onClick={toReview}
			>
				{t("wizardGuide.scheduled")}
			</button>
		) : undefined;
	const nextInput =
		initialMissing && step !== REVIEW_STEP
			? {
					label: initialMissing.label,
					stepLabel: t(STEPS[initialMissing.step] ?? "wizard.basics"),
					sameStep: initialMissing.step === step,
					onSelect: () =>
						goToWizardField(
							initialMissing.id,
							initialMissing.step === step
								? undefined
								: () => setStep(initialMissing.step),
						),
					summary: (
						<div className="flex flex-wrap items-center gap-2 text-xs">
							<span className="text-zinc-400">{t("wizardGuide.target")}</span>
							<span>
								{state.output.kind === "LIVE_MEDIA_INGEST" &&
								(preset === "cmaf-abr" || preset === "cmaf-abr-30fps")
									? "MediaPackage v2"
									: state.output.kind}
							</span>
							{note}
						</div>
					),
				}
			: undefined;
	const stepNavigation = {
		navigationDisabledReason: activeSubmission
			? t("wizardGuide.applying")
			: undefined,
		steps: STEPS.map((label, index) => ({
			step: label === "wizard.review" ? REVIEW_STEP : index,
			label: t(label),
		})),
		currentStep: step,
		onStepChange: (next: number) => {
			if (next === REVIEW_STEP) setReturnToReview(false);
			setStep(next);
		},
	};

	return (
		<WizardPlanLayout
			{...layoutFocus}
			previewRef={planColumn}
			preview={
				docked ? (
					<LivePlanPreview
						docked
						evaluation={evaluation}
						tabState={planPreviewTab}
						formErrorsInReview={!imported}
						nextInput={nextInput}
						note={note}
					/>
				) : undefined
			}
		>
			<div className="min-w-0">
				<header className="flex flex-wrap items-center justify-between gap-3">
					<h1 className="font-semibold text-xl text-zinc-50">
						{t("ui.newLiveChannel")}
					</h1>
					{!imported || showImport ? (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								setFileToLoad(null);
								setShowImport((v) => !v);
							}}
						>
							{showImport ? t("ui.hideImport") : t("ui.importPlanJson")}
						</Button>
					) : null}
				</header>
				{switching.notice}
				{draftsPaused ? (
					<p role="status" className="text-xs text-amber-300">
						{t("liveMirror.paused")}
					</p>
				) : null}
				<WizardDraftOffer
					{...draft}
					{...(history.current &&
						normalWizard &&
						draft.canContinueLive &&
						!legacyLiveMetadataOnly(draftBase.current, draft.pending) && {
							continueLabel: t("wizardSwitch.continue"),
							discard: draft.continueLive,
						})}
					kind="live"
					restore={() =>
						draft.restore(
							legacyLiveMetadataOnly(draftBase.current, draft.pending),
						)
					}
					legacySettings={
						legacyLiveMetadataOnly(draftBase.current, draft.pending)
							? draft.pending?.value
							: undefined
					}
					retainedSettings={draft.retained?.value}
				/>
				{importLoadedForEditing && !imported ? (
					<p role="status" className="mt-4 text-emerald-300 text-sm">
						{t("wizardX.importLoadedForEditing")}
					</p>
				) : null}

				{duplicatedFrom ? (
					<p className="mt-4 wrap-anywhere rounded-md border border-emerald-900 bg-emerald-950/40 px-3 py-2 text-emerald-300 text-sm">
						{t("uiX.duplicatedFromNamed", { name: duplicatedFrom })}
					</p>
				) : null}

				{duplicateError ? (
					<p
						role="alert"
						className="mt-4 wrap-anywhere rounded-md border border-amber-900 bg-amber-950/40 px-3 py-2 text-amber-300 text-sm"
					>
						{duplicateError}
					</p>
				) : null}

				{showImport ? (
					<div className="mt-4 space-y-2">
						<Field
							label={t("ui.liveChannelPlanJson")}
							htmlFor="lw-import"
							hint={
								imported?.formDetailKey === "live.retiredAudioEdit"
									? t(imported.formDetailKey)
									: undefined
							}
							help={t("ui.pasteALivechannelplanEGALive")}
						>
							<Textarea
								id="lw-import"
								rows={8}
								value={importText}
								onChange={(e) => {
									setFileToLoad(null);
									setImportText(e.target.value);
								}}
							/>
						</Field>
						{fileToLoad && receiptNotice}
						{importError ? (
							<p role="alert" className="text-red-400 text-sm">
								{importError}
							</p>
						) : null}
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								const result = parseImportedLivePlan(importText, t);
								if (!result.ok) {
									setImportError(
										t(result.errorKey, {
											...(result.errorDetail === undefined
												? {}
												: {
														detail:
															result.errorDetail ??
															t("wizardX.importParseError"),
													}),
										}),
									);
									return;
								}
								setImportError(null);
								if (
									!aisaPreviewEnabled &&
									result.imported.evaluation.ok &&
									isAisaManagedLivePlan(result.imported.evaluation.plan)
								) {
									setImportError(t("aisaLive.previewUnavailable"));
									return;
								}
								setImportGeneration((value) => value + 1);
								setFileToLoad(result.imported);
							}}
						>
							{t("ui.loadPlan")}
						</Button>
					</div>
				) : null}

				{imported && !showImport ? (
					<div className="mt-6 space-y-3">
						<p className="text-sm text-zinc-400">
							{t(
								imported.rawNoticeKey ?? "wizardX.importCannotEditWithoutLoss",
							)}
							{imported.formDetailKey && (
								<span className="mt-1 block">{t(imported.formDetailKey)}</span>
							)}
							{imported.formFields?.length ? (
								<span className="mt-1 block wrap-anywhere">
									{t("wizardX.importAffectedFields")}{" "}
									<code>{imported.formFields.join(", ")}</code>
								</span>
							) : null}
						</p>
						{planAccount ? (
							<p className="text-sm text-zinc-400">
								{t("uiX.bitmovinAccountFromPlan")}{" "}
								<span className="font-mono text-zinc-300">{planAccount}</span>
							</p>
						) : (
							<Field
								label={t("wizard.bitmovinAccount")}
								htmlFor="lw-import-account"
								help={t("ui.injectedIntoBitmovinAccountidTheOneException")}
							>
								<SelectNative
									id="lw-import-account"
									value={state.accountId}
									onChange={(e) => selectAccount(e.target.value)}
								>
									<option value="">{t("ui.selectAccount")}</option>
									{state.accountId &&
									!(accounts.data ?? []).some(
										(account) => account.id === state.accountId,
									) ? (
										<option value={state.accountId}>
											{state.accountId}{" "}
											{accounts.isSuccess ? t("wizardX.missingParen") : ""}
										</option>
									) : null}
									{(accounts.data ?? []).map((account) => (
										<option key={account.id} value={account.id}>
											{account.label}
										</option>
									))}
								</SelectNative>
							</Field>
						)}
						{timing}
						{rtmp.active && <RtmpInputPicker choice={rtmp} />}
						{submit.isError ? (
							<p role="alert" className="text-red-400 text-sm">
								{wizardSubmitError(t, submit.error)}
							</p>
						) : null}
						{moqOutput ? <MoqPreviewReadiness {...moqReadiness} /> : null}
						{evaluation.ok ? <CustomLiveNotice plan={evaluation.plan} /> : null}
						{mirrorReview.panel}
						<div className="flex flex-wrap gap-2">
							{keyReview.panel}
							{submitButton(t("ui.createChannelImportedPlan"))}
							<RoleAccess control="live.new.template">
								{evaluation.ok &&
								!evaluation.issues.some((issue) => issue.level === "error") ? (
									<SaveAsTemplateButton
										kind="LIVE_PLAN"
										plan={
											state.accountId
												? buildSubmissionPlan(imported, state.accountId)
												: imported.raw
										}
										defaultName={
											typeof imported.raw.name === "string"
												? imported.raw.name
												: ""
										}
									/>
								) : null}
							</RoleAccess>
							<Button
								variant="secondary"
								onClick={() => {
									setImportText(JSON.stringify(imported.raw, null, 2));
									setImportError(null);
									setShowImport(true);
								}}
							>
								{t("wizardX.importEditJson")}
							</Button>
							<Button variant="secondary" onClick={() => setImported(null)}>
								{t("ui.discardImport")}
							</Button>
						</div>
					</div>
				) : null}

				{(
					[
						{ query: credentials, message: "wizard.credentialsLoadFailed" },
						{ query: accounts, message: "wizard.accountsLoadFailed" },
					] as const
				).map(({ query, message }) =>
					query.isError ? (
						<div key={message} className="mt-4 space-y-2">
							<p role="alert" className="text-red-400 text-sm">
								{t(message)}
							</p>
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

				{!imported ? (
					<WizardStepBar
						{...stepNavigation}
						besidePlan={docked}
						actions={
							step !== REVIEW_STEP && !docked ? (
								<Button
									ref={planTrigger}
									variant="secondary"
									size="sm"
									onClick={() => setShowPlan(true)}
								>
									{t("wizard.showPlan")}
								</Button>
							) : undefined
						}
					/>
				) : null}

				<div
					className="@container/wizard mt-2 min-w-0 space-y-4"
					hidden={Boolean(imported)}
				>
					{step === 0 ? (
						<>
							<div className="grid gap-3 @min-[36rem]/wizard:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
								<Field label={t("ui.channelName")} htmlFor="lw-name">
									<Input
										id="lw-name"
										value={state.name}
										placeholder="my-live-channel"
										onChange={(e) => {
											nameEdited.current = true;
											setState((prev) => ({
												...prev,
												name: e.target.value,
												// Keep the name-namespaced output base in sync (no-op
												// unless the base still follows the folder/name shape).
												output: {
													...prev.output,
													basePath:
														relay || atCmafIngestRoot(prev)
															? prev.output.basePath
															: renameLiveOutputBase(
																	prev.output.basePath,
																	prev.name,
																	e.target.value,
																),
												},
											}));
										}}
									/>
								</Field>
								<Field
									label={t("wizard.bitmovinAccount")}
									htmlFor="lw-account"
									help={t("ui.configuredInSettingsBitmovinAccounts")}
								>
									<SelectNative
										id="lw-account"
										aria-invalid={accountMissing || undefined}
										value={state.accountId}
										onChange={(e) => selectAccount(e.target.value)}
									>
										<option value="">{t("ui.selectAccount")}</option>
										{state.accountId &&
										!(accounts.data ?? []).some(
											(account) => account.id === state.accountId,
										) ? (
											<option value={state.accountId}>
												{state.accountId}{" "}
												{accounts.isSuccess ? t("wizardX.missingParen") : ""}
											</option>
										) : null}
										{(accounts.data ?? []).map((account) => (
											<option key={account.id} value={account.id}>
												{account.label}
											</option>
										))}
									</SelectNative>
									{accounts.isSuccess && accounts.data.length === 0 ? (
										<RoleAccess control="settings.bitmovin">
											<a
												className="text-xs text-emerald-400 hover:underline"
												href="/settings/bitmovin"
												target="_blank"
												rel="noopener noreferrer"
												onClick={() =>
													window.addEventListener(
														"focus",
														() =>
															void queryClient.invalidateQueries({
																queryKey: ["bitmovin-accounts"],
															}),
														{ once: true },
													)
												}
											>
												{t("live.setup.account")}
											</a>
										</RoleAccess>
									) : null}
								</Field>
							</div>
							{normalWizard && !showImport && (
								<LivePresetSelect
									preset={preset}
									disabled={!switching.canSwitch || !!fileToLoad}
									onChange={switching.select}
									onUndo={switching.undo}
								/>
							)}
							<div className="flex flex-wrap items-start gap-x-4 gap-y-3 [&>*]:min-w-0 [&>*]:max-w-full">
								<Field
									label={t("wizard.cloudRegion")}
									htmlFor="lw-region"
									help={
										evaluationPreset
											? `${t("live.setup.region")} ${t("liveEvaluation.region")}`
											: t("live.setup.region")
									}
								>
									<SelectNative
										id="lw-region"
										className="w-56 max-w-full"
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
											<option
												key={region}
												value={region}
												disabled={aisaEnabled && region === "EXTERNAL"}
											>
												{region}
											</option>
										))}
									</SelectNative>
								</Field>
								<Field
									label={t("wizard.encoderVersion")}
									htmlFor="lw-version"
									help={
										pinnedVersion
											? t("ui.pinnedVersionEG22660")
											: t("live.setup.encoder")
									}
								>
									<div className="flex flex-wrap gap-2">
										<SelectNative
											id="lw-version"
											className="w-40 max-w-full"
											value={pinnedVersion ? "PINNED" : state.encoderVersion}
											onChange={(e) =>
												patch({
													encoderVersion:
														e.target.value === "PINNED" ? "" : e.target.value,
												})
											}
										>
											{ENCODER_VERSION_OPTIONS.map((v) => (
												<option key={v} value={v}>
													{v}
												</option>
											))}
											<option value="PINNED">{t("ui.pinnedVersion")}</option>
										</SelectNative>
										{pinnedVersion ? (
											<Input
												aria-label={t("ui.pinnedEncoderVersion")}
												className="w-32 max-w-full"
												placeholder="2.266.0"
												value={state.encoderVersion}
												onChange={(e) =>
													patch({ encoderVersion: e.target.value })
												}
											/>
										) : null}
									</div>
								</Field>
							</div>
							{!aisaEnabled ? (
								<LiveFallbackRegions state={state} onPatch={patch} />
							) : null}
						</>
					) : null}

					{returnToReview && step !== REVIEW_STEP && (
						<Button variant="secondary" size="sm" onClick={toReview}>
							{t("wizardGuide.backReview")}
						</Button>
					)}
					{step === 1 ? (
						<>
							<InputSection
								rtmpChoice={rtmp}
								onAccount={() =>
									goToWizardField("lw-account", () => setStep(0))
								}
								onRemovePoint={(point) =>
									setState((prev) => {
										const rr = prev.redundantRtmp;
										const points = rr.staticIngestPoints;
										if (
											rr.pointsMode !== "STATIC" ||
											points.length <= 1 ||
											!points.includes(point)
										)
											return prev;
										return {
											...prev,
											redundantRtmp: {
												...rr,
												staticIngestPoints: points.filter((p) => p !== point),
											},
										};
									})
								}
								accountLabel={
									accounts.data?.find((item) => item.id === state.accountId)
										?.label
								}
								reservationNames={reservationNames}
								state={state}
								credentials={allCredentials}
								onPatch={patch}
							/>
							{keyReview.status}
						</>
					) : null}

					{step === 2 && !aisaEnabled ? (
						<>
							<LiveLadderSection state={state} onPatch={patch} />
							<LiveDvbSubtitlesSection state={state} onPatch={patch} />
						</>
					) : null}

					{step === 3 && aisaEnabled ? (
						<AisaOutputSection state={state} onPatch={patch} />
					) : null}
					{aisaEnabled && [2, 4, 6].includes(step) ? (
						<AisaManagedGraphNotice state={state} onPatch={patch} />
					) : null}
					{step === 3 && !aisaEnabled ? (
						<>
							<div className="max-w-xl">
								<Field
									label={t("wizard.credential")}
									htmlFor="lw-out-cred"
									error={providerProblem}
									help={
										relay
											? t("live.setup.mediapackage-v1Help")
											: isMoq
												? t("live.setup.moqHelp")
												: state.output.kind === "LIVE_MEDIA_INGEST"
													? preset === "cmaf-abr-30fps"
														? t("live.setup.cmaf-abr-30fpsHelp")
														: t("live.setup.cmaf-abrHelp")
													: state.output.kind === "AKAMAI_MSL"
														? t("live.mslVersionHelp")
														: storagePreset
															? t("liveEvaluation.chooseStorage")
															: t("ui.s3AzureBlobSftpLiveSegmentsAnd")
									}
								>
									<SelectNative
										id="lw-out-cred"
										value={state.output.credentialId}
										onChange={(e) => selectOutputCredential(e.target.value)}
									>
										<option value="">
											{requiredProvider
												? t("live.setup.selectProvider", {
														provider:
															CREDENTIAL_PROVIDER_LABELS[requiredProvider],
													})
												: t("wizard.selectCredential")}
										</option>
										{state.output.credentialId &&
										!allCredentials.some(
											(c) =>
												c.id === state.output.credentialId &&
												providerMatches(c.provider),
										) ? (
											<option value={state.output.credentialId}>
												{state.output.credentialId}{" "}
												{credentials.isSuccess ? t("wizardX.missingParen") : ""}
											</option>
										) : null}
										{allCredentials
											.filter((c) => providerMatches(c.provider))
											.map((c) => (
												<option
													key={c.id}
													value={c.id}
													disabled={!outputSelectable(c.provider)}
												>
													{/* The provider's LABEL, not its enum — same reason
											 * as the VOD source step: this is the name the
											    credentials screen uses for the same thing. */}
													{c.label} (
													{
														CREDENTIAL_PROVIDER_LABELS[
															c.provider as CredentialProviderId
														]
													}
													)
												</option>
											))}
									</SelectNative>
									<NewCredentialLink />
								</Field>
							</div>
							{isMoq ? (
								<>
									<Field
										label={t("liveWizard.moqDraft")}
										htmlFor="lw-moq-draft"
										help={t("live.setup.draft")}
									>
										<SelectNative
											id="lw-moq-draft"
											className="w-40 max-w-full"
											value={state.output.moq?.draftVersion ?? "DRAFT_16"}
											onChange={(e) => {
												const draft = moqDraftVersionSchema.safeParse(
													e.target.value,
												);
												if (draft.success)
													patchMoqOutput({ draftVersion: draft.data });
											}}
										>
											{moqDraftVersionSchema.options.map((draft) => (
												<option key={draft} value={draft}>
													{draft}
												</option>
											))}
										</SelectNative>
									</Field>
									<Field
										label={t("liveWizard.moqNamespace")}
										htmlFor="lw-moq-namespace"
										tooltip={t("liveWizard.moqNamespaceHelp")}
									>
										<Textarea
											id="lw-moq-namespace"
											rows={2}
											value={state.output.moq?.trackNamespace?.join("\n") ?? ""}
											onChange={(e) =>
												patchMoqOutput({
													trackNamespace: e.target.value.split("\n"),
												})
											}
										/>
									</Field>
								</>
							) : null}
							{state.output.kind === "AKAMAI_MSL" ? (
								<div className="flex flex-wrap items-start gap-x-4 gap-y-3">
									<Field
										label={t("live.mslStreamFormat")}
										htmlFor="lw-msl-format"
										help={t("live.mslStreamFormatHelp")}
									>
										<SelectNative
											id="lw-msl-format"
											className="w-40 max-w-full"
											value={state.output.mslStreamFormat ?? "HLS"}
											onChange={(e) => {
												/*
												 * The ladder moves WITH the format, or two of the three
												 * options are present-but-unusable: DASH over a TS
												 * ladder is a C31 error at save time that the operator
												 * did not cause. `withMslStreamFormat` sets the segment
												 * container on every rendition and switches the
												 * manifest families — C1's "auto-switch and explain"
												 * rather than "validate at them afterwards".
												 *
												 * RESTORED 2026-08-21. The refactor that made MSL a
												 * credential deleted `MslOutputFields`, which was
												 * right for streamId and eventName — those ARE account
												 * facts — and wrong for this one, which the same
												 * commit's own note calls "a plan choice rather than
												 * an account fact". `withMslStreamFormat` was left
												 * exported, unit-tested, and called by NOBODY, so
												 * every MSL channel silently took the `?? "HLS"`
												 * default at emit with a ladder that was never
												 * adjusted to match it.
												 */
												const next = withMslStreamFormat(
													state,
													e.target.value as "DASH" | "HLS" | "CMAF",
												);
												patch({
													videos: next.videos,
													audios: next.audios,
													manifests: next.manifests,
													output: next.output,
												});
											}}
										>
											<option value="HLS">HLS</option>
											<option value="DASH">DASH</option>
											<option value="CMAF">CMAF</option>
										</SelectNative>
									</Field>
									<Field
										label={t("live.mslVersion")}
										htmlFor="lw-msl-version"
										help={t("live.mslVersionHelp")}
									>
										<SelectNative
											id="lw-msl-version"
											className="w-40 max-w-full"
											value={state.output.mslVersion ?? "MSL4"}
											onChange={(e) => {
												/*
												 *  PR 1, and the control did not exist until
												 * the `live-akamai-msl5` fixture's round-trip proved the
												 * form could only author MSL4 — whatever the schema
												 * allowed. MSL5 was reachable by raw-JSON import alone.
												 *
												 * Unlike the stream format above, this moves NOTHING
												 * else in the state: the version changes the segment
												 * NAMING grammar, which `buildLivePlan` derives at emit
												 * from core's single source. The format had to move the
												 * ladder because DASH-over-TS is a C31 error the
												 * operator did not cause; a version change cannot
												 * invalidate a ladder.
												 *
												 * MSL4 stays the default: it is the incumbent until its
												 * EOL 2026-12-31, and defaulting to MSL5 would silently
												 * re-point every existing channel's protocol on edit.
												 */
												patch({
													output: {
														...state.output,
														mslVersion: e.target.value as "MSL4" | "MSL5",
													},
												});
											}}
										>
											<option value="MSL4">MSL4</option>
											<option value="MSL5">MSL5</option>
										</SelectNative>
									</Field>
								</div>
							) : null}
							{/* AKAMAI_MSL joins these two. The plan's MSL output carries a
							 * credential and a streamFormat and NO bucket, so asking for one
							 * invites a value the plan has no field to put it in. Only the
							    Browse BUTTON was guarded — the box itself still rendered. */}
							{!isMoq && !atCmafIngestRoot(state) ? (
								<div className="grid min-w-0 gap-3 @min-[36rem]/wizard:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @min-[36rem]/wizard:[&>*:only-child]:col-span-2">
									{state.output.kind !== "SFTP" &&
									state.output.kind !== "AKAMAI_MSL" &&
									state.output.kind !== "LIVE_MEDIA_INGEST" &&
									state.output.kind !== "AKAMAI_NETSTORAGE" ? (
										<Field
											label={
												state.output.kind === "AZURE"
													? t("wizard.container")
													: t("wizard.bucket")
											}
											htmlFor="lw-out-bucket"
											error={bucketError}
											help={relay ? t("live.setup.bucket") : undefined}
										>
											<div className="flex min-w-0 gap-2">
												<Input
													id="lw-out-bucket"
													aria-invalid={Boolean(bucketError)}
													className="min-w-0"
													value={state.output.bucket}
													onChange={(e) =>
														patch({
															output: {
																...state.output,
																bucket: e.target.value,
															},
														})
													}
												/>
												{/* No MSL clause here any more, and tsc is the reason: with
										 * the field itself excluding MSL, the comparison became
										 * provably dead (TS2367). It had been the ONLY guard —
										 * the bucket box rendered for MSL and only the button
										    was hidden. */}
												{outputKindIsBrowsable(state.output.kind) ? (
													<Button
														variant="secondary"
														size="sm"
														onClick={() => browse(true)}
													>
														{t("ui.browse")}
													</Button>
												) : null}
											</div>
										</Field>
									) : null}
									{relay ? (
										<Field
											label={t("live.setup.prefix")}
											htmlFor="lw-out-base"
											help={t("live.setup.prefixHelp")}
											error={prefixError}
											trailing={
												<Button
													size="sm"
													variant="secondary"
													onClick={() =>
														setState(
															relayPrefixState(
																state,
																`live/${crypto.randomUUID()}`,
															),
														)
													}
												>
													{t("live.setup.generate")}
												</Button>
											}
										>
											<Input
												id="lw-out-base"
												autoComplete="off"
												spellCheck={false}
												maxLength={MAX_RELAY_BASE}
												aria-invalid={Boolean(prefixError)}
												value={state.output.basePath}
												onChange={(event) =>
													setState(relayPrefixState(state, event.target.value))
												}
											/>
										</Field>
									) : (
										<Field
											label={t("uiX.outputFolderLabel")}
											htmlFor="lw-out-base"
											trailing={
												storagePreset ? (
													<Button
														size="sm"
														variant="secondary"
														onClick={changeParent}
													>
														{t("live.setup.generate")}
													</Button>
												) : undefined
											}
											help={t(
												"ui.theChannelNameIsAppendedAutomaticallyOutputs",
												{
													heightToken: "{height}",
													bitrateToken: "{bitrate}",
												},
											)}
										>
											<Input
												id="lw-out-base"
												placeholder="output"
												value={
													splitLiveOutputFolder(
														state.output.basePath,
														state.name,
													) ?? state.output.basePath
												}
												onChange={(e) =>
													setState(withEvaluationFolder(state, e.target.value))
												}
											/>
											{storagePreset ? (
												<p className="mt-1 wrap-anywhere text-xs text-zinc-400">
													{t("liveEvaluation.path", {
														path: state.output.basePath,
													})}
												</p>
											) : null}
										</Field>
									)}
								</div>
							) : null}
							{relay &&
							(state.output.publicRead ||
								state.manifests.hls.destination?.acl === "PUBLIC_READ") ? (
								<Button
									variant="secondary"
									onClick={() => {
										const { hls } = state.manifests;
										patch({
											output: {
												...state.output,
												publicRead: false,
												explicitPrivateAcl: true,
											},
											manifests: {
												...state.manifests,
												hls: hls.destination
													? {
															...hls,
															destination: {
																...hls.destination,
																acl: "PRIVATE",
															},
														}
													: hls,
											},
										});
									}}
								>
									{t("liveArchive.private")}
								</Button>
							) : null}
							{!relay &&
							!isMoq &&
							state.output.kind !== "SFTP" &&
							state.output.kind !== "LIVE_MEDIA_INGEST" &&
							state.output.kind !== "AKAMAI_NETSTORAGE" ? (
								<label
									htmlFor="lw-out-acl"
									className="flex items-center gap-2 text-sm text-zinc-300"
								>
									<input
										id="lw-out-acl"
										type="checkbox"
										className="h-4 w-4 accent-emerald-600"
										checked={state.output.publicRead}
										onChange={(e) =>
											patch({
												output: {
													...state.output,
													publicRead: e.target.checked,
												},
											})
										}
									/>
									{t("wizard.aclPublicReadNeededForDirectPlayback")}
								</label>
							) : null}
						</>
					) : null}

					{step === 3 && !aisaEnabled ? (
						<LiveOutputOptions
							state={state}
							onPatch={patch}
							open={disclosures}
							remember={(name, value) =>
								rememberDisclosure((prev) => ({ ...prev, [name]: value }))
							}
							onEdit={() =>
								goToWizardField(
									state.nielsen ? "lw-lmi-id3" : "lw-nielsen",
									() => setStep(5),
								)
							}
						/>
					) : null}
					{step === 3 && !aisaEnabled && (!isMoq || hasStorageMirrors) ? (
						<LiveMirrorListSection
							writes={mirrorReview.writes}
							state={state}
							credentials={currentStorageCredentials}
							onPatch={patch}
						/>
					) : null}
					{step === 4 && !aisaEnabled ? (
						<LivePackagingSection
							state={state}
							credentials={currentStorageCredentials}
							onPatch={patch}
						/>
					) : null}
					{step === 6 && !aisaEnabled ? (
						isMoq && !hasStorageMirrors && !state.scte35AdMarkers ? (
							<p className="text-sm text-zinc-400">
								{t("liveWizard.moqCatalog")}
							</p>
						) : (
							<LiveManifestListSection
								state={state}
								onPatch={patch}
								relay={relay}
							/>
						)
					) : null}

					{step === 5 && !aisaEnabled ? (
						<>
							<LiveStartSection
								credentialList={credentials}
								estimate={{ value: estimate, onChange: setEstimate }}
								state={state}
								onPatch={patch}
								scheduledEndAt={
									scheduleVerdict.ok && scheduleVerdict.schedule
										? scheduleVerdict.schedule.programEndAt
										: null
								}
							/>
							<NielsenWatermarking
								live
								value={state.nielsen}
								hasAudio={state.audios.length > 0}
								onChange={(nielsen) => {
									if (!nielsen && state.output.id3Passthrough) {
										if (window.confirm(t("wizardGuide.id3Question")))
											patch({
												nielsen,
												output: { ...state.output, id3Passthrough: undefined },
											});
										return;
									}
									patch({ nielsen });
								}}
							>
								<Id3Forwarding state={state} onPatch={patch} />
							</NielsenWatermarking>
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
					{step === 5 && aisaPreviewEnabled ? (
						<Collapsible
							summary={
								t("aisaLive.keyMomentDetection") +
								(aisaEnabled ? t("wizardX.onSuffix") : "")
							}
							help={t("aisaLive.featureDescription")}
						>
							<AisaSettingsSection
								state={state}
								onPatch={patch}
								enabled={aisaPreviewEnabled}
								onConfigureOutput={() => setStep(3)}
							/>
							{aisaEnabled ? (
								<>
									{!evaluation.ok ? (
										<p role="alert" className="text-sm text-amber-400">
											{evaluation.zodMessage}
										</p>
									) : null}
									<AisaStartSection state={state} onPatch={patch} />
								</>
							) : null}
						</Collapsible>
					) : null}

					{step === REVIEW_STEP && !imported ? (
						<div id="lw-review" tabIndex={-1} className="space-y-3">
							<RtmpReplacement choice={rtmp} />
							{!aisaRequested && missing.length > 0 ? (
								<section className="space-y-2 rounded-md border border-zinc-800 px-3 py-3">
									<h3 className="font-medium text-amber-400 text-sm">
										{t("wizardGuide.fix", { count: missing.length })}
									</h3>
									<ul className="divide-y divide-zinc-800">
										{missing.map((field) => (
											<li
												key={field.id}
												className="flex flex-wrap items-baseline justify-between gap-x-2 py-2 text-sm"
											>
												<span>
													{field.id === "lw-id3-conflict" ||
													field.id === "lw-esam-cred"
														? field.label
														: t("wizardGuide.need", { field: field.label })}
												</span>
												<button
													type="button"
													className="text-emerald-400 text-xs hover:underline"
													aria-label={
														field.label +
														" · " +
														t("wizardGuide.open", {
															step: t(STEPS[field.step] ?? "wizard.basics"),
														})
													}
													onClick={() => editFromReview(field.step, field.id)}
												>
													{t("wizardGuide.open", {
														step: t(STEPS[field.step] ?? "wizard.basics"),
													})}
												</button>
											</li>
										))}
									</ul>
								</section>
							) : null}
							{moqOutput ? <MoqPreviewReadiness {...moqReadiness} /> : null}
							{evaluation.ok &&
							(!evaluationPreset ||
								(validDestinations && evaluation.ops.length > 0)) ? (
								<LivePlanSummary
									plan={evaluation.plan}
									ops={evaluationPreset ? evaluation.ops : undefined}
									reservationNames={reservationNames}
								/>
							) : null}
							{storagePreset &&
							!validDestinations &&
							!missing.some((field) => field.id === "lw-out-cred") ? (
								<p role="alert" className="text-sm text-amber-400">
									{t("liveEvaluation.chooseStorage")}
								</p>
							) : null}
							{storagePreset && (!parent || reuse) ? (
								<div className="space-y-1 text-sm text-amber-400" role="alert">
									<p className="wrap-anywhere">
										{reuse
											? t("liveEvaluation.reuse")
											: t("liveEvaluation.overwrite")}{" "}
										{state.output.basePath}
									</p>
									<Button size="sm" variant="secondary" onClick={changeParent}>
										{t("live.setup.generate")}
									</Button>
								</div>
							) : null}
							{reviewPaths ? (
								<div className="space-y-1 text-sm text-amber-400">
									<p className="wrap-anywhere">
										{t("liveEvaluation.outside", {
											first: reviewPaths.first,
											next: reviewPaths.next,
										})}
									</p>
									<label className="flex items-center gap-2">
										<input
											type="checkbox"
											checked={!confirmationPending}
											onChange={(e) =>
												setConfirmation(
													e.target.checked ? confirmedPaths : undefined,
												)
											}
										/>
										{t("liveEvaluation.confirm")}
									</label>
								</div>
							) : null}
							{evaluation.ok ? (
								<CustomLiveNotice plan={evaluation.plan} />
							) : null}
							{timing}
							{(!initialMissing || evaluation.ok) && (
								<LivePlanDiagnostics evaluation={evaluation} />
							)}
							{docked ? null : (
								<LivePlanPreview
									evaluation={evaluation}
									formErrorsInReview
									tabState={planPreviewTab}
									previewRef={inlinePreview}
								/>
							)}
							{aisaRequested && !state.accountId ? (
								<p role="alert" className="text-amber-400 text-sm">
									{t("ui.selectABitmovinAccountInStep1")}
								</p>
							) : null}
							{submit.isError ? (
								<p role="alert" className="text-red-400 text-sm">
									{wizardSubmitError(t, submit.error)}
								</p>
							) : null}
							{mirrorReview.panel}
							<div className="flex flex-wrap items-center gap-2">
								{keyReview.panel}
								{submitButton(t("ui.createLiveChannel"))}
								<RoleAccess control="live.new.template">
									{evaluation.ok &&
									validDestinations &&
									!confirmationPending &&
									!reuse &&
									!evaluation.issues.some(
										(issue) => issue.level === "error",
									) ? (
										<SaveAsTemplateButton
											kind="LIVE_PLAN"
											plan={buildLiveChannelPlan(state)}
											defaultName={state.name}
										/>
									) : null}
								</RoleAccess>
							</div>
						</div>
					) : null}
				</div>
				{docked && !imported ? (
					<div className="mt-8 flex gap-2">
						<WizardStepButtons {...stepNavigation} />
					</div>
				) : null}
				{imported ? (
					<div className="@container/wizard mt-4 min-w-0 space-y-3">
						{evaluation.ok ? <LivePlanSummary plan={evaluation.plan} /> : null}
						{docked ? null : (
							<LivePlanPreview
								evaluation={evaluation}
								tabState={planPreviewTab}
								previewRef={inlinePreview}
							/>
						)}
					</div>
				) : null}
			</div>

			<Dialog
				open={showPlan && step !== REVIEW_STEP && !imported}
				onOpenChange={setShowPlan}
				onCloseAutoFocus={restorePlanFocus}
				title={t("wizard.planPreview")}
				placement="right"
			>
				<LivePlanPreview
					evaluation={evaluation}
					formErrorsInReview
					nextInput={nextInput}
					note={note}
					inDialog
					tabState={planPreviewTab}
				/>
			</Dialog>

			<StoragePicker
				open={browseOutput}
				mode="prefix"
				providers={pickerProviders}
				initialCredentialId={state.output.credentialId}
				initialBucket={state.output.bucket}
				onClose={() => {
					if (currentGeneration === pickerGeneration.current) browse(false);
				}}
				onSelect={({ credentialId, bucket, path }) => {
					if (storagePreset) {
						if (!browseOutput || currentGeneration !== pickerGeneration.current)
							return;
						const current = queryClient.getQueryData<CredentialSummaryWire[]>([
							"credentials",
						]);
						if (
							current &&
							queryClient.getQueryState(["credentials"])?.status === "success"
						) {
							setState((prev) =>
								prev.output.credentialId === state.output.credentialId
									? withEvaluationStorage(prev, current, credentialId, {
											bucket,
											path,
										})
									: prev,
							);
						}
						browse(false);
						return;
					}
					// Derive the kind from the SELECTED credential — never hard-code
					// "S3", or browsing a GenericS3/GCS credential would retarget to AWS.
					const provider = allCredentials.find(
						(c) => c.id === credentialId,
					)?.provider;
					const kind = liveOutputKindForProvider(provider);
					if (
						!kind ||
						!provider ||
						!pickerProviders.some((p) => p === provider)
					)
						return;
					if (relay) {
						if (kind !== "GENERIC_S3") return;
						setState((prev) =>
							relayPrefixState(
								{
									...prev,
									output: { ...prev.output, bucket, credentialId },
								},
								path.replace(/\/+$/, "") || prev.output.basePath,
							),
						);
						setBrowseOutput(false);
						return;
					}
					setState((prev) => ({
						...prev,
						output: {
							...prev.output,
							// The picker only ever lands on a bucketed destination, so
							// any MSL delivery format left over is stale. (Was
							// `akamaiMsl: undefined` — a key that no longer exists, so
							// it cleared nothing.)
							mslStreamFormat: undefined,
							mslVersion: undefined,
							credentialId,
							kind,
							bucket,
							basePath: joinOutputName(path, liveOutputName(prev.name)),
						},
					}));
					setBrowseOutput(false);
				}}
			/>
		</WizardPlanLayout>
	);
}
