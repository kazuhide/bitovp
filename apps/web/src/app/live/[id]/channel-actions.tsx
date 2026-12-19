"use client";

import type { LiveChannelPlan, StepLogEntry } from "@bitovp/core";
import {
	checkRetiredEncodingOptions,
	isLiveRunStatus,
	isRestartingExistingLiveRun,
	renditionSchema,
} from "@bitovp/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
	ACTION_LABEL_KEYS,
	actionFailureMessage,
	isActiveChannelStatus,
	type LiveChannelAction,
	type LiveChannelStatus,
} from "@/app/live/live-shared";
import { CopyButton } from "@/components/copy-button";
import { DeleteResourceButton } from "@/components/delete-resource-button";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { InfoHint } from "@/components/ui/info-hint";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { RoleAccess, useMutationAccess } from "@/lib/auth/use-role-access";
import { localizedCustomerError } from "@/lib/customer-error";
import { useT } from "@/lib/i18n/context";
import { CustomLiveNotice } from "../custom-live-notice";
import {
	MoqPreviewReadiness,
	useMoqPreviewReadiness,
} from "../moq-preview-readiness";
import { rtmpServerUrl } from "./ingest-coordinates";
import { IngestField } from "./ingest-field";
import { useAnnounce } from "./live-announcer";

const LIFECYCLE_CONFIRMATIONS = {
	stop: {
		action: "stop",
		title: "live.stopChannelTitle",
		description: "live.stopChannelBody",
		label: "live.stopChannel",
	},
	restart: {
		action: "restart",
		title: "live.restartChannelTitle",
		description: "live.restartChannelBody",
		label: "live.restartChannel",
	},
	"retry-finalization": {
		action: "stop",
		title: "live.retryAisaFinalization",
		description: "live.retryAisaFinalizationDescription",
		label: "live.retryAisaFinalization",
	},
} as const;
type ConfirmationKind = keyof typeof LIFECYCLE_CONFIRMATIONS;

/**
 * The channel's mutation controls, split by task.
 *
 * They used to be one `ChannelActions` block: Start / Stop / Restart shared a
 * button row with Duplicate and Delete, and the SCTE-35 cue form hung off the
 * same always-open section.
 * A row where the second-most-likely click
 * beside "Stop the broadcast" is "Delete the channel" is a mis-click waiting
 * for a bad night.
 *
 * So each control now renders in exactly the layer that owns it, and in ONLY
 * one place — §5.7's rule is "move the existing single owner, never duplicate
 * it", because a second Start button is the second source of truth this whole
 * redesign exists to remove:
 *
 * - `ChannelLifecycleActions` → the operational header (`sec-actions`, still
 * the id `liveNextAction` points at).
 * - `ChannelCueForm` → Programme, beside the other ad-signalling insertions.
 * - `DuplicateChannelButton` → the header, alongside the lifecycle controls.
 * - `ChannelDangerZone` → the Danger zone, last on the page.
 *
 * Each holds only the mutation it fires, so no state is shared across the
 * split and nothing had to become a context.
 */

// The detail view deliberately parses historical video settings. Only new
// starts and restarts must satisfy the current provider constraints.
export function liveStartRestriction(plan?: LiveChannelPlan) {
	if (!plan?.outputs || !plan.renditions) return;
	const retired = checkRetiredEncodingOptions(plan)[0];
	if (retired)
		return retired.code === "PLAN_RETIRED_OUTPUT"
			? ("live.retiredOutput" as const)
			: ("live.retiredAudio" as const);
	if (plan.renditions.some((r) => !renditionSchema.safeParse(r).success))
		return "live.retiredVideo" as const;
}

/**
 * Start / Stop / Restart, with their confirm dialogs. Button availability
 * mirrors the route's claimable sets; a lost race still 409s server-side and
 * the message is surfaced verbatim (`actionFailureMessage`).
 */
