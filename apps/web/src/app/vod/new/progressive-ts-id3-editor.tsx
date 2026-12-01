import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { WizardMuxing } from "./build-plan";
import { COMPACT_NUMBER_INPUT_CLASS, Collapsible } from "./wizard-fields";

type Id3Tags = NonNullable<WizardMuxing["id3Tags"]>;
type Tag = Id3Tags[number];

export function ProgressiveTsId3Editor({
	idBase,
	value,
	onChange,
}: {
	idBase: string;
	value?: Id3Tags;
	onChange: (value: WizardMuxing["id3Tags"]) => void;
}) {
	const { t } = useT();
	const legendByFormat = {
		RAW: t("timedId3.importedPacket"),
		PLAIN_TEXT: t("timedId3.textTag"),
		FRAME_ID: t("timedId3.frameTag"),
	};
	const tags = value ?? [];
	const edit = (index: number, next: Tag) =>
		onChange(tags.map((tag, at) => (at === index ? next : tag)));
	const remove = (index: number) => {
		const next = tags.filter((_, at) => at !== index);
		onChange(next.length ? next : undefined);
	};
	const add = (format: Tag["format"]) => {
		let ordinal = tags.length + 1;
		while (tags.some((tag) => tag.key === `id3-${ordinal}`)) ordinal += 1;
		const common = {
			key: `id3-${ordinal}`,
			positionMode: "TIME" as const,
			time: 0,
		};
		onChange([
			...tags,
			format === "PLAIN_TEXT"
				? { ...common, format, text: "", frameId: "" }
				: format === "FRAME_ID"
					? { ...common, format, bytes: "", frameId: "" }
					: { ...common, format, bytes: "", rawBytesAuthored: true },
		]);
	};
	return (
		<Collapsible summary={t("timedId3.section")} deferContent>
			{tags.map((tag, index) => {
				const id = `${idBase}-${tag.key}`;
				const timed = tag.positionMode === "TIME";
				const importedRaw = tag.format === "RAW" && !tag.rawBytesAuthored;
				return (
					<fieldset key={tag.key} className="space-y-2 rounded-md border p-3">
						<legend className="px-1 text-sm">
							{tag.format === "RAW" && !importedRaw
								? t("timedId3.rawTag")
								: legendByFormat[tag.format]}
						</legend>
						{importedRaw ? (
							<div className="text-sm tabular-nums">
								{timed ? `${tag.time} s` : `#${tag.frame}`}
							</div>
						) : (
							<div className="grid gap-3 sm:grid-cols-3">
								<Field label={t("timedId3.positionBy")} htmlFor={`${id}-mode`}>
									<SelectNative
										id={`${id}-mode`}
										value={tag.positionMode}
										onChange={(event) => {
											const { time: _time, frame: _frame, ...fields } = tag;
											edit(
												index,
												event.target.value === "TIME"
													? { ...fields, positionMode: "TIME", time: 0 }
													: { ...fields, positionMode: "FRAME", frame: 0 },
											);
										}}
									>
										<option value="TIME">{t("timedId3.time")}</option>
										<option value="FRAME">{t("timedId3.frame")}</option>
									</SelectNative>
								</Field>
								<Field
									label={t(timed ? "timedId3.seconds" : "timedId3.frameNumber")}
									htmlFor={`${id}-position`}
								>
									<Input
										id={`${id}-position`}
										type="number"
										className={COMPACT_NUMBER_INPUT_CLASS}
										min={0}
										step={timed ? "any" : 1}
										required
										value={(timed ? tag.time : tag.frame) ?? ""}
										onChange={(event) => {
											const number =
												event.target.value === ""
													? undefined
													: event.target.valueAsNumber;
											edit(
												index,
												timed
													? { ...tag, time: number }
													: { ...tag, frame: number },
											);
										}}
									/>
								</Field>
								{tag.format !== "RAW" ? (
									<Field
										label={t("timedId3.frameId")}
										htmlFor={`${id}-frame-id`}
									>
										<Input
											id={`${id}-frame-id`}
											maxLength={4}
											required
											value={tag.frameId}
											onChange={(event) =>
												edit(index, {
													...tag,
													frameId: event.target.value.toUpperCase(),
												})
											}
										/>
									</Field>
								) : null}
								<div className="sm:col-span-3">
									<Field
										label={t(
											tag.format === "PLAIN_TEXT"
												? "timedId3.text"
												: tag.format === "RAW"
													? "timedId3.rawBase64Data"
													: "timedId3.base64Data",
										)}
										htmlFor={`${id}-data`}
										hint={
											tag.format === "RAW"
												? t("timedId3.rawDraftHint")
												: undefined
										}
									>
										<Textarea
											id={`${id}-data`}
											rows={2}
											maxLength={tag.format === "PLAIN_TEXT" ? 1024 : 64000}
											required
											value={tag.format === "PLAIN_TEXT" ? tag.text : tag.bytes}
											onChange={(event) =>
												edit(
													index,
													tag.format === "PLAIN_TEXT"
														? { ...tag, text: event.target.value }
														: { ...tag, bytes: event.target.value },
												)
											}
										/>
									</Field>
								</div>
							</div>
						)}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => remove(index)}
						>
							{t("timedId3.remove")}
						</Button>
					</fieldset>
				);
			})}
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={tags.length >= 40}
					onClick={() => add("PLAIN_TEXT")}
				>
					{t("timedId3.addText")}
				</Button>
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={tags.length >= 40}
					onClick={() => add("FRAME_ID")}
				>
					{t("timedId3.addFrame")}
				</Button>
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={tags.length >= 40}
					onClick={() => add("RAW")}
				>
					{t("timedId3.addRaw")}
				</Button>
			</div>
		</Collapsible>
	);
}
