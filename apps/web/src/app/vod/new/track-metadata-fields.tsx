"use client";

import type { TrackMetadata } from "@bitovp/core";
import { useT } from "@/lib/i18n/context";
import {
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
} from "./wizard-fields";

const labelLanguage: OptionFieldSpec = {
	key: "labelLanguage",
	labelKey: "trackMetadata.labelLanguage",
	hintKey: "trackMetadata.languageHint",
	control: "text",
};

const switchingSetId: OptionFieldSpec = {
	key: "switchingSetId",
	labelKey: "trackMetadata.switchingSetId",
	control: "text",
};

export function TrackMetadataFields({
	id,
	value,
	subtitle = false,
	showSwitchingSetId = false,
	onChange,
}: {
	id: string;
	value?: TrackMetadata;
	subtitle?: boolean;
	showSwitchingSetId?: boolean;
	onChange: (value?: TrackMetadata) => void;
}) {
	const { t } = useT();
	return (
		<Collapsible
			summary={t(subtitle ? "trackMetadata.details" : "trackMetadata.title")}
		>
			<OptionsGrid
				idBase={id}
				value={value ?? {}}
				fields={
					subtitle
						? [labelLanguage]
						: [
								{
									key: "label",
									labelKey: "trackMetadata.label",
									control: "text",
								},
								{
									key: "language",
									labelKey: "wizard.language",
									hintKey: "trackMetadata.languageHint",
									control: "text",
								},
								labelLanguage,
								...(showSwitchingSetId ? [switchingSetId] : []),
							]
				}
				onChange={(next) =>
					onChange(
						Object.values(next).some((field) => field !== undefined)
							? next
							: undefined,
					)
				}
			/>
		</Collapsible>
	);
}
