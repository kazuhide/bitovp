"use client";

import type { FeatureFlags } from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { InfoHint } from "@/components/ui/info-hint";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";

const featureRows = [
	{
		flag: "qcVmaf",
		id: "feat-qc-vmaf",
		label: "settingsX.featureQcVmaf",
		hint: "settingsX.featureQcVmafHint",
	},
	{
		flag: "operationAnalytics",
		id: "feat-operation-analytics",
		label: "settingsX.featureOperationAnalytics",
		hint: "settingsX.featureOperationAnalyticsHint",
	},
] as const;

export function FeaturesClient({ qcProfiles }: { qcProfiles?: ReactNode }) {
	const { t } = useT();
	const canAdmin = useMutationAccess("settings.features");
	const queryClient = useQueryClient();
	const flags = useQuery({
		queryKey: ["feature-flags"],
		queryFn: () => apiFetch<FeatureFlags>("/api/settings/features"),
	});
	const save = useMutation({
		mutationFn: (patch: Partial<FeatureFlags>) =>
			apiFetch<FeatureFlags>("/api/settings/features", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(patch),
			}),
		onSuccess: (next, patch) => {
			queryClient.setQueryData(["feature-flags"], next);
			if (patch.operationAnalytics !== undefined) {
				void queryClient.invalidateQueries({
					queryKey: ["operation-analytics"],
				});
			}
		},
	});

	function featureControl({
		flag,
		id,
		label,
		hint,
	}: (typeof featureRows)[number]) {
		if (!flags.data || flags.error) return null;
		const enabled = flags.data[flag] ?? false;
		return (
			<div className="flex items-start justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4">
				<div className="flex min-w-0 items-start gap-3">
					{canAdmin && (
						<input
							id={id}
							type="checkbox"
							className="mt-1"
							checked={enabled}
							disabled={save.isPending}
							onChange={(event) =>
								save.mutate({ [flag]: event.currentTarget.checked })
							}
						/>
					)}
					<div className="flex items-center gap-1">
						{canAdmin ? (
							<label htmlFor={id} className="font-medium text-sm text-zinc-100">
								{t(label)}
							</label>
						) : (
							<span id={id} className="font-medium text-sm text-zinc-100">
								{t(label)}
							</span>
						)}
						<HelpOverlay labelFor={t(label)}>{t(hint)}</HelpOverlay>
					</div>
				</div>
				{!canAdmin && (
					<span className="text-xs text-zinc-400">
						{t(enabled ? "notif.enabled" : "notif.disabled")}
					</span>
				)}
			</div>
		);
	}

	const [qc, analytics] = featureRows;
	return (
		<div className="space-y-8">
			<div className="flex items-center gap-2">
				<h1 className="font-semibold text-xl text-zinc-50">
					{t("settingsCatalog.quality")}
				</h1>
				<InfoHint
					labelFor={t("settingsCatalog.quality")}
					text={t("settingsCatalog.qualityCaption")}
				/>
			</div>
			<section aria-labelledby="qc-enablement-heading" className="space-y-3">
				<h2
					id="qc-enablement-heading"
					className="font-medium text-base text-zinc-100"
				>
					{t("settingsCatalog.enablement")}
				</h2>
				{flags.isPending ? (
					<p role="status" className="text-sm text-zinc-400">
						{t("common.loading")}
					</p>
				) : flags.error || !flags.data ? (
					<div className="flex flex-wrap items-center gap-2">
						<p role="alert" className="text-red-300 text-sm">
							{t("settingsX.featuresLoadFailed")}
						</p>
						<Button
							variant="secondary"
							size="sm"
							disabled={flags.isFetching}
							onClick={() => void flags.refetch()}
						>
							{t("settingsForms.retry")}
						</Button>
					</div>
				) : (
					featureControl(qc)
				)}
			</section>
			{qcProfiles}
			{flags.data && !flags.error && (
				<section
					aria-labelledby="analytics-enablement-heading"
					className="space-y-3"
				>
					<h2
						id="analytics-enablement-heading"
						className="font-medium text-base text-zinc-100"
					>
						{t("operationAnalytics.title")}
					</h2>
					{featureControl(analytics)}
				</section>
			)}
			{save.isSuccess && (
				<p className="text-emerald-400 text-xs">
					{t("settingsX.featuresSavedReloadHint")}
				</p>
			)}
			{save.isError && (
				<p role="alert" className="text-red-400 text-xs">
					{save.error instanceof Error
						? save.error.message
						: t("common.unknownError")}
				</p>
			)}
			{flags.data && !flags.error && (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => window.location.reload()}
				>
					{t("settingsX.featuresReload")}
				</Button>
			)}
		</div>
	);
}
