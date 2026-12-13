"use client";

import { Activity, ChevronDown } from "lucide-react";
import {
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import type { VideoPosition } from "./review-video-transport";
import type { ScopeAnalysis, ScopeSide } from "./video-scope-analysis";
import { heatColor, paintScopes, stops } from "./video-scope-draw";
import {
	observeScopes,
	type ScopeSample,
	type ScopeSources,
} from "./video-scope-sample";

type Props = {
	input: RefObject<HTMLVideoElement | null>;
	output: RefObject<HTMLVideoElement | null>;
	sources: ScopeSources;
	position: VideoPosition;
};

function decimal(n: number) {
	return n > 0 && n < 0.01 ? "<0.01" : n.toFixed(2);
}

const ramp = `linear-gradient(to right, ${stops.map((value) => `rgb(${heatColor(value).join(" ")})`).join(",")})`;

export function VideoScopes({ input, output, sources, position }: Props) {
	const { t } = useT();
	const [open, toggle] = useState(false);
	const [side, select] = useState<ScopeSide>("output");
	const [sample, report] = useState<ScopeSample>(null);
	const id = useId();
	const paused = open && position.status === "paused" ? position : null;
	useLayoutEffect(() => {
		if (!paused || !input.current || !output.current) {
			report(null);
			return;
		}
		return observeScopes(
			input.current,
			output.current,
			sources,
			paused,
			report,
		);
	}, [paused, input, output, sources]);

	const data = paused && sample !== "mismatch" ? sample : null;
	const title = t("fileQc.scopes.title");
	return (
		<section
			className="@container border-zinc-700 border-t px-3 py-2 text-xs text-zinc-200"
			aria-label={title}
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Button
					variant="ghost"
					size="sm"
					aria-expanded={open}
					aria-controls={id}
					className="gap-1.5 px-1 text-zinc-200 focus-visible:outline-emerald-400"
					onClick={() => toggle((v) => !v)}
				>
					<Activity size={16} aria-hidden className="text-emerald-300" />
					{title}
					<ChevronDown
						size={14}
						aria-hidden
						className={open ? "rotate-180" : ""}
					/>
				</Button>
				{data ? (
					<>
						<span className="font-mono text-zinc-400">
							{data.width} × {data.height}
						</span>
						<fieldset className="ml-auto flex rounded-md bg-zinc-900 p-0.5">
							<legend className="sr-only">{t("fileQc.scopes.side")}</legend>
							{(["input", "output"] as const).map((value) => (
								<Button
									key={value}
									variant="ghost"
									size="sm"
									aria-pressed={value === side}
									onClick={() => select(value)}
									className="gap-1.5 px-2 text-zinc-300 focus-visible:outline-emerald-400 aria-pressed:bg-zinc-800 aria-pressed:text-zinc-50 aria-pressed:ring-1 aria-pressed:ring-emerald-400"
								>
									<b
										aria-hidden
										className={
											value === "input" ? "text-sky-300" : "text-emerald-300"
										}
									>
										{value === "input" ? "A" : "B"}
									</b>
									{t(
										value === "input"
											? "fileQc.videoCompare.inputShort"
											: "fileQc.videoCompare.outputShort",
									)}
								</Button>
							))}
						</fieldset>
					</>
				) : null}
			</div>
			<div id={id} hidden={!open}>
				{data ? (
					<ScopePlots data={data} side={side} report={report} />
				) : open ? (
					<p role="status" className="py-1 text-zinc-300">
						{t(
							!paused
								? "fileQc.scopes.pause"
								: sample === "mismatch"
									? "fileQc.scopes.mismatch"
									: "fileQc.scopes.unavailable",
						)}
					</p>
				) : null}
			</div>
		</section>
	);
}

function ScopePlots({
	data,
	side,
	report,
}: {
	data: ScopeAnalysis;
	side: ScopeSide;
	report: (value: null) => void;
}) {
	const { t } = useT();
	const source = data[side];
	const wave = useRef<HTMLCanvasElement>(null);
	const hist = useRef<HTMLCanvasElement>(null);
	const heat = useRef<HTMLCanvasElement>(null);

	useLayoutEffect(() => {
		const canvases = [wave.current, hist.current, heat.current] as const;
		const invalidate = () => report(null);
		try {
			if (!paintScopes(data, side, ...canvases)) return invalidate();
		} catch {
			// A canvas can lose its context after a successful read.
			return invalidate();
		}
		for (const canvas of canvases)
			canvas?.addEventListener("contextlost", invalidate);
		return () => {
			for (const canvas of canvases)
				canvas?.removeEventListener("contextlost", invalidate);
		};
	}, [data, side, report]);
	return (
		<div className="space-y-2 pt-2">
			<div className="grid @xl:grid-cols-3 @3xs:grid-cols-2 gap-3 tabular-nums">
				<figure className="min-w-0 space-y-1">
					<figcaption className="font-medium">
						{t("fileQc.scopes.wave")}
					</figcaption>
					<div className="relative">
						<canvas
							role="img"
							aria-label={t("fileQc.scopes.wave")}
							ref={wave}
							className="h-24 w-full rounded-sm"
						/>
						<span
							aria-hidden
							className="absolute top-0 left-1 bg-black/70 font-mono text-white"
						>
							255
						</span>
						<span
							aria-hidden
							className="absolute bottom-0 left-1 bg-black/70 font-mono text-white"
						>
							0
						</span>
					</div>
					<p className="flex flex-wrap justify-between gap-x-1 text-zinc-400">
						{t("fileQc.scopes.range")}
						<span className="font-mono text-zinc-100">
							{source.min}–{source.max}
						</span>
					</p>
				</figure>
				<figure className="min-w-0 space-y-1">
					<figcaption className="flex flex-wrap justify-between gap-x-1 font-medium">
						{t("fileQc.scopes.histogram")}
						<span className="font-mono text-zinc-400">log</span>
					</figcaption>
					<canvas
						role="img"
						aria-label={t("fileQc.scopes.histogram")}
						ref={hist}
						className="h-24 w-full rounded-sm"
					/>
					<p className="text-zinc-400">{t("fileQc.scopes.averages")}</p>
					<div className="flex flex-wrap justify-between gap-x-1 font-mono">
						{(["R", "G", "B"] as const).map((label, i) => (
							<span key={label} className="flex flex-col @lg:flex-row gap-x-1">
								<b
									className={
										["text-red-300", "text-emerald-300", "text-blue-300"][i]
									}
								>
									{label}
								</b>{" "}
								{decimal(Number(source.means[i]))}
							</span>
						))}
					</div>
				</figure>
				<figure className="min-w-0 grid gap-x-3 gap-y-1 @3xs:col-span-2 @3xs:grid-cols-2 @xl:col-span-1 @xl:grid-cols-1">
					<figcaption
						className="font-medium col-span-full"
						title={t("fileQc.scopes.scale")}
					>
						{t("fileQc.scopes.heat")}
					</figcaption>
					<canvas
						role="img"
						aria-label={t("fileQc.scopes.heat")}
						aria-description={t("fileQc.scopes.scale")}
						ref={heat}
						className="h-24 w-full rounded-sm bg-black object-contain"
					/>
					<div className="space-y-1">
						<div className="h-1 rounded-sm" style={{ backgroundImage: ramp }} />
						<div className="flex justify-between font-mono text-zinc-400">
							{stops.map((n) => (
								<span key={n}>{n}</span>
							))}
						</div>
						<dl className="space-y-0.5">
							<div className="flex justify-between gap-1">
								<dt>{t("fileQc.scopes.mean")}</dt>
								<dd className="font-mono">{decimal(data.mean)}</dd>
							</div>
							<div className="flex justify-between gap-1">
								<dt>{t("fileQc.scopes.peak")}</dt>
								<dd className="font-mono">{data.peak}</dd>
							</div>
						</dl>
					</div>
				</figure>
			</div>
			<p className="text-zinc-400">{t("fileQc.scopes.hint")}</p>
		</div>
	);
}
