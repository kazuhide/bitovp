"use client";

import {
	encodingSupplementSchema,
	supportsSupplementVideoCodec,
} from "@bitovp/core";
import { Plus } from "lucide-react";
import { useId } from "react";
import { AddMenu } from "@/components/ui/add-menu";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import {
	SRT_CHARACTER_ENCODINGS,
	videoKeys,
	type WizardState,
	type WizardSupplement,
} from "./build-plan";
import { outputKindHasAcl } from "./stream-model";
import {
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
	RowRemoveButton,
} from "./wizard-fields";

const OUTPUT_TYPES = {
	BIF: "vodSupplements.bif",
	SCC_CONVERSION: "vodSupplements.scc",
	CEA_SCC: "vodSupplements.ceaScc",
	CEA_SRT: "vodSupplements.ceaSrt",
	SCTE35_TRIGGER: "vodSupplements.scte35Trigger",
	BURN_IN_ASSA: "vodSupplements.burnInAssa",
	WEBVTT_SIDECAR: "vodSupplements.webvtt",
	SIDECAR: "vodSupplements.sidecar",
} as const;

const ACL = {
	INHERIT: undefined,
	DEFAULT: null,
	PRIVATE: "PRIVATE",
	PUBLIC_READ: "PUBLIC_READ",
} as const;

type SupplementKind = keyof typeof OUTPUT_TYPES;
type SupplementPurpose = "captions" | "thumbnails" | "adCues";
const PURPOSES: Record<
	SupplementPurpose,
	{ title: MessageKey; add: MessageKey; kinds: readonly SupplementKind[] }
> = {
	captions: {
		title: "vodSupplements.captionOutputs",
		add: "vodSupplements.addCaptionOutput",
		kinds: [
			"WEBVTT_SIDECAR",
			"SCC_CONVERSION",
			"CEA_SCC",
			"CEA_SRT",
			"BURN_IN_ASSA",
			"SIDECAR",
		],
	},
	thumbnails: {
		title: "vodSupplements.bif",
		add: "vodSupplements.addBif",
		kinds: ["BIF"],
	},
	adCues: {
		title: "vodSupplements.scte35Triggers",
		add: "vodSupplements.addScte35Trigger",
		kinds: ["SCTE35_TRIGGER"],
	},
};
type Bif = Extract<WizardSupplement, { kind: "BIF" }>;
type Embedded = Extract<
	WizardSupplement,
	{ kind: "CEA_SCC" | "CEA_SRT" | "BURN_IN_ASSA" }
>;
type Scc = Extract<WizardSupplement, { kind: "SCC_CONVERSION" }>;
type Sidecar = Extract<
	WizardSupplement,
	{ kind: "SIDECAR" | "WEBVTT_SIDECAR" }
>;

function SupplementEncodingPicker({
	id,
	encodings,
	value,
	onChange,
}: {
	id: string;
	encodings: NonNullable<NonNullable<WizardState["sources"]>["encodings"]>;
	value?: string;
	onChange: (value?: string) => void;
}) {
	const { t } = useT();
	if (!encodings.length) return null;
	return (
		<Field label={t("wizard.encoding")} htmlFor={id}>
			<SelectNative
				id={id}
				value={value ?? ""}
				onChange={(event) => onChange(event.target.value || undefined)}
			>
				<option value="">{t("vodSupplements.mainEncoding")}</option>
				{encodings.map((encoding) => (
					<option key={encoding.key} value={encoding.key}>
						{encoding.name ?? encoding.key}
					</option>
				))}
			</SelectNative>
		</Field>
	);
}

function newOutput(kind: SupplementKind, key: string): WizardSupplement {
	switch (kind) {
		case "SCTE35_TRIGGER":
			return { kind, key, base64EncodedMetadata: "" };
		case "BIF":
			return {
				kind,
				key,
				renditionKey: "",
				filename: "preview.bif",
				distance: 10,
				width: 320,
			};
		case "SCC_CONVERSION":
			return { kind, key, inputFile: "", filename: "captions.vtt" };
		case "CEA_SCC":
			return { kind, key, inputFile: "", renditionKey: "" };
		case "CEA_SRT":
			return {
				kind,
				key,
				inputFile: "",
				renditionKey: "",
				ccChannel: "CC1",
				characterEncoding: "UTF_8",
			};
		case "BURN_IN_ASSA":
			return {
				kind,
				key,
				inputFile: "",
				renditionKey: "",
				characterEncoding: "UTF_8",
			};
		default:
			return { kind, key, inputFile: "" };
	}
}