export function ChannelLifecycleActions({
	channelId,
	status,
	hasEncoding,
	encodingId,
	hasError = false,
	providerTerminal = false,
	archivedStopRevision,
	canRetryAisaFinalization = false,
	canResumeAisaStop = false,
	plan,
	runId,
	runStatus,
	queuedStart = false,
	onStartAccepted,
	generation = 0,
	cancelRequested = false,
	managedAisa = false,
	children,
}: {
	channelId: string;
	status: LiveChannelStatus;
	hasEncoding: boolean;
	encodingId?: string;
	hasError?: boolean;
	providerTerminal?: boolean;
	archivedStopRevision?: string;
	canRetryAisaFinalization?: boolean;
	canResumeAisaStop?: boolean;
	plan?: LiveChannelPlan;
	runId?: string;
	runStatus?: LiveChannelStatus;
	queuedStart?: boolean;
	onStartAccepted?: (generation: number) => void;
	generation?: number;
	cancelRequested?: boolean;
	managedAisa?: boolean;
	children?: ReactNode;
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	type Confirmation = {
		kind: ConfirmationKind;
		runId: string | undefined;
		encodingId: string | undefined;
		generation: number;
		archivedStopRevision?: string;
	};
	const [confirming, setConfirming] = useState<Confirmation | null>(null);
	const [lastError, setLastError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const announce = useAnnounce();
	const startingGeneration = useRef<number | null>(null);
	const localCancelRequested = useRef(false);
	type CancelTarget = {
		generation: number;
		runId?: string;
		waitForGeneration?: boolean;
	};
	const [cancelAccepted, setCancelAccepted] = useState<CancelTarget | null>(
		null,
	);
	const projection = useRef({ generation, runId });
	projection.current = { generation, runId };
	const matchesProjection = (target: CancelTarget | null | undefined) => {
		if (!target) return false;
		const current = projection.current;
		const pendingStart =
			startingGeneration.current !== null &&
			current.generation < startingGeneration.current;
		return (
			(target.generation === current.generation &&
				(!target.runId || !current.runId || target.runId === current.runId)) ||
			(pendingStart && target.generation === startingGeneration.current)
		);
	};
	useEffect(() => {
		if (
			cancelAccepted &&
			(generation > cancelAccepted.generation ||
				(generation === cancelAccepted.generation &&
					runId &&
					cancelAccepted.runId &&
					runId !== cancelAccepted.runId))
		) {
			setCancelAccepted(null);
			localCancelRequested.current = false;
			setNotice(null);
		}
		if (
			startingGeneration.current !== null &&
			generation >= startingGeneration.current
		)
			startingGeneration.current = null;
	}, [generation, runId, cancelAccepted]);
	const startFailed = useRef(false);
	const [, refreshStartProjection] = useState(0);
	const recoverUnclaimedStart = async () => {
		if (!startFailed.current || startingGeneration.current === null) return;
		try {
			const current = await apiFetch<{ liveEffectFenceVersion: number }>(
				`/api/live-channels/${channelId}`,
			);
			if (current.liveEffectFenceVersion < startingGeneration.current) {
				startingGeneration.current = null;
				refreshStartProjection((version) => version + 1);
			}
		} catch {
			/* Unknown response-loss outcome: retain the exact target for retry. */
		}
	};

	const act = useMutation({
		mutationFn: ({
			action,
			scopedStop,
		}: {
			action: LiveChannelAction;
			startGeneration?: number;
			scopedStop?:
				| {
						action: "retry-finalization" | "retry-aisa-stop";
						runId: string;
						encodingId: string;
				  }
				| { action: "recover-archived-stop"; runId: string; revision: string }
				| {
						action: "stop";
						target: {
							runId: string | null;
							encodingId: string | null;
							generation: number;
						};
				  };
		}) =>
			apiFetch<{ status?: LiveChannelStatus; generation?: number }>(
				`/api/live-channels/${channelId}/actions`,
				{
					method: "POST",
					body: JSON.stringify(scopedStop ?? { action }),
				},
			),
		onMutate: () => {
			setLastError(null);
			setNotice(null);
		},
		onSuccess: (data, vars) => {
			if (vars.action === "start" && data?.status === "PROVISIONING") {
				const accepted = data.generation ?? vars.startGeneration;
				if (
					accepted !== undefined &&
					projection.current.generation < accepted
				) {
					startingGeneration.current = accepted;
					onStartAccepted?.(accepted);
				}
			}
			if (vars.action === "start" && localCancelRequested.current) {
				queryClient.invalidateQueries({
					queryKey: ["live-channel", channelId],
				});
				return;
			}
			setConfirming(null);
			// : was `${vars.action} accepted.` — a raw slug in an
			// English frame, on an otherwise-localized screen.
			const accepted = t("live.actionAccepted", {
				label: t(
					vars.scopedStop?.action === "retry-finalization"
						? "live.retryAisaFinalization"
						: ACTION_LABEL_KEYS[vars.action],
				),
			});
			setNotice(accepted);
			//  (audit §5.6): the same sentence, into the page's ONE
			// polite region. The `<p>` below is deliberately NOT a live region
			// of its own — two would read it twice — and it is rendered
			// conditionally, which is the shape assistive technology most
			// reliably misses.
			announce(accepted);
			queryClient.invalidateQueries({ queryKey: ["live-channel", channelId] });
		},
		onError: async (err, vars) => {
			if (vars.action === "start") startFailed.current = true;
			if (vars.action === "start" && localCancelRequested.current) {
				await recoverUnclaimedStart();
				queryClient.invalidateQueries({
					queryKey: ["live-channel", channelId],
				});
				return;
			}
			if (vars.action === "start") {
				startingGeneration.current = null;
				queryClient.invalidateQueries({
					queryKey: ["live-channel", channelId],
				});
			}
			setConfirming(null);
			setLastError(actionFailureMessage(t, vars.action, err));
		},
	});

	const cancel = useMutation({
		mutationFn: async (target: CancelTarget) => {
			const locallyStarting = target.waitForGeneration === true;
			// START may still be waiting for its transaction/queue response. Wait only
			// for its exact generation; a later airing must never receive this click.
			if (locallyStarting) {
				for (let attempt = 0; attempt < 20; attempt++) {
					const current = await apiFetch<{ liveEffectFenceVersion: number }>(
						`/api/live-channels/${channelId}`,
					);
					if (current.liveEffectFenceVersion === target.generation) break;
					if (
						current.liveEffectFenceVersion > target.generation ||
						attempt === 19
					)
						throw new Error(t("live.cancelStartFailed"));
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			const result = await apiFetch<{ runId?: string }>(
				`/api/live-channels/${channelId}/actions`,
				{
					method: "POST",
					body: JSON.stringify({
						action: "cancel-start",
						generation: target.generation,
						...(target.runId ? { runId: target.runId } : {}),
					}),
				},
			);
			return {
				generation: target.generation,
				runId: result.runId ?? target.runId,
			};
		},
		onMutate: () => {
			localCancelRequested.current = true;
			setLastError(null);
		},
		onSuccess: (target) => {
			if (!matchesProjection(target)) return;
			setCancelAccepted(target);
			setNotice(t("live.cancelStartAccepted"));
			announce(t("live.cancelStartAccepted"));
			queryClient.invalidateQueries({ queryKey: ["live-channel", channelId] });
		},
		onError: async (error, target) => {
			if (!matchesProjection(target)) return;
			await recoverUnclaimedStart();
			setLastError(localizedCustomerError(t, error, "live.cancelStartFailed"));
		},
	});
	const awaitingStartProjection =
		startingGeneration.current !== null &&
		generation < startingGeneration.current;
	const restarting = isRestartingExistingLiveRun(
		status,
		runStatus,
		Boolean(runId && encodingId),
	);
	// A provision lease can advance the channel before its run catches up.
	// CREATED needs affirmative evidence of a request.
	const projectedStart =
		(status === "PROVISIONING" && !restarting) ||
		(status === "CREATED" &&
			(queuedStart || (runId && runStatus === "PROVISIONING")));
	const cancellationPending =
		((status !== "STOPPED" || awaitingStartProjection) &&
			((cancel.isPending && matchesProjection(cancel.variables)) ||
				matchesProjection(cancelAccepted))) ||
		(cancelRequested &&
			!awaitingStartProjection &&
			(runStatus ?? status) !== "STOPPED");
	const canCancelStart =
		projectedStart || awaitingStartProjection || cancellationPending;

	//  PR3: STOPPED joined the startable set — the button reads
	// Start a new broadcast there (a NEW run with a fresh encoding; the finished
	// one is unrecoverable by the vendor's model, C30).
	const uncleanStop = status === "STOPPED" && hasError;
	const canRecoverFinalization =
		!cancellationPending &&
		managedAisa &&
		providerTerminal &&
		canRetryAisaFinalization &&
		Boolean(runId && encodingId);
	const startCandidate =
		!awaitingStartProjection &&
		!projectedStart &&
		!uncleanStop &&
		!canRecoverFinalization &&
		!cancellationPending &&
		!(runStatus && isLiveRunStatus(runStatus)) &&
		(status === "CREATED" || status === "ERROR" || status === "STOPPED");
	const restriction = liveStartRestriction(plan);
	const canStart = startCandidate && !restriction;
	const checkMoq =
		canStart && plan?.outputs?.some((output) => output.kind === "MOQ");
	const moqReadiness = useMoqPreviewReadiness(
		checkMoq ? { channelId } : undefined,
		generation,
	);
	const isNewRun =
		status === "STOPPED" || (status === "ERROR" && providerTerminal);
	const retryActiveStop =
		canResumeAisaStop &&
		managedAisa &&
		status === "STOPPING" &&
		Boolean(runId && encodingId);
	const canStop =
		Boolean(archivedStopRevision && runId) ||
		(!cancellationPending &&
			hasEncoding &&
			!providerTerminal &&
			(status === "RUNNING" ||
				status === "ERROR" ||
				restarting ||
				retryActiveStop));
	/**
	 * Restart is for an encoding that is STILL UP. A stopped channel's
	 * encoding is FINISHED (stopChannel calls stopLiveEncoding), and Bitmovin
	 * refuses a terminal encoding with 409 code 2028 — so offering the button
	 * there was a false affordance that could only ever produce an error
	 * . The recovery for a
	 * stopped channel is Start new run, with a fresh encoding.
	 */
	const restartCandidate =
		!managedAisa &&
		!cancellationPending &&
		hasEncoding &&
		!providerTerminal &&
		(status === "RUNNING" || status === "ERROR");
	const canRestart = restartCandidate && !restriction;
	const confirm = (kind: Confirmation["kind"]) =>
		setConfirming({
			kind,
			generation,
			runId,
			encodingId,
			archivedStopRevision,
		});
	const confirmation =
		confirming?.runId === runId &&
		confirming?.generation === generation &&
		confirming.encodingId === encodingId &&
		confirming.archivedStopRevision === archivedStopRevision &&
		((confirming.kind === "stop" && canStop) ||
			(confirming.kind === "restart" && canRestart) ||
			(confirming.kind === "retry-finalization" && canRecoverFinalization))
			? confirming.kind
			: null;
	const dialogCopy = LIFECYCLE_CONFIRMATIONS[confirmation ?? "stop"];

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-2 sm:justify-end">
				{canStart ? (
					<Button
						size="sm"
						disabled={act.isPending || moqReadiness.checking}
						onClick={() => {
							const startGeneration = generation + 1;
							startingGeneration.current = startGeneration;
							startFailed.current = false;
							localCancelRequested.current = false;
							setCancelAccepted(null);
							act.mutate({ action: "start", startGeneration });
						}}
					>
						{isNewRun
							? t("live.startNewRun")
							: status === "ERROR"
								? t("live.startResume")
								: t("live.start")}
					</Button>
				) : null}
				{canCancelStart ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={cancellationPending}
						onClick={() =>
							cancel.mutate({
								generation: awaitingStartProjection
									? (startingGeneration.current ?? generation)
									: generation,
								waitForGeneration: awaitingStartProjection,
								...(!awaitingStartProjection && runId ? { runId } : {}),
							})
						}
					>
						{cancellationPending
							? t("live.cancelStartPending")
							: t("live.cancelStart")}
					</Button>
				) : null}
				{canStop ? (
					<Button
						variant="destructive"
						size="sm"
						disabled={act.isPending}
						onClick={() => confirm("stop")}
					>
						{t("live.stop")}
					</Button>
				) : null}
				{canRecoverFinalization ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={act.isPending}
						onClick={() => confirm("retry-finalization")}
					>
						{t("live.retryAisaFinalization")}
					</Button>
				) : null}
				{canRestart ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={act.isPending}
						onClick={() => confirm("restart")}
					>
						{t("live.restart")}
					</Button>
				) : null}
				{children}
				{canStart && isNewRun ? (
					<HelpOverlay labelFor={t("live.startNewRun")}>
						{t("nextAction.startNewRunBody")}
					</HelpOverlay>
				) : null}
			</div>
			{restriction && (startCandidate || restartCandidate) ? (
				<p className="max-w-md text-xs text-amber-400">{t(restriction)}</p>
			) : null}
			{canStart && plan?.start?.encodingOption === "CHANNEL" ? (
				<CustomLiveNotice plan={plan} />
			) : null}
			{checkMoq &&
			!moqReadiness.checking &&
			moqReadiness.result?.status !== "ready" ? (
				<MoqPreviewReadiness {...moqReadiness} />
			) : null}
			{lastError ? (
				<p role="alert" className="text-red-400 text-sm">
					{lastError}
				</p>
			) : null}
			{notice ? <p className="text-emerald-400 text-sm">{notice}</p> : null}
			<Dialog
				open={confirmation !== null}
				onOpenChange={(open) => {
					if (!open) {
						setConfirming(null);
					}
				}}
				title={t(dialogCopy.title)}
				description={t(dialogCopy.description)}
			>
				<div className="flex justify-end gap-2">
					<Button
						variant="secondary"
						size="sm"
						onClick={() => setConfirming(null)}
					>
						{t("common.cancel")}
					</Button>
					<Button
						variant={
							confirmation === "retry-finalization" ? "default" : "destructive"
						}
						size="sm"
						disabled={act.isPending}
						onClick={() => {
							if (!confirmation) return;
							if (confirmation === "stop" && runId && archivedStopRevision) {
								act.mutate({
									action: "stop",
									scopedStop: {
										action: "recover-archived-stop",
										runId,
										revision: archivedStopRevision,
									},
								});
							} else if (
								(confirmation === "retry-finalization" ||
									(confirmation === "stop" && retryActiveStop)) &&
								runId &&
								encodingId
							) {
								act.mutate({
									action: "stop",
									scopedStop: {
										action:
											confirmation === "retry-finalization"
												? "retry-finalization"
												: "retry-aisa-stop",
										runId,
										encodingId,
									},
								});
							} else if (confirmation === "stop" && confirming) {
								act.mutate({
									action: "stop",
									scopedStop: {
										action: "stop",
										target: {
											runId: confirming.runId ?? null,
											encodingId: confirming.encodingId ?? null,
											generation: confirming.generation,
										},
									},
								});
							} else act.mutate({ action: dialogCopy.action });
						}}
					>
						{t(dialogCopy.label)}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}

export function ChannelRtmpIngestPoints({
	channelId,
	runId,
	points,
	encoderIp,
	onSelectionChange,
}: {
	onSelectionChange?: (indexes: readonly number[]) => void;
	channelId: string;
	runId?: string;
	points: { applicationName: string; streamKey: string }[];
	encoderIp: string | null;
}) {
	const { t } = useT();
	const canUpdate = useMutationAccess("live.channel.rtmp-ingest");
	const selectable =
		runId !== undefined && points.length > 0 && points.length <= 16;
	const [selected, setSelected] = useState(points.map((_, index) => index));
	const request = useRef<{ fingerprint: string; id: string } | null>(null);
	const update = useMutation({
		mutationFn: () => {
			const fingerprint = JSON.stringify(selected);
			if (request.current?.fingerprint !== fingerprint)
				request.current = { fingerprint, id: crypto.randomUUID() };
			return apiFetch(`/api/live-channels/${channelId}/actions`, {
				method: "POST",
				body: JSON.stringify({
					action: "update-rtmp-ingest",
					runId,
					requestId: request.current.id,
					pointIndexes: selected,
				}),
			});
		},
		onSuccess: () => {
			request.current = null;
		},
	});
	return (
		<fieldset className="min-w-0 space-y-3" disabled={update.isPending}>
			<legend className="mb-2 font-medium text-sm text-zinc-200">
				{t("rtmpUpdate.title")}
			</legend>
			{points.map(({ applicationName, streamKey }, index) => {
				const server = rtmpServerUrl(encoderIp, applicationName);
				const copyPointValue = (label: string) =>
					t("ingest.copyPointCoordinate", {
						label,
						name: applicationName,
						n: index + 1,
					});
				return (
					<div
						key={`${applicationName}:${index}`}
						className="min-w-0 space-y-2 rounded-md border border-zinc-800 p-3"
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="min-w-0 wrap-anywhere text-sm text-zinc-200">
								{applicationName}
							</span>
							{canUpdate && selectable ? (
								<label className="flex items-center gap-2 text-xs text-zinc-300">
									<input
										type="checkbox"
										className="size-3.5 accent-emerald-600"
										aria-label={t("rtmpUpdate.includePoint", {
											name: applicationName,
											n: index + 1,
										})}
										checked={selected.includes(index)}
										onChange={(event) => {
											const checked = event.target.checked;
											const next = checked
												? [...selected, index].sort((a, b) => a - b)
												: selected.filter((value) => value !== index);
											setSelected(next);
											onSelectionChange?.(next);
										}}
									/>
									{t("rtmpUpdate.include")}
								</label>
							) : null}
						</div>
						<div className="grid min-w-0 gap-2 lg:grid-cols-2">
							<IngestField
								label={t("ingest.serverUrl")}
								value={server}
								copyLabel={copyPointValue(t("ingest.serverUrl"))}
							/>
							<IngestField
								label={t("ingest.streamKey")}
								value={streamKey}
								copyLabel={copyPointValue(t("ingest.streamKey"))}
								sensitive
							/>
						</div>
						{server ? (
							<CopyButton
								value={`${server}/${streamKey}`}
								label={copyPointValue(t("ingest.fullRtmpTarget"))}
							>
								{t("ingest.fullRtmpTarget")}
							</CopyButton>
						) : null}
					</div>
				);
			})}
			{canUpdate && selectable ? (
				<>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={update.isPending || selected.length === 0}
							onClick={() => update.mutate()}
						>
							{t("rtmpUpdate.apply")}
						</Button>
						<InfoHint
							text={t("rtmpUpdate.hint")}
							labelFor={t("rtmpUpdate.title")}
						/>
					</div>
					{update.isSuccess ? (
						<p role="status" className="text-xs text-zinc-300">
							{t("rtmpUpdate.queued")}
						</p>
					) : null}
					{update.isError ? (
						<p role="alert" className="text-sm text-red-400">
							{localizedCustomerError(t, update.error, "rtmpUpdate.failed")}
						</p>
					) : null}
				</>
			) : null}
		</fieldset>
	);
}

/**
 * The SCTE-35 cue insertion (RUNNING only) — an ad-signalling insertion into
 * the running encoder, so it belongs in Programme beside ESAM, not in the
 * lifecycle row it used to hang off.
 */
export function ChannelCueForm({
	channelId,
	runId,
	status,
	requireTarget = false,
	stepEntries,
}: {
	channelId: string;
	runId?: string;
	status: LiveChannelStatus;
	requireTarget?: boolean;
	stepEntries: StepLogEntry[];
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const [cueDuration, setCueDuration] = useState("30");
	const [cueManifests, setCueManifests] = useState<string[]>([]);
	const [allConfirmed, setAllConfirmed] = useState(false);
	const targetPending =
		requireTarget && !allConfirmed && cueManifests.length === 0;
	const [lastError, setLastError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const announce = useAnnounce();
	const cueRequest = useRef<{
		fingerprint: string;
		requestId: string;
	} | null>(null);

	const manifestResources = stepEntries.filter(
		(entry) =>
			(entry.kind === "CREATE_MANIFEST_HLS" ||
				entry.kind === "CREATE_MANIFEST_DASH") &&
			entry.status === "DONE" &&
			entry.resourceId,
	);

	// A refresh can remove selected targets. Filtering them at submit time
	// could turn a targeted cue into a broadcast to every manifest.
	const manifestIds = new Set(
		manifestResources.map((entry) => entry.resourceId),
	);
	const missingSelection = cueManifests.some((id) => !manifestIds.has(id));

	// Last inserted SCTE-35 cue (C14): the worker appends a SCTE35_CUE entry per
	// fired cue, so the most recent one confirms the action took effect.
	const lastCue = stepEntries
		.filter((entry) => entry.kind === "SCTE35_CUE")
		.at(-1);
	const lastCuePayload = (lastCue?.payload ?? {}) as {
		at?: unknown;
		cueDuration?: unknown;
	};
	const lastCueAt =
		typeof lastCuePayload.at === "string" ? lastCuePayload.at : undefined;
	const lastCueDuration =
		typeof lastCuePayload.cueDuration === "number"
			? lastCuePayload.cueDuration
			: undefined;

	const act = useMutation({
		mutationFn: (params: Record<string, unknown>) => {
			const fingerprint = JSON.stringify(params);
			if (cueRequest.current?.fingerprint !== fingerprint) {
				cueRequest.current = {
					fingerprint,
					requestId: crypto.randomUUID(),
				};
			}
			return apiFetch(`/api/live-channels/${channelId}/actions`, {
				method: "POST",
				body: JSON.stringify({
					action: "scte35",
					expectedRunId: runId,
					requestId: cueRequest.current.requestId,
					...params,
				}),
			});
		},
		onMutate: () => {
			setLastError(null);
			setNotice(null);
		},
		onSuccess: () => {
			cueRequest.current = null;
			const enqueued = t("live.cueEnqueued");
			setNotice(enqueued);
			announce(enqueued);
			queryClient.invalidateQueries({ queryKey: ["live-channel", channelId] });
		},
		onError: (err) => {
			setLastError(actionFailureMessage(t, "scte35", err));
		},
	});

	if (status !== "RUNNING") {
		return (
			<p className="mt-2 text-sm text-zinc-500">{t("live.cueNeedsRunning")}</p>
		);
	}

	return (
		<div className="mt-2 space-y-3">
			<Field
				label={t("live.cueDuration")}
				htmlFor="scte-duration"
				help={t("ui.adBreakLengthSignalledToDownstreamSystems")}
			>
				<Input
					id="scte-duration"
					type="number"
					className="w-32"
					value={cueDuration}
					onChange={(e) => setCueDuration(e.target.value)}
				/>
			</Field>
			<fieldset>
				<legend className="font-medium text-xs text-zinc-300">
					{requireTarget ? (
						<span role="status" className="text-amber-300">
							{t("live.cueTargetsChanged")}
						</span>
					) : (
						t("live.manifestsAllHint")
					)}
				</legend>
				{requireTarget ? (
					<label className="mt-1 flex items-center gap-2 text-xs text-zinc-300">
						<input
							type="checkbox"
							className="h-3.5 w-3.5 accent-emerald-600"
							checked={allConfirmed}
							disabled={missingSelection}
							onChange={(e) => {
								setAllConfirmed(e.target.checked);
								setCueManifests([]);
							}}
						/>
						{t("live.cueTargetAll")}
					</label>
				) : null}
				{manifestResources.length > 0 ? (
					<div className="mt-1 space-y-1">
						{manifestResources.map((entry) => {
							const id = entry.resourceId as string;
							return (
								<label
									key={entry.step}
									className="flex items-center gap-2 text-xs text-zinc-300"
								>
									<input
										type="checkbox"
										className="h-3.5 w-3.5 accent-emerald-600"
										checked={cueManifests.includes(id)}
										onChange={(e) => {
											const checked = e.target.checked;
											setAllConfirmed(false);
											setCueManifests((prev) =>
												checked ? [...prev, id] : prev.filter((m) => m !== id),
											);
										}}
									/>
									<span className="shrink-0 font-mono">{entry.step}</span>
									<span title={id} className="min-w-0 truncate text-zinc-600">
										{id}
									</span>
								</label>
							);
						})}
					</div>
				) : requireTarget ? null : (
					<p className="mt-1 text-xs text-zinc-500">
						{t("prose.cueNoManifestIds")}
					</p>
				)}
				{missingSelection ? (
					<div className="mt-2 space-y-2">
						<p role="alert" className="text-sm text-amber-300">
							{t(
								requireTarget
									? "live.cueTargetMissing"
									: "live.cueManifestMissing",
							)}
						</p>
						<Button
							variant="secondary"
							size="sm"
							disabled={act.isPending}
							onClick={() =>
								setCueManifests((prev) =>
									prev.filter((id) => manifestIds.has(id)),
								)
							}
						>
							{t("live.cueClearMissing")}
						</Button>
					</div>
				) : null}
			</fieldset>
			<Button
				variant="secondary"
				size="sm"
				disabled={
					act.isPending ||
					missingSelection ||
					targetPending ||
					cueDuration === "" ||
					Number(cueDuration) <= 0
				}
				onClick={() =>
					act.mutate({
						cueDuration: Number(cueDuration),
						// Match the API's set ordering so a retry reuses its request ID.
						...(cueManifests.length > 0
							? { manifestIds: [...cueManifests].sort() }
							: {}),
					})
				}
			>
				{act.isPending ? t("live.sending") : t("live.insertCueShort")}
			</Button>
			{lastError ? (
				<p role="alert" className="text-red-400 text-sm">
					{lastError}
				</p>
			) : null}
			{notice ? <p className="text-emerald-400 text-sm">{notice}</p> : null}
			{lastCueAt ? (
				<p className="text-xs text-zinc-400">
					{t("uiX.lastCueInsertedAt")}{" "}
					<span className="font-mono">
						{new Date(lastCueAt).toLocaleTimeString()}
					</span>
					{lastCueDuration !== undefined ? ` (${lastCueDuration}s)` : ""}
				</p>
			) : null}
		</div>
	);
}

/**
 * Recreate a fresh channel from this one's config — the clean recovery for a
 * failed start (no stale ids).
 */
export function DuplicateChannelButton({ channelId }: { channelId: string }) {
	const { t } = useT();
	const router = useRouter();
	return (
		<RoleAccess control="live.channel.duplicate">
			<Button
				variant="secondary"
				size="sm"
				onClick={() => router.push(`/live/new?from=${channelId}`)}
			>
				{t("live.duplicate")}
			</Button>
		</RoleAccess>
	);
}

/**
 * Delete (terminal-only): removes the channel + its feeders/heartbeats/live
 * VMAF reports (LOCAL records only — no Bitmovin/storage call). Disabled while
 * active (mirrors the route's 409 guard); on success leave for /live.
 *
 * Its own layer at the very end of the page, per §5.7: the one irreversible
 * control on this screen does not share a row with the ones an operator uses
 * every day.
 */
export function ChannelDangerZone({
	channelId,
	status,
}: {
	channelId: string;
	status: LiveChannelStatus;
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const router = useRouter();
	const remove = useMutation({
		mutationFn: () =>
			apiFetch(`/api/live-channels/${channelId}`, { method: "DELETE" }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["live-channels"] });
			router.push("/live");
		},
	});
	return (
		<div className="mt-2 space-y-2">
			<p className="text-xs text-zinc-400">{t("live.dangerZoneLead")}</p>
			<DeleteResourceButton
				resourceLabel={t("live.channelWord")}
				disabled={isActiveChannelStatus(status)}
				disabledReason={t("live.stopBeforeDeleting")}
				confirmTitle={t("live.deleteTitle")}
				confirmDescription={t("live.deleteConfirm")}
				pending={remove.isPending}
				error={
					remove.isError
						? localizedCustomerError(t, remove.error, "live.deleteFailed")
						: null
				}
				onConfirm={() => remove.mutate()}
			/>
		</div>
	);
}
