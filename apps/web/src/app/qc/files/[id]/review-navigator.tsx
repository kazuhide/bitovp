"use client";

import {
	AudioLines,
	ChevronDown,
	ChevronUp,
	FileSearch,
	Film,
} from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useNamespace, useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import type { FileQcFindingItem } from "../file-qc-shared";
import { clock } from "./review-clock";
import { findingLabel } from "./review-label";

function revealSelected(row: HTMLLIElement) {
	const node = row.parentElement;
	if (!node) return;
	const reveal = () => {
		const edge = node.getBoundingClientRect();
		const bounds = row.getBoundingClientRect();
		if (bounds.top < edge.top) node.scrollTop += bounds.top - edge.top;
		else if (bounds.bottom > edge.bottom)
			node.scrollTop += bounds.bottom - edge.bottom;
	};
	reveal();
	// The preview and navigator share a grid row. Closing a video or
	// changing language can shrink the list after selection.
	if (typeof ResizeObserver === "undefined") return;
	const observer = new ResizeObserver(reveal);
	observer.observe(node);
	observer.observe(row);
	return () => observer.disconnect();
}

export function ReviewNavigator({
	items,
	selected,
	select,
	severity,
	filter,
	more,
	hasFindings,
	jobId,
	organizationId,
	expand,
	onlyOpen,
	toggleOpen,
	priority,
	onPriority,
}: {
	items: FileQcFindingItem[];
	selected?: FileQcFindingItem;
	select: (item: FileQcFindingItem) => void;
	severity: string;
	filter: (severity: string) => void;
	more?: ReactNode;
	hasFindings: boolean;
	jobId: string;
	organizationId?: string;
	expand: ReactNode;
	onlyOpen: boolean;
	toggleOpen: () => void;
	priority: boolean;
	onPriority: () => void;
}) {
	const { t, locale } = useT();
	const labelsByRule = useNamespace("fileQc").studio.rule;
	const list = useRef<HTMLUListElement>(null);
	const index = selected ? items.indexOf(selected) : -1;
	// Filtering can move the same row without resizing either element.
	useLayoutEffect(() => {
		if (!selected) return;
		const row = list.current?.children[index];
		if (row instanceof HTMLLIElement) return revealSelected(row);
	}, [index, selected]);
	// A filter always selects the first result, even if the previous
	// selection was already first and only the scroll offset changed.
	function resetScroll() {
		if (list.current) list.current.scrollTop = 0;
	}
	function navigate(next: number, focus = false) {
		const item = items[next];
		if (!item) return;
		select(item);
		const button = list.current?.children[next]?.querySelector("button");

		if (focus) button?.focus();
	}
	return (
		<div className="flex min-w-0 flex-col bg-zinc-900">
			<header className="flex flex-wrap items-center justify-between gap-2 border-zinc-800 border-b px-3 py-2">
				<h2 className="font-semibold text-sm text-zinc-100">
					{t("fileQc.findings")}
				</h2>
				<div className="flex items-center gap-1">
					<span className="mr-1 text-xs text-zinc-300 tabular-nums">
						{index + 1} / {items.length}
						{more ? "+" : ""}
					</span>
					<Button
						variant="secondary"
						size="icon"
						disabled={index <= 0}
						aria-label={t("fileQc.studio.previous")}
						onClick={() => navigate(index - 1)}
					>
						<ChevronUp size={16} aria-hidden />
					</Button>
					<Button
						variant="secondary"
						size="icon"
						disabled={index < 0 || index === items.length - 1}
						aria-label={t("fileQc.studio.next")}
						onClick={() => navigate(index + 1)}
					>
						<ChevronDown size={16} aria-hidden />
					</Button>
					{expand}
				</div>
			</header>
			{hasFindings ? (
				<div className="flex flex-wrap items-center gap-2 p-2">
					<button
						type="button"
						aria-pressed={priority}
						className="h-8 rounded-md border border-zinc-700 px-2 text-xs text-zinc-300 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-300 aria-pressed:border-emerald-500 aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
						onClick={() => {
							resetScroll();
							onPriority();
						}}
					>
						{locale === "ja" ? "優先順" : "Priority"}
					</button>
					<SelectNative
						value={severity}
						className="h-8 w-auto min-w-0 flex-1 py-0 text-xs"
						aria-label={t("fileQc.filterSeverity")}
						onChange={(e) => {
							resetScroll();
							filter(e.target.value);
						}}
					>
						<option value="">{t("fileQc.allSeverities")}</option>
						{(["FATAL", "ERROR", "WARN", "INFO"] as const).map((value) => (
							<option key={value} value={value}>
								{t(`fileQc.severity.${value}`)}
							</option>
						))}
					</SelectNative>
					<button
						type="button"
						aria-pressed={onlyOpen}
						onClick={() => {
							resetScroll();
							toggleOpen();
						}}
						className="h-8 rounded-md border border-zinc-700 px-2 text-xs text-zinc-300 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-300 aria-pressed:border-emerald-500 aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
					>
						{t("fileQc.studio.openOnly")}
					</button>
				</div>
			) : null}
			<ul
				aria-label={t("fileQc.studio.findings")}
				ref={list}
				className="max-h-72 min-h-24 flex-1 divide-y divide-zinc-800 overflow-auto lg:max-h-none lg:basis-0"
			>
				{items.map((item, i) => {
					const Icon = item.category.startsWith("AUDIO")
						? AudioLines
						: item.category.startsWith("VIDEO")
							? Film
							: FileSearch;
					return (
						<li key={item.id}>
							<button
								type="button"
								aria-pressed={item === selected}
								className="flex w-full items-start gap-2 border-transparent border-l-2 px-3 py-2 text-left text-zinc-300 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-300 aria-pressed:border-emerald-300 aria-pressed:bg-emerald-950/60"
								onKeyDown={(e) => {
									if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
									e.preventDefault();
									navigate(i + (e.key === "ArrowDown" ? 1 : -1), true);
								}}
								onClick={() => select(item)}
							>
								<span
									className="relative mt-0.5 flex h-9 w-14 shrink-0 items-center justify-center overflow-hidden rounded border border-zinc-800 bg-zinc-950 text-zinc-400"
									aria-hidden
								>
									<Icon size={17} />
									{item.hasEvidenceThumbnail &&
									organizationId &&
									items.length > 1 &&
									i < 8 ? (
										// biome-ignore lint/performance/noImgElement: organization-bound, private evidence.
										<img
											alt=""
											loading="lazy"
											className="absolute inset-0 size-full object-cover"
											src={bindPassiveRequestUrl(
												`/api/file-qc/jobs/${jobId}/findings/${item.id}/thumbnail`,
												organizationId,
											)}
											onError={(e) => {
												e.currentTarget.hidden = true;
											}}
										/>
									) : null}
								</span>
								<span className="min-w-0 flex-1">
									<span className="flex flex-wrap items-center justify-between gap-1">
										<span className="font-mono text-xs tabular-nums">
											{item.startSec != null
												? clock(item.startSec * 1000)
												: t("fileQc.studio.global")}
										</span>
										<Badge
											tone={
												item.ignoredByRegion || item.severity === "INFO"
													? "neutral"
													: item.severity === "WARN"
														? "warn"
														: "error"
											}
										>
											{item.ignoredByRegion
												? t("fileQc.ignored")
												: t(`fileQc.severity.${item.severity}`)}
										</Badge>
									</span>
									<span className="wrap-anywhere mt-0.5 block font-medium text-sm text-zinc-100">
										{findingLabel(item, labelsByRule)}
									</span>
									{item.reviewStatus !== "OPEN" ? (
										<span className="text-xs text-zinc-400">
											{t(`fileQc.review.${item.reviewStatus}`)}
										</span>
									) : null}
								</span>
							</button>
						</li>
					);
				})}
			</ul>
			{!items.length ? (
				<p className="p-3 text-sm text-zinc-400">
					{t(hasFindings ? "fileQc.noMatchingFindings" : "fileQc.noFindings")}
				</p>
			) : null}
			{more ? (
				<div className="flex flex-wrap items-center justify-between gap-2 p-2 text-xs text-zinc-400">
					{t("fileQc.studio.more")}
					{more}
				</div>
			) : null}
		</div>
	);
}
