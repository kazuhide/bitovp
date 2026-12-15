"use client";

import type {
	LiveChannelPlan,
	LiveResetTimeshiftParams,
	StepLogEntry,
} from "@bitovp/core";
import {
	liveEncoderSupports2295,
	liveManifestSegmentLists,
	liveResetTimeshiftParamsSchema,
} from "@bitovp/core";
import {
	type UseMutationResult,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { actionFailureMessage } from "@/app/live/live-shared";
import { DvrGauge } from "@/app/live/new/dvr-gauge";
import { Button } from "@/components/ui/button";
import { DetailPopover } from "@/components/ui/detail-popover";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import { DetailSummary } from "./detail-typography";

// A number input can turn an incomplete value ("-" or "1e") into "".
// Omitting all three cut fields requests a full reset.
function seconds(value: string) {
	return /^(?:\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : Number.NaN;
}

// Evaluate at submission. The API cuts through the specified UTC second,
// so the current second can reach the live edge just like a future time.
function needsResetConfirmation({
	cutoffDateTime,
	offsetInSeconds,
	residualPeriodInSeconds,
}: LiveResetTimeshiftParams) {
	if (cutoffDateTime !== undefined)
		return Date.parse(cutoffDateTime) / 1000 >= Math.floor(Date.now() / 1000);
	return offsetInSeconds === undefined && (residualPeriodInSeconds ?? 0) === 0;
}

type DvrPanelProps = {
	channelId: string;
	status: string;
	plan: LiveChannelPlan;
	stepEntries: StepLogEntry[];
	target: { runId: string; encodingId: string; generation: number } | null;
};

/** Never transfer consent, a manifest selection or a draft cut to another airing. */
export function DvrPanel(props: DvrPanelProps) {
	const { channelId, status, target } = props;
	return (
		<DvrControls
			key={JSON.stringify([
				channelId,
				status,
				target?.runId,
				target?.encodingId,
			])}
			{...props}
		/>
	);
}

function DvrControls(props: DvrPanelProps) {
	const { channelId, plan, target } = props;
	const { t } = useT();
	const queryClient = useQueryClient();
	const reset = useMutation({
		mutationFn: (request: string) =>
			apiFetch(`/api/live-channels/${channelId}/actions`, {
				method: "POST",
				body: request,
			}),
		onSuccess: () => {
			return queryClient.invalidateQueries({
				queryKey: ["live-channel", channelId],
			});
		},
	});

	return (
		<div className="mt-2 space-y-3">
			<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
				{plan.liveManifests.map((manifest) => {
					const label = `${manifest.kind} “${manifest.key}” — timeshift ${
						manifest.timeshift !== undefined
							? `${manifest.timeshift}s`
							: t("ui.default")
					}`;
					return (
						<DetailPopover
							key={manifest.key}
							summary={label}
							label={t("uiX.dvrPerLegLabel")}
						>
							<DvrGauge
								label={label}
								timeshiftSec={manifest.timeshift}
								legs={liveManifestSegmentLists(plan, manifest)}
							/>
						</DetailPopover>
					);
				})}
			</div>

			<RoleAccess control="live.channel.dvr-reset">
				<details className="rounded-md border border-zinc-800 bg-zinc-900/40">
					<DetailSummary className="select-none px-3 py-2">
						{t("dvr.resetTitle")}
					</DetailSummary>
					<DvrResetForm key={target?.generation} {...props} reset={reset} />
				</details>
			</RoleAccess>
		</div>
	);
}

// The worker can advance the fence while a reset is pending. Only the draft
// and confirmation belong to that generation. Keep the disclosure and the
// mutation observer mounted for the lifetime of this broadcast.
function DvrResetForm({
	status,
	plan,
	stepEntries,
	target,
	reset,
}: DvrPanelProps & { reset: UseMutationResult<unknown, Error, string> }) {
	const { t } = useT();
	const [confirmation, setConfirmation] = useState<string | null>(null);
	const [residual, setResidual] = useState("");
	const [offset, setOffset] = useState("");
	const [cutoffDateTime, setCutoffDateTime] = useState("");
	const [resetMediaSequence, setResetMediaSequence] = useState(false);
	const advanced = liveEncoderSupports2295(plan.bitmovin.encoderVersion);
	const [selectedManifests, setSelectedManifests] = useState<string[]>([]);
	const [shiftArchive, setShiftArchive] = useState(false);
	const canShiftArchive = stepEntries.some(
		(entry) =>
			entry.kind === "CREATE_MUXING_MP4" &&
			entry.status === "DONE" &&
			entry.resourceId,
	);

	const manifestResources = stepEntries.filter(
		(entry) =>
			(entry.kind === "CREATE_MANIFEST_HLS" ||
				entry.kind === "CREATE_MANIFEST_DASH") &&
			entry.status === "DONE" &&
			entry.resourceId,
	);

	const selectedResources = manifestResources.filter((entry) =>
		selectedManifests.includes(entry.resourceId ?? ""),
	);
	const targetsHls = selectedManifests.length
		? selectedResources.some((item) => item.kind === "CREATE_MANIFEST_HLS")
		: plan.liveManifests.some((manifest) => manifest.kind === "HLS");
	const options = {
		...(residual !== "" ? { residualPeriodInSeconds: seconds(residual) } : {}),
		...(offset !== "" ? { offsetInSeconds: seconds(offset) } : {}),
		...(cutoffDateTime !== "" ? { cutoffDateTime } : {}),
		...(targetsHls && resetMediaSequence ? { resetMediaSequence: true } : {}),
	};
	const invalid =
		!liveResetTimeshiftParamsSchema.safeParse(options).success ||
		(advanced === false &&
			(cutoffDateTime !== "" || options.resetMediaSequence));
	const missingManifest = selectedManifests.some(
		(id) => !selectedResources.some((entry) => entry.resourceId === id),
	);
	const body = JSON.stringify({
		action: "reset-timeshift",
		target,
		...options,
		...(canShiftArchive && shiftArchive
			? { shiftProgressiveMuxingStartPosition: true }
			: {}),
		...(selectedManifests.length > 0 ? { manifestIds: selectedManifests } : {}),
	});
	const submit = (request: string) =>
		reset.mutate(request, { onSuccess: () => setResetMediaSequence(false) });
	const unavailable = status !== "RUNNING" || !target || reset.isPending;
	const blocked = unavailable || invalid || missingManifest;
	return (
		<>
			<fieldset
				disabled={unavailable}
				className="min-w-0 space-y-3 border-zinc-800 border-t p-3"
			>
				<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
					<Field
						label={t("dvr.residualPeriod")}
						htmlFor="dvr-residual"
						help={t("ui.howMuchOfTheExistingDvrWindow")}
					>
						<Input
							id="dvr-residual"
							inputMode="decimal"
							disabled={offset !== "" || cutoffDateTime !== ""}
							value={residual}
							onChange={(e) => setResidual(e.target.value)}
						/>
					</Field>
					<Field
						label={t("dvr.offsetSeconds")}
						htmlFor="dvr-offset"
						help={t("ui.shiftAppliedToTheWindowStart")}
					>
						<Input
							id="dvr-offset"
							inputMode="decimal"
							disabled={residual !== "" || cutoffDateTime !== ""}
							value={offset}
							onChange={(e) => setOffset(e.target.value)}
						/>
					</Field>
				</div>
				{advanced !== false ? (
					<div className="space-y-2">
						<Field
							label={t("dvr.cutoff")}
							htmlFor="dvr-cutoff"
							help={t("dvr.cutoffHelp")}
						>
							<Input
								id="dvr-cutoff"
								value={cutoffDateTime}
								placeholder="YYYY-MM-DDThh:mm:ssZ"
								disabled={residual !== "" || offset !== ""}
								onChange={(e) => setCutoffDateTime(e.target.value)}
								aria-invalid={!!cutoffDateTime && !!invalid}
							/>
						</Field>
						{targetsHls ? (
							<label className="flex items-start gap-2 text-xs text-zinc-300">
								<input
									type="checkbox"
									className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-emerald-600"
									checked={resetMediaSequence}
									onChange={(e) => setResetMediaSequence(e.target.checked)}
								/>
								{t("dvr.resetSequence")}
							</label>
						) : null}
					</div>
				) : null}
				{advanced !== true ? (
					<p className="text-xs text-zinc-400">{t("dvr.version")}</p>
				) : null}
				{invalid ? (
					<p role="alert" className="text-xs text-red-400">
						{t("dvr.invalid")}
					</p>
				) : null}
				<fieldset>
					<legend className="font-medium text-xs text-zinc-300">
						{t("live.manifestsAllHint")}
					</legend>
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
											checked={selectedManifests.includes(id)}
											onChange={(e) => {
												const selected = e.target.checked;
												setResetMediaSequence(false);
												setSelectedManifests((prev) =>
													selected
														? [...prev, id]
														: prev.filter((m) => m !== id),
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
					) : (
						<p className="mt-1 text-xs text-zinc-500">
							{t("prose.dvrNoManifestIds")}
						</p>
					)}
				</fieldset>
				{canShiftArchive ? (
					<label className="flex items-center gap-2 text-xs text-zinc-300">
						<input
							type="checkbox"
							className="h-3.5 w-3.5 accent-emerald-600"
							checked={shiftArchive}
							onChange={(event) => setShiftArchive(event.target.checked)}
						/>
						{t("dvr.shiftArchiveStart")}
					</label>
				) : null}
				{reset.isError ? (
					<p role="alert" className="text-red-400 text-xs">
						{actionFailureMessage(t, "reset-timeshift", reset.error)}
					</p>
				) : null}
				{reset.isSuccess ? (
					<p className="text-emerald-400 text-xs">{t("dvr.resetEnqueued")}</p>
				) : null}
				<Button
					variant="secondary"
					size="sm"
					disabled={blocked}
					onClick={() =>
						needsResetConfirmation(options)
							? setConfirmation(body)
							: submit(body)
					}
				>
					{reset.isPending ? t("dvr.resetting") : t("dvr.reset")}
				</Button>
				{status !== "RUNNING" ? (
					<p className="text-[11px] text-zinc-500">
						{t("uiX.timeshiftResetRunningOnly", { status })}
					</p>
				) : !target || missingManifest ? (
					<p role="alert" className="text-xs text-amber-400">
						{t("dvr.runUnavailable")}
					</p>
				) : null}
			</fieldset>
			<Dialog
				open={confirmation === body && !blocked}
				onOpenChange={(open) => {
					if (!open) setConfirmation(null);
				}}
				title={t("dvr.fullResetTitle")}
				description={t("dvr.fullResetEffect")}
			>
				<div className="space-y-2 text-sm">
					<p>
						{selectedManifests.length
							? t("dvr.fullResetSelection", {
									count: selectedManifests.length,
								})
							: t("dvr.fullResetAll")}
					</p>
					{selectedManifests.length > 0 ? (
						<ul className="max-h-32 space-y-1 overflow-y-auto wrap-anywhere font-mono text-xs text-zinc-300">
							{selectedResources.map((entry) => (
								<li key={entry.step}>
									{entry.step} · {entry.resourceId}
								</li>
							))}
						</ul>
					) : null}
					{cutoffDateTime && (
						<p>
							{t("dvr.cutoff")}{" "}
							<time dateTime={cutoffDateTime}>{cutoffDateTime}</time>
						</p>
					)}
					{options.resetMediaSequence && (
						<p className="text-amber-400">{t("dvr.resetSequence")}</p>
					)}
					{canShiftArchive && shiftArchive && (
						<p>{t("dvr.shiftArchiveStart")}</p>
					)}
				</div>
				<div className="mt-4 flex flex-wrap justify-end gap-2">
					<Button
						variant="secondary"
						size="sm"
						onClick={() => setConfirmation(null)}
					>
						{t("common.cancel")}
					</Button>
					<Button
						variant="destructive"
						size="sm"
						disabled={blocked}
						onClick={() => {
							if (confirmation !== body || blocked) return;
							setConfirmation(null);
							submit(confirmation);
						}}
					>
						{t("dvr.fullResetAction")}
					</Button>
				</div>
			</Dialog>
		</>
	);
}
