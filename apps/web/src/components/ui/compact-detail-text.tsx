"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";
import { DetailPopover } from "./detail-popover";

export function CompactDetailText({
	as: Text = "span",
	label,
	value,
}: {
	as?: "h1" | "span";
	label: string;
	value: string;
}) {
	const { t } = useT();
	const containerRef = useRef<HTMLDivElement>(null);
	const valueRef = useRef<HTMLElement>(null);
	const bindValue = useCallback((element: HTMLElement | null) => {
		valueRef.current = element;
	}, []);
	const [clipped, setClipped] = useState(false);
	useEffect(() => {
		const container = containerRef.current;
		const element = valueRef.current;
		if (!container || !element) return;
		// Compare to the entire row. The disclosure reducing the text's own
		// width must not keep it visible after the complete value fits again.
		const measure = () => {
			if (element.textContent === value)
				setClipped(element.scrollWidth > container.clientWidth);
		};
		measure();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", measure);
			return () => window.removeEventListener("resize", measure);
		}
		const observer = new ResizeObserver(measure);
		observer.observe(container);
		return () => observer.disconnect();
	}, [value]);

	return (
		<div
			ref={containerRef}
			className="flex min-w-0 max-w-full items-center gap-2"
		>
			<Text
				ref={bindValue}
				className={cn(
					"min-w-0 truncate",
					Text === "h1" && "font-semibold text-xl text-zinc-50",
				)}
			>
				{value}
			</Text>
			{clipped ? (
				<span className="shrink-0 whitespace-nowrap text-xs text-zinc-400">
					<DetailPopover
						summary={t(Text === "h1" ? "common.fullName" : "common.showAll")}
						label={label}
					>
						<p className="max-w-[min(24rem,calc(100vw-3.5rem))] select-text whitespace-pre-wrap wrap-anywhere text-sm">
							{value}
						</p>
					</DetailPopover>
				</span>
			) : null}
		</div>
	);
}
