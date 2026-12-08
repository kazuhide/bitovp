"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n/context";
import {
	readLiveOrigin,
	type TimedOriginReading,
	updateOriginReadings,
} from "@/lib/live-origin-monitor";

const POLL_MS = 6_000;
const TIMEOUT_MS = 8_000;

const eventLabels = {
	playing: "livePreview.playing",
	waiting: "livePreview.waiting",
	stalled: "livePreview.stalled",
	pause: "livePreview.paused",
	ended: "livePreview.ended",
	error: "livePreview.error",
} as const;
const targetLabels = {
	hls: "livePreview.hls",
	variant: "livePreview.variant",
	audio: "livePreview.audio",
	dash: "livePreview.dash",
} as const;

function utc(at: number) {
	return `${new Date(at).toISOString().slice(11, 19)} UTC`;
}

/** Observations from this browser only. Video events also reach the capture
 * handlers for a video element mounted by the selected player SDK. */
export function LiveOriginPreview({
	url,
	kind,
	children,
}: {
	url: string;
	kind: "HLS" | "DASH";
	children: (ready: boolean) => ReactNode;
}) {
	const { t } = useT();
	const host = useRef<HTMLDivElement>(null);
	const [origin, setOrigin] = useState<TimedOriginReading[]>([]);
	const [player, setPlayer] = useState<{
		event: keyof typeof eventLabels;
		at: number;
	} | null>(null);
	useEffect(() => {
		let enabled = false;
		let request: AbortController | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		function stop() {
			enabled = false;
			request?.abort();
			clearTimeout(timer);
			clearTimeout(deadline);
		}
		async function poll() {
			const current = new AbortController();
			request = current;
			deadline = setTimeout(() => current.abort(), TIMEOUT_MS);
			const samples = await readLiveOrigin(url, kind, current.signal);
			if (!enabled || request !== current) return;
			clearTimeout(deadline);
			const now = Date.now();
			setOrigin((previous) => updateOriginReadings(previous, samples, now));
			timer = setTimeout(poll, POLL_MS);
		}
		function sync() {
			const visible =
				!document.hidden && !host.current?.closest("details:not([open])");
			if (visible === enabled) return;
			stop();
			setOrigin([]);
			if (visible) {
				enabled = true;
				void poll();
			}
		}
		sync();
		document.addEventListener("visibilitychange", sync);
		document.addEventListener("toggle", sync, true);
		return () => {
			stop();
			document.removeEventListener("visibilitychange", sync);
			document.removeEventListener("toggle", sync, true);
		};
	}, [kind, url]);

	function record(event: { type: string; target: EventTarget | null }) {
		if (!(event.target instanceof HTMLVideoElement)) return;
		if (event.type === "emptied" || event.type === "loadstart") {
			setPlayer(null);
		} else if (Object.hasOwn(eventLabels, event.type)) {
			setPlayer({
				event: event.type as keyof typeof eventLabels,
				at: Date.now(),
			});
		}
	}

	// A fetched master, an empty media playlist, or an unchanged DASH MPD
	// does not establish live media readiness. If audio has its own playlist,
	// both it and the selected variant must advertise complete media segments.
	const ready =
		origin.length > 0 &&
		origin.every(
			(item) =>
				!item.failure &&
				!item.ended &&
				item.position !== null &&
				(item.target !== "dash" ||
					(item.hasRepresentations && item.advancedAt === item.observedAt)),
		);
	return (
		<div
			ref={host}
			onPlayingCapture={record}
			onWaitingCapture={record}
			onStalledCapture={record}
			onPauseCapture={record}
			onEndedCapture={record}
			onErrorCapture={record}
			onEmptiedCapture={record}
			onLoadStartCapture={record}
		>
			{children(ready)}
			{(origin.length > 0 || player) && (
				<dl
					aria-label={t("livePreview.observations")}
					className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-xs text-zinc-400"
				>
					{origin.map((item) => {
						let state = t("livePreview.fetched");
						let at = item.observedAt;
						if (typeof item.failure === "number")
							state = `HTTP ${item.failure}`;
						else if (item.failure) state = t("livePreview.readFailed");
						else if (item.ended)
							state = t(
								item.target === "dash"
									? "livePreview.staticMpd"
									: "livePreview.final",
							);
						else if (item.advancedAt !== null) {
							state = t("livePreview.lastAdvanced");
							at = item.advancedAt;
						} else if (item.unchangedSince !== null) {
							state = t("livePreview.unchangedSince");
							at = item.unchangedSince;
						}
						return (
							<div className="contents" key={item.target}>
								<dt>{t(targetLabels[item.target])}</dt>
								<dd>
									{state}{" "}
									<time
										className="tabular-nums"
										dateTime={new Date(at).toISOString()}
									>
										{utc(at)}
									</time>
								</dd>
							</div>
						);
					})}
					{player && (
						<>
							<dt>{t("livePreview.playerEvent")}</dt>
							<dd>
								{t(eventLabels[player.event])}{" "}
								<time
									className="tabular-nums"
									dateTime={new Date(player.at).toISOString()}
								>
									{utc(player.at)}
								</time>
							</dd>
						</>
					)}
				</dl>
			)}
		</div>
	);
}
