"use client";

import {
	type LiveOriginPlayback,
	liveOriginPlaybackSchema,
} from "@bitovp/core";
import { useId } from "react";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

export function OriginPlaybackFields({
	value,
	onChange,
	disabled,
}: {
	value: LiveOriginPlayback;
	onChange: (value: LiveOriginPlayback) => void;
	disabled?: boolean;
}) {
	const { t } = useT();
	const id = useId();
	return (
		<div className="max-w-xl space-y-3">
			{(["hls", "dash"] as const).map((key) => {
				const fieldId = `${id}-${key}`;
				const invalid = !liveOriginPlaybackSchema.shape[key].safeParse(
					value[key],
				).success;
				return (
					<Field
						key={key}
						label={t(`liveOrigin.${key}`)}
						htmlFor={fieldId}
						tooltip={t("liveOrigin.urlHint")}
						error={invalid ? t("liveOrigin.urlHint") : undefined}
					>
						<Input
							id={fieldId}
							type="url"
							autoComplete="off"
							spellCheck={false}
							disabled={disabled}
							value={value[key] ?? ""}
							aria-invalid={invalid}
							onChange={(e) => {
								const next = { ...value };
								if (e.target.value) next[key] = e.target.value;
								else delete next[key];
								onChange(next);
							}}
						/>
					</Field>
				);
			})}
		</div>
	);
}
