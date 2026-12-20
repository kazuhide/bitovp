"use client";

import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { HelpOverlay } from "./help-overlay";

/** Native disclosure, with optional one-time mounting of expensive controls. */
export function Collapsible({
	id,
	summary,
	help,
	children,
	deferContent = false,
	initialOpen = false,
	open,
	onOpenChange,
	expandOnError = false,
}: {
	id?: string;
	summary: string;
	help?: ReactNode;
	children: ReactNode;
	deferContent?: boolean;
	initialOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Open on a new error, without re-opening on every edit or closing on correction. */
	expandOnError?: boolean;
}) {
	const [expanded, setExpanded] = useState(initialOpen || expandOnError);
	const isOpen = open ?? expanded;
	const [activated, setActivated] = useState(isOpen);
	useEffect(() => {
		if (expandOnError) setExpanded(true);
	}, [expandOnError]);
	useEffect(() => {
		if (isOpen && deferContent) setActivated(true);
	}, [isOpen, deferContent]);
	return (
		<details
			id={id}
			className="rounded-md border border-control-edge bg-zinc-900/40 open:[&>summary>svg]:rotate-90"
			open={isOpen}
			onToggle={(event) => {
				if (event.target !== event.currentTarget) return;
				const next = event.currentTarget.open;
				if (next === isOpen) return;
				if (open === undefined) setExpanded(next);
				onOpenChange?.(next);
			}}
		>
			<summary className="flex items-start gap-1.5 cursor-pointer select-none wrap-anywhere rounded-md px-3 py-2 font-medium text-xs text-zinc-300 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:outline-offset-2">
				<ChevronRight aria-hidden="true" className="size-4 shrink-0" />
				{summary}
				{help ? (
					<span className="inline-flex shrink-0">
						<HelpOverlay labelFor={summary}>{help}</HelpOverlay>
					</span>
				) : null}
			</summary>
			{!deferContent || isOpen || activated ? (
				<div className="space-y-3 border-zinc-800 border-t p-3">{children}</div>
			) : null}
		</details>
	);
}
