"use client";

import { Check } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useFieldDescription } from "./field-description";
import { HelpOverlay } from "./help-overlay";

/** One boolean choice. Grouped choices and number-plus-toggle rows own their labels. */
export function CheckboxField({
	id,
	label,
	help,
	hint,
	error,
	checked,
	disabled,
	onChange,
	"aria-label": accessibleName,
}: {
	id: string;
	label: string;
	help?: ReactNode;
	hint?: ReactNode;
	error?: ReactNode;
	checked: boolean;
	disabled?: boolean;
	onChange: (checked: boolean) => void;
	"aria-label"?: string;
}) {
	const description = useId();
	const describedBy = useFieldDescription(
		id,
		error || hint ? description : undefined,
	);
	return (
		<div className="min-w-0 space-y-1">
			<div className="flex items-start gap-1.5">
				<label
					htmlFor={id}
					className="flex min-h-6 min-w-0 cursor-pointer items-start gap-2 py-0.5 text-sm text-zinc-300 has-disabled:cursor-default has-disabled:text-zinc-500"
				>
					<span className="relative mt-0.5 flex size-4 shrink-0">
						<input
							id={id}
							type="checkbox"
							aria-label={accessibleName}
							checked={checked}
							disabled={disabled}
							aria-invalid={error ? true : undefined}
							aria-describedby={describedBy}
							onChange={(event) => onChange(event.currentTarget.checked)}
							className="peer size-4 cursor-pointer appearance-none rounded-sm border border-control-edge bg-zinc-900 checked:border-emerald-400 checked:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:outline-offset-2 disabled:cursor-default forced-colors:appearance-auto"
						/>
						<Check
							aria-hidden="true"
							className="pointer-events-none absolute inset-0 hidden size-4 stroke-3 text-zinc-950 peer-checked:block forced-colors:peer-checked:hidden"
						/>
					</span>
					<span className="min-w-0 wrap-anywhere">{label}</span>
				</label>
				{help ? (
					<span className="mt-1 inline-flex shrink-0">
						<HelpOverlay labelFor={label}>{help}</HelpOverlay>
					</span>
				) : null}
			</div>
			{error ? (
				<div
					id={description}
					className="ml-6 text-red-400 text-xs"
					role="alert"
				>
					{error}
				</div>
			) : hint ? (
				<div id={description} className="ml-6 text-xs text-zinc-500">
					{hint}
				</div>
			) : null}
		</div>
	);
}
