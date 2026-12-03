"use client";

import type { ClipMethodSettingsView, VodClipStorageKind } from "@bitovp/core";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useSession } from "@/lib/auth/use-session";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { encodingIoProtocols } from "@/lib/encoding-catalogue";
import { useT } from "@/lib/i18n/context";
import { draftIdentity } from "@/lib/wizard-draft";
import { vodClipCopy } from "../../library/vod-clip-copy";

const field =
	"w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5";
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
	const initial =
		settings.method === "BITMOVIN" ? settings.destination : undefined;
	const [method, setMethod] = useState(settings.method);
	const [accountId, setAccountId] = useState(
		settings.method === "BITMOVIN" ? settings.accountId : "",
	);
	const [outputId, setOutputId] = useState(initial?.id ?? "");
	const [credentialId, setCredentialId] = useState(initial?.credentialId ?? "");
	const [prefix, setPrefix] = useState(initial?.prefix ?? "library-clips");
	const [kind, setKind] = useState<VodClipStorageKind>(initial?.kind ?? "S3");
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
						...(method === "BITMOVIN"
							? {
									accountId,
									destination: { id: outputId, credentialId, prefix, kind },
								}
							: {}),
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
					<div className="grid gap-3 pt-2 sm:grid-cols-2">
						<label>
							{copy.account}
							<input
								className={field}
								value={accountId}
								onChange={(e) => setAccountId(e.target.value)}
								required
							/>
						</label>
						<label>
							{copy.storage}
							<select
								className={field}
								value={kind}
								onChange={(e) =>
									setKind(
										e.target.value === "S3" ? "S3" : "GCS_SERVICE_ACCOUNT",
									)
								}
							>
								<option value="S3">{encodingIoProtocols.outputs.s3}</option>
								<option value="GCS_SERVICE_ACCOUNT">
									{encodingIoProtocols.outputs["gcs-service-account"]}
								</option>
							</select>
						</label>
						<label>
							{copy.outputId}
							<input
								className={field}
								value={outputId}
								onChange={(e) => setOutputId(e.target.value)}
								required
							/>
						</label>
						<label>
							{copy.credential}
							<input
								className={field}
								value={credentialId}
								onChange={(e) => setCredentialId(e.target.value)}
								required
							/>
						</label>
						<label>
							{copy.prefix}
							<input
								className={field}
								value={prefix}
								onChange={(e) => setPrefix(e.target.value)}
								required
							/>
						</label>
					</div>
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
