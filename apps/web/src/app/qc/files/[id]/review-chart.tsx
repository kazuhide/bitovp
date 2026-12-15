"use client";

import { memo, useMemo } from "react";
import { useT } from "@/lib/i18n/context";
import type { FileQcAudioSeries } from "../file-qc-series";
import { IntegratedBand } from "./channel-band";
import { clock, type Domain, observedAt, plot } from "./review-clock";

function number(value: number | null | undefined, scale: number) {
	return value == null ? "—" : (value / scale).toFixed(scale === 100 ? 1 : 2);
}

const Trace = memo(function Trace({
	path,
	secondary,
}: {
	path: string;
	secondary?: string;
}) {
	const { t } = useT();
	return path || secondary ? (
		<svg
			viewBox="0 0 1000 100"
			preserveAspectRatio="none"
			aria-hidden="true"
			className="absolute inset-0 size-full overflow-visible"
		>
			{secondary ? (
				<path
					d={secondary}
					className="stroke-amber-300"
					strokeDasharray="5 3"
					fill="none"
					strokeWidth="1.5"
					vectorEffect="non-scaling-stroke"
				/>
			) : null}
			<path
				d={path}
				fill="none"
				className="stroke-emerald-300"
				strokeLinecap="round"
				strokeLinejoin="round"
				strokeWidth="1.6"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	) : (
		<span className="absolute inset-0 grid place-items-center text-xs text-zinc-400">
			{t("fileQc.studio.noSamples")}
		</span>
	);
});

export function ReviewChart({
	profile,
	data,
	domain,
	cursor,
}: {
	profile?: unknown;
	data: FileQcAudioSeries;
	domain: Domain;
	cursor: number;
}) {
	const { t } = useT();
	const traces = useMemo(() => {
		// A timestamp at the origin can be the only measured point. Show its
		// value and timestamp without assigning a duration or a scale to it.
		if (domain.to <= domain.from) return null;
		const m = data.loudness.map((row) => ({
			atMs: row.atMs,
			value: row.momentaryCentiLufs,
		}));
		const s = data.loudness.map((row) => ({
			atMs: row.atMs,
			value: row.shortTermCentiLufs,
		}));
		const p = data.phase.map((row) => ({
			atMs: row.atMs,
			value: row.correlationMilli,
		}));
		let low = -6000,
			high = 0;
		for (const point of [...m, ...s]) {
			if (
				point.value === null ||
				point.atMs < domain.from ||
				point.atMs > domain.to
			)
				continue;
			low = Math.min(low, Math.floor(point.value / 1000) * 1000);
			high = Math.max(high, Math.ceil(point.value / 1000) * 1000);
		}
		return {
			m: plot(m, domain, low, high),
			s: plot(s, domain, low, high),
			p: plot(p, domain, -1000, 1000),
			low,
			high,
		};
	}, [data, domain]);
	const loudness = observedAt(data.loudness, cursor);
	const phase = observedAt(data.phase, cursor);
	return (
		<>
			{data.loudness.length > 0 ? (
				<div className="border-zinc-800 border-t py-2">
					<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs tabular-nums">
						<span className="inline-flex items-center gap-1.5 text-zinc-300">
							<i aria-hidden className="w-4 border-emerald-300 border-t-2" />
							{t("fileQc.studio.momentary")}{" "}
							<b className="font-medium text-zinc-50">
								{number(loudness?.momentaryCentiLufs, 100)} LUFS
							</b>
						</span>
						<span className="inline-flex items-center gap-1.5 text-zinc-300">
							<i
								aria-hidden
								className="w-4 border-amber-300 border-t-2 border-dashed"
							/>
							{t("fileQc.studio.shortTerm")}{" "}
							<b className="font-medium text-zinc-50">
								{number(loudness?.shortTermCentiLufs, 100)} LUFS
							</b>
						</span>
						{traces ? (
							<IntegratedBand
								profile={profile}
								high={traces.high}
								low={traces.low}
								legend
							/>
						) : null}
						<span className="ml-auto text-zinc-400">
							{loudness
								? t("fileQc.studio.sampleTime", { time: clock(loudness.atMs) })
								: t("fileQc.studio.unmeasured")}
						</span>
					</div>
					{traces ? (
						<div className="relative mt-2 h-20 bg-zinc-950">
							<div className="absolute inset-x-0 top-1/2 border-zinc-700 border-t border-dashed" />
							<IntegratedBand
								profile={profile}
								high={traces.high}
								low={traces.low}
							/>
							<Trace path={traces.m} secondary={traces.s} />
							<span className="absolute top-0 right-0 bg-zinc-950/75 px-1 text-xs text-zinc-400">
								{traces.high / 100}
							</span>
							<span className="absolute right-0 bottom-0 bg-zinc-950/75 px-1 text-xs text-zinc-400">
								{traces.low / 100}
							</span>
						</div>
					) : null}
				</div>
			) : null}
			{data.phase.length > 0 ? (
				<div className="border-zinc-800 border-t py-2">
					<div className="flex flex-wrap items-baseline gap-x-2 text-xs tabular-nums">
						<span className="text-zinc-300">{t("fileQc.studio.phase")}</span>
						<b className="font-medium text-zinc-50">
							{number(phase?.correlationMilli, 1000)}
						</b>
						<span className="ml-auto text-zinc-400">
							{phase
								? t("fileQc.studio.sampleTime", { time: clock(phase.atMs) })
								: t("fileQc.studio.unmeasured")}
						</span>
					</div>
					{traces ? (
						<div className="relative mt-2 h-12 bg-zinc-950">
							<div className="absolute inset-x-0 bottom-0 h-1/2 border-red-400/40 border-t bg-red-950/20" />
							<Trace path={traces.p} />
							<span className="absolute top-0 right-0 bg-zinc-950/75 px-1 text-xs text-zinc-400">
								+1
							</span>
							<span className="absolute right-0 bottom-0 bg-zinc-950/75 px-1 text-xs text-zinc-400">
								−1
							</span>
						</div>
					) : null}
				</div>
			) : null}
		</>
	);
}
