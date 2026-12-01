"use client";

import {
	type EncodingCustomData,
	type EncodingCustomDataValue,
	encodingCustomDataSchema,
	isEncodingCustomDataKey,
} from "@bitovp/core";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldRowAction } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";

const VALUE_TYPES = ["string", "number", "boolean", "null", "json"] as const;
type ValueType = (typeof VALUE_TYPES)[number];

type FieldDraft = {
	originalKey?: string;
	key: string;
	type: ValueType;
	text: string;
};

function toFieldDraft(key: string, value: EncodingCustomDataValue): FieldDraft {
	const type = value === null ? "null" : typeof value;
	return {
		originalKey: key,
		key,
		type: type === "object" ? "json" : (type as ValueType),
		text: typeof value === "string" ? value : JSON.stringify(value),
	};
}

function readValue(draft: FieldDraft): EncodingCustomDataValue | undefined {
	switch (draft.type) {
		case "string":
			return draft.text;
		case "boolean":
			return draft.text === "true";
		case "null":
			return null;
		case "number": {
			const value = Number(draft.text);
			return draft.text.trim() && Number.isFinite(value) ? value : undefined;
		}
		case "json":
			try {
				return JSON.parse(draft.text);
			} catch {
				return undefined;
			}
	}
}

const INITIAL_VALUE: Record<ValueType, string> = {
	string: "",
	number: "",
	boolean: "false",
	null: "",
	json: "{}",
};

