"use client";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import {
	GENERAL_LIVE_PRESETS,
	OPERATIONS_LIVE_PRESETS,
} from "./evaluation-presets";
import {
	type LivePreset,
	PLATFORM_LIVE_PRESETS,
	parseLivePreset,
} from "./live-presets";

export function LivePresetSelect({
	preset,
	disabled,
	onChange,
	onUndo,
}: {
	preset?: LivePreset;
	disabled: boolean;
	onChange: (preset?: LivePreset) => void;
	onUndo?: () => void;
}) {
	const { t } = useT();
	return (
		<Field
			label={t("live.setup.preset")}
			htmlFor="lw-preset"
			help={preset ? t(`live.setup.${preset}Help`) : undefined}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<SelectNative
					disabled={disabled}
					id="lw-preset"
					className="w-full min-w-0 max-w-full flex-[1_1_16rem]"
					value={preset ?? ""}
					onChange={({ target }) => {
						const next = parseLivePreset(target.value);
						if (next === preset) return;
						onChange(next);
					}}
				>
					<option value="">{t("live.setup.standard")}</option>
					{(
						[
							[t("liveEvaluation.general"), GENERAL_LIVE_PRESETS],
							[t("liveEvaluation.operations"), OPERATIONS_LIVE_PRESETS],
							[
								t("liveEvaluation.platforms"),
								[...PLATFORM_LIVE_PRESETS, "cmaf-abr-30fps"],
							],
						] as const
					).map(([label, ids]) => (
						<optgroup key={label} label={label}>
							{ids.map((id) => (
								<option key={id} value={id}>
									{t(`live.setup.${id}`)}
								</option>
							))}
						</optgroup>
					))}
				</SelectNative>
				{onUndo && (
					<Button
						variant="secondary"
						size="sm"
						disabled={disabled}
						onClick={onUndo}
					>
						{t("wizardSwitch.undo")}
					</Button>
				)}
			</div>
		</Field>
	);
}
