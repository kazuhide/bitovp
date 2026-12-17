"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/context";
import type { MetricAccess, MetricView } from "./metric-window";
import { RunMonitor } from "./run-monitor";

export function MetricWindow({
	name,
	seq,
	start: initialStart,
	end: initialEnd,
	status: initialStatus,
	now,
	...props
}: {
	name: string;
	seq: number;
	start: number;
	end?: number;
	status?: string;
	now: number;
	channelId: string;
	runId: string;
	hls: boolean;
	initial: MetricView;
	access: MetricAccess;
}) {
	const [{ status, end, start }, setRun] = useState({
		start: initialStart,
		status: initialStatus,
		end: initialEnd,
	});
	const [time, setTime] = useState(now);
	const trackTime = end === undefined || status === "ERROR";
	useEffect(() => {
		if (!trackTime) return;
		const received = Date.now();
		const interval = setInterval(
			() => setTime(now + Math.max(0, Date.now() - received)),
			2000,
		);
		return () => clearInterval(interval);
	}, [trackTime, now]);
	return (
		<section className="space-y-4">
			<RunMonitor
				header={<RunHeading name={name} seq={seq} />}
				{...props}
				start={start}
				end={end ?? time}
				ended={end !== undefined}
				status={status}
				onStatus={(next, until, from = start) => {
					if (next !== status || until !== end || from !== start)
						setRun({ status: next, end: until, start: from });
				}}
			/>
		</section>
	);
}

function RunHeading({ name, seq }: { name: string; seq: number }) {
	const { t } = useT();
	useEffect(() => {
		document.title = `${name} · #${seq} · ${t("live.metrics.monitor")} · bitovp`;
		return () => {
			document.title = `${t("live.metrics.monitor")} · bitovp`;
		};
	}, [name, seq, t]);
	return (
		<header className="flex flex-wrap items-baseline gap-2 border-zinc-800 border-b pb-3">
			<h1 className="wrap-anywhere font-semibold text-base">{name}</h1>
			<span className="rounded bg-zinc-900 px-2 py-1 text-xs text-zinc-300">
				{t("live.metrics.pinned", { n: seq })}
			</span>
		</header>
	);
}
