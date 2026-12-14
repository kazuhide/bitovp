"use client";

import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import { grafanaRunLink } from "./grafana-dashboard";

let local: Intl.DateTimeFormat | undefined;

export function broadcastTime(iso: string | undefined, utc: boolean) {
	if (!iso) return "—";
	// Retain the full provider precision and explicit offset for the raw UTC
	// receipt column. Invalid timestamps must never become the current time.
	if (utc && iso.endsWith("Z")) return iso;
	const date = new Date(iso);
	if (utc) return Number.isFinite(date.getTime()) ? date.toISOString() : iso;
	if (!Number.isFinite(date.getTime())) return "—";
	local ??= new Intl.DateTimeFormat(undefined, {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		fractionalSecondDigits: 3,
		hourCycle: "h23",
		timeZoneName: "shortOffset",
	});
	return local.format(date);
}

export function BroadcastClock({
	utc,
	onChange,
}: {
	utc: boolean;
	onChange: (value: boolean) => void;
}) {
	const { t } = useT();
	return (
		<Button
			variant="secondary"
			size="sm"
			aria-pressed={utc}
			onClick={() => onChange(!utc)}
		>
			{t(utc ? "heartbeatLog.showLocal" : "heartbeatLog.showUtc")}
		</Button>
	);
}

type Window = {
	id: string;
	seq: number;
	createdAt: string;
	endedAt: string | null;
	lastHeartbeatAt?: string | null;
	status: string;
};

export function BroadcastLink({
	base,
	channelId,
	run,
}: {
	base?: string;
	channelId: string;
	run?: Window;
}) {
	const { t } = useT();
	if (!base || !run) return null;
	// A recovered run can still carry an earlier error's end timestamp.
	const terminal = run.status === "STOPPED" || run.status === "ERROR";
	const endedAt = terminal ? run.endedAt : null;
	const duration = endedAt
		? Date.parse(endedAt) - Date.parse(run.createdAt)
		: 0;
	if (terminal && !(duration > 0)) return null;
	return (
		<span className="inline-flex flex-wrap items-center gap-2 text-xs">
			<a
				href={grafanaRunLink(base, channelId, { ...run, endedAt }, "full")}
				target="_blank"
				rel="noopener noreferrer"
				className="text-emerald-400 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2"
			>
				{t("heartbeatLog.openRun", { n: run.seq })}
			</a>
			{duration > 3 * 3_600_000 ? (
				<span className="text-zinc-400">{t("heartbeatLog.longRange")}</span>
			) : null}
		</span>
	);
}
