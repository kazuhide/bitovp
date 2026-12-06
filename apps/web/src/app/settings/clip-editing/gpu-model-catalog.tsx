"use client";

import {
	LOCAL_SEMANTIC_MODEL_SELECTION_TTL_MS,
	type LocalSemanticInventoryView,
	type LocalSemanticModelSelection,
	type LocalSemanticTarget,
	localSemanticAvailableTargets,
} from "@bitovp/core";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useSession } from "@/lib/auth/use-session";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { useT } from "@/lib/i18n/context";
import { draftIdentity } from "@/lib/wizard-draft";

type Catalog = Extract<LocalSemanticInventoryView, { runtimes: unknown }>;

function optionKey(target: LocalSemanticTarget) {
	return JSON.stringify([
		target.runtimeId,
		target.model,
		target.modelDigest,
		target.runtimeVersion,
		target.profile,
		target.backend,
		target.bindingDigest,
	]);
}

export function GpuModelCatalog({
	inventory,
	selection,
	onSaved,
	onReadLatest,
}: {
	inventory?: Catalog;
	selection?: LocalSemanticModelSelection;
	onSaved: (
		selection: LocalSemanticModelSelection,
		expectedVersion: string | null,
	) => Promise<void>;
	onReadLatest: () => void;
}) {
	const { t, locale } = useT();
	const canSave = useMutationAccess("settings.clip-editing-model");
	const session = useSession();
	const identity = !session.isFetching ? draftIdentity(session.data) : null;
	const id = useId();
	const saved = selection?.target ? optionKey(selection.target) : "";
	const [value, setValue] = useState(saved);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const targets = inventory ? localSemanticAvailableTargets(inventory) : [];
	const runtimeNames = (inventory?.runtimes ?? []).map((runtime) => ({
		runtime,
		devices: runtime.devices.map(({ id, name }) => name ?? id).join(" / "),
	}));
	const runtimeRows = runtimeNames.map(({ runtime, devices }) => {
		const duplicates = runtimeNames.some(
			(entry) =>
				entry.runtime.runtimeId !== runtime.runtimeId &&
				entry.runtime.backend === runtime.backend &&
				entry.devices === devices,
		);
		return {
			runtime,
			devices,
			backend: duplicates
				? `${runtime.backend} · ${runtime.runtimeId}`
				: runtime.backend,
		};
	});
	const picked = targets.find((target) => optionKey(target) === value);
	const savedAvailable = targets.some((target) => optionKey(target) === saved);
	const fresh =
		!!inventory &&
		inventory.observedAt >= Date.now() - LOCAL_SEMANTIC_MODEL_SELECTION_TTL_MS;
	const canChoose = canSave && !!identity && !busy;
	const canSubmit =
		canChoose && value !== saved && (value === "" || (fresh && !!picked));

	async function save() {
		if (!canSubmit || !selection || !identity) return;
		setBusy(true);
		setMessage("");
		try {
			const updated = await apiFetch<LocalSemanticModelSelection>(
				"/api/settings/clip-editing/model",
				{
					method: "PATCH",
					headers: { [CREATE_SESSION_HEADER]: JSON.stringify(identity) },
					body: JSON.stringify({
						target: picked ?? null,
						expectedVersion: selection.version,
					}),
				},
			);
			await onSaved(updated, selection.version);
		} catch {
			setMessage(t("clipDiagnostics.modelSaveFailed"));
			onReadLatest();
		} finally {
			setBusy(false);
		}
	}

	return (
		<section
			className="mt-6 rounded-lg border border-zinc-800 bg-zinc-900/40"
			aria-label={t("clipDiagnostics.inventory")}
		>
			{runtimeRows.length ? (
				<ul className="divide-y divide-zinc-800">
					{runtimeRows.map(({ runtime, devices, backend }) => (
						<li
							key={runtime.runtimeId}
							className="grid min-w-0 gap-2 px-4 py-3 text-sm sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-4"
						>
							<div className="min-w-0">
								<p className="break-words text-zinc-100">
									{devices || t("clipDiagnostics.gpuUnavailable")}
								</p>
								<p className="mt-1 text-xs text-zinc-400">{backend}</p>
							</div>
							{runtime.models.length ? (
								<ul className="min-w-0 space-y-1">
									{runtime.models.map((model) => (
										<li
											key={model.name}
											className="flex flex-wrap items-baseline justify-between gap-x-2"
										>
											<span className="min-w-0 break-all text-zinc-100">
												{model.name}
											</span>
											<span className="shrink-0 text-xs text-zinc-400">
												{t(
													model.available
														? "clipDiagnostics.modelUsable"
														: "clipDiagnostics.modelRegistered",
												)}
											</span>
										</li>
									))}
								</ul>
							) : (
								<p className="text-zinc-400">{t("clipDiagnostics.noModels")}</p>
							)}
						</li>
					))}
				</ul>
			) : inventory ? (
				<p className="px-4 py-3 text-sm text-zinc-400">
					{t("clipDiagnostics.gpuUnavailable")}
				</p>
			) : null}
			{inventory?.captionModel ? (
				<p className="border-zinc-800 border-t px-4 py-3 text-sm text-zinc-400">
					{inventory.captionModel}
				</p>
			) : null}
			{canSave ? (
				selection && (targets.length > 0 || selection.target) ? (
					<form
						className="border-zinc-800 border-t px-4 py-3"
						onSubmit={(event) => {
							event.preventDefault();
							void save();
						}}
					>
						<label htmlFor={id} className="block text-sm text-zinc-100">
							{t("clipDiagnostics.modelForNewJobs")}
						</label>
						<div className="mt-2 flex flex-wrap items-center gap-2">
							<select
								id={id}
								value={value}
								onChange={(event) => {
									setValue(event.target.value);
									setMessage("");
								}}
								disabled={!canChoose}
								className="min-w-0 flex-1 basis-48 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-2 text-sm text-zinc-100"
							>
								<option value="">{t("clipDiagnostics.modelDefault")}</option>
								{selection.target && !savedAvailable ? (
									<option value={saved} disabled>
										{selection.target.model} · {selection.target.backend}
									</option>
								) : null}
								{runtimeRows.map(({ runtime, devices, backend }) => {
									const options = targets.filter(
										(target) => target.runtimeId === runtime.runtimeId,
									);
									return options.length ? (
										<optgroup
											key={runtime.runtimeId}
											label={`${devices} · ${backend}`}
										>
											{options.map((target) => (
												<option
													key={optionKey(target)}
													value={optionKey(target)}
													disabled={!fresh}
												>
													{target.model}
												</option>
											))}
										</optgroup>
									) : null;
								})}
							</select>
							<Button
								type="submit"
								size="sm"
								variant="secondary"
								disabled={!canSubmit}
							>
								{t("clipDiagnostics.modelSave")}
							</Button>
						</div>
						{message || !fresh || (saved && !savedAvailable) ? (
							<p
								role={message ? "alert" : undefined}
								className="mt-2 text-xs text-zinc-400"
							>
								{message || t("clipDiagnostics.modelRefreshToSelect")}
							</p>
						) : null}
					</form>
				) : null
			) : null}
			{inventory ? (
				<p className="border-zinc-800 border-t px-4 py-2 text-xs text-zinc-500">
					{t("clipDiagnostics.inventoryObservedAt", {
						time: new Date(inventory.observedAt).toLocaleString(locale),
					})}
				</p>
			) : null}
		</section>
	);
}
