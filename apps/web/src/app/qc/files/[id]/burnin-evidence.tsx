"use client";
import { useEffect, useRef } from "react";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { burninCopy } from "./burnin-copy";
import type { LocalScope, Result } from "./burnin-sampler";
import { clock } from "./review-clock";

type Item = NonNullable<Result["observations"][number]>;
function Crop({ item, label }: { item: Item; label: string }) {
	const ref = useRef<HTMLCanvasElement>(null);
	const { image, x, y, width, height } = item.crop;
	const line = item.metrics.line;
	useEffect(() => {
		ref.current?.getContext("2d")?.putImageData(image, 0, 0);
	}, [image]);
	return (
		<div className="relative mx-auto w-fit max-w-full">
			<canvas
				aria-label={label}
				role="img"
				ref={ref}
				width={image.width}
				height={image.height}
				className="block h-auto max-w-full"
			/>
			{line ? (
				<span
					aria-hidden
					className="pointer-events-none absolute outline outline-amber-300/80"
					style={{
						left: `${(100 * (line.x - x)) / width}%`,
						top: `${(100 * (line.y - y)) / height}%`,
						width: `${(100 * line.width) / width}%`,
						height: `${(100 * line.height) / height}%`,
					}}
				/>
			) : null}
		</div>
	);
}

function Measurements({ item }: { item: Item }) {
	const { locale } = useT(),
		m = burninCopy[locale];
	const { line, temporal, reading, grid, count, times } = item.metrics;
	const unavailable = count === null ? m.dense : m.absent;
	return (
		<>
			{line ? (
				<div className="space-y-1">
					<p className="flex flex-wrap items-center gap-x-2 text-zinc-300">
						{m.measure}
						<InfoHint labelFor={m.measure} text={m.measureHelp} />
						<span>
							{grid.width} × {grid.height} px
						</span>
					</p>
					<dl className="grid grid-cols-2 gap-x-3 gap-y-1">
						<dt>{m.position}</dt>
						<dd>
							{line.x}, {line.y} px
						</dd>
						<dt>{m.size}</dt>
						<dd>
							{line.width} × {line.height} px
						</dd>
						<dt>{m.contrast}</dt>
						<dd>{line.contrast}/255</dd>
						<dt>{m.sharp}</dt>
						<dd>{line.edge}/100</dd>
					</dl>
				</div>
			) : (
				<p className="text-amber-300">{unavailable}</p>
			)}
			<div className="grid grid-cols-2 gap-x-3 gap-y-1">
				<span>
					{m.temporal} <InfoHint labelFor={m.temporal} text={m.temporalHelp} />
				</span>
				<span>
					{temporal
						? [temporal.before, temporal.center ?? "—", temporal.after].join(
								" / ",
							)
						: m.unavailable}
				</span>
				{temporal ? (
					<span className="col-span-2 text-xs text-zinc-400">
						{times.map((t) => (t === null ? "—" : clock(t))).join(" · ")}
					</span>
				) : null}
				<span>
					{reading?.assisted ? m.assisted : m.recognized}{" "}
					<InfoHint labelFor={m.recognized} text={m.ocrHelp} />
				</span>
				<span className="wrap-anywhere" dir="auto">
					{reading?.text
						? `${reading.text} · ${reading.score}%`
						: reading
							? m.unread
							: m.unavailable}
				</span>
				{reading?.cueScore != null ? (
					<>
						<span>{m.score}</span>
						<span>{reading.cueScore}%</span>
					</>
				) : null}
			</div>
		</>
	);
}

function signed(n: number) {
	return (n > 0 ? "+" : "") + n;
}

export function BurninEvidence({
	scope,
	result,
	lineIndex,
}: {
	scope: LocalScope;
	result: Result;
	lineIndex: number;
}) {
	const { locale } = useT(),
		m = burninCopy[locale];
	const { target } = result;
	const { observations, comparison: diff } =
		result.otherLines[lineIndex - 1] ?? result;
	const pair = scope.videos.length === 2;
	return (
		<div className="space-y-3 text-sm tabular-nums">
			{target.cue ? (
				<p className="wrap-anywhere text-sky-200">
					<span className="text-zinc-400">
						{m.cue} #{target.cue.number} · {clock(target.cue.from)} –{" "}
						{clock(target.cue.to)}
					</span>{" "}
					<bdi>{target.cue.text}</bdi>
				</p>
			) : null}
			{pair ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-200">
					<span>
						{m.delta} <InfoHint labelFor={m.delta} text={m.deltaHelp} />
					</span>
					{diff ? (
						<>
							{diff.flags.length ? (
								<strong className="font-medium text-amber-300">
									{diff.flags.map((f) => m[f]).join(" · ")}
								</strong>
							) : null}
							<span>
								{m.aspect} {signed(diff.aspect)}%
							</span>
							<span>
								{m.sharp} {signed(diff.edge)}
							</span>
							<span>
								{m.contrast} {signed(diff.contrast)}
							</span>
							<span>
								{m.match} {diff.score}%
							</span>
						</>
					) : (
						<span className="text-amber-300">{m.unmatched}</span>
					)}
				</div>
			) : null}
			<div className={pair ? "grid min-w-0 gap-4 lg:grid-cols-2" : "min-w-0"}>
				{scope.videos.map(({ side }, i) => {
					const item = observations[i],
						time = item?.metrics.times[1];
					const title =
						(side === "input" ? "A · " : "B · ") +
						m[side] +
						(time != null ? ` · ${clock(time)}` : "");
					return (
						<figure className="min-w-0 space-y-2" key={side}>
							<figcaption
								className={
									side === "input" ? "text-sky-200" : "text-emerald-200"
								}
							>
								{title}
								{item?.metrics.flags.length ? (
									<span className="ml-3 font-medium text-amber-300">
										{item.metrics.flags.map((f) => m[f]).join(" · ")}
									</span>
								) : null}
							</figcaption>
							{item ? (
								<>
									<div
										className="grid min-h-24 place-items-center bg-black"
										style={{
											minHeight: Math.max(
												96,
												...observations.map((o) => o?.crop.image.height ?? 0),
											),
										}}
									>
										<Crop item={item} label={title} />
									</div>
									<Measurements item={item} />
								</>
							) : (
								<p className="text-amber-300">{m.missing}</p>
							)}
						</figure>
					);
				})}
			</div>
		</div>
	);
}
