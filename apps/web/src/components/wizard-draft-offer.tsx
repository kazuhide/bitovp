"use client";
import { useT } from "@/lib/i18n/context";
import type { DraftValue } from "@/lib/wizard-draft";
import { Button } from "./ui/button";
import { InfoHint } from "./ui/info-hint";

export function WizardDraftOffer({
	available,
	kind = "vod",
	restore,
	discard,
	continueLabel,
	legacySettings,
	retainedSettings,
	legacyVersion,
	compact = false,
}: {
	available: boolean;
	kind?: "vod" | "live";
	restore: () => void;
	discard: () => void;
	continueLabel?: string;
	legacySettings?: DraftValue;
	retainedSettings?: DraftValue;
	legacyVersion?: boolean;
	compact?: boolean;
}) {
	const { t } = useT();
	if (!available && !retainedSettings) return null;
	const settings = legacySettings ?? retainedSettings;
	return (
		<div
			className={`flex flex-wrap items-center gap-2 text-xs text-zinc-300 ${
				compact
					? "rounded-md border border-zinc-800 px-2 py-0.5"
					: "mt-3 rounded-md border border-zinc-700 px-3 py-2"
			}`}
		>
			<span>
				{!available
					? t("wizardDraft.retainedSettings")
					: legacySettings
						? t("wizardDraft.legacyRenditions")
						: legacyVersion
							? t("wizardDraft.legacyWatermarks")
							: t("wizardDraft.available")}
			</span>
			{available && !legacyVersion && (
				<InfoHint
					text={t("wizardDraft.help")}
					labelFor={t("wizardDraft.available")}
				/>
			)}
			{available && (
				<Button size="sm" variant="secondary" onClick={restore}>
					{legacySettings
						? t("wizardDraft.restoreMetadata")
						: t("wizardDraft.restore")}
				</Button>
			)}
			{settings ? (
				<a
					download={`${kind}-draft-settings.json`}
					href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(settings, null, 2))}`}
					className="rounded px-2 py-1 text-zinc-200 underline"
				>
					{t("wizardDraft.downloadSettings")}
				</a>
			) : null}
			{available && (
				<Button size="sm" variant="ghost" onClick={discard}>
					{continueLabel ?? t("wizardDraft.discard")}
				</Button>
			)}
		</div>
	);
}
