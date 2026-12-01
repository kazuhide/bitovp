"use client";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { InfoHint } from "@/components/ui/info-hint";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { type Translator, useT } from "@/lib/i18n/context";
import { en } from "@/lib/i18n/messages/en";
import { cn } from "@/lib/utils";
import type {
	Bag,
	ManifestFieldName,
	ManifestResources,
	Spec,
} from "./manifest-detail-fields";
import { COMPACT_NUMBER_INPUT_CLASS, CodesInput } from "./wizard-fields";

function visible(field: Spec, value: Bag): boolean {
	if (value.positionMode)
		return (
			!["time", "segment", "keyframeKey"].includes(field.name) ||
			field.name ===
				(value.positionMode === "TIME"
					? "time"
					: value.positionMode === "SEGMENT"
						? "segment"
						: "keyframeKey")
		);
	if (
		["VTT", "SPRITE", "PROGRESSIVE_WEBM", "VIDEO", "CLOSED_CAPTIONS"].includes(
			String(value.type),
		)
	) {
		const type = value.type;
		if (field.name === "vttUrl") return type === "VTT";
		if (field.name === "spriteKey") return type === "SPRITE";
		if (["muxingKey", "drmKey", "dependencyMuxingKey"].includes(field.name))
			return type !== "VTT" && type !== "SPRITE";
		if (field.name === "forced") return type !== "VIDEO";
		if (
			field.name === "startSegmentNumber" ||
			field.name === "endSegmentNumber"
		)
			return type !== "VTT";
		if (field.name === "instreamId") return type === "CLOSED_CAPTIONS";
		if (field.name === "uri") return type === "VTT" || type === "VIDEO";
	}
	return true;
}
function patchField(
	fields: Spec[],
	value: Bag,
	name: ManifestFieldName,
	next: unknown,
): Bag {
	let result = { ...value, [name]: next };
	if (next === undefined) delete result[name];
	if (name === "positionMode") {
		for (const key of ["time", "segment", "keyframeKey"]) delete result[key];
		result = {
			...result,
			...(next === "TIME"
				? { time: 0 }
				: next === "SEGMENT"
					? { segment: 0 }
					: { keyframeKey: "" }),
		};
	}
	if (name === "type") {
		for (const key of [
			"muxingKey",
			"spriteKey",
			"drmKey",
			"dependencyMuxingKey",
			"vttUrl",
			"uri",
			"instreamId",
			"lang",
			"startSegmentNumber",
			"endSegmentNumber",
			"forced",
		])
			delete result[key];
		Object.assign(
			result,
			next === "VTT"
				? {
						vttUrl: "",
						...(fields.some((f) => f.name === "uri")
							? { uri: "subtitles.m3u8" }
							: { lang: "en" }),
					}
				: next === "SPRITE"
					? { spriteKey: "" }
					: {
							muxingKey: "",
							...(next === "VIDEO"
								? { uri: "video.m3u8" }
								: next === "CLOSED_CAPTIONS"
									? { instreamId: "CC1" }
									: {}),
						},
		);
	}
	return result;
}

function fieldLabel(field: Spec, t: Translator) {
	return t(field.labelKey ?? `manifestDetail.fields.${field.name}`);
}

export function ObjectFields({
	idBase,
	fields,
	value,
	onChange,
	resources,
	twoColumns = true,
}: {
	idBase: string;
	fields: Spec[];
	value: Bag;
	onChange: (value: Bag) => void;
	resources: ManifestResources;
	twoColumns?: boolean;
}) {
	const { t } = useT();
	return (
		<div
			className={
				twoColumns
					? "@min-[26rem]/wizard:grid-cols-2 grid min-w-0 items-start gap-3"
					: "flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3"
			}
		>
			{fields
				.filter((field) => visible(field, value))
				.map((field) => {
					const id = `${idBase}-${field.name}`;
					const current = value[field.name];
					const update = (next: unknown) =>
						onChange(patchField(fields, value, field.name, next));
					if (field.type === "object")
						return (
							<section
								key={field.name}
								aria-labelledby={`${id}-heading`}
								className={
									twoColumns
										? "col-span-full min-w-0 space-y-3 rounded-md border border-zinc-800 p-3"
										: "min-w-0 basis-full space-y-3 border-zinc-800 border-t pt-3"
								}
							>
								<div className="flex items-center gap-2">
									<h4
										id={`${id}-heading`}
										className="font-medium text-sm text-zinc-200"
									>
										{fieldLabel(field, t)}
									</h4>
									<InfoHint
										labelFor={fieldLabel(field, t)}
										text={t("manifestDetail.apiField", { name: field.name })}
									/>
								</div>
								<ObjectFields
									idBase={id}
									fields={field.fields ?? []}
									value={isBag(current) ? current : {}}
									onChange={(next) =>
										update(Object.keys(next).length ? next : undefined)
									}
									resources={resources}
									twoColumns={twoColumns}
								/>
							</section>
						);
					if (field.type === "rows")
						return (
							<FieldRows
								key={field.name}
								field={field}
								id={id}
								rows={Array.isArray(current) ? current.filter(isBag) : []}
								resources={resources}
								onChange={update}
								twoColumns={twoColumns}
							/>
						);
					if (field.type === "texts")
						return (
							<TextRows
								key={field.name}
								field={field}
								id={id}
								values={Array.isArray(current) ? current.filter(isString) : []}
								onChange={update}
							/>
						);
					return (
						<ManifestControl
							key={field.name}
							field={field}
							id={id}
							current={current}
							resources={resources}
							onChange={update}
							twoColumns={twoColumns}
						/>
					);
				})}
		</div>
	);
}

