"use client";
import {
	type LocalStoryTrailerIntent,
	mediaTaskCreateSchema,
	mediaTaskReceiptSchema,
} from "@bitovp/core";
import { useRouter } from "next/navigation";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import {
	editingErrorMessage,
	editingFailureCode,
	isCudaCreationRejected,
} from "../../edits/editing-errors";
import { AssociationReview } from "./association-review";
import {
	GenerationSettings,
	type GenerationSettingsValue,
	storyCudaSettings,
	withTrailerIntent,
} from "./generation-settings";
import { productionFailure, useProductionCopy } from "./production-copy";
import { useEditingActor } from "./use-editing-actor";

export type GenerationIntent = {
	identity: string;
	key: string;
	boundary: string;
	body: string;
	uncertain?: boolean;
};
type Props = {
	contentId: string;
	mediaVersionId: string;
	analysisRevisionId: string;
	targetDurationFrames: number | null;
	disabled: boolean;
	onBusyChange?(busy: boolean): void;
	renderMode?: "DRAFT" | "EXPORT";
	trailer?: LocalStoryTrailerIntent;
	hasAudio?: boolean;
	localStoryAvailable?: boolean;
	asrCudaConfigured?: boolean;
	captionTranslationAvailable?: boolean;
	initialSettings?: GenerationSettingsValue;
	labels?: { title: string; help: string; submit: string };
	beforeStart?(signal: AbortSignal): Promise<void>;
	/** Retain an uncertain intent when an auxiliary dialog is closed and reopened. */
	requestStore?: { current: GenerationIntent | null };
	children?: ReactNode | ((formId: string) => ReactNode);
};
export function GenerationControls(props: Props) {
	return props.renderMode === "DRAFT" ? (
		<DraftGenerationControls {...props} />
	) : (
		<GenerationControlsView {...props} />
	);
}
function DraftGenerationControls(props: Props) {
	const actorIdentity = useEditingActor();
	return <GenerationControlsView {...props} actorIdentity={actorIdentity} />;
}
function GenerationControlsView({
	contentId,
	mediaVersionId,
	analysisRevisionId,
	targetDurationFrames,
	disabled,
	onBusyChange,
	renderMode,
	trailer,
	hasAudio,
	localStoryAvailable = false,
	asrCudaConfigured = false,
	captionTranslationAvailable = false,
	initialSettings,
	labels,
	beforeStart,
	requestStore,
	actorIdentity,
	children,
}: Props & { actorIdentity?: string | null }) {
	const c = useProductionCopy(),
		id = useId(),
		router = useRouter();
	const { t } = useT();
	const canMutate = useMutationAccess("library.edits.edit");
	const [preferences, setSettings] = useState<GenerationSettingsValue>(
		initialSettings ?? {
			policy:
				renderMode === "DRAFT"
					? localStoryAvailable
						? "LOCAL_STORY"
						: "AUTO"
					: "COHESION",
			...(renderMode === "DRAFT" && localStoryAvailable
				? { storyMode: "AUTO" as const }
				: {}),
			templateId: "portrait-clean",
			variants: 1,
			captions: renderMode === "DRAFT" && hasAudio !== false ? "AUTO" : "OFF",
			tracking: renderMode === "DRAFT",
			language: "auto",
			...(renderMode === "DRAFT"
				? {
						presentation: {
							version: "portrait-layout-v1" as const,
							videoFit: "AUTO" as const,
							fallbackFraming: "PRESERVE_SOURCE_V1" as const,
							captionPlacement: "OVERLAY" as const,
						},
					}
				: {}),
		},
	);
	const { settings, allowCuda, cudaUnavailable } = storyCudaSettings(
		preferences,
		{
			renderMode,
			localStoryAvailable,
			asrCudaConfigured,
			hasAudio,
			trailer,
		},
	);
	const tuple = `${mediaVersionId}:${analysisRevisionId}`;
	const [verifiedTuple, setVerifiedTuple] = useState("");
	const [busy, setBusy] = useState(false),
		[error, setError] = useState(""),
		[uncertain, setUncertain] = useState(
			requestStore?.current?.uncertain === true,
		);
	const submitting = useRef(false),
		mounted = useRef(true),
		localRequest = useRef<GenerationIntent | null>(null);
	const request = requestStore ?? localRequest;
	const onVerified = useCallback(
		(verified: boolean) => setVerifiedTuple(verified ? tuple : ""),
		[tuple],
	);
	const boundary = JSON.stringify({
		contentId,
		mediaVersionId,
		analysisRevisionId,
		targetDurationFrames,
		renderMode,
		trailer,
		hasAudio,
		actorIdentity,
	});
	// Capability discovery does not change ownership of an already submitted intent.
	// Unknown outcomes must keep the original body/key when availability changes.
	const current = useRef({ boundary, canMutate, disabled });
	current.current = { boundary, canMutate, disabled };
	const controller = useRef<AbortController | null>(null);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			controller.current?.abort();
		};
	}, []);
	const blocked =
		disabled ||
		busy ||
		!canMutate ||
		(renderMode === "DRAFT" && !actorIdentity);
	const mustClearCuda = cudaUnavailable && !uncertain;
	const settingsForm = (
		<GenerationSettings
			allowPresentation={renderMode === "DRAFT"}
			allowLocalStory={localStoryAvailable}
			allowCuda={allowCuda}
			allowJapaneseCaptions={captionTranslationAvailable}
			trailerMode={Boolean(trailer)}
			value={hasAudio === false ? { ...settings, captions: "OFF" } : settings}
			hasAudio={hasAudio}
			disabled={blocked || (renderMode === "DRAFT" && uncertain)}
			onChange={(value) => {
				setSettings(value);
				setError("");
				setUncertain(false);
			}}
		/>
	);
	async function start() {
		if (
			blocked ||
			mustClearCuda ||
			submitting.current ||
			verifiedTuple !== tuple ||
			targetDurationFrames === null
		)
			return;
		submitting.current = true;
		setBusy(true);
		setError("");
		setUncertain(false);
		onBusyChange?.(true);
		const submittedBoundary = boundary;
		const isCurrent = () =>
			mounted.current &&
			current.current.boundary === submittedBoundary &&
			current.current.canMutate &&
			!current.current.disabled;
		let navigating = false;
		let keepReservation = false;
		let posted = false;
		const pending = new AbortController();
		controller.current = pending;
		const recovering = uncertain && request.current?.boundary === boundary;
		try {
			if (!recovering) {
				const effective = withTrailerIntent(settings, trailer);
				const parameters = {
					...effective,
					storySceneId:
						effective.policy === "LOCAL_STORY" &&
						renderMode === "DRAFT" &&
						!effective.trailer &&
						effective.storyWorkflowVersion === undefined
							? effective.storySceneId
							: undefined,
					contentId,
					targetDurationFrames,
					...(renderMode ? { renderMode } : {}),
					...(renderMode === "DRAFT"
						? { draftPolicyVersion: "duration-review-v2" as const }
						: {}),
					...(hasAudio === false ? { captions: "OFF" as const } : {}),
					...(effective.policy !== "COHESION" ? { query: undefined } : {}),
				};
				const value = mediaTaskCreateSchema.parse({
					kind: "GENERATE",
					mediaVersionId,
					analysisRevisionId,
					requestKey: "00000000-0000-4000-8000-000000000000",
					parameters,
				});
				const identity = JSON.stringify({
					...value,
					requestKey: undefined,
					...(renderMode === "DRAFT" ? { actorIdentity } : {}),
				});
				if (
					request.current?.identity !== identity ||
					request.current.boundary !== boundary
				) {
					const key = crypto.randomUUID();
					request.current = {
						identity,
						key,
						boundary,
						body: JSON.stringify({ ...value, requestKey: key }),
					};
				}
			}
			if (!request.current) throw new Error("Missing generation request");
			await beforeStart?.(pending.signal);
			if (!isCurrent() || pending.signal.aborted) return;
			posted = true;
			const response = mediaTaskReceiptSchema.parse(
				await apiFetch<unknown>("/api/library/media-tasks", {
					method: "POST",
					body: request.current.body,
					signal: AbortSignal.any([
						pending.signal,
						AbortSignal.timeout(20_000),
					]),
				}),
			);
			if (isCurrent()) {
				router.push(`/library/generations/${response.taskId}`);
				navigating = true;
			}
		} catch (failure) {
			// A replica rejecting a retry cannot establish that the original
			// lost request will not commit. Only a receipt settles that attempt.
			const unknown =
				recovering ||
				(posted &&
					!isCudaCreationRejected(failure) &&
					(!(failure instanceof ApiError) || failure.status >= 500));
			if (!unknown) request.current = null;
			else if (request.current) request.current.uncertain = true;
			if (isCurrent()) {
				setError(
					recovering && editingFailureCode(failure).startsWith("ASR_CUDA_")
						? c.projectMayContinue
						: failure instanceof ApiError &&
								failure.status !== 401 &&
								failure.status !== 403
							? productionFailure(
									editingFailureCode(failure),
									c,
									editingErrorMessage(failure, t),
								)
							: editingErrorMessage(failure, t),
				);
				setUncertain(unknown);
				keepReservation = renderMode === "DRAFT" && unknown;
			}
		} finally {
			if (controller.current === pending) controller.current = null;
			if (!navigating) {
				submitting.current = false;
				onBusyChange?.(keepReservation);
				if (mounted.current) setBusy(false);
			}
		}
	}
	return (
		<section
			aria-labelledby={`${id}-title`}
			aria-busy={busy}
			className="min-w-0 space-y-4 rounded-lg border border-zinc-800 p-4 sm:p-6"
		>
			<header className="space-y-2">
				<h2 id={`${id}-title`} className="font-semibold text-lg">
					{labels?.title ??
						(renderMode === "DRAFT" ? c.projectCreate : c.configuredTitle)}
				</h2>
				<p className="max-w-prose text-sm text-zinc-400">
					{labels?.help ??
						(renderMode === "DRAFT" ? c.projectCreateHelp : c.configuredHelp)}
				</p>
			</header>
			{!canMutate && <p className="text-sm text-zinc-400">{c.readOnly}</p>}
			{typeof children === "function" ? children(`${id}-create`) : children}
			{renderMode === "DRAFT" ? (
				<details>
					<summary className="cursor-pointer text-sm text-zinc-300">
						{c.projectSettings}
					</summary>
					<div className="mt-4">{settingsForm}</div>
				</details>
			) : (
				settingsForm
			)}
			{mustClearCuda && (
				<p role="alert" className="text-amber-300 text-sm">
					{c.asrCudaError}
				</p>
			)}
			{hasAudio === false && (
				<p className="text-sm text-zinc-400">{c.noAudio}</p>
			)}
			<AssociationReview
				key={tuple}
				mediaVersionId={mediaVersionId}
				analysisRevisionId={analysisRevisionId}
				disabled={blocked}
				onVerified={onVerified}
			/>
			{error && (
				<div role="alert" className="space-y-1 text-amber-300 text-sm">
					<p>{error}</p>
					{uncertain && <p>{c.unknown}</p>}
				</div>
			)}
			{canMutate &&
				(renderMode === "DRAFT" ? (
					<form
						id={`${id}-create`}
						aria-label={labels?.submit ?? c.projectCreate}
						noValidate
						onSubmit={(event) => {
							event.preventDefault();
							void start();
						}}
					>
						<Button
							type="submit"
							className="w-full whitespace-normal"
							disabled={
								blocked ||
								mustClearCuda ||
								verifiedTuple !== tuple ||
								targetDurationFrames === null
							}
						>
							{busy
								? c.starting
								: labels && uncertain
									? c.retrySameProject
									: (labels?.submit ?? c.projectCreate)}
						</Button>
					</form>
				) : (
					<Button
						className="w-full whitespace-normal"
						disabled={
							blocked ||
							verifiedTuple !== tuple ||
							targetDurationFrames === null
						}
						onClick={() => {
							void start();
						}}
					>
						{busy ? c.starting : c.start}
					</Button>
				))}
		</section>
	);
}
