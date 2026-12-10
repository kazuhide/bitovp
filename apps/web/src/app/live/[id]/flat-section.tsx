import type { ReactNode } from "react";
import { SectionHeading } from "./section-card";

/* Always-open counterpart of SectionCard, retaining its heading, live summary, border, and section anchor. It allows direct navigation to operational information without requiring a disclosure click. */
export function FlatSection({
	id,
	title,
	summary,
	help,
	tone = "neutral",
	level = 2,
	children,
}: {
	id: string;
	title: string;
	/** One live line, right of the heading. Never a placeholder. */
	summary?: ReactNode;
	/**
	 * the same title-level help `SectionCard` carries,
	 * because the input endpoint is HOISTED into this frame before air — the
	 * one phase where an operator most needs to know what the section is.
	 */
	help?: string;
	/** Colours the summary only — the title stays legible in every state. */
	tone?: "neutral" | "ok" | "warn" | "error";
	/**
	 * the page grew a LAYER above the section (Operations,
	 * Programme, …), each an `h2`, so a section nested in one is an `h3`. The
	 * default stays `h2` for the phase leads, which sit directly under the
	 * page title with no layer between them. The landmark itself is unchanged
	 * — a VISIBLE heading names it either way, which is the property #126
	 * bought when it replaced `<summary>` with this frame.
	 */
	level?: 2 | 3;
	children: ReactNode;
}) {
	const hasBody = children != null;
	return (
		<section
			id={id}
			// aria-labelledby, not aria-label (review-260 #126 prep): the
			// visible h2 names the landmark AND stays in the screen reader's
			// heading navigation — the two things <details>/<summary> used to
			// provide natively.
			aria-labelledby={`${id}-h`}
			className="scroll-mt-6 rounded-md border border-zinc-800 bg-zinc-900/40"
		>
			<div
				className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2${hasBody ? " border-zinc-800 border-b" : ""}`}
			>
				<SectionHeading
					id={id}
					title={title}
					summary={summary}
					help={help}
					tone={tone}
					level={level}
				/>
			</div>
			{hasBody ? <div className="min-w-0 p-3 text-sm">{children}</div> : null}
		</section>
	);
}
