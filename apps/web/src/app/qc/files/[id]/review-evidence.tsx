"use client";

import {
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Film,
	ImageOff,
	SplitSquareHorizontal,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useNamespace, useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import {
	type FileQcFindingItem,
	fileQcPlaybackRange,
	type fileQcPlaybackVideo,
} from "../file-qc-shared";
import { clock, intervalOf } from "./review-clock";
import { evidenceDurationMs } from "./review-coverage";
import { findingLabel } from "./review-label";

const pageSize = 6;

export function timedEvidence(items: FileQcFindingItem[]) {
	const rows = items
		.flatMap((item) => {
			if (!item.hasEvidenceThumbnail) return [];
			const interval = intervalOf(item, Number.MAX_SAFE_INTEGER);
			return interval ? [{ ...interval, item }] : [];
		})
		.sort((a, b) => a.from - b.from);
	return { rows, total: evidenceDurationMs(rows) };
}

function Still({ src }: { src: string }) {
	const { t } = useT();
	const [state, setState] = useState<"loading" | "loaded" | "failed">(
		"loading",
	);
	return (
		<span className="relative flex aspect-video w-full items-center justify-center bg-zinc-800">
			{state === "failed" ? (
				<span className="flex flex-col items-center gap-1 text-xs text-zinc-200">
					<ImageOff size={16} aria-hidden />
					{t("fileQc.evidence.failed")}
				</span>
			) : (
				<>
					{state === "loading" ? (
						<Film size={16} aria-hidden className="text-zinc-400" />
					) : null}
					{/* biome-ignore lint/performance/noImgElement: organization-bound, private evidence. */}
					<img
						alt=""
						className="absolute inset-0 size-full bg-black object-contain"
						hidden={state !== "loaded"}
						src={src}
						onLoad={() => setState("loaded")}
						onError={() => setState("failed")}
					/>
				</>
			)}
		</span>
	);
}

export function ReviewEvidence({
	evidence: { rows, total },
	duration,
	selected,
	select,
	compareVideo,
	onCompare,
	jobId,
	organizationId,
	open,
	toggle,
}: {
	evidence: ReturnType<typeof timedEvidence>;
	duration: number;
	selected?: FileQcFindingItem;
	select: (item: FileQcFindingItem) => void;
	compareVideo: ReturnType<typeof fileQcPlaybackVideo>;
	onCompare: (item: FileQcFindingItem) => void;
	jobId: string;
	organizationId: string;
	open: boolean;
	toggle: () => void;
}) {
	const { t } = useT();
	const labelsByRule = useNamespace("fileQc").studio.rule;
	// The selected finding drives both the page and timeline. Filters, newly
	// loaded rows and navigation from outside this strip can move it.
	const active = rows.findIndex(({ item }) => item === selected);
	const start = Math.floor(Math.max(0, active) / pageSize) * pageSize;
	const end = Math.min(rows.length, start + pageSize);
	const focusNext = useRef<string | null>(null);
	const current = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (focusNext.current === selected?.id) current.current?.focus();
		focusNext.current = null;
	}, [selected]);
	function jump(index: number) {
		const row = rows[index];
		if (!row) return;
		if (row.item === selected) current.current?.focus();
		else focusNext.current = row.item.id;
		select(row.item);
	}
	return (
		<section
			aria-label={t("fileQc.evidence.title")}
			className="@container border-zinc-700 border-t bg-zinc-950 px-3 py-2"
		>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
				<button
					type="button"
					aria-expanded={open}
					onClick={toggle}
					className="group flex min-h-8 items-center gap-2 rounded font-medium text-sm text-zinc-100 hover:text-emerald-300 focus-visible:outline-2 focus-visible:outline-emerald-300"
				>
					<Film className="text-emerald-300" size={16} aria-hidden />
					{t(open ? "fileQc.evidence.hide" : "fileQc.evidence.show")}
					<ChevronDown
						size={14}
						aria-hidden
						className="group-aria-expanded:rotate-180"
					/>
				</button>
				<span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-zinc-300 tabular-nums">
					{t("fileQc.evidence.matches", { count: rows.length })}
					{total !== null ? (
						<span>
							{t("fileQc.evidence.duration")}{" "}
							<strong className="font-medium font-mono text-zinc-100">
								{clock(total)}
							</strong>
						</span>
					) : null}
				</span>
				{open && rows.length > pageSize ? (
					<div className="ml-auto flex items-center gap-2">
						<span
							className="font-mono text-xs text-zinc-300"
							aria-live="polite"
						>
							{start + 1}–{end} / {rows.length}
						</span>
						<Button
							size="icon"
							variant="secondary"
							disabled={start === 0}
							aria-label={t("fileQc.evidence.previous")}
							onClick={() => jump(start - pageSize)}
						>
							<ChevronLeft size={15} aria-hidden />
						</Button>
						<Button
							size="icon"
							variant="secondary"
							disabled={end === rows.length}
							aria-label={t("fileQc.evidence.next")}
							onClick={() => jump(end)}
						>
							<ChevronRight size={15} aria-hidden />
						</Button>
					</div>
				) : null}
			</div>
			{open ? (
				<ol
					start={start + 1}
					className="mt-2 grid grid-cols-1 @[15rem]:grid-cols-2 @md:grid-cols-3 @4xl:grid-cols-6 gap-2 pb-1"
				>
					{rows.slice(start, end).map(({ item, from, to }, i) => {
						const name = findingLabel(item, labelsByRule);
						const time = clock(from);
						const src = bindPassiveRequestUrl(
							`/api/file-qc/jobs/${jobId}/findings/${item.id}/thumbnail`,
							organizationId,
						);
						const pressed = item === selected;
						const comparable =
							compareVideo && fileQcPlaybackRange(compareVideo, item);
						return (
							<li
								key={item.id}
								className="relative min-w-0 rounded-md border border-zinc-700 bg-zinc-900 has-aria-pressed:border-emerald-300 has-aria-pressed:ring-1 has-aria-pressed:ring-emerald-300"
							>
								<button
									type="button"
									aria-pressed={pressed}
									ref={pressed ? current : undefined}
									className="block h-full w-full overflow-hidden rounded-md text-left text-zinc-100 hover:bg-zinc-800 focus:outline-2 focus:outline-emerald-300 focus:outline-offset-2 aria-pressed:bg-emerald-950"
									onClick={() => select(item)}
									onKeyDown={(event) => {
										if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
											return;
										event.preventDefault();
										jump(start + i + (event.key === "ArrowLeft" ? -1 : 1));
									}}
								>
									<Still key={src} src={src} />
									<span
										aria-hidden
										className="relative block h-1 overflow-hidden bg-zinc-700"
									>
										<span
											className={`absolute inset-y-0 ${pressed ? "bg-emerald-300" : "bg-zinc-300"}`}
											style={{
												left: `${(100 * from) / duration}%`,
												width: `${(100 * (to - from)) / duration}%`,
											}}
										/>
									</span>
									<span className="block px-1.5 pb-1 pt-1.5 text-xs">
										<span className="wrap-anywhere block font-mono tabular-nums">
											{time}
										</span>
										<span
											title={name}
											className="mt-1 block truncate font-medium"
										>
											{name}
										</span>
										<span
											className={`wrap-anywhere mt-0.5 flex min-h-7 items-center font-mono text-zinc-300 tabular-nums ${comparable ? "pr-10 @5xl:pr-14" : ""}`}
										>
											{t("fileQc.evidence.seconds", {
												value: ((to - from) / 1000).toFixed(3),
											})}
										</span>
									</span>
								</button>
								{comparable ? (
									<button
										type="button"
										aria-label={t("fileQc.evidence.compare", { name, time })}
										title={t("fileQc.videoCompare.open")}
										className="absolute right-1 bottom-1 flex h-7 items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-1.5 font-medium text-emerald-300 text-xs hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-300"
										onClick={() => onCompare(item)}
									>
										<SplitSquareHorizontal
											aria-hidden
											size={13}
											className="hidden @5xl:block"
										/>
										A/B
									</button>
								) : null}
							</li>
						);
					})}
				</ol>
			) : null}
		</section>
	);
}
