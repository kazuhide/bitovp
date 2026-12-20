"use client";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { RtmpSelection } from "./rtmp-input";

export function RtmpReplacement({ choice }: { choice: RtmpSelection }) {
	const { t } = useT();
	const item = choice.replacement;
	if (!item) return null;
	return (
		<div className="flex flex-wrap items-center gap-2 text-sm">
			<p role="alert" className="wrap-anywhere text-amber-400">
				{t("wizardGuide.changedInput")}{" "}
				{[item.name?.trim(), item.id.slice(-8)].filter(Boolean).join(" · ")}
			</p>
			<Button variant="secondary" size="sm" onClick={choice.confirmReplacement}>
				{t("wizardGuide.acceptInput")}
			</Button>
		</div>
	);
}

export function RtmpInputPicker({
	choice,
	onSelect,
	onAccount,
	onFixed,
}: {
	choice: RtmpSelection;
	onSelect?: (value: string) => void;
	onAccount?: () => void;
	onFixed?: () => void;
}) {
	const { t } = useT();
	const { result, id } = choice;
	const items = result.kind === "ready" ? result.items : [];
	const current = items.find((i) => i.id.toLowerCase() === id.toLowerCase());
	const example = items[0];
	const label = (item: (typeof items)[number]) => {
		const name = item.name?.trim();
		if (
			name &&
			!items.some((other) => other !== item && other.name?.trim() === name)
		)
			return name;
		const short = item.id.slice(-8);
		const suffix = items.some(
			(other) => other !== item && other.id.endsWith(short),
		)
			? item.id
			: short;
		return [name, suffix].filter(Boolean).join(" · ");
	};
	return (
		<div
			id="lw-rtmp-choice"
			className="space-y-2 text-sm"
			aria-busy={result.kind === "loading"}
		>
			{result.kind === "idle" ? (
				onAccount ? (
					<Button variant="secondary" onClick={onAccount}>
						{t("wizardGuide.account")}
					</Button>
				) : null
			) : result.kind === "loading" ? (
				<p role="status">{t("common.loading")}</p>
			) : result.kind === "failed" ? (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						<span role="status">{t("wizardGuide.unavailable")}</span>
						<Button variant="secondary" size="sm" onClick={choice.retry}>
							{t("common.retry")}
						</Button>
					</div>
					{choice.mayUseSaved && (
						<>
							<p>{t("wizardGuide.saved")}</p>
							<CheckboxField
								id="lw-rtmp-saved"
								label={t("wizardGuide.confirm")}
								checked={choice.fallback}
								onChange={choice.allowSaved}
							/>
						</>
					)}
				</div>
			) : !example ? (
				<div className="space-y-2">
					<p role="status">{t("wizardGuide.rtmpNone")}</p>
					{onFixed ? (
						<Button variant="secondary" size="sm" onClick={onFixed}>
							{t("wizardGuide.useFixed")}
						</Button>
					) : null}
				</div>
			) : choice.replacement ? (
				<RtmpReplacement choice={choice} />
			) : items.length === 1 && !id ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<span>{t("wizardGuide.auto")}</span>
					<span className="wrap-anywhere text-zinc-400">{label(example)}</span>
				</div>
			) : onSelect ? (
				<Field label={t("wizardGuide.choose")} htmlFor="lw-rtmp-choice-list">
					<SelectNative
						id="lw-rtmp-choice-list"
						value={current?.id ?? ""}
						onChange={(event) => onSelect(event.target.value)}
					>
						<option value="">{t("wizardGuide.choose")}</option>
						{items.map((item) => (
							<option key={item.id} value={item.id}>
								{label(item)}
							</option>
						))}
					</SelectNative>
				</Field>
			) : current ? (
				<p>{label(current)}</p>
			) : null}
			{result.kind === "ready" && id && !current && onSelect ? (
				<p role="alert" className="text-amber-400">
					{t("wizardGuide.notFound")}
				</p>
			) : null}
			{!onSelect &&
			!choice.valid &&
			!choice.replacement &&
			result.kind === "ready" ? (
				<p role="alert">{t("wizardGuide.raw")}</p>
			) : null}
			{onSelect && result.kind !== "idle" && (
				<details className="text-xs text-zinc-400">
					<summary className="cursor-pointer">
						{t("wizardGuide.manual")}
					</summary>
					<div className="mt-2 space-y-2">
						<Field label={t("ui.rtmpInputId")} htmlFor="lw-rtmp-input-id">
							<Input
								id="lw-rtmp-input-id"
								value={id}
								onChange={(e) => onSelect(e.target.value)}
							/>
						</Field>
						{items.length === 1 && example && !id && (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => onSelect(example.id)}
							>
								{t("wizardGuide.specified")} · {label(example)}
							</Button>
						)}
					</div>
				</details>
			)}
			{id && onSelect ? (
				<Button variant="secondary" size="sm" onClick={() => onSelect("")}>
					{t("wizardGuide.reset")}
				</Button>
			) : null}
		</div>
	);
}
