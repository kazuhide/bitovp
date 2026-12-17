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
	status?: string;
	onStatus?: (status: string, end?: number, start?: number) => void;
	view: MetricView;
};
function accessLost(response: Response, scope: string) {
	return (
		response.redirected ||
		[401, 403, 404, 409].includes(response.status) ||
		(response.ok && response.headers.get("x-bitovp-metrics-scope") !== scope)
	);
}

// A detached popup has no channel subscription. While pinned, or while
// stopped on a resumable error, check status without polling measurements.
function useDetachedStatus(source: Source, enabled: boolean, deny: () => void) {
	const {
		channelId,
		runId,
		access: { scope },
	} = source;
	const report = useEffectEvent(
		(status: string, end?: number, start?: number) =>
			source.onStatus?.(status, end, start),
	);
	const denied = useEffectEvent(deny);
	useEffect(() => {
		if (!enabled) return;
		const controller = new AbortController();
		let timer: number;
		async function check() {
			try {
				const response = await fetch(
					`/api/live-channels/${channelId}/runs/${runId}/metrics`,
					{
						method: "HEAD",
						cache: "no-store",
						headers: { "x-bitovp-metrics-scope": scope },
						signal: AbortSignal.any([
							controller.signal,
							AbortSignal.timeout(15000),
						]),
					},
				);
				if (controller.signal.aborted) return;
				if (accessLost(response, scope)) {
					denied();
					return;
				}
				const stamp =
					response.headers.get("x-bitovp-run-window-end") ??
					response.headers.get("x-bitovp-run-ended-at");
				const status = response.headers.get("x-bitovp-run-status");
				const start = response.headers.get("x-bitovp-run-window-start");
				if (
					response.ok &&
					status &&
					(!stamp || Number.isFinite(Date.parse(stamp)))
				) {
					report(
						status,
						stamp ? Date.parse(stamp) : undefined,
						start && Number.isFinite(Date.parse(start))
							? Date.parse(start)
							: undefined,
					);
				}
			} catch {
				/* Keep the frozen interval on a transient network error. */
			}
			if (!controller.signal.aborted) timer = window.setTimeout(check, 30_000);
		}
		timer = window.setTimeout(check, 30_000);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
		};
	}, [enabled, channelId, runId, scope]);
}
type Snapshot = {
	family: string;
	request: string;
	data?: RunMetrics;
	layout?: RunMetrics["series"];
	failed?: boolean;
};

function blankRows(
	rows: RunMetrics["series"] | undefined,
	state: "empty" | "error",
) {
	return rows?.map((row) => ({
		...row,
		loading: state === "empty",
		state,
		points: [],
		lastObservedAt: null,
		truncated: false,
	}));
}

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
	const family = JSON.stringify([
		channelId,
		runId,
		scope,
		keys,
		minutes,
		stream,
		start,
	]);
	const request = JSON.stringify([family, fixed, ended]);
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [retry, setRetry] = useState(0);
	const bounds = useEffectEvent(() => timeWindow(start, source.end, view));
	const onDenied = useEffectEvent(deny);
	const report = useEffectEvent((data: RunMetrics) => {
		const stamp = data.windowEnd ?? data.endedAt;
		if (data.status)
			source.onStatus?.(
				data.status,
				stamp ? Date.parse(stamp) : undefined,
				data.windowStart ? Date.parse(data.windowStart) : undefined,
			);
	});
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
				if (accessLost(response, scope)) {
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
				if (data.windowEnd || data.endedAt) complete = true;
				report(data);
				setSnapshot({ family, request, data });
			} catch {
				if (owner.signal.aborted) return;
				setSnapshot((prev) => ({
					request,
					family,
					failed: true,
					data: prev?.request === request ? prev.data : undefined,
					layout:
						prev?.family === family
							? blankRows(prev.data?.series ?? prev.layout, "error")
							: undefined,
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
		family,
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
	// Moving between live and pinned views of the same data must not
	// remove the focused slider. Only reuse samples for the same stream,
	// duration and identity, within one refresh of its previous right edge.
	const right = fixed ?? source.end;
	const nearby =
		snapshot?.data &&
		Math.abs(Date.parse(snapshot.data.to) - right) <= interval + 20000;
	const current =
		enabled &&
		keys &&
		snapshot?.family === family &&
		(snapshot.request === request || nearby)
			? snapshot
			: undefined;
	// If the window moved too far, retain the row for keyboard focus only.
	// No values or coverage from the old window are shown while loading.
	const pending = enabled && !!keys && !current;
	const display = useMemo(() => {
		if (pending && snapshot?.family === family)
			return blankRows(snapshot.data?.series ?? snapshot.layout, "empty");
		return current?.data?.series ?? current?.layout;
	}, [pending, snapshot, family, current]);
	return {
		display,
		data: current?.data,
		failed:
			current?.failed || current?.data?.series.some((s) => s.state === "error"),
		pending,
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
	useDetachedStatus(
		source,
		Boolean(
			enabled &&
				source.onStatus &&
				((!source.ended &&
					(view.pin ||
						health.failed ||
						analytics.failed ||
						view.keys.every(isPlaybackMetric))) ||
					source.status === "ERROR"),
		),
		deny,
	);
	const heartbeatRows = health.display;
	const playbackRows = analytics.display;
	const series = useMemo(
		() =>
			view.keys.flatMap(
				(key) =>
					(isPlaybackMetric(key) ? playbackRows : heartbeatRows)?.filter(
						(s) => s.key === key,
					) ?? [],
			),
		[view.keys, heartbeatRows, playbackRows],
	);

	return {
		series,
		streamIds: health.data?.streamIds ?? [],
		endedAt: health.data?.endedAt ?? analytics.data?.endedAt,
		playbackToMs: analytics.data ? Date.parse(analytics.data.to) : undefined,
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