function VideoTarget({
	id,
	value,
	renditions,
	onChange,
}: {
	id: string;
	value: string;
	renditions: string[];
	onChange: (value: string) => void;
}) {
	const { t } = useT();
	return (
		<Field label={t("vodSupplements.video")} htmlFor={id}>
			<SelectNative
				id={id}
				value={value}
				onChange={(e) => onChange(e.target.value)}
			>
				<option value="">{t("wizard.selectStream")}</option>
				{value && !renditions.includes(value) ? (
					<option value={value} disabled>
						{value} {t("wizardX.missingParen")}
					</option>
				) : null}
				{renditions.map((key) => (
					<option key={key} value={key}>
						{key}
					</option>
				))}
			</SelectNative>
		</Field>
	);
}

function BifFields({
	id,
	item,
	renditions,
	onChange,
}: {
	id: string;
	item: Bif;
	renditions: string[];
	onChange: (item: Bif) => void;
}) {
	const fields: OptionFieldSpec[] = [
		{ key: "distance", labelKey: "vodSupplements.distance", control: "num" },
		{ key: "width", labelKey: "vodSupplements.width", control: "num" },
		{ key: "height", labelKey: "wizard.heightPx", control: "num" },
	];
	if (item.width !== undefined && item.height !== undefined)
		fields.push({
			key: "aspectMode",
			labelKey: "wizard.aspectMode",
			control: { options: ["PAD", "CROP", "STRETCH"] },
		});
	return (
		<div className="space-y-3">
			<VideoTarget
				id={`${id}-rendition`}
				value={item.renditionKey}
				renditions={renditions}
				onChange={(renditionKey) => onChange({ ...item, renditionKey })}
			/>
			<OptionsGrid
				idBase={id}
				value={{ ...item, distance: item.distance || undefined }}
				fields={fields}
				onChange={(next) =>
					onChange({
						...next,
						distance: next.distance ?? 0,
						aspectMode:
							next.width === undefined || next.height === undefined
								? undefined
								: next.aspectMode,
					})
				}
			/>
		</div>
	);
}

function SccFields({
	id,
	item,
	onChange,
}: {
	id: string;
	item: Scc;
	onChange: (item: Scc) => void;
}) {
	const { t } = useT();
	return (
		<OptionsGrid
			idBase={id}
			value={item.webVttSettings ?? {}}
			fields={[
				{
					key: "positionMode",
					labelKey: "vodSupplements.position",
					control: {
						options: ["FULL", "SIMPLE", "NONE"],
						labels: {
							FULL: t("vodSupplements.fullPosition"),
							SIMPLE: t("vodSupplements.simplePosition"),
							NONE: t("vodSupplements.noPosition"),
						},
					},
				},
				{
					key: "removeColor",
					labelKey: "vodSupplements.removeColor",
					control: "bool",
				},
				{
					key: "removeFlash",
					labelKey: "vodSupplements.removeFlash",
					control: "bool",
				},
			]}
			onChange={(webVttSettings) =>
				onChange({
					...item,
					webVttSettings: Object.values(webVttSettings).some(
						(value) => value !== undefined,
					)
						? webVttSettings
						: undefined,
				})
			}
		/>
	);
}

