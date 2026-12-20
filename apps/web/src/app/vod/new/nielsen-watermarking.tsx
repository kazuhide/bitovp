"use client";

import type { EncodingPlanInput } from "@bitovp/core";
import { type ReactNode, useId } from "react";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { Collapsible } from "./wizard-fields";

type Nielsen = EncodingPlanInput["nielsen"];

export function NielsenWatermarking({
	value,
	hasAudio,
	live = false,
	children,
	onChange,
}: {
	value: Nielsen;
	hasAudio: boolean;
	live?: boolean;
	children?: ReactNode;
	onChange: (next: Nielsen) => void;
}) {
	const { t } = useT();
	const id = useId();
	return (
		<Collapsible
			id={live ? "lw-nielsen" : undefined}
			summary={t("nielsen.title") + (value ? t("wizardX.onSuffix") : "")}
			help={t(live ? "nielsen.liveHelp" : "nielsen.help")}
		>
			<label className="flex items-center gap-2 text-sm text-zinc-200">
				<input
					type="checkbox"
					className="h-4 w-4 accent-emerald-600"
					checked={value !== undefined}
					disabled={!hasAudio && !value}
					onChange={(event) =>
						onChange(
							event.target.checked
								? { pcmToId3TaggingEnabled: true, distributorId: "" }
								: undefined,
						)
					}
				/>
				{t("nielsen.enable")}
			</label>
			{!hasAudio && (
				<p className="text-amber-400 text-xs">{t("nielsen.needsAudio")}</p>
			)}
			{value && (
				<Field
					label={t("nielsen.distributorId")}
					htmlFor={id}
					help={t("nielsen.distributorHelp")}
					error={
						!value.distributorId.trim() ? t("nielsen.missingId") : undefined
					}
				>
					<Input
						id={id}
						maxLength={48}
						required
						value={value.distributorId}
						onChange={(event) =>
							onChange({ ...value, distributorId: event.target.value })
						}
					/>
				</Field>
			)}
			{value && children}
		</Collapsible>
	);
}