export function EncodingCustomDataEditor({
	value,
	onChange,
}: {
	value?: EncodingCustomData;
	onChange: (value: EncodingCustomData | undefined) => void;
}) {
	const { t } = useT();
	const id = useId();
	const addButton = useRef<HTMLButtonElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const [expanded, setExpanded] = useState(false);
	const [draft, setDraft] = useState<FieldDraft | null>(null);
	const [error, setError] = useState<MessageKey>();
	const entries = Object.entries(value ?? {});
	const editing = draft !== null;
	useEffect(() => {
		if (editing) {
			document.getElementById(`${id}-key`)?.focus();
		} else if (trigger.current) {
			(trigger.current.isConnected
				? trigger.current
				: addButton.current
			)?.focus();
			trigger.current = null;
		}
	}, [editing, id]);

	const patch = (partial: Partial<FieldDraft>) => {
		setDraft((current) => (current ? { ...current, ...partial } : current));
		setError(undefined);
	};
	const open = (next: FieldDraft, button: HTMLButtonElement) => {
		trigger.current = button;
		setExpanded(true);
		setDraft(next);
		setError(undefined);
	};
	const save = () => {
		if (!draft) return;
		if (!draft.key.trim()) {
			setError("encodingCustomData.keyRequired");
			return;
		}
		if (!isEncodingCustomDataKey(draft.key)) {
			setError("encodingCustomData.reservedKey");
			return;
		}
		if (
			draft.key !== draft.originalKey &&
			Object.hasOwn(value ?? {}, draft.key)
		) {
			setError("encodingCustomData.duplicateKey");
			return;
		}
		const fieldValue = readValue(draft);
		const nextEntries = entries.filter(([key]) => key !== draft.originalKey);
		const next = encodingCustomDataSchema.safeParse(
			Object.fromEntries([...nextEntries, [draft.key, fieldValue]]),
		);
		if (!next.success) {
			setError("encodingCustomData.invalidValue");
			return;
		}
		onChange(next.data);
		setDraft(null);
	};
	const keyError =
		error && error !== "encodingCustomData.invalidValue" ? t(error) : undefined;
	const valueError =
		error === "encodingCustomData.invalidValue" ? t(error) : undefined;
	return (
		<section aria-labelledby={`${id}-heading`} className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<h3 id={`${id}-heading`} className="font-medium text-sm">
					<button
						type="button"
						className="inline-flex items-center gap-1.5 rounded px-1 py-1.5 text-zinc-200 hover:bg-zinc-900 focus-visible:outline-2 focus-visible:outline-emerald-500 disabled:opacity-50"
						aria-expanded={expanded}
						aria-controls={`${id}-fields`}
						disabled={editing}
						onClick={() => setExpanded(!expanded)}
					>
						<ChevronDown
							aria-hidden
							className={`h-3.5 w-3.5 ${expanded ? "" : "-rotate-90"}`}
						/>
						{t("encodingCustomData.titleCount", { count: entries.length })}
					</button>
				</h3>
				<Button
					ref={addButton}
					type="button"
					size="sm"
					variant="secondary"
					disabled={editing}
					onClick={(event) =>
						open({ key: "", type: "string", text: "" }, event.currentTarget)
					}
				>
					{t("encodingCustomData.add")}
				</Button>
			</div>
			<div id={`${id}-fields`} hidden={!expanded} className="space-y-2">
				{entries.length > 0 ? (
					<ul className="divide-y divide-zinc-800 rounded-md border border-zinc-800">
						{entries.map(([key, entryValue]) => (
							<li
								key={key}
								className="flex min-w-0 items-center gap-2 px-2 py-1"
							>
								<div className="min-w-0 flex-1">
									<div className="truncate font-medium text-sm" title={key}>
										{key}
									</div>
									<div className="truncate text-xs text-zinc-400">
										{JSON.stringify(entryValue)}
									</div>
								</div>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									aria-label={`${t("common.edit")} ${key}`}
									disabled={editing}
									onClick={(event) =>
										open(toFieldDraft(key, entryValue), event.currentTarget)
									}
								>
									{t("common.edit")}
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									aria-label={`${t("encodingCustomData.remove")} ${key}`}
									disabled={editing}
									onClick={() => {
										const remaining = entries.filter(
											([entryKey]) => entryKey !== key,
										);
										onChange(
											remaining.length
												? Object.fromEntries(remaining)
												: undefined,
										);
										addButton.current?.focus();
									}}
								>
									{t("encodingCustomData.remove")}
								</Button>
							</li>
						))}
					</ul>
				) : null}
				{draft ? (
					<div className="grid grid-cols-1 items-start gap-3 rounded-md border border-zinc-800 px-3 py-2 md:grid-cols-[minmax(0,1fr)_minmax(7rem,0.55fr)_minmax(0,1.25fr)_auto]">
						<Field
							label={t("encodingCustomData.key")}
							htmlFor={`${id}-key`}
							error={keyError}
						>
							<Input
								id={`${id}-key`}
								value={draft.key}
								aria-invalid={!!keyError}
								onChange={(event) => patch({ key: event.target.value })}
							/>
						</Field>
						<Field label={t("encodingCustomData.type")} htmlFor={`${id}-type`}>
							<SelectNative
								id={`${id}-type`}
								value={draft.type}
								onChange={(event) => {
									const type = event.target.value as ValueType;
									patch({ type, text: INITIAL_VALUE[type] });
								}}
							>
								{VALUE_TYPES.map((type) => (
									<option key={type} value={type}>
										{t(`encodingCustomData.types.${type}`)}
									</option>
								))}
							</SelectNative>
						</Field>
						{draft.type !== "null" ? (
							<Field
								label={t("encodingCustomData.value")}
								htmlFor={`${id}-value`}
								error={valueError}
							>
								{draft.type === "boolean" ? (
									<SelectNative
										id={`${id}-value`}
										value={draft.text}
										onChange={(event) => patch({ text: event.target.value })}
									>
										<option value="false">
											{t("encodingCustomData.booleanNo")}
										</option>
										<option value="true">
											{t("encodingCustomData.booleanYes")}
										</option>
									</SelectNative>
								) : draft.type === "json" ? (
									<Textarea
										id={`${id}-value`}
										value={draft.text}
										aria-invalid={!!valueError}
										onChange={(event) => patch({ text: event.target.value })}
									/>
								) : (
									<Input
										id={`${id}-value`}
										type={draft.type === "number" ? "number" : "text"}
										value={draft.text}
										aria-invalid={!!valueError}
										onChange={(event) => patch({ text: event.target.value })}
									/>
								)}
							</Field>
						) : (
							<div aria-hidden="true" className="hidden md:block" />
						)}
						<FieldRowAction>
							<div className="flex flex-wrap justify-end gap-2">
								<Button
									type="button"
									variant="secondary"
									onClick={() => setDraft(null)}
								>
									{t("common.cancel")}
								</Button>
								<Button type="button" onClick={save}>
									{t("common.save")}
								</Button>
							</div>
						</FieldRowAction>
					</div>
				) : null}
			</div>
		</section>
	);
}
