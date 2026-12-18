"use client";

import type { VmafExecution } from "@bitovp/core";
import {
	localGpuAllows,
	localGpuAllowsMeasurement,
} from "@bitovp/core/local-gpu";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { VmafComputeProfileSummary } from "@/app/qc/vmaf-shared";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";

export function useVmafExecutionValidation(
	execution: VmafExecution | undefined,
	enabled: boolean,
) {
	const localGpuEnabled = useLocalGpuEnabled();
	const unavailableAuto = !localGpuAllowsMeasurement(
		execution,
		localGpuEnabled,
	);
	const profiles = useQuery({
		queryKey: ["vmaf-compute-profiles"],
		queryFn: () =>
			apiFetch<{ items: VmafComputeProfileSummary[] }>(
				"/api/vmaf-compute-profiles",
			),
		enabled,
	});
	const cloud = execution?.backend === "CLOUD" ? execution : undefined;
	const missingProfile = Boolean(
		cloud &&
			!profiles.data?.items.some((profile) => profile.id === cloud.profileId),
	);
	const invalidBudget = Boolean(
		cloud &&
			(!Number.isFinite(cloud.budgetUsd) ||
				cloud.budgetUsd <= 0 ||
				cloud.budgetUsd > 100000),
	);
	return {
		autoAllowed: localGpuAllows("VMAF_LOCAL_AUTO", localGpuEnabled),
		unavailableAuto,
		profiles,
		missingProfile,
		invalidBudget,
		invalid:
			unavailableAuto ||
			Boolean(
				enabled &&
					cloud &&
					(profiles.isFetching ||
						profiles.isError ||
						missingProfile ||
						invalidBudget),
			),
	};
}

export function VmafExecutionSettings({
	execution,
	onChange,
	gateActive = false,
	banding = false,
}: {
	execution?: VmafExecution;
	onChange: (execution: VmafExecution) => void;
	gateActive?: boolean;
	banding?: boolean;
}) {
	const { t } = useT();
	const {
		autoAllowed,
		unavailableAuto,
		profiles,
		missingProfile,
		invalidBudget,
	} = useVmafExecutionValidation(execution, true);
	const cloud = execution?.backend === "CLOUD" ? execution : undefined;
	const profileId = cloud?.profileId ?? "";
	const local = execution?.backend === "LOCAL" ? execution : undefined;
	const legacyLocal = !cloud && local?.localMode === undefined;
	// Colons cannot occur in cloud profile IDs.
	const target = cloud
		? profileId
		: legacyLocal
			? ":legacy"
			: local?.localMode === "AUTO"
				? ":auto"
				: "";
	const [budgetInput, setBudgetInput] = useState<{
		profileId: string;
		budget: number;
		text: string;
	} | null>(null);
	// Preserve decimal input while typing, but external draft/preset changes win.
	const budgetText = cloud
		? budgetInput?.profileId === profileId &&
			budgetInput.budget === cloud.budgetUsd
			? budgetInput.text
			: Number.isFinite(cloud.budgetUsd) && cloud.budgetUsd !== 0
				? String(cloud.budgetUsd)
				: ""
		: "";
	return (
		<div className="space-y-2">
			{banding && cloud ? (
				<p role="alert" className="text-sm text-red-400">
					{t("banding.cloudUnsupported")}
				</p>
			) : null}
			{autoAllowed && banding && target === ":auto" ? (
				<p className="text-xs text-zinc-500">{t("banding.autoHint")}</p>
			) : null}
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={t("qc.executionTarget")} htmlFor="wz-qc-execution">
					<SelectNative
						id="wz-qc-execution"
						value={target}
						aria-invalid={unavailableAuto || undefined}
						aria-describedby={
							target === ":auto" ? "wz-qc-execution-hint" : undefined
						}
						onChange={(event) => {
							setBudgetInput(null);
							onChange(
								event.target.value === "" || event.target.value === ":auto"
									? {
											backend: "LOCAL",
											localMode:
												event.target.value === ":auto" ? "AUTO" : "CPU",
										}
									: event.target.value === ":legacy"
										? { backend: "LOCAL" }
										: {
												backend: "CLOUD",
												profileId: event.target.value,
												budgetUsd: 0,
											},
							);
						}}
					>
						<option value="">{t("qc.executionLocalCpu")}</option>
						{autoAllowed || unavailableAuto ? (
							<option disabled={unavailableAuto} value=":auto">
								{t("qc.executionLocalAuto")}
							</option>
						) : null}
						{legacyLocal ? (
							<option value=":legacy">{t("qc.executionLocalLegacy")}</option>
						) : null}
						{missingProfile ? (
							<option value={profileId} disabled>
								{profiles.isPending ? profileId : t("qc.measureProfileMissing")}
							</option>
						) : null}
						{(profiles.data?.items ?? []).map((profile) => (
							<option key={profile.id} value={profile.id} disabled={banding}>
								{profile.label} · {profile.region}
							</option>
						))}
					</SelectNative>
				</Field>
				{cloud ? (
					<Field label={t("qc.executionBudget")} htmlFor="wz-qc-budget">
						<Input
							id="wz-qc-budget"
							type="number"
							min="0.01"
							max="100000"
							step="0.01"
							required
							value={budgetText}
							aria-invalid={invalidBudget}
							aria-describedby="wz-qc-budget-hint"
							onChange={(event) => {
								const text = event.target.value;
								const parsed = Number(text);
								// 0 is explicit, schema-invalid and safe in JSON drafts.
								const budget = Number.isFinite(parsed) ? parsed : 0;
								setBudgetInput({ profileId, budget, text });
								onChange({ ...cloud, budgetUsd: budget });
							}}
						/>
					</Field>
				) : null}
			</div>
			{unavailableAuto ? (
				<p
					role="alert"
					id="wz-qc-execution-hint"
					className="text-amber-400 text-sm"
				>
					{t("localGpu.auto")}
				</p>
			) : target === ":auto" ? (
				<p id="wz-qc-execution-hint" className="text-xs text-zinc-500">
					{t(
						gateActive
							? "qc.executionLocalGateCpuHint"
							: "qc.executionLocalAutoHint",
					)}
				</p>
			) : null}
			{profiles.isPending ? (
				<p className="text-xs text-zinc-500">{t("common.loading")}</p>
			) : profiles.isError ? (
				<div
					role="status"
					className="flex flex-wrap items-center gap-2 text-xs text-zinc-500"
				>
					{t("qc.executionProfilesUnavailable")}
					<Button
						size="sm"
						variant="secondary"
						disabled={profiles.isFetching}
						onClick={() => profiles.refetch()}
					>
						{t("common.retry")}
					</Button>
				</div>
			) : missingProfile ? (
				<p role="alert" className="text-xs text-amber-400">
					{t("qc.measureProfileMissing")}
				</p>
			) : !profiles.data?.items.length ? (
				<p className="text-xs text-zinc-500">{t("qc.executionLocalOnly")}</p>
			) : null}
			{cloud ? (
				<>
					{invalidBudget ? (
						<p role="alert" className="text-xs text-amber-400">
							{t("qc.executionBudgetInvalid")}
						</p>
					) : null}
					<p id="wz-qc-budget-hint" className="text-xs text-zinc-500">
						{t("qc.executionBudgetHint")}
					</p>
				</>
			) : null}
		</div>
	);
}
