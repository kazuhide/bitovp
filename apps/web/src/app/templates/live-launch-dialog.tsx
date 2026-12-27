"use client";

import {
	isDedicatedLiveIngestRoot,
	liveChannelPlanSchema,
	rebaseDestinations,
	renderTemplateOutputPrefix,
} from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { CustomLiveNotice } from "@/app/live/custom-live-notice";
import { useLiveMirrorReview } from "@/app/live/new/live-mirror-review";
import { useReservationReview } from "@/app/live/new/reservation-review";
import { reservations } from "@/app/live/new/static-key-choice";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ApiError, apiFetch } from "@/lib/api";
import type { CreationBody } from "@/lib/creation-submission";
import { useCreationSubmission } from "@/lib/creation-submission-hook";
import { localizedCustomerError } from "@/lib/customer-error";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import { useWizardSubmission } from "@/lib/wizard-submission-hook";
import {
	EMPTY_SCHEDULE_DRAFT,
	type ScheduleDraft,
	ScheduleSection,
	scheduleFromDraft,
} from "../live/new/schedule-section";

type PresetDetail = {
	id: string;
	name: string;
	body: unknown;
	revision: number;
};

const DEFAULT_NAME_TEMPLATE = "{template} {date}";
const DEFAULT_PREFIX_TEMPLATE = "{template}/{date}-{uuid}";

/**
 * The LIVE launch form : a live plan needs no source
 * substitution (ingest is push), so the launcher asks only name + broadcast
 * slot (the SAME ScheduleSection as /live/new — absolute times, owner
 * decision §9.1-3). Everything else is the template's; the channel plan is
 * the template body renamed, re-parsed server-side like every create.
 */