function ListHeader({
	field,
	id,
	length,
	onAdd,
}: {
	field: Spec;
	id: string;
	length: number;
	onAdd: () => void;
}) {
	const { t } = useT();
	const label = fieldLabel(field, t);
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
			<div className="flex items-center gap-2">
				<h4 id={`${id}-heading`} className="font-medium text-sm text-zinc-200">
					{label}
				</h4>
				<InfoHint
					labelFor={label}
					text={
						field.table
							? t("manifestDetail.apiFields", {
									names: [
										field.name,
										...(field.fields ?? []).map(({ name }) => name),
									].join(", "),
								})
							: t("manifestDetail.apiField", { name: field.name })
					}
				/>
			</div>
			<Button
				type="button"
				variant="secondary"
				size="sm"
				disabled={length >= 64}
				onClick={onAdd}
			>
				{t(field.addLabel ?? "manifestDetail.add")}
			</Button>
		</div>
	);
}

function TextRows({
	field,
	id,
	values,
	onChange,
}: {
	field: Spec;
	id: string;
	values: string[];
	onChange: (values: string[] | undefined) => void;
}) {
	const { t } = useT();
	const label = fieldLabel(field, t);
	return (
		<section
			aria-labelledby={`${id}-heading`}
			className="col-span-full min-w-0 basis-full space-y-2 border-zinc-800 border-t pt-3"
		>
			<ListHeader
				field={field}
				id={id}
				length={values.length}
				onAdd={() => onChange([...values, ""])}
			/>
			{values.map((text, index) => (
				<div key={index} className="flex min-w-0 items-start gap-2">
					<Textarea
						id={`${id}-${index}`}
						aria-label={`${label} ${index + 1}`}
						className="min-h-20"
						value={text}
						onChange={(event) =>
							onChange(
								values.map((item, i) =>
									i === index ? event.target.value : item,
								),
							)
						}
					/>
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
								values.length === 1
									? undefined
									: values.filter((_, i) => i !== index),
							)
						}
					>
						{t("manifestDetail.remove")}
					</Button>
				</div>
			))}
		</section>
	);
}

