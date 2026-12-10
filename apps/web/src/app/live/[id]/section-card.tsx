"use client";

import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { InfoHint } from "@/components/ui/info-hint";

/**
 * Choose the control that presents title-level help.
 *
 * One sentence → `InfoHint` (hover + keyboard focus + tap; the body is the
 * trigger's accessible description). Two or more → `HelpOverlay` (click/tap
 * + Enter/Space; Escape closes and returns focus to the trigger). A sentence
 * is counted by its terminator (。．.!?！？); a single sentence past 100 code
 * points is treated as long too, because the hint box is one line wide.
 */
export function helpKind(text: string): "short" | "long" {
	const terminators = text.match(/[。．.!?！？]/g)?.length ?? 0;
	return terminators >= 2 || [...text].length >= 100 ? "long" : "short";
}

/* The help control accessible name includes the section title so screen-reader users know what it explains before opening it. */
export function SectionHelp({ title, help }: { title: string; help: string }) {
	return helpKind(help) === "short" ? (
		<InfoHint text={help} labelFor={title} />
	) : (
		<HelpOverlay labelFor={title}>{help}</HelpOverlay>
	);
}

type SectionHeadingProps = {
	id: string;
	title: string;
	summary?: ReactNode;
	help?: string;
	tone?: "neutral" | "ok" | "warn" | "error";
	level?: 2 | 3 | 4;
};

const SUMMARY_TONE = {
	neutral: "text-zinc-500",
	ok: "text-emerald-400",
	warn: "text-amber-400",
	error: "text-red-400",
} as const;

export function SectionHeading({
	id,
	title,
	summary,
	help,
	tone = "neutral",
	level = 2,
}: SectionHeadingProps) {
	const Heading = level === 4 ? "h4" : level === 3 ? "h3" : "h2";
	return (
		<>
			<Heading
				id={`${id}-h`}
				tabIndex={-1}
				data-live-text="section-title"
				className="min-w-0 max-w-full wrap-anywhere font-medium text-sm text-zinc-200 outline-hidden focus-visible:ring-2 focus-visible:ring-zinc-400"
			>
				{title}
			</Heading>
			{help ? <SectionHelp title={title} help={help} /> : null}
			{summary ? (
				<span
					data-live-text="summary"
					className={`ml-auto min-w-0 max-w-full wrap-anywhere text-right text-xs ${SUMMARY_TONE[tone]}`}
				>
					{summary}
				</span>
			) : null}
		</>
	);
}

/* A collapsed section retains a live summary. Native details provides keyboard and screen-reader behavior. Local open state follows defaultOpen only toward opening: changing lifecycle hints must not close an operator-opened section, while a critical alert arriving after initial load must still open its section. */
export function SectionCard({
	id,
	title,
	summary,
	help,
	restriction,
	tone = "neutral",
	defaultOpen = false,
	level = 2,
	children,
	onOpenChange,
}: SectionHeadingProps & {
	/** An unavailable operation keeps its usual closed heading and explains why inside. */
	restriction?: string;
	defaultOpen?: boolean;
	children: ReactNode;
	onOpenChange?: (open: boolean) => void;
}) {
	const [open, setOpen] = useState(defaultOpen);
	// One-directional: becoming the answer opens the card; ceasing to be it
	// does NOT close it (review-234's refinement — closing under the operator
	// is the defect this whole component has now failed twice).
	useEffect(() => {
		if (defaultOpen) {
			setOpen(true);
		}
	}, [defaultOpen]);
	useEffect(() => {
		onOpenChange?.(open);
	}, [open, onOpenChange]);
	return (
		<details
			id={id}
			open={open}
			onToggle={(event) => setOpen(event.currentTarget.open)}
			className="group scroll-mt-6 rounded-md border border-zinc-800 bg-zinc-900/40 open:bg-zinc-900/60"
		>
			<summary
				data-live-disclosure-heading="section"
				className="relative flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 py-2 pr-3 pl-8 hover:bg-zinc-800/50"
			>
				<ChevronRight
					aria-hidden
					className="pointer-events-none absolute top-2.75 left-3 size-3.5 text-zinc-500 transition-transform group-open:rotate-90"
				/>
				{/* A heading inside the summary (review-260 126-A3): FlatSection
				 * made 13 sections heading-navigable; without this the two folds
				 * silently vanish from that navigation.
				 *
				 * The heading uses the `${id}-h` id and `tabIndex={-1}` its flat
				 * sibling already needed, so a jump lands on the same thing in
				 * both frames. Inside `<summary>` it is always rendered, open or
				 * closed, so a rail link to a CLOSED section still hands focus
				 * to a visible heading — and the operator can open it with the
				    Enter their focus is now one Tab away from. */}
				<SectionHeading
					id={id}
					title={title}
					summary={summary}
					help={help}
					tone={tone}
					level={level}
				/>
			</summary>
			<div
				data-live-disclosure-body
				className="min-w-0 wrap-anywhere border-zinc-800 border-t p-3 text-sm"
			>
				{restriction ? (
					<fieldset disabled className="min-w-0 space-y-2">
						<p className="text-xs text-zinc-400">{restriction}</p>
						{children}
					</fieldset>
				) : (
					children
				)}
			</div>
		</details>
	);
}