function SidecarFields({
	id,
	item,
	onChange,
}: {
	id: string;
	item: Sidecar;
	onChange: (item: Sidecar) => void;
}) {
	const { t } = useT();
	return (
		<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
			<Field label={t("vodSupplements.errorMode")} htmlFor={`${id}-error`}>
				<SelectNative
					id={`${id}-error`}
					value={item.errorMode ?? ""}
					onChange={(e) =>
						onChange({
							...item,
							errorMode: (e.target.value || undefined) as Sidecar["errorMode"],
						})
					}
				>
					<option value="">{t("wizard.defaultApi")}</option>
					<option value="FAIL_ON_ERROR">
						{t("vodSupplements.failOnError")}
					</option>
					<option value="CONTINUE_ON_ERROR">
						{t("vodSupplements.continueOnError")}
					</option>
				</SelectNative>
			</Field>
			{item.kind === "WEBVTT_SIDECAR" ? (
				<Field
					label={t("vodSupplements.segmentLength")}
					htmlFor={`${id}-segment`}
				>
					<Input
						id={`${id}-segment`}
						type="number"
						min="0"
						step="any"
						value={item.segmentation?.segmentLength ?? ""}
						onChange={(e) =>
							onChange({
								...item,
								segmentation:
									e.target.value === ""
										? undefined
										: { segmentLength: Number(e.target.value) },
							})
						}
					/>
				</Field>
			) : null}
		</div>
	);
}

function EmbeddedOptions({
	id,
	item,
	renditions,
	onChange,
}: {
	id: string;
	item: Embedded;
	renditions: string[];
	onChange: (item: Embedded) => void;
}) {
	const { t } = useT();
	return (
		<>
			<VideoTarget
				id={`${id}-rendition`}
				value={item.renditionKey}
				renditions={renditions}
				onChange={(renditionKey) => onChange({ ...item, renditionKey })}
			/>
			<Collapsible summary={t("vodSupplements.captionDetails")}>
				{item.kind === "CEA_SCC" ? (
					<OptionsGrid
						idBase={id}
						value={item}
						fields={[
							{
								key: "smpteTimecodeFlavor",
								labelKey: "vodSupplements.smpteTimecode",
								control: { options: ["AUTO", "NON_DROP_FRAME", "DROP_FRAME"] },
							},
						]}
						onChange={onChange}
					/>
				) : (
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						{item.kind === "CEA_SRT" ? (
							<Field label={t("vodSupplements.ccChannel")} htmlFor={`${id}-cc`}>
								<SelectNative
									id={`${id}-cc`}
									value={item.ccChannel}
									onChange={(e) =>
										onChange({
											...item,
											ccChannel: e.target.value as typeof item.ccChannel,
										})
									}
								>
									<option value="CC1">CC1</option>
									<option value="CC3">CC3</option>
								</SelectNative>
							</Field>
						) : null}
						<Field
							label={t("vodSupplements.characterEncoding")}
							htmlFor={`${id}-character-encoding`}
						>
							<SelectNative
								id={`${id}-character-encoding`}
								value={item.characterEncoding}
								onChange={(e) =>
									onChange({
										...item,
										characterEncoding: e.target
											.value as typeof item.characterEncoding,
									})
								}
							>
								{SRT_CHARACTER_ENCODINGS.map((encoding) => (
									<option key={encoding} value={encoding}>
										{encoding.replaceAll("_", "-")}
									</option>
								))}
							</SelectNative>
						</Field>
					</div>
				)}
			</Collapsible>
		</>
	);
}

function CaptionSource({
	id,
	item,
	state,
	onChange,
}: {
	id: string;
	item: Scc | Sidecar | Embedded;
	state: WizardState;
	onChange: (item: Scc | Sidecar | Embedded) => void;
}) {
	const { t } = useT();
	const extensions =
		item.kind === "BURN_IN_ASSA"
			? [".ass", ".ssa"]
			: item.kind === "CEA_SRT"
				? [".srt"]
				: item.kind === "SCC_CONVERSION" || item.kind === "CEA_SCC"
					? [".scc"]
					: [".vtt"];
	const files = state.inputFiles.filter((file) =>
		extensions.some((extension) => file.path.toLowerCase().endsWith(extension)),
	);
	const encodings = state.sources?.encodings ?? [];
	return (
		<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
			<Field
				label={t("wizard.inputFile")}
				htmlFor={`${id}-source`}
				hint={
					files.length === 0
						? t("vodSupplements.noInput", { extension: extensions.join(" / ") })
						: undefined
				}
			>
				<SelectNative
					id={`${id}-source`}
					value={item.inputFile}
					onChange={(e) => onChange({ ...item, inputFile: e.target.value })}
				>
					<option value="">{t("wizard.selectInputFile")}</option>
					{item.inputFile &&
					!files.some((file) => file.key === item.inputFile) ? (
						<option value={item.inputFile}>
							{item.inputFile} {t("wizardX.missingParen")}
						</option>
					) : null}
					{files.map((file) => (
						<option key={file.key} value={file.key}>
							{file.bucket ? `${file.bucket} / ` : ""}
							{file.path}
						</option>
					))}
				</SelectNative>
			</Field>
			{!("renditionKey" in item) ? (
				<SupplementEncodingPicker
					id={`${id}-encoding`}
					encodings={encodings}
					value={item.encodingKey}
					onChange={(encodingKey) => onChange({ ...item, encodingKey })}
				/>
			) : null}
		</div>
	);
}

