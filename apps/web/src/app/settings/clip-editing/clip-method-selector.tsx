"use client";

import type { ClipMethodSettingsView } from "@bitovp/core";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useSession } from "@/lib/auth/use-session";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { useT } from "@/lib/i18n/context";
import { draftIdentity } from "@/lib/wizard-draft";
import { vodClipCopy } from "../../library/vod-clip-copy";

export function ClipMethodSelector({
	settings,
	onSaved,
}: {
	settings: ClipMethodSettingsView;
	onSaved(settings: ClipMethodSettingsView): void;
}) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	const canSave = useMutationAccess("settings.clip-editing-method");
	const session = useSession();
	const [method, setMethod] = useState(settings.method);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const identity = !session.isFetching ? draftIdentity(session.data) : null;
	async function save() {
		if (!canSave || !identity || busy) return;
		setBusy(true);
		setMessage("");
		try {
			const updated = await apiFetch<ClipMethodSettingsView>(
				"/api/settings/clip-editing",
				{
					method: "PATCH",
					headers: { [CREATE_SESSION_HEADER]: JSON.stringify(identity) },
					body: JSON.stringify({
						method,
						expectedVersion: settings.version,
					}),
				},
			);
			onSaved(updated);
		} catch (error) {
			setMessage(
				error instanceof ApiError &&
					(error.details as { code?: unknown })?.code === "CLIP_METHOD_CHANGED"
					? copy.changed
					: copy.saveFailed,
			);
		} finally {
			setBusy(false);
		}
	}
	return canSave ? (
		<form
			className="mt-5 space-y-3 rounded-lg border border-zinc-800 p-4 text-sm"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<fieldset className="space-y-2" disabled={busy}>
				<legend className="font-medium">{copy.method}</legend>
				<label className="flex items-center gap-2">
					<input
						name="clip-method"
						type="radio"
						checked={method === "LOCAL"}
						onChange={() => setMethod("LOCAL")}
					/>
					{copy.local}
				</label>
				<label className="flex items-center gap-2">
					<input
						name="clip-method"
						type="radio"
						checked={method === "BITMOVIN"}
						onChange={() => setMethod("BITMOVIN")}
						disabled={!settings.providerEnabled}
					/>
					{copy.provider}
				</label>
				{!settings.providerEnabled && (
					<p className="text-xs text-zinc-400">{copy.unavailable}</p>
				)}
				{method === "BITMOVIN" && settings.providerEnabled && (
					<p className="text-xs text-zinc-400">{copy.destinationInEditor}</p>
				)}
			</fieldset>
			{message && (
				<p role="alert" className="text-amber-300">
					{message}
				</p>
			)}
			<Button
				type="submit"
				size="sm"
				disabled={
					busy ||
					!identity ||
					(method === "BITMOVIN" && !settings.providerEnabled)
				}
			>
				{t("common.save")}
			</Button>
		</form>
	) : (
		<p className="mt-5 rounded-lg border border-zinc-800 p-4 text-sm">
			<span className="text-zinc-400">{copy.method}</span>{" "}
			{settings.method === "LOCAL" ? copy.local : copy.provider}
		</p>
	);
}
