"use client";

import {
	ArrowRight,
	ChevronLeft,
	ChevronRight,
	Clock3,
	ExternalLink,
	Info,
	SlidersHorizontal,
} from "lucide-react";
import { useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { useT } from "@/lib/i18n/context";
import {
	isPlaybackMetric,
	type MetricKey,
	metricKeys,
} from "@/lib/run-metrics";
import { plotTime } from "./metric-plots-model";
import { type Cursor, defaultMetrics, type MetricView } from "./metric-window";

export const actionClass =
	"inline-flex items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50";
function cursorStamp(ms: number) {
	const iso = new Date(ms).toISOString();
	if (Number.isInteger(ms)) return iso;
	return (
		iso.slice(0, -1) +
		String(Math.round((ms - Math.floor(ms)) * 1000)).padStart(3, "0") +
		"Z"
	);
}
export function TimeControls({
	cursor,
	ended,
}: {
	cursor: Cursor;
	ended: boolean;
}) {
	const { t } = useT();
	return (
		<div className="flex max-w-full flex-wrap items-center gap-2 text-xs">
			<div className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-900">
				<button
					type="button"
					className="rounded p-1.5 hover:bg-zinc-800 disabled:opacity-40"
					disabled={cursor.stepDisabled || cursor.atMs <= cursor.fromMs}
					aria-label={t("live.metrics.before")}
					onClick={() => cursor.onStep(-1)}
				>
					<ChevronLeft size={15} />
				</button>
				<time className="px-1 tabular-nums" dateTime={cursorStamp(cursor.atMs)}>
					{plotTime(cursor.atMs)}
				</time>
				<button
					type="button"
					className="rounded p-1.5 hover:bg-zinc-800 disabled:opacity-40"
					disabled={cursor.stepDisabled || cursor.atMs >= cursor.toMs}
					aria-label={t("live.metrics.after")}
					onClick={() => cursor.onStep(1)}
				>
					<ChevronRight size={15} />
				</button>
			</div>
			<button
				type="button"
				className="inline-flex items-center gap-1 py-1 text-zinc-300 hover:underline disabled:text-zinc-500"
				onClick={cursor.onReset}
				disabled={cursor.following}
			>
				<ArrowRight size={14} />
				{t(ended ? "live.metrics.end" : "live.metrics.latest")}
			</button>
		</div>
	);
}
export function RangeControl({
	minutes,
	change,
}: {
	minutes: MetricView["minutes"];
	change: (m: MetricView["minutes"]) => void;
}) {
	const { t } = useT();
	return (
		<label className={actionClass}>
			<Clock3 size={14} />
			<select
				aria-label={t("live.metrics.range")}
				className="bg-zinc-900 text-xs"
				value={minutes}
				onChange={(e) =>
					change(Number(e.target.value) as MetricView["minutes"])
				}
			>
				{[15, 30, 60].map((n) => (
					<option key={n} value={n}>
						{t("live.metrics.minutes", { n })}
					</option>
				))}
			</select>
		</label>
	);
}

export function OpenMetrics({ href }: { href: string }) {
	const { t } = useT();
	const [blocked, setBlocked] = useState(false);
	function open() {
		const child = window.open(
			"about:blank",
			"_blank",
			"popup,width=840,height=800,resizable=yes,scrollbars=yes",
		);
		if (!child) {
			setBlocked(true);
			return;
		}
		child.opener = null;
		child.location.replace(href);
		setBlocked(false);
	}
	return (
		<>
			<button type="button" onClick={open} className={actionClass}>
				<ExternalLink size={14} />
				{t("live.metrics.pop")}
			</button>
			{blocked && (
				<span role="status" className="basis-full text-right text-zinc-300">
					{t("live.metrics.blocked")}{" "}
					<a
						target="_blank"
						rel="noopener noreferrer"
						className="underline"
						href={href}
					>
						{t("live.metrics.tab")}
					</a>
				</span>
			)}
		</>
	);
}

export function MetricPicker({
	allowed,
	keys,
	apply,
}: {
	allowed: MetricKey[];
	keys: MetricKey[];
	apply: (keys: MetricKey[]) => void;
}) {
	const { t } = useT();
	const button = useRef<HTMLButtonElement>(null);
	const [draft, setDraft] = useState<MetricKey[] | null>(null);
	const groups = [
		["bit", "fps", "key", "corrupt"],
		["seg"],
		["hls"],
		["rebuf", "views"],
	] as const;
	const labels = [
		"live.health.ingest",
		"live.health.encoder",
		"live.health.output",
		"live.metrics.quality",
	] as const;
	return (
		<>
			<button
				type="button"
				aria-haspopup="dialog"
				ref={button}
				onClick={() => setDraft(keys)}
				className={actionClass}
			>
				<SlidersHorizontal size={14} />
				{t("live.metrics.pick")}
			</button>
			<Dialog
				open={draft !== null}
				onOpenChange={(v) => {
					if (!v) setDraft(null);
				}}
				title={t("live.metrics.pick")}
				description={t("live.metrics.choose")}
				onCloseAutoFocus={(e) => {
					e.preventDefault();
					button.current?.focus();
				}}
			>
				<div className="space-y-4 text-sm">
					{groups.map((group, i) => (
						<fieldset key={group[0]}>
							<legend className="mb-1 font-medium text-xs text-zinc-400">
								{t(labels[i] ?? "live.metrics.title")}
							</legend>
							<div className="grid gap-x-3 sm:grid-cols-2">
								{group.map((key) => (
									<label
										key={key}
										className="flex items-center gap-2 py-1.5 has-disabled:text-zinc-500"
									>
										<input
											type="checkbox"
											className="accent-emerald-500"
											checked={draft?.includes(key) ?? false}
											disabled={!allowed.includes(key)}
											onChange={(e) =>
												setDraft(
													e.target.checked
														? [...(draft ?? []), key]
														: (draft ?? []).filter((k) => key !== k),
												)
											}
										/>
										{t(`live.metrics.${key}`)}
										{!allowed.includes(key) && (
											<span className="text-xs">
												{t(
													isPlaybackMetric(key)
														? "live.metrics.plotUnlinked"
														: "live.metrics.plotUnsupported",
												)}
											</span>
										)}
									</label>
								))}
							</div>
						</fieldset>
					))}
					<div className="flex flex-wrap items-center justify-end gap-2">
						<button
							type="button"
							className="mr-auto py-2 text-xs underline"
							onClick={() => setDraft(defaultMetrics(allowed))}
						>
							{t("live.metrics.defaultSelection")}
						</button>
						<button
							type="button"
							className={actionClass}
							onClick={() => setDraft(null)}
						>
							{t("live.metrics.cancel")}
						</button>
						<button
							type="button"
							className="rounded-md bg-emerald-400 px-3 py-1.5 font-medium text-xs text-zinc-950 disabled:opacity-40"
							disabled={!draft?.some((k) => allowed.includes(k))}
							onClick={() => {
								apply(
									metricKeys.filter(
										(k) => allowed.includes(k) && draft?.includes(k),
									),
								);
								setDraft(null);
							}}
						>
							{t("live.metrics.apply")}
						</button>
					</div>
				</div>
			</Dialog>
		</>
	);
}

export function MetricLegend({ playback }: { playback: boolean }) {
	const { t } = useT();
	return (
		<details className="mt-2 text-xs text-zinc-400">
			<summary className="cursor-pointer list-none text-right">
				<Info size={14} className="mr-1 inline" />
				{t("live.metrics.legend")}
			</summary>
			<div className="mt-2 space-y-1 rounded-md border border-zinc-800 p-3 leading-relaxed">
				<p>{t("live.metrics.timeHelp")}</p>
				<p>{t("live.metrics.inputHelp")}</p>
				<p>{t("live.metrics.segmentHelp")}</p>
				{playback && <p>{t("live.metrics.viewerHelp")}</p>}
			</div>
		</details>
	);
}
