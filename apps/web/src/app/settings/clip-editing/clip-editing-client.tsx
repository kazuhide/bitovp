"use client";

import {
	type ClipMethodSettingsView,
	LOCAL_SEMANTIC_HEARTBEAT_TTL_MS,
	type LocalSemanticModelSelection,
	type LocalSemanticReadinessReport,
	NATIVE_EDITING_COMPONENTS,
} from "@bitovp/core";
import {
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useSession } from "@/lib/auth/use-session";
import { useT } from "@/lib/i18n/context";

import { ClipMethodSelector } from "./clip-method-selector";
import { GpuModelCatalog } from "./gpu-model-catalog";

type Diagnostics = LocalSemanticReadinessReport & {
	clipMethod?: ClipMethodSettingsView;
	modelSelection?: LocalSemanticModelSelection;
};

export function ClipEditingClient() {
	const { t, locale } = useT();
	const canDiagnose = useMutationAccess("settings.clip-editing-diagnose");
	const session = useSession();
	const queryClient = useQueryClient();
	const queryKey = [
		"clip-editing-diagnostics",
		session.data?.organizationId,
		session.data?.actorUserId,
		session.data?.effectiveUserId,
		canDiagnose,
	] as const;
	const query = useQuery({
		queryKey,
		enabled: session.status === "success" && session.data.authenticated,
		queryFn: ({ signal }) =>
			apiFetch<Diagnostics>("/api/settings/clip-editing", { signal }),
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnMount: "always",
		staleTime: LOCAL_SEMANTIC_HEARTBEAT_TTL_MS,
	});
	const refreshKey = [...queryKey, "refresh"] as const;
	const refreshing =
		useIsMutating({ mutationKey: refreshKey, exact: true }) > 0;
	const refresh = useMutation({
		mutationKey: refreshKey,
		mutationFn: () =>
			apiFetch<Diagnostics>("/api/settings/clip-editing", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
		onMutate: () =>
			queryClient.getQueryData<Diagnostics>(queryKey)?.clipMethod?.version,
		onSuccess: async (updated, _variables, startingVersion) => {
			const currentVersion =
				queryClient.getQueryData<Diagnostics>(queryKey)?.clipMethod?.version;
			queryClient.setQueryData<Diagnostics>(queryKey, (current) => ({
				...updated,
				modelSelection: current?.modelSelection,
				inventory:
					updated.inventory ??
					(updated.inventoryRefresh === "FAILED" &&
					current?.profile === updated.profile
						? current?.inventory
						: undefined),
				clipMethod:
					current?.clipMethod?.version === startingVersion
						? (updated.clipMethod ?? current?.clipMethod)
						: current?.clipMethod,
			}));
			const returnedVersion = updated.clipMethod?.version;
			if (
				currentVersion === startingVersion ||
				returnedVersion === undefined ||
				returnedVersion === startingVersion ||
				returnedVersion === currentVersion
			)
				return;
			// Versions are opaque. With two different changes in flight, only a
			// fresh settings read can order them.
			const scopedQuery = queryClient
				.getQueryCache()
				.find({ queryKey, exact: true });
			if (!scopedQuery?.isActive()) return;
			const latest = await apiFetch<Pick<Diagnostics, "clipMethod">>(
				"/api/settings/clip-editing",
			);
			if (!scopedQuery.isActive() || !latest.clipMethod) return;
			queryClient.setQueryData<Diagnostics>(queryKey, (current) =>
				current && current.clipMethod?.version === currentVersion
					? { ...current, clipMethod: latest.clipMethod }
					: current,
			);
		},
	});
	const data = query.data;
	const inventory = data?.inventory;
	const catalog = inventory && "runtimes" in inventory ? inventory : undefined;
	const legacyInventory =
		inventory && "devices" in inventory ? inventory : undefined;
	const checkedAt = data?.checkedAt;
	const [expiredAt, setExpiredAt] = useState<string>();
	useEffect(() => {
		if (!checkedAt) return;
		const remaining =
			Date.parse(checkedAt) + LOCAL_SEMANTIC_HEARTBEAT_TTL_MS - Date.now();
		if (!Number.isFinite(remaining)) return;
		const timeout = setTimeout(
			() => setExpiredAt(checkedAt),
			Math.max(0, remaining),
		);
		return () => clearTimeout(timeout);
	}, [checkedAt]);
	const expired =
		!!checkedAt &&
		(expiredAt === checkedAt ||
			!Number.isFinite(Date.parse(checkedAt)) ||
			Date.now() - Date.parse(checkedAt) >= LOCAL_SEMANTIC_HEARTBEAT_TTL_MS);
	const native = data?.gateway.native;
	const nativeComplete = NATIVE_EDITING_COMPONENTS.every((component) =>
		native?.checks.some((check) => check.component === component),
	);
	const nativeExpired =
		!!native &&
		(native.checkedAt < Date.now() - LOCAL_SEMANTIC_HEARTBEAT_TTL_MS ||
			native.checkedAt > Date.now() + 5_000);
	const rows = data
		? [
				{
					label: "clipDiagnostics.configuration" as const,
					code: data.configuration,
				},
				{ label: "clipDiagnostics.worker" as const, code: data.worker.code },
				{ label: "clipDiagnostics.gateway" as const, code: data.gateway.code },
				{
					label: "clipDiagnostics.native" as const,
					code:
						nativeExpired || (native?.code === "READY" && !nativeComplete)
							? ("NOT_CHECKED" as const)
							: native?.code === "UNAVAILABLE"
								? ("NATIVE_UNAVAILABLE" as const)
								: (native?.code ?? ("NOT_CHECKED" as const)),
				},
			]
		: [];
	return (
		<section className="max-w-3xl">
			<div className="flex flex-wrap items-center justify-between gap-4">
				<div className="flex items-center gap-2">
					<h1 className="font-semibold text-xl text-zinc-50">
						{t("clipDiagnostics.title")}
					</h1>
					<HelpOverlay labelFor={t("clipDiagnostics.title")}>
						<p className="leading-relaxed">{t("clipDiagnostics.scope")}</p>
					</HelpOverlay>
				</div>
				{canDiagnose ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={
							query.isPending ||
							query.isFetching ||
							refreshing ||
							(!query.isError && data?.configuration !== "CONFIGURED")
						}
						onClick={() => {
							if (!data) void query.refetch({ cancelRefetch: false });
							else refresh.mutate();
						}}
					>
						{t(
							refreshing
								? "clipDiagnostics.checking"
								: "clipDiagnostics.diagnose",
						)}
					</Button>
				) : null}
			</div>
			{data?.clipMethod && (
				<ClipMethodSelector
					key={data.clipMethod.version ?? "initial"}
					settings={data.clipMethod}
					onSaved={(clipMethod) => {
						queryClient.setQueryData<Diagnostics>(queryKey, (current) =>
							current?.clipMethod?.version === data.clipMethod?.version &&
							current
								? { ...current, clipMethod }
								: current,
						);
					}}
				/>
			)}
			{catalog || data?.modelSelection?.target ? (
				<GpuModelCatalog
					key={data?.modelSelection?.version ?? "initial"}
					inventory={catalog}
					selection={data?.modelSelection}
					onReadLatest={() => {
						void queryClient.invalidateQueries({ queryKey, exact: true });
					}}
					onSaved={async (selection, expectedVersion) => {
						await queryClient.cancelQueries({ queryKey, exact: true });
						queryClient.setQueryData<Diagnostics>(queryKey, (current) =>
							current?.modelSelection?.version === expectedVersion
								? { ...current, modelSelection: selection }
								: current,
						);
					}}
				/>
			) : null}
			{legacyInventory ? (
				<>
					<dl
						aria-label={t("clipDiagnostics.inventory")}
						className="mt-6 divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4"
					>
						<div className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-4 py-4 text-sm leading-relaxed">
							<dt className="text-zinc-400">GPU</dt>
							<dd className="min-w-0 text-zinc-100">
								<ul className="space-y-1">
									{legacyInventory.devices.map(({ id, name }) => (
										<li key={id} className="break-words">
											<span>{name ?? id}</span>
											{name ? (
												<span className="ml-2 text-zinc-400">
													{legacyInventory.backend}
												</span>
											) : null}
										</li>
									))}
								</ul>
							</dd>
						</div>
						{legacyInventory.models.length ? (
							<div className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-4 py-4 text-sm leading-relaxed">
								<dt className="text-zinc-400">{t("clipDiagnostics.models")}</dt>
								<dd className="min-w-0 text-zinc-100">
									<ul className="space-y-1">
										{legacyInventory.models.map((model) => (
											<li key={model} className="break-words">
												{model}
											</li>
										))}
									</ul>
								</dd>
							</div>
						) : null}
					</dl>
					<p className="mt-3 text-xs text-zinc-500">
						{t("clipDiagnostics.inventoryObservedAt", {
							time: new Date(legacyInventory.observedAt).toLocaleString(locale),
						})}
					</p>
				</>
			) : null}
			{query.isPending ? (
				<p className="mt-6 text-sm text-zinc-500">{t("common.loading")}</p>
			) : null}
			{query.isError ||
			refresh.isError ||
			(!refreshing && data?.inventoryRefresh === "FAILED") ? (
				<p role="alert" className="mt-4 text-sm text-amber-300">
					{t("clipDiagnostics.failed")}
				</p>
			) : null}
			{data ? (
				<>
					<dl
						aria-live="polite"
						className="mt-6 divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4"
					>
						{rows.map((row) => (
							<div
								key={row.label}
								className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-4 py-4 text-sm leading-relaxed"
							>
								<dt className="text-zinc-400">{t(row.label)}</dt>
								<dd className="min-w-0 text-zinc-100">
									{expired &&
									row.label !== "clipDiagnostics.configuration" &&
									row.code !== "NOT_CHECKED"
										? t("clipDiagnostics.stale")
										: t(`clipDiagnostics.states.${row.code}`)}
									{row.label === "clipDiagnostics.worker" &&
									!expired &&
									data.worker.readyCount + data.worker.failedCount > 0 ? (
										<p className="mt-1 text-xs text-zinc-500">
											{t("clipDiagnostics.counts", {
												ready: data.worker.readyCount,
												failed: data.worker.failedCount,
											})}
										</p>
									) : null}
								</dd>
							</div>
						))}
					</dl>
					{data.gateway.code !== "NOT_CHECKED" ? (
						<p className="mt-3 text-xs text-zinc-500">
							{t("clipDiagnostics.checkedAt", {
								time: new Date(data.checkedAt).toLocaleString(locale),
							})}
						</p>
					) : null}
					<details className="mt-5 text-sm text-zinc-400">
						<summary className="cursor-pointer text-zinc-300">
							{t("clipDiagnostics.details")}
						</summary>
						<div className="mt-3 space-y-3 leading-relaxed">
							<p>{t("clipDiagnostics.scope")}</p>
							{native && !expired && !nativeExpired ? (
								<dl className="space-y-2">
									{native.checks.map((check) => (
										<div
											key={check.component}
											className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"
										>
											<dt>
												{t(
													`clipDiagnostics.nativeComponents.${check.component}`,
												)}
											</dt>
											<dd>{t(`clipDiagnostics.nativeStates.${check.code}`)}</dd>
										</div>
									))}
								</dl>
							) : null}
							{native?.code === "UNAVAILABLE" && !expired && !nativeExpired ? (
								<p>{t("clipDiagnostics.nativeRecovery")}</p>
							) : null}
							{data.configuration !== "CONFIGURED" ? (
								<p>{t("clipDiagnostics.configurationRecovery")}</p>
							) : null}
							{data.worker.code !== "READY" &&
							data.worker.code !== "NOT_CHECKED" ? (
								<p>{t("clipDiagnostics.workerRecovery")}</p>
							) : null}
							{data.gateway.code === "READY" ? (
								<p>{t("clipDiagnostics.metadataOnly")}</p>
							) : data.gateway.code !== "NOT_CHECKED" ? (
								<p>{t("clipDiagnostics.gatewayRecovery")}</p>
							) : null}
						</div>
					</details>
				</>
			) : null}
		</section>
	);
}
