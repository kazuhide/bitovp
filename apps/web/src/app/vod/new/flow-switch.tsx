"use client";

import Link from "next/link";
import { useId } from "react";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";
import { VOD_FLOWS, type VodFlow, vodFlowHref } from "@/lib/vod-flow";

/**
 * The normal click switches the form in place. Each flow still has its own
 * address for bookmarks and opening a separate job in a new tab.
 */
export function VodFlowSwitch({
	flow,
	onChange,
}: {
	flow: VodFlow;
	onChange: (flow: VodFlow, trigger: HTMLAnchorElement) => void;
}) {
	const { t } = useT();
	const label = useId();
	return (
		<nav
			// Named by the text on screen, so it is read once and not twice.
			aria-labelledby={label}
			className="flex min-w-0 flex-col items-start gap-1.5"
		>
			<div className="flex items-center gap-1.5">
				<span id={label} className="font-medium text-sm text-zinc-300">
					{t("vodFlow.label")}
				</span>
				<InfoHint
					labelFor={t("vodFlow.label")}
					text={`${t("vodFlow.streamingHint")} ${t("vodFlow.fileHint")}`}
				/>
			</div>
			<div className="inline-flex flex-wrap gap-0.5 rounded-md border border-zinc-700 p-0.5">
				{VOD_FLOWS.map((candidate) => (
					<Link
						key={candidate}
						href={vodFlowHref(candidate)}
						aria-current={candidate === flow ? "page" : undefined}
						onClick={(event) => {
							if (
								event.metaKey ||
								event.ctrlKey ||
								event.shiftKey ||
								event.altKey
							)
								return;
							event.preventDefault();
							if (candidate !== flow) onChange(candidate, event.currentTarget);
						}}
						className={cn(
							"inline-flex h-7 items-center whitespace-nowrap rounded px-3 font-medium text-xs transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-2",
							candidate === flow
								? "bg-zinc-800 text-zinc-50"
								: "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200",
						)}
					>
						{t(`vodFlow.${candidate}`)}
					</Link>
				))}
			</div>
		</nav>
	);
}