function FieldRows({
	field,
	id,
	rows,
	onChange,
	resources,
	twoColumns,
}: {
	field: Spec;
	id: string;
	rows: Bag[];
	onChange: (rows: Bag[] | undefined) => void;
	resources: ManifestResources;
	twoColumns: boolean;
}) {
	const { t } = useT();
	const label = fieldLabel(field, t);
	const fields = field.fields ?? [];
	const updateRow = (index: number, next: Bag) =>
		onChange(rows.map((row, i) => (i === index ? next : row)));
	const remove = (index: number) => (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			aria-label={t("manifestDetail.removeEntry", { label, number: index + 1 })}
			onClick={() =>
				onChange(
					rows.length === 1 ? undefined : rows.filter((_, i) => i !== index),
				)
			}
		>
			{t("manifestDetail.remove")}
		</Button>
	);
	const columns = field.table
		? fields.filter((item) => rows.some((row) => visible(item, row)))
		: [];
	return (
		<section
			aria-labelledby={`${id}-heading`}
			className="col-span-full min-w-0 basis-full space-y-2 border-zinc-800 border-t pt-3"
		>
			<ListHeader
				field={field}
				id={id}
				length={rows.length}
				onAdd={() => onChange([...rows, { ...field.initial }])}
			/>
			{rows.length > 0 &&
				(field.table ? (
					<div className="max-w-full overflow-x-auto rounded-md border border-zinc-800">
						<table
							className="min-w-max w-full text-left text-xs"
							aria-labelledby={`${id}-heading`}
						>
							<thead className="border-zinc-800 border-b bg-zinc-900/40 text-zinc-300">
								<tr>
									{columns.map((column) => (
										<th
											key={column.name}
											scope="col"
											className="px-2 py-2 font-medium"
											title={t("manifestDetail.apiField", {
												name: column.name,
											})}
										>
											{fieldLabel(column, t)}
										</th>
									))}
									<th scope="col" className="px-2 py-2">
										<span className="sr-only">
											{t("manifestDetail.remove")}
										</span>
									</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-zinc-800">
								{rows.map((row, index) => (
									<tr key={index}>
										{columns.map((column) => (
											<td
												key={column.name}
												className="min-w-28 px-2 py-1.5 align-top"
											>
												{visible(column, row) && (
													<ManifestControl
														field={column}
														id={`${id}-${index}-${column.name}`}
														current={row[column.name]}
														resources={resources}
														onChange={(next) =>
															updateRow(
																index,
																patchField(fields, row, column.name, next),
															)
														}
														compact
													/>
												)}
											</td>
										))}
										<td className="px-2 py-1.5 align-top">{remove(index)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : (
					rows.map((row, index) => (
						<div
							key={index}
							className="min-w-0 space-y-2 rounded-md border border-zinc-800 px-3 py-2.5"
						>
							<div className="flex justify-end">{remove(index)}</div>
							<ObjectFields
								idBase={`${id}-${index}`}
								fields={fields}
								value={row}
								resources={resources}
								onChange={(next) => updateRow(index, next)}
								twoColumns={twoColumns}
							/>
						</div>
					))
				))}
		</section>
	);
}

function ManifestControl({
	field,
	id,
	current,
	resources,
	onChange,
	compact = false,
	twoColumns = false,
}: {
	field: Spec;
	id: string;
	current: unknown;
	resources: ManifestResources;
	onChange: (value: unknown) => void;
	compact?: boolean;
	twoColumns?: boolean;
}) {
	const { t } = useT();
	const label = fieldLabel(field, t);
	const options = field.resource
		? resources[field.resource]
		: field.values?.map((value) => ({
				value,
				label: Object.hasOwn(en.manifestDetail.choices, value)
					? t(
							`manifestDetail.choices.${value as keyof typeof en.manifestDetail.choices}`,
						)
					: value,
			}));
	const shortText = ["language", "lang", "assocLanguage"].includes(field.name);
	const control =
		field.type === "lines" ? (
			<CodesInput
				id={id}
				value={Array.isArray(current) ? current.filter(isString) : undefined}
				placeholder={field.values?.join(", ") ?? ""}
				onChange={onChange}
			/>
		) : field.type === "boolean" || options ? (
			<SelectNative
				id={id}
				className={
					!compact && !twoColumns && !field.resource
						? "w-auto max-w-full"
						: undefined
				}
				value={current === undefined ? "" : String(current)}
				onChange={(event) => {
					const value = event.target.value;
					onChange(
						value === ""
							? undefined
							: field.type === "boolean"
								? value === "true"
								: value,
					);
				}}
			>
				<option value="">{t("manifestDetail.unset")}</option>
				{field.type === "boolean" ? (
					<>
						<option value="true">{t("streamConditions.yes")}</option>
						<option value="false">{t("streamConditions.no")}</option>
					</>
				) : (
					options?.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))
				)}
			</SelectNative>
		) : (
			<Input
				id={id}
				type={field.type === "number" ? "number" : "text"}
				className={
					!compact && !twoColumns && (field.type === "number" || shortText)
						? COMPACT_NUMBER_INPUT_CLASS
						: undefined
				}
				step={field.type === "number" ? "any" : undefined}
				value={
					typeof current === "string" || typeof current === "number"
						? current
						: ""
				}
				onChange={(event) => {
					const value = event.target.value;
					onChange(
						value === ""
							? undefined
							: field.type === "number"
								? Number(value)
								: value,
					);
				}}
			/>
		);
	if (compact)
		return (
			<>
				<label htmlFor={id} className="sr-only">
					{label}
				</label>
				{control}
			</>
		);
	return (
		<div
			className={cn(
				"min-w-0 max-w-full",
				!twoColumns &&
					(field.resource ||
						field.type === "lines" ||
						(!shortText &&
							field.type !== "number" &&
							field.type !== "boolean" &&
							!options)) &&
					"grow basis-64",
			)}
		>
			<Field
				label={label}
				htmlFor={id}
				tooltip={t("manifestDetail.apiField", { name: field.name })}
				hint={
					field.name === "vttUrl" ? t("manifestDetail.publicVttUrl") : undefined
				}
			>
				{control}
			</Field>
		</div>
	);
}

function isBag(value: unknown): value is Bag {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}