export function SupplementalOutputs({
	purpose,
	state,
	onPatch,
}: {
	purpose: SupplementPurpose;
	state: WizardState;
	onPatch: (patch: Partial<WizardState>) => void;
}) {
	const { t } = useT();
	const baseId = useId();
	const collapsible = purpose === "adCues";
	const rows = state.supplements ?? [];
	const { title, add: addLabel, kinds } = PURPOSES[purpose];
	const singleKind = kinds.length === 1 ? kinds[0] : undefined;
	const groupRows = rows.filter((item) => kinds.includes(item.kind));
	const renditions = state.audioFile
		? []
		: videoKeys(state.videos).filter((_, index) => {
				const codec = state.videos[index]?.codec ?? "H264";
				return supportsSupplementVideoCodec(
					codec === "H265V2" ? "H265" : codec,
				);
			});
	const unavailable = (kind: SupplementKind) =>
		renditions.length === 0 &&
		(kind === "BIF" ||
			kind === "CEA_SCC" ||
			kind === "CEA_SRT" ||
			kind === "BURN_IN_ASSA");
	const add = (kind: SupplementKind) => {
		if (rows.length >= 100 || unavailable(kind)) return;
		const keys = new Set(rows.map((item) => item.key));
		let n = rows.length + 1;
		while (keys.has(`supplement-${n}`)) n++;
		onPatch({ supplements: [...rows, newOutput(kind, `supplement-${n}`)] });
	};
	const content = (
		<div className="min-w-0 space-y-3">
			<div className="flex flex-wrap items-center gap-2">
				{collapsible ? null : (
					<h3
						id={`${baseId}-heading`}
						className="font-medium text-sm text-zinc-200"
					>
						{t(title)}
					</h3>
				)}
				{purpose === "adCues" ? (
					<HelpOverlay labelFor={t(title)}>
						{t("vodSupplements.scte35TriggerHelp")}
					</HelpOverlay>
				) : null}
				{!singleKind ? (
					<>
						<HelpOverlay labelFor={t(title)}>
							{t("vodSupplements.sidecarHelp")}
						</HelpOverlay>
						<AddMenu
							label={t(addLabel)}
							disabled={rows.length >= 100}
							actions={kinds.map((kind) => ({
								key: kind,
								label: t(OUTPUT_TYPES[kind]),
								disabled: unavailable(kind),
								onSelect: () => add(kind),
							}))}
						/>
					</>
				) : (
					<Button
						variant="secondary"
						size="sm"
						disabled={rows.length >= 100 || unavailable(singleKind)}
						onClick={() => add(singleKind)}
					>
						<Plus aria-hidden="true" className="h-3.5 w-3.5" />
						{t(addLabel)}
					</Button>
				)}
			</div>
			{groupRows.map((item, index) => {
				const id = `${baseId}-${index}`;
				const onChange = (next: WizardSupplement) =>
					onPatch({
						supplements: rows.map((row) => (row.key === item.key ? next : row)),
					});
				const type = t(OUTPUT_TYPES[item.kind]);
				return (
					<fieldset
						key={item.key}
						className="min-w-0 space-y-3 rounded-md border border-zinc-800 px-3 pb-3 pt-1"
					>
						<legend className="px-1 text-xs font-medium">{type}</legend>
						{item.kind === "SCTE35_TRIGGER" ? (
							<>
								<SupplementEncodingPicker
									id={`${id}-encoding`}
									encodings={state.sources?.encodings ?? []}
									value={item.encodingKey}
									onChange={(encodingKey) => onChange({ ...item, encodingKey })}
								/>
								<Field
									label={t("vodSupplements.scte35Payload")}
									htmlFor={`${id}-scte35`}
									error={
										item.base64EncodedMetadata &&
										!encodingSupplementSchema.safeParse(item).success
											? t("vodSupplements.scte35PayloadInvalid")
											: undefined
									}
								>
									<Textarea
										id={`${id}-scte35`}
										spellCheck={false}
										maxLength={5464}
										value={item.base64EncodedMetadata}
										onChange={(event) =>
											onChange({
												...item,
												base64EncodedMetadata: event.target.value.trim(),
											})
										}
									/>
								</Field>
							</>
						) : item.kind === "BIF" ? (
							<BifFields
								id={id}
								item={item}
								renditions={renditions}
								onChange={onChange}
							/>
						) : (
							<CaptionSource
								id={id}
								item={item}
								state={state}
								onChange={onChange}
							/>
						)}
						{"filename" in item ? (
							<Field label={t("wizard.filename")} htmlFor={`${id}-filename`}>
								<Input
									id={`${id}-filename`}
									value={item.filename}
									onChange={(e) =>
										onChange({ ...item, filename: e.target.value })
									}
								/>
							</Field>
						) : null}
						{item.kind === "SCC_CONVERSION" ? (
							<SccFields id={`${id}-scc`} item={item} onChange={onChange} />
						) : item.kind === "CEA_SCC" ||
							item.kind === "CEA_SRT" ||
							item.kind === "BURN_IN_ASSA" ? (
							<EmbeddedOptions
								id={id}
								item={item}
								renditions={renditions}
								onChange={onChange}
							/>
						) : item.kind === "BIF" || item.kind === "SCTE35_TRIGGER" ? null : (
							<SidecarFields id={id} item={item} onChange={onChange} />
						)}
						{item.kind === "SCTE35_TRIGGER" ||
						("renditionKey" in item && item.kind !== "BIF") ? null : (
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<Field
									label={t("vodSupplements.folder")}
									htmlFor={`${id}-folder`}
									help={t("vodSupplements.folderHelp")}
									error={
										item.path === null ? t("editing.chooseOutput") : undefined
									}
								>
									<Input
										id={`${id}-folder`}
										value={item.path === "" ? "/" : (item.path ?? "")}
										onChange={(e) =>
											onChange({
												...item,
												path:
													e.target.value === "/"
														? ""
														: e.target.value || undefined,
											})
										}
									/>
								</Field>
								{outputKindHasAcl(state.output.kind) ? (
									<Field
										label={t("vodSupplements.access")}
										htmlFor={`${id}-acl`}
									>
										<SelectNative
											id={`${id}-acl`}
											value={
												item.acl === null ? "DEFAULT" : (item.acl ?? "INHERIT")
											}
											onChange={(e) =>
												onChange({
													...item,
													acl: ACL[e.target.value as keyof typeof ACL],
												})
											}
										>
											<option value="INHERIT">
												{t("vodSupplements.inherit")}
											</option>
											<option value="DEFAULT">{t("wizard.defaultApi")}</option>
											<option value="PRIVATE">
												{t("vodSupplements.private")}
											</option>
											<option value="PUBLIC_READ">
												{t("vodSupplements.publicRead")}
											</option>
										</SelectNative>
									</Field>
								) : null}
							</div>
						)}
						<RowRemoveButton
							label={t("common.deleteAria", { resource: type })}
							onClick={() =>
								onPatch({
									supplements: rows.filter((row) => row.key !== item.key),
								})
							}
						/>
					</fieldset>
				);
			})}
		</div>
	);
	return collapsible ? (
		<Collapsible summary={t(title)}>{content}</Collapsible>
	) : (
		<section aria-labelledby={`${baseId}-heading`}>{content}</section>
	);
}
