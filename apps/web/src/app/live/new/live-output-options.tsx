"use client";
import { liveOriginPlaybackSchema } from "@bitovp/core";
import { OriginPlaybackFields } from "@/app/live/origin-playback-fields";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Collapsible } from "@/components/ui/collapsible";
import { useT } from "@/lib/i18n/context";
import type { LiveWizardState } from "./build-live-plan";

export function id3WithoutParent(state: LiveWizardState) {
	return (
		!!state.output.id3Passthrough &&
		(!state.nielsen || state.output.kind !== "LIVE_MEDIA_INGEST")
	);
}
type Props = {
	state: LiveWizardState;
	onPatch: (patch: Partial<LiveWizardState>) => void;
};
export function Id3Forwarding({ state, onPatch }: Props) {
	const { t } = useT();
	if (state.output.kind !== "LIVE_MEDIA_INGEST" || !state.nielsen) return null;
	return (
		<CheckboxField
			id="lw-lmi-id3"
			label={t("wizardGuide.id3")}
			checked={!!state.output.id3Passthrough}
			help={t("fields.lmiId3Help")}
			hint={state.output.id3Passthrough ? t("wizardGuide.id3Hint") : undefined}
			onChange={(checked) =>
				onPatch({ output: { ...state.output, id3Passthrough: checked } })
			}
		/>
	);
}

export function LiveOutputOptions({
	state,
	onPatch,
	open,
	remember,
	onEdit,
}: Props & {
	open: Partial<Record<"metadata" | "playback", boolean>>;
	remember: (name: "metadata" | "playback", value: boolean) => void;
	onEdit: () => void;
}) {
	const { t } = useT();
	const playback = state.originPlayback ?? {};
	const formats = [
		playback.hls ? "HLS" : "",
		playback.dash ? "DASH" : "",
	].filter(Boolean);
	const badUrl = !liveOriginPlaybackSchema.safeParse(playback).success;
	const transfer = state.output;
	const tags = [
		transfer.scte35Passthrough ? "SCTE-35" : "",
		transfer.id3Passthrough ? "ID3" : "",
	].filter(Boolean);
	const orphan = id3WithoutParent(state);
	const optional = (name: string, labels: string[]) =>
		labels.length
			? [name, ...labels].join(" · ")
			: t("wizardGuide.optional", { name });
	return (
		<>
			{transfer.kind === "LIVE_MEDIA_INGEST" && (
				<Collapsible
					summary={optional(t("wizardGuide.metadata"), tags)}
					initialOpen={open.metadata}
					onOpenChange={(v) => remember("metadata", v)}
				>
					<CheckboxField
						id="lw-lmi-scte35"
						label={t("wizardGuide.scte")}
						help={t("fields.lmiScte35Help")}
						checked={transfer.scte35Passthrough ?? false}
						onChange={(checked) =>
							onPatch({ output: { ...transfer, scte35Passthrough: checked } })
						}
					/>
					{transfer.id3Passthrough && !orphan && (
						<div className="flex flex-wrap items-center gap-2 text-sm">
							{t("wizardGuide.id3Status")}
							<Button size="sm" variant="secondary" onClick={onEdit}>
								{t("wizardGuide.check")}
							</Button>
						</div>
					)}
				</Collapsible>
			)}
			{orphan && (
				<div
					id="lw-id3-conflict"
					className="flex flex-wrap items-center gap-2 text-sm text-amber-400"
				>
					<span role="alert">{t("wizardGuide.id3Error")}</span>
					{transfer.kind === "LIVE_MEDIA_INGEST" && (
						<Button variant="secondary" size="sm" onClick={onEdit}>
							{t("wizardGuide.check")}
						</Button>
					)}
					<Button
						variant="secondary"
						size="sm"
						onClick={() =>
							onPatch({ output: { ...transfer, id3Passthrough: undefined } })
						}
					>
						{t("wizardGuide.id3Clear")}
					</Button>
				</div>
			)}
			{transfer.kind !== "MOQ" && (
				<Collapsible
					id="lw-playback"
					initialOpen={open.playback}
					expandOnError={badUrl}
					onOpenChange={(v) => remember("playback", v)}
					summary={
						optional(t("wizardGuide.playback"), formats) +
						(formats.length ? "" : ` · ${t("wizardGuide.later")}`)
					}
				>
					<p className="text-xs text-zinc-400">{t("wizardGuide.playHelp")}</p>
					<OriginPlaybackFields
						value={playback}
						onChange={(originPlayback) => onPatch({ originPlayback })}
					/>
				</Collapsible>
			)}
		</>
	);
}
