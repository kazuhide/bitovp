"use client";

import type { WebVttCodecOptions } from "@bitovp/core";
import { useT } from "@/lib/i18n/context";
import { Collapsible, OptionsGrid } from "./wizard-fields";

export function WebVttOptions({
	id,
	value,
	onChange,
}: {
	id: string;
	value?: WebVttCodecOptions;
	onChange: (options: WebVttCodecOptions | undefined) => void;
}) {
	const { t } = useT();
	const { styling, ...options } = value ?? {};
	return (
		<Collapsible summary={t("vodSupplements.captionDetails")}>
			<OptionsGrid
				idBase={id}
				value={{ ...options, stylingMode: styling?.mode }}
				fields={[
					{
						key: "cueIdentifierPolicy",
						labelKey: "vodSupplements.cueId",
						control: {
							options: ["INCLUDE_IDENTIFIERS", "OMIT_IDENTIFIERS"],
							labels: {
								INCLUDE_IDENTIFIERS: t("vodSupplements.keep"),
								OMIT_IDENTIFIERS: t("vodSupplements.remove"),
							},
						},
					},
					{
						key: "appendOptionalZeroHour",
						labelKey: "vodSupplements.zeroHour",
						control: "bool",
					},
					{
						key: "ignoreRegion",
						labelKey: "vodSupplements.omitRegions",
						control: "bool",
					},
					{
						key: "stylingMode",
						labelKey: "vodSupplements.styling",
						control: {
							options: ["PASSTHROUGH", "DROP_STYLING"],
							labels: {
								PASSTHROUGH: t("vodSupplements.keep"),
								DROP_STYLING: t("vodSupplements.remove"),
							},
						},
					},
				]}
				onChange={({ stylingMode, ...next }) =>
					onChange(
						stylingMode !== undefined ||
							Object.values(next).some((setting) => setting !== undefined)
							? {
									...next,
									styling:
										stylingMode !== undefined
											? { mode: stylingMode }
											: undefined,
								}
							: undefined,
					)
				}
			/>
		</Collapsible>
	);
}