export function LiveLaunchDialog({
	presetId,
	onClose,
}: {
	presetId: string | null;
	onClose: () => void;
}) {
	const { t } = useT();
	const router = useRouter();
	const [name, setName] = useState("");
	const [startSeparate, setStartSeparate] = useState(false);
	const [prefixTemplate, setPrefixTemplate] = useState(DEFAULT_PREFIX_TEMPLATE);
	const [prefixError, setPrefixError] = useState<string | null>(null);
	const [scheduleDraft, setScheduleDraft] =
		useState<ScheduleDraft>(EMPTY_SCHEDULE_DRAFT);
	const [seededFor, setSeededFor] = useState<string | null>(null);

	const detail = useQuery({
		queryKey: ["template-live-launch", presetId],
		enabled: presetId !== null,
		queryFn: () => apiFetch<PresetDetail>(`/api/presets/${presetId}`),
	});
	const creation = useCreationSubmission(
		"live",
		`template:${presetId}:${detail.data?.revision ?? "loading"}`,
		presetId !== null && detail.data?.id === presetId,
	);

	const plan = useMemo(() => {
		if (!detail.data) {
			return null;
		}
		const parsed = liveChannelPlanSchema.safeParse(detail.data.body);
		return parsed.success ? parsed.data : null;
	}, [detail.data]);

	useEffect(() => {
		if (
			!detail.data ||
			!creation.seed ||
			`${detail.data.id}:${creation.seed.nonce}` === seededFor
		) {
			return;
		}
		setSeededFor(`${detail.data.id}:${creation.seed.nonce}`);
		setScheduleDraft(EMPTY_SCHEDULE_DRAFT);
		setPrefixTemplate(DEFAULT_PREFIX_TEMPLATE);
		setStartSeparate(false);
		setPrefixError(null);
		setName(
			renderTemplateOutputPrefix(DEFAULT_NAME_TEMPLATE, {
				objectKey: "",
				templateName: detail.data.name,
				now: new Date(creation.seed.createdAt),
				uuid: creation.seed.nonce,
			}),
		);
	}, [detail.data, seededFor, creation.seed]);

	const preview = useMemo(
		() =>
			renderTemplateOutputPrefix(prefixTemplate, {
				objectKey: "",
				templateName: detail.data?.name ?? "",
				now: new Date(creation.seed?.createdAt ?? Date.now()),
				uuid: "xxxxxxxx",
			}),
		[prefixTemplate, detail.data?.name, creation.seed],
	);
	const keyReview = useReservationReview(
		plan?.bitmovin.accountId ?? "",
		reservations(plan),
		true,
		JSON.stringify([presetId, detail.data?.revision, creation.seed?.nonce]),
	);
	const dedicated = !!plan && isDedicatedLiveIngestRoot(plan);
	const legacyTemplate =
		!creation.hasReservationReceipt &&
		creation.hasLegacyLiveReceipt &&
		(dedicated || keyReview.required);
	const allowSeparate =
		dedicated && legacyTemplate && creation.canStartSeparateRelay;
	const separate = allowSeparate && startSeparate;
	const legacyRelay = dedicated && legacyTemplate && !separate;
	const canRetryRelay = legacyRelay && creation.canRetryLegacyRelay;

	function prepareRequest() {
		if (!detail.data || !plan || !creation.seed) throw new Error("not loaded");
		const verdict = scheduleFromDraft(scheduleDraft);
		if (!verdict.ok) throw new ApiError(400, t(verdict.errorKey as MessageKey));
		const intent = {
			plan,
			name,
			// A hidden prefix has no effect on a dedicated relay's output.
			// It must not change the creation key when the dialog is reopened.
			prefixTemplate:
				dedicated && !legacyRelay ? DEFAULT_PREFIX_TEMPLATE : prefixTemplate,
			templateName: detail.data.name,
			schedule: verdict.schedule,
			presetId: detail.data.id,
			presetRevision: detail.data.revision,
			renderedAt: creation.seed.createdAt,
		};
		const build =
			(inspectLegacy: boolean): CreationBody =>
			(seed, snapshot) => {
				const frozen = snapshot as typeof intent;
				const stablePrefix = renderTemplateOutputPrefix(frozen.prefixTemplate, {
					objectKey: "",
					templateName: frozen.templateName,
					now: new Date(frozen.renderedAt),
					uuid: seed.nonce,
				});
				// Released templates rebased every destination. Only reconstruct
				// that body to inspect its receipt, never to dispatch the old plan.
				const rebased = liveChannelPlanSchema.parse(
					!inspectLegacy && isDedicatedLiveIngestRoot(frozen.plan)
						? frozen.plan
						: rebaseDestinations(frozen.plan, stablePrefix),
				);
				return {
					plan: { ...rebased, name: frozen.name },
					...(frozen.schedule ? { schedule: frozen.schedule } : {}),
					presetId: frozen.presetId,
					presetRevision: frozen.presetRevision,
				};
			};
		return { intent, build: build(false), legacyBuild: build(true) };
	}

	// Template prefixes use the idempotency nonce of the final request.
	// The placeholder shown in the prefix hint cannot authorize a real write.
	const needsReview = !!plan?.deliveryMirrors?.some((m) =>
		plan.outputs.some((o) => o.kind === "S3" && o.key === m.outputKey),
	);
	function reviewPlan() {
		if (!needsReview || !creation.seed || !name.trim()) return null;
		try {
			const { intent, build } = prepareRequest();
			const expanded = creation.previewLiveTemplate(intent, build) as
				| { plan?: unknown }
				| undefined;
			const parsed = liveChannelPlanSchema.safeParse(expanded?.plan);
			return parsed.success ? parsed.data : null;
		} catch {
			// The form reports invalid schedules/prefixes separately.
			return null;
		}
	}
	const reviewedPlan = reviewPlan();
	const mirrorReview = useLiveMirrorReview(reviewedPlan, {
		action: "create",
		presetId: detail.data?.id,
		presetRevision: detail.data?.revision,
	});
	const mirrorBlocked = needsReview && (!reviewedPlan || !mirrorReview.ready);
	const recovery = useWizardSubmission(
		() => {
			if (!legacyTemplate) return () => creation.recoverReservedLive();
			const { intent, build, legacyBuild } = prepareRequest();
			return () =>
				creation.recoverReservedLive(
					intent,
					legacyBuild,
					undefined,
					legacyRelay ? build : undefined,
				);
		},
		() => undefined,
		(channel) => {
			onClose();
			router.push(`/live/${channel.id}`);
		},
	);
	const launch = useWizardSubmission(
		() => {
			if (mirrorBlocked || !keyReview.ready || (legacyRelay && !canRetryRelay))
				throw new Error("not loaded");
			// Storage paths must be isolated per launch. A dedicated relay
			// retains the same publishing root on every broadcast.
			if (!dedicated && preview === "") {
				setPrefixError(t("templates.livePrefixEmpty"));
				return async () => null;
			}
			setPrefixError(null);
			const { intent, build } = prepareRequest();
			return () =>
				creation.submit<{ id: string }>(intent, build, {
					...(dedicated && {
						dedicatedRelay: separate
							? "separate"
							: canRetryRelay
								? "retry"
								: "launch",
					}),
					...(mirrorReview.confirmation && {
						liveMirrorConfirmation: mirrorReview.confirmation,
					}),
					...((keyReview.required || mirrorReview.confirmation) && {
						reservedLive: true,
					}),
				});
		},
		() => undefined,
		(channel) => {
			if (channel) {
				onClose();
				router.push(`/live/${channel.id}`);
			}
		},
	);

	const launchFailure = launch.error ?? creation.seedError;
	const launchFailureKey =
		(
			[
				"creationSubmission.sessionUnavailable",
				"creationSubmission.storageUnavailable",
				"creationSubmission.pendingLimit",
				"creationSubmission.responseUnavailable",
				"liveKeys.removedReceipt",
				"liveKeys.matchPrevious",
				"liveKeys.pendingReceipt",
			] as const
		).find(
			(key) =>
				launchFailure instanceof ApiError && launchFailure.message === t(key),
		) ?? "ui.createFailed";
	return (
		<Dialog
			open={presetId !== null}
			onOpenChange={(open) => {
				if (!open) {
					setSeededFor(null);
					onClose();
				}
			}}
			title={t("templates.launchLiveTitle", {
				name: detail.data?.name ?? "…",
			})}
			wide
		>
			{detail.isPending ? (
				<p className="text-xs text-zinc-500">{t("templates.loading")}</p>
			) : !plan ? (
				<p className="text-rose-400 text-sm">{t("templates.notALivePlan")}</p>
			) : (
				<div className="space-y-4">
					<Field htmlFor="tpl-live-name" label={t("templates.channelName")}>
						<Input
							id="tpl-live-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</Field>

					{allowSeparate && (
						<label className="flex items-start gap-2 text-sm">
							<input
								type="checkbox"
								checked={separate}
								disabled={launch.isPending || recovery.isPending}
								onChange={(event) => setStartSeparate(event.target.checked)}
							/>
							{t("liveKeys.separateRelay")}
						</label>
					)}
					{dedicated && !legacyRelay ? (
						<p className="text-zinc-400 text-xs">{t("liveKeys.fixedRoot")}</p>
					) : (
						<Field
							htmlFor="tpl-live-prefix"
							label={t("templates.outputPrefix")}
							hint={
								legacyRelay
									? t("liveKeys.legacyPrefix")
									: t("templates.outputPrefixPreview", { preview })
							}
							{...(prefixError ? { error: prefixError } : {})}
						>
							<Input
								id="tpl-live-prefix"
								value={prefixTemplate}
								onChange={(e) => setPrefixTemplate(e.target.value)}
							/>
						</Field>
					)}

					<ScheduleSection
						draft={scheduleDraft}
						onPatch={(partial) =>
							setScheduleDraft((prev) => ({ ...prev, ...partial }))
						}
					/>

					<CustomLiveNotice plan={plan} />
					{keyReview.panel}
					{mirrorReview.panel}
					{canRetryRelay && (
						<p className="text-amber-300 text-sm">
							{t("liveKeys.retryRelayHint")}
						</p>
					)}

					{launch.isError || creation.seedError ? (
						<p className="text-rose-400 text-xs">
							{localizedCustomerError(t, launchFailure, launchFailureKey)}
						</p>
					) : null}

					<div className="flex justify-end pt-2">
						{!separate &&
							(creation.hasReservationReceipt || legacyTemplate) && (
								<Button
									disabled={
										recovery.isPending ||
										launch.isPending ||
										(legacyTemplate && !creation.seed)
									}
									onClick={() => recovery.mutate()}
								>
									{t("liveKeys.checkReceipt")}
								</Button>
							)}
						{!separate && recovery.isError && (
							<p role="alert">
								{t(
									recovery.error instanceof ApiError &&
										recovery.error.status === 410
										? "liveKeys.removedReceipt"
										: legacyTemplate &&
												recovery.error instanceof ApiError &&
												recovery.error.message === t("liveKeys.matchPrevious")
											? "liveKeys.matchPrevious"
											: "liveKeys.pendingReceipt",
								)}
							</p>
						)}
						{(!legacyRelay || canRetryRelay) &&
							!creation.needsReservationLookup && (
								<Button
									disabled={
										recovery.isPending ||
										!keyReview.ready ||
										mirrorBlocked ||
										launch.isPending ||
										name.trim() === "" ||
										!creation.seed
									}
									onClick={() => launch.mutate()}
								>
									{launch.isPending
										? t("templates.creating")
										: canRetryRelay
											? t("liveKeys.retryRelay")
											: t("templates.createChannel")}
								</Button>
							)}
					</div>
				</div>
			)}
		</Dialog>
	);
}
