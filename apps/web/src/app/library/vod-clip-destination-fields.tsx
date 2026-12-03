"use client";

import {
	type VodClipDestinationInput,
	type VodClipDestinationOptions,
	vodClipObjectKey,
} from "@bitovp/core";
import { useId } from "react";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { vodClipCopy } from "./vod-clip-copy";

function outputKey(output: Pick<VodClipDestinationInput, "kind" | "id">) {
	return `${output.kind}:${output.id}`;
}

export function VodClipDestinationFields({
	options,
	value,
	disabled,
	onChange,
}: {
	options: VodClipDestinationOptions;
	value: VodClipDestinationInput | null;
	disabled: boolean;
	onChange(value: VodClipDestinationInput): void;
}) {
	const { locale } = useT();
	const copy = vodClipCopy[locale];
	const id = useId();
	const output = options.outputs.find(
		(option) => option.id === value?.id && option.kind === value.kind,
	);
	const credentials = options.credentials.filter(
		(credential) => credential.kind === output?.kind,
	);
	const credential = credentials.find(({ id }) => id === value?.credentialId);
	const prefix = value?.prefix ?? "";

	return (
		<fieldset className="space-y-2" disabled={disabled}>
			<legend className="sr-only">{copy.destination}</legend>
			<p className="break-words text-xs text-zinc-400">
				{copy.account}{" "}
				<span className="font-medium text-zinc-200">{options.accountName}</span>
			</p>
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={copy.output} htmlFor={`${id}-output`}>
					<SelectNative
						id={`${id}-output`}
						value={output ? outputKey(output) : ""}
						onChange={(event) => {
							const selected = options.outputs.find(
								(option) => outputKey(option) === event.target.value,
							);
							if (!selected) return;
							onChange({
								id: selected.id,
								kind: selected.kind,
								credentialId:
									selected.kind === value?.kind ? value.credentialId : "",
								prefix,
							});
						}}
					>
						<option value="" disabled>
							{copy.chooseOutput}
						</option>
						{options.outputs.map((option) => (
							<option key={outputKey(option)} value={outputKey(option)}>
								{option.label}
								{option.bucket && option.bucket !== option.label
									? ` · ${option.bucket}`
									: ""}
							</option>
						))}
					</SelectNative>
				</Field>
				<Field label={copy.credential} htmlFor={`${id}-credential`}>
					<SelectNative
						id={`${id}-credential`}
						value={credential?.id ?? ""}
						disabled={!output}
						onChange={(event) => {
							if (value)
								onChange({ ...value, credentialId: event.target.value });
						}}
					>
						<option value="" disabled>
							{copy.chooseCredential}
						</option>
						{credentials.map((option) => (
							<option key={option.id} value={option.id}>
								{option.label}
							</option>
						))}
					</SelectNative>
				</Field>
				<Field
					label={copy.prefix}
					htmlFor={`${id}-prefix`}
					error={
						prefix && (!prefix.trim() || !vodClipObjectKey(prefix))
							? copy.invalidPrefix
							: undefined
					}
				>
					<Input
						id={`${id}-prefix`}
						value={prefix}
						disabled={!output}
						onChange={(event) => {
							if (value) onChange({ ...value, prefix: event.target.value });
						}}
					/>
				</Field>
			</div>
		</fieldset>
	);
}
