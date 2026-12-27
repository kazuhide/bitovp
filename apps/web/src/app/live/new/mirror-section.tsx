"use client";

import type { CredentialSummaryWire, LiveMirrorWrite } from "@bitovp/core";
import {
	BROWSABLE_STORAGE_PROVIDERS,
	liveOutputKindForProvider,
	outputKindIsBrowsable,
} from "@/app/vod/new/stream-model";
import { StoragePicker } from "@/components/storage-picker";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input, SelectNative } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { useT } from "@/lib/i18n/context";
import { sameMirrorDestination } from "@/lib/live-mirror-draft";
import {
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { liveMirrorProblem, liveStorageKind } from "./mirror-model";
import { useLiveStoragePicker } from "./use-live-storage-picker";

export function LiveMirrorSection({
	state,
	writes,
	credentials,
	onPatch,
	idPrefix = "lw-mirror",
	title,
	disableRemoval = false,
	onRemove,
}: {
	state: LiveWizardState;
	writes?: LiveMirrorWrite[];
	credentials: Pick<CredentialSummaryWire, "id" | "label" | "provider">[];
	onPatch: (patch: Partial<LiveWizardState>) => void;
	idPrefix?: string;
	title?: string;
	disableRemoval?: boolean;
	onRemove?: () => void;
}) {
	const { t } = useT();
	const mirror = state.mirror;
	const browser = useLiveStoragePicker(mirror, credentials);
	const pending = mirror?.mirrorReview === "required";
	const effective = [...new Set(writes?.map((w) => w.acl))].join(" / ");
	function changeTarget(next: LiveWizardState["output"]) {
		if (!mirror || sameMirrorDestination(mirror, next)) return;
		const {
			privateS3Mirror: _private,
			mirrorReview: _review,
			...target
		} = next;
		onPatch({
			mirror: {
				...target,
				...(target.kind !== mirror.kind && {
					privateOnS3: undefined,
					explicitPrivateAcl: undefined,
				}),
				...((target.kind === "S3" ||
					Boolean(mirror.credentialId && mirror.kind === "S3") ||
					(pending && mirror.kind !== "S3")) && {
					mirrorReview: "required" as const,
				}),
			},
		});
	}

	const choices = credentials.filter((c) =>
		liveStorageKind(liveOutputKindForProvider(c.provider)),
	);
	const available =
		mirror &&
		choices.some(
			(c) =>
				c.id === mirror.credentialId &&
				liveOutputKindForProvider(c.provider) === mirror.kind,
		);
	const problem = liveMirrorProblem(state, credentials);
	return (
		<section
			aria-label={title ?? t("liveMirror.title")}
			className="space-y-3 border-zinc-800 border-t pt-4"
		>
			{onRemove ? (
				<h4 className="font-medium text-sm">{title}</h4>
			) : (
				<div className="flex items-center gap-2">
					<label
						htmlFor={`${idPrefix}-enabled`}
						className="flex items-center gap-2 text-sm text-zinc-300"
					>
						<input
							id={`${idPrefix}-enabled`}
							type="checkbox"
							className="h-4 w-4 accent-emerald-600"
							checked={!!mirror}
							disabled={!!mirror && disableRemoval}
							onChange={(e) =>
								onPatch({
									mirror: e.target.checked
										? { ...DEFAULT_LIVE_WIZARD_STATE.output, basePath: "" }
										: undefined,
								})
							}
						/>
						{t("liveMirror.enable")}
					</label>
					<HelpOverlay labelFor={t("liveMirror.enable")}>
						{t("liveMirror.help")}
					</HelpOverlay>
				</div>
			)}
			{disableRemoval ? (
				<p className="text-xs text-zinc-400">{t("liveOutputs.referenced")}</p>
			) : null}
			{mirror ? (
				<>
					<div className="grid gap-3 sm:grid-cols-2">
						{/* The link sits UNDER the select, as the primary output's does:
						    in Field's trailing slot its width squeezed the select to a
						    bare chevron on ordinary widths (browser walk, 2026-09-11). */}
						<div className="space-y-1.5">
							<Field
								label={t("wizard.credential")}
								htmlFor={`${idPrefix}-credential`}
							>
								<SelectNative
									id={`${idPrefix}-credential`}
									value={mirror.credentialId}
									onChange={(e) => {
										const next = browser.select(e.target.value);
										if (next) changeTarget(next);
									}}
								>
									<option value="">{t("ui.selectCredential")}</option>
									{mirror.credentialId && !available ? (
										<option value={mirror.credentialId}>
											{t("liveMirror.unavailable")}
										</option>
									) : null}
									{choices.map((c) => (
										<option key={c.id} value={c.id}>
											{c.label}
										</option>
									))}
								</SelectNative>
							</Field>
							<NewCredentialLink />
						</div>
						<Field
							label={
								mirror.kind === "AZURE" ? t("ui.container") : t("ui.bucket")
							}
							htmlFor={`${idPrefix}-bucket`}
						>
							<div className="flex gap-2">
								<Input
									id={`${idPrefix}-bucket`}
									value={mirror.bucket}
									onChange={(e) =>
										changeTarget({ ...mirror, bucket: e.target.value })
									}
								/>
								{mirror.kind !== "AKAMAI_MSL" &&
								outputKindIsBrowsable(mirror.kind) ? (
									<Button variant="secondary" size="sm" onClick={browser.show}>
										{t("ui.browse")}
									</Button>
								) : null}
							</div>
						</Field>
					</div>
					{!mirror.credentialId ? null : mirror.kind === "S3" ? (
						<div className="grid items-end gap-2 sm:grid-cols-2">
							<Field
								label={t("liveMirror.access")}
								htmlFor={idPrefix + "-access"}
							>
								<SelectNative
									id={idPrefix + "-access"}
									value={
										pending
											? ""
											: mirror.privateS3Mirror
												? "PRIVATE"
												: "INHERIT"
									}
									onChange={(e) =>
										onPatch({
											mirror: {
												...mirror,
												mirrorReview: "confirmed",
												privateS3Mirror: e.target.value === "PRIVATE",
											},
										})
									}
								>
									{pending && (
										<option disabled value="">
											{t("liveMirror.choose")}
										</option>
									)}
									<option value="PRIVATE">{t("liveMirror.private")}</option>
									<option value="INHERIT">{t("liveMirror.inherit")}</option>
								</SelectNative>
							</Field>
							{!pending && effective ? (
								<p className="pb-2 text-xs text-zinc-300">
									{t("liveMirror.effective", { access: effective })}
								</p>
							) : null}
						</div>
					) : (
						pending && (
							<Button
								size="sm"
								variant="secondary"
								onClick={() =>
									onPatch({ mirror: { ...mirror, mirrorReview: "confirmed" } })
								}
							>
								{t("liveMirror.confirmTarget")}
							</Button>
						)
					)}
					{pending && mirror.credentialId ? (
						<p role="alert" className="text-amber-300 text-xs">
							{t("liveMirror.review", { keys: state.mirrorKey ?? "mirror-1" })}
						</p>
					) : null}
					<StoragePicker
						open={browser.open}
						mode="prefix"
						providers={[...BROWSABLE_STORAGE_PROVIDERS]}
						initialCredentialId={mirror.credentialId}
						initialBucket={mirror.bucket}
						onClose={browser.close}
						onSelect={(selection) => {
							const next = browser.accept(selection);
							if (next) changeTarget(next);
						}}
					/>
					{problem &&
					(problem !== "liveMirror.unavailable" || mirror.credentialId) ? (
						<p role="alert" className="text-xs text-amber-400">
							{t(problem)}
						</p>
					) : null}
				</>
			) : null}
			{onRemove ? (
				<Button
					variant="ghost"
					size="sm"
					disabled={disableRemoval}
					onClick={onRemove}
				>
					{t("liveOutputs.removeMirror")}
				</Button>
			) : null}
		</section>
	);
}
