"use client";

import type { LiveChannelPlan, StepLogEntry } from "@bitovp/core";
import {
	liveEncoderSupports2295,
	liveManifestSegmentLists,
	liveResetTimeshiftParamsSchema,
} from "@bitovp/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { actionFailureMessage } from "@/app/live/live-shared";
import { DvrGauge } from "@/app/live/new/dvr-gauge";
import { Button } from "@/components/ui/button";
import { DetailPopover } from "@/components/ui/detail-popover";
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

/**
 * DVR panel: per-manifest timeshift with the C8 calculation on demand (same per-leg math
 * as validateLiveChannel via liveManifestSegmentLists) plus the
 * reset-timeshift action form (one cut position, HLS sequence restart and
 * manifest selection). Manifest ids come from the DONE step-log entries —
 * absent selection means "all manifests" (SDK semantics).
 */
export function DvrPanel({
	channelId,
	status,
	plan,
	stepEntries,
}: {
	channelId: string;
	status: string;
	plan: LiveChannelPlan;
	stepEntries: StepLogEntry[];
}) {
	const { t } = useT();
	const queryClient = useQueryClient();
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

	const targetsHls = selectedManifests.length
		? manifestResources.some(
				(item) =>
					item.kind === "CREATE_MANIFEST_HLS" &&
					selectedManifests.includes(item.resourceId ?? ""),
			)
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
	const reset = useMutation({
		mutationFn: () =>
			apiFetch(`/api/live-channels/${channelId}/actions`, {
				method: "POST",
				body: JSON.stringify({
					action: "reset-timeshift",
					...options,
					...(canShiftArchive && shiftArchive
						? { shiftProgressiveMuxingStartPosition: true }
						: {}),
					...(selectedManifests.length > 0
						? { manifestIds: selectedManifests }
						: {}),
				}),
			}),
		onSuccess: () => {
			setResetMediaSequence(false);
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
					<div className="space-y-3 border-zinc-800 border-t p-3">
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
												<span
													title={id}
													className="min-w-0 truncate text-zinc-600"
												>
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
									disabled={status !== "RUNNING" || reset.isPending}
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
							<p className="text-emerald-400 text-xs">
								{t("dvr.resetEnqueued")}
							</p>
						) : null}
						<Button
							variant="secondary"
							size="sm"
							disabled={status !== "RUNNING" || reset.isPending || !!invalid}
							onClick={() => reset.mutate()}
						>
							{reset.isPending ? t("dvr.resetting") : t("dvr.reset")}
						</Button>
						{status !== "RUNNING" ? (
							<p className="text-[11px] text-zinc-500">
								{t("uiX.timeshiftResetRunningOnly", { status })}
							</p>
						) : null}
					</div>
				</details>
			</RoleAccess>
		</div>
	);
}
