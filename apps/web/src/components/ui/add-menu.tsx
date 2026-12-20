"use client";

import { ChevronDown, Plus } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Button } from "./button";

type AddAction = {
	key: string;
	label: string;
	onSelect: () => void;
	disabled?: boolean;
};

export function AddMenu({
	label,
	actions,
	primary,
	disabled,
}: {
	label: string;
	actions: readonly AddAction[];
	primary?: AddAction;
	disabled?: boolean;
}) {
	return (
		<div className="inline-flex min-w-0 max-w-full items-stretch">
			{primary ? (
				<Button
					size="sm"
					variant="secondary"
					onClick={primary.onSelect}
					disabled={disabled || primary.disabled}
					className="h-auto min-h-8 min-w-0 whitespace-normal rounded-r-none py-1"
				>
					<Plus aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
					{primary.label}
				</Button>
			) : null}
			<DropdownMenu.Root>
				<DropdownMenu.Trigger asChild>
					{primary ? (
						<Button
							size="icon"
							variant="secondary"
							disabled={disabled}
							aria-label={label}
							className="h-auto min-h-8 shrink-0 rounded-l-none border-l-0"
						>
							<ChevronDown
								aria-hidden="true"
								className="h-3.5 w-3.5 shrink-0"
							/>
						</Button>
					) : (
						<Button
							size="sm"
							variant="secondary"
							disabled={disabled}
							className="h-auto min-h-8 min-w-0 whitespace-normal py-1"
						>
							<Plus aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
							{label}
							<ChevronDown
								aria-hidden="true"
								className="h-3.5 w-3.5 shrink-0"
							/>
						</Button>
					)}
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						align="end"
						sideOffset={4}
						collisionPadding={8}
						className="z-50 max-w-[calc(100vw-1rem)] min-w-40 rounded-md border border-zinc-700 bg-zinc-900 p-1 text-sm text-zinc-200 shadow-lg"
					>
						{actions.map(({ key, label, onSelect, disabled }) => (
							<DropdownMenu.Item
								key={key}
								onSelect={onSelect}
								disabled={disabled}
								className="cursor-default rounded px-3 py-2 outline-none data-disabled:opacity-40 data-highlighted:bg-zinc-800 data-highlighted:text-zinc-50"
							>
								{label}
							</DropdownMenu.Item>
						))}
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		</div>
	);
}
