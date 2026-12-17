"use client";

import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useSession } from "@/lib/auth/use-session";
import { isPlaybackMetric, type RunMetrics } from "@/lib/run-metrics";
import { SESSION_LOGOUT_KEY } from "@/lib/tenant-fetch";
import {
	type MetricAccess,
	type MetricView,
	timeWindow,
} from "./metric-window";

type Source = {
	channelId: string;
	runId: string;
	access: MetricAccess;
	start: number;
	end: number;
	ended: boolean;
	view: MetricView;
};
type Snapshot = { request: string; data?: RunMetrics; failed?: boolean };

// In-flight requests, pending timers and samples belong to one visible panel.
// A pinned investigation has a stable UTC end. Live time and cursor movement
// must not start new polling loops.
function useSeries(
	source: Source,
	enabled: boolean,
	playback: boolean,
	deny: () => void,
) {
	const { access, channelId, runId, view, start, ended } = source;
	const keys = view.keys
		.filter((k) => isPlaybackMetric(k) === playback)
		.join(",");
	const interval = playback ? access.intervalSeconds * 1000 : 30_000;
	const stream =
		playback ||
		!view.keys.some((k) => k === "bit" || k === "fps" || k === "key")
			? undefined
			: view.stream;
	const { scope } = access;
	const fixed = view.pin?.end ?? (ended ? source.end : undefined);
	const minutes = view.minutes;
	const request = JSON.stringify([
		channelId,
		runId,
		scope,
		keys,
		minutes,
		stream,
		start,
		fixed,
		ended,
	]);
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [retry, setRetry] = useState(0);
	const bounds = useEffectEvent(() => timeWindow(start, source.end, view));
	const onDenied = useEffectEvent(deny);
	// biome-ignore lint/correctness/useExhaustiveDependencies: retry restarts only this feed while preserving its last successful snapshot.
	useEffect(() => {
		if (!enabled || !keys) {
			setSnapshot(undefined);
			return;
		}
		const owner = new AbortController();
		let timer: number | undefined;
		async function load() {
			const { fromMs, toMs } = bounds();
			const params = new URLSearchParams({
				from: new Date(fromMs).toISOString(),
				to: new Date(toMs).toISOString(),
				metrics: keys,
			});
			if (stream) params.set("streamId", stream);
			let complete = ended || fixed !== undefined;
			try {
				const response = await fetch(
					`/api/live-channels/${channelId}/runs/${runId}/metrics?${params}`,
					{
						cache: "no-store",
						headers: { "x-bitovp-metrics-scope": scope },
						signal: AbortSignal.any([
							owner.signal,
							AbortSignal.timeout(20_000),
						]),
					},
				);
				if (owner.signal.aborted) return;
				if (
					response.redirected ||
					[401, 403, 404, 409].includes(response.status) ||
					(response.ok &&
						response.headers.get("x-bitovp-metrics-scope") !== scope)
				) {
					onDenied();
					return;
				}
				if (!response.ok) throw Error();
				const data: RunMetrics = await response.json();
				if (owner.signal.aborted) return;
				if (data.channelId !== channelId || data.runId !== runId) {
					onDenied();
					return;
				}
				if (data.endedAt) complete = true;
				setSnapshot({ request, data });
			} catch {
				if (owner.signal.aborted) return;
				setSnapshot((prev) => ({
					request,
					failed: true,
					data: prev?.request === request ? prev.data : undefined,
				}));
			}
			if (!owner.signal.aborted && !complete)
				timer = window.setTimeout(load, interval);
		}
		void load();
		return () => {
			owner.abort();
			window.clearTimeout(timer);
		};
	}, [
		enabled,
		request,
		scope,
		interval,
		keys,
		stream,
		channelId,
		runId,
		ended,
		fixed,
		retry,
	]);
	const current =
		enabled && keys && snapshot?.request === request ? snapshot : undefined;
	return {
		data: current?.data,
		failed:
			current?.failed || current?.data?.series.some((s) => s.state === "error"),
		pending: enabled && !!keys && !current,
		retry: () => setRetry((n) => n + 1),
	};
}

export function useMetricFeed(source: Source, open: boolean) {
	const { access, view } = source;
	const session = useSession();
	const [denied, setDenied] = useState(false);
	const [visible, setVisible] = useState(
		() => typeof document === "undefined" || !document.hidden,
	);
	useEffect(() => {
		const signOut = (e: StorageEvent) => {
			if (e.key === SESSION_LOGOUT_KEY) setDenied(true);
		};
		window.addEventListener("storage", signOut);
		const hide = () => setVisible(false);
		const sync = () => setVisible(!document.hidden);
		document.addEventListener("visibilitychange", sync);
		window.addEventListener("pagehide", hide);
		window.addEventListener("pageshow", sync);
		sync();
		return () => {
			document.removeEventListener("visibilitychange", sync);
			window.removeEventListener("storage", signOut);
			window.removeEventListener("pagehide", hide);
			window.removeEventListener("pageshow", sync);
		};
	}, []);
	const user = session.data;
	const trusted =
		session.isSuccess &&
		user?.authenticated &&
		user.configured &&
		(user.mode === "users"
			? user.actorUserId === access.actor &&
				user.effectiveUserId === access.user &&
				user.role === access.role &&
				user.organizationId === access.organizationId
			: access.actor === null && access.user === null);
	const allowed = !denied && Boolean(trusted);
	const enabled = visible && open && allowed;
	const deny = () => setDenied(true);
	const health = useSeries(source, enabled, false, deny);
	const analytics = useSeries(source, enabled, true, deny);
	const { data: heartbeatRows } = health;
	const { data: playbackRows } = analytics;
	const series = useMemo(
		() =>
			view.keys.flatMap(
				(key) =>
					(isPlaybackMetric(key) ? playbackRows : heartbeatRows)?.series.filter(
						(s) => s.key === key,
					) ?? [],
			),
		[view.keys, heartbeatRows, playbackRows],
	);

	return {
		series,
		streamIds: health.data?.streamIds ?? [],
		endedAt: health.data?.endedAt ?? analytics.data?.endedAt,
		allowed,
		revoked: denied || (!session.isPending && !trusted),
		waiting: health.pending || analytics.pending,
		failed: health.failed || analytics.failed,
		staleAt:
			health.failed && health.data
				? health.data.serverNow
				: analytics.failed && analytics.data
					? analytics.data.serverNow
					: null,

		retry() {
			if (health.failed) health.retry();
			if (analytics.failed) analytics.retry();
		},
	};
}
