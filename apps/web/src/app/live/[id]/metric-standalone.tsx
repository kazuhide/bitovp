"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/context";
import type { MetricAccess, MetricView } from "./metric-window";
import { RunMonitor } from "./run-monitor";

export function MetricWindow({
	name,
	seq,
	start,
	end,
	now,
	...props
}: {
	name: string;
	seq: number;
	start: number;
	end?: number;
	now: number;
	channelId: string;
	runId: string;
	hls: boolean;
	initial: MetricView;
	access: MetricAccess;
}) {
	const { t } = useT();
	const [time, setTime] = useState(now);
	useEffect(() => {
		document.title = `${name} · #${seq} · ${t("live.metrics.monitor")} · bitovp`;
	}, [name, seq, t]);
	useEffect(() => {
		if (end !== undefined) return;
		const received = Date.now();
		const interval = setInterval(
			() => setTime(now + Math.max(0, Date.now() - received)),
			2000,
		);
		return () => clearInterval(interval);
	}, [end, now]);
	return (
		<section className="space-y-4">
			<header className="flex flex-wrap items-baseline gap-2 border-zinc-800 border-b pb-3">
				<h1 className="wrap-anywhere font-semibold text-base">{name}</h1>
				<span className="rounded bg-zinc-900 px-2 py-1 text-xs text-zinc-300">
					{t("live.metrics.pinned", { n: seq })}
				</span>
			</header>
			<RunMonitor
				{...props}
				start={start}
				end={end ?? time}
				ended={end !== undefined}
			/>
		</section>
	);
}
