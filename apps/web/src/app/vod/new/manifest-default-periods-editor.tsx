"use client";
import type { ManifestCondition } from "@bitovp/core";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { ManifestResources } from "./manifest-detail-fields";
import { ObjectFields } from "./manifest-field-editor";

type DefaultPeriod = {
	encodingKeys: string[];
	adaptationSets?: ManifestCondition[];
};

export function DefaultPeriodsEditor({
	value,
	onChange,
	idBase,
	resources,
}: {
	value: DefaultPeriod[];
	onChange: (next: DefaultPeriod[] | undefined) => void;
	idBase: string;
	resources: ManifestResources;
}) {
	const { t } = useT();
	const label = t("manifestDetail.periods");
	const firstEncoding = resources.encodings[0];
	return (
		<section
			aria-labelledby={`${idBase}-title`}
			className="min-w-0 space-y-3 border-zinc-800 border-t pt-3"
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<h4
					id={`${idBase}-title`}
					className="font-medium text-sm text-zinc-200"
				>
					{label}
				</h4>
				<Button
					type="button"
					variant="secondary"
					size="sm"
					onClick={() =>
						onChange([
							...value,
							{ encodingKeys: firstEncoding ? [firstEncoding.value] : [] },
						])
					}
				>
					{t("manifestDetail.addPeriod")}
				</Button>
			</div>
			{value.map((period, index) => {
				const groupId = `${idBase}-${index}`;
				const update = (patch: Partial<DefaultPeriod>) =>
					onChange(
						value.map((item, i) =>
							i === index ? { ...item, ...patch } : item,
						),
					);
				return (
					<div
						key={index}
						className="min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
					>
						<div className="flex items-center justify-between gap-3">
							<h5 className="font-medium text-sm text-zinc-200">
								{t("manifestDetail.periodNumber", { number: index + 1 })}
							</h5>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								aria-label={t("manifestDetail.removeEntry", {
									label,
									number: index + 1,
								})}
								onClick={() =>
									onChange(
										value.length === 1
											? undefined
											: value.filter((_, i) => i !== index),
									)
								}
							>
								{t("manifestDetail.remove")}
							</Button>
						</div>
						<Field
							label={t("manifestDetail.periodEncodings")}
							htmlFor={`${groupId}-encodings`}
							tooltip={t("manifestDetail.apiField", { name: "encodingIds" })}
						>
							<SelectNative
								id={`${groupId}-encodings`}
								className="h-auto min-h-20"
								multiple
								value={period.encodingKeys}
								onChange={(event) =>
									update({
										encodingKeys: Array.from(
											event.currentTarget.selectedOptions,
											(option) => option.value,
										),
									})
								}
							>
								{resources.encodings.map((encoding) => (
									<option key={encoding.value} value={encoding.value}>
										{encoding.label}
									</option>
								))}
							</SelectNative>
						</Field>
						<h6 className="font-medium text-xs text-zinc-300">
							{t("manifestDetail.adaptationConditions")}
						</h6>
						<ConditionsEditor
							idBase={groupId}
							value={period.adaptationSets ?? []}
							onChange={(adaptationSets) => update({ adaptationSets })}
						/>
					</div>
				);
			})}
		</section>
	);
}
function ConditionsEditor({
	value,
	onChange,
	idBase,
	depth = 0,
}: {
	value: ManifestCondition[];
	onChange: (next: ManifestCondition[]) => void;
	idBase: string;
	depth?: number;
}) {
	const { t } = useT();
	return (
		<div className="space-y-2">
			{value.map((condition, index) => (
				<div key={index} className="space-y-2 border-zinc-700 border-l pl-3">
					<Field
						label={t("manifestDetail.conditionType")}
						htmlFor={`${idBase}-${index}-type`}
					>
						<SelectNative
							id={`${idBase}-${index}-type`}
							value={condition.type}
							onChange={(event) => {
								const type = event.target.value as ManifestCondition["type"];
								onChange(
									value.map((c, i) =>
										i === index
											? type === "CONDITION"
												? {
														type,
														attribute: "video.codec",
														operator: "==",
														value: "H264",
													}
												: {
														type,
														conditions:
															c.type === "CONDITION" ? [c] : c.conditions,
													}
											: c,
									),
								);
							}}
						>
							<option value="CONDITION">
								{t("manifestDetail.singleCondition")}
							</option>
							<option value="AND" disabled={depth >= 8}>
								{t("manifestDetail.allConditions")}
							</option>
							<option value="OR" disabled={depth >= 8}>
								{t("manifestDetail.anyCondition")}
							</option>
						</SelectNative>
					</Field>
					{condition.type === "CONDITION" ? (
						<ObjectFields
							idBase={`${idBase}-${index}`}
							value={condition}
							fields={[
								{
									name: "attribute",
									values: [
										"audio.codec",
										"audio.language",
										"audio.bitrate",
										"subtitle.format",
										"subtitle.language",
										"video.height",
										"video.width",
										"video.codec",
										"video.bitrate",
										"drm.type",
										"muxing.type",
									],
								},
								{
									name: "operator",
									values: ["==", "!=", "<", "<=", ">", ">="],
								},
								{ name: "value" },
							]}
							resources={{
								muxings: [],
								encodings: [],
								drm: [],
								keyframes: [],
								sprites: [],
							}}
							onChange={(next) =>
								onChange(
									value.map((c, i) =>
										i === index ? (next as ManifestCondition) : c,
									),
								)
							}
						/>
					) : (
						<ConditionsEditor
							depth={depth + 1}
							idBase={`${idBase}-${index}-children`}
							value={condition.conditions}
							onChange={(conditions) =>
								onChange(
									value.map((c, i) =>
										i === index ? { ...condition, conditions } : c,
									),
								)
							}
						/>
					)}
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() => onChange(value.filter((_, i) => i !== index))}
					>
						{t("manifestDetail.remove")}
					</Button>
				</div>
			))}
			<Button
				type="button"
				size="sm"
				variant="secondary"
				disabled={value.length >= 32}
				onClick={() =>
					onChange([
						...value,
						{
							type: "CONDITION",
							attribute: "video.codec",
							operator: "==",
							value: "H264",
						},
					])
				}
			>
				{t("manifestDetail.addCondition")}
			</Button>
		</div>
	);
}
