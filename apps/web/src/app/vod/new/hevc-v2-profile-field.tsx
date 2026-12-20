"use client";

import {
	INTERNAL_HEVC_V2_BCF_VERSION,
	INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION,
	type InternalHevcV2,
} from "@bitovp/core";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

export function HevcV2ProfileField({
	profile,
	encoderVersion,
	profileAlone,
	onChange,
}: {
	profile: InternalHevcV2 | undefined;
	encoderVersion: string;
	profileAlone: boolean;
	onChange: (profile: InternalHevcV2 | undefined) => void;
}) {
	const { t } = useT();
	const version = INTERNAL_HEVC_V2_DEFAULT_ENCODER_VERSION;
	const supported = encoderVersion === version;
	const useDefault = profile && "useEncoderDefault" in profile;
	const help = t("hevcV2.profileHelp", { version });
	const input =
		profile && "bcfVersion" in profile ? (
			<Input
				aria-label={t("hevcV2.bcfVersion")}
				className="min-w-0 basis-40 grow"
				maxLength={128}
				value={profile.bcfVersion}
				onChange={(event) => onChange({ bcfVersion: event.target.value })}
			/>
		) : null;

	// Keep the selected profile visible when the version changes. Never
	// insert an override to make a previously valid default fit another pin.
	if (supported || useDefault)
		return (
			<Field
				label="HEVCv2"
				htmlFor="wz-hevc-v2"
				help={help}
				error={
					!supported
						? t("hevcV2.versionRequired", { version })
						: profileAlone
							? t("hevcV2.profileAlone")
							: undefined
				}
			>
				<div className="flex flex-wrap items-center gap-2">
					<SelectNative
						id="wz-hevc-v2"
						className="w-48 max-w-full"
						value={useDefault ? "default" : profile ? "override" : "off"}
						onChange={(event) => {
							switch (event.target.value) {
								case "off":
									onChange(undefined);
									break;
								case "default":
									onChange({ useEncoderDefault: true });
									break;
								case "override":
									onChange({ bcfVersion: INTERNAL_HEVC_V2_BCF_VERSION });
									break;
							}
						}}
					>
						<option value="off">{t("hevcV2.off")}</option>
						<option value="default">{t("hevcV2.encoderDefault")}</option>
						<option value="override">{t("hevcV2.bcfOverride")}</option>
					</SelectNative>
					{input}
				</div>
			</Field>
		);
	return (
		<div className="flex flex-wrap items-start gap-2">
			<CheckboxField
				id="wz-hevc-v2"
				label={t("hevcV2.bcfOverride")}
				help={help}
				error={profileAlone ? t("vodFlow.bcfOverrideAlone") : undefined}
				checked={!!profile}
				onChange={(checked) =>
					onChange(
						checked ? { bcfVersion: INTERNAL_HEVC_V2_BCF_VERSION } : undefined,
					)
				}
			/>
			{input}
		</div>
	);
}
