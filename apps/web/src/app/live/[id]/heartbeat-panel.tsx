"use client";

import { heartbeatSampleFresh } from "@bitovp/core";
import { Badge } from "@/components/ui/badge";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { formatDateTime } from "@/lib/format";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import { DetailTitle } from "./detail-typography";
import { type HeartbeatCounters, parseHeartbeat } from "./heartbeat";

/** Catalogue KEYS, not copy — module scope, so `useT` cannot be called here. */
const COUNTER_LABELS: { key: keyof HeartbeatCounters; labelKey: MessageKey }[] =
	[
		{ key: "droppedPacketsVideo", labelKey: "heartbeat.droppedVideo" },
		{ key: "droppedPacketsAudio", labelKey: "heartbeat.droppedAudio" },
		{ key: "corruptPacketsVideo", labelKey: "heartbeat.corruptVideo" },
		{ key: "corruptPacketsAudio", labelKey: "heartbeat.corruptAudio" },
	];

function statusTone(
	status: string,
	healthy: boolean | null,
): "neutral" | "ok" | "error" {
	if (healthy === false) {
		return "error";
	}
	if (healthy === true || status === "CONNECTED" || status === "HEALTHY") {
		return "ok";
	}
	if (status === "ERROR" || status === "DISCONNECTED") {
		return "error";
	}
	return "neutral";
}

/**
 * Heartbeat dashboard fed by the persisted `lastHeartbeat` column
 * ({ at, raw, deltas }): ingest status, per-stream table, per-poll packet
 * DELTAS (with the cumulative totals labelled separately — the SDK
 * counters are cumulative since encoding start) and the event list.
 */
export function HeartbeatPanel({
	lastHeartbeat,
	nowMs,
	warningEvidenceAvailable = true,
}: {
	lastHeartbeat: unknown;
	/**
	 * The comparison clock for "is this sample still vouching" — the parent's
	 * server-anchored now , never the raw
	 * viewer clock: a viewer 90 s fast read a fresh sample as stale here too
	 * (review-334 — the #127 lie's second place, clock half). Required, so a
	 * new mount site cannot fall back to `Date.now` by omission.
	 */
	nowMs: number;
	/** Filtered public telemetry does not establish an empty event history. */
	warningEvidenceAvailable?: boolean;
}) {
	const { t } = useT();
	const view = parseHeartbeat(lastHeartbeat);
	if (!view) {
		return (
			<p className="mt-2 text-sm text-zinc-500">
				{t("prose.noHeartbeatSample")}
			</p>
		);
	}
	// review-260 127-A2: this panel renders the persisted SAMPLE — after a
	// stop or a dead sweep that sample freezes, and a green CONNECTED badge
	// on frozen evidence is the #127 lie in a second place. Past the vouching
	// window the badge goes neutral and says the sample is stale; the as-of
	// stamp below has always carried the exact time.
	//
	// : the SHARED helper, not a hand-rolled copy of its
	// comparison. The copy was one-sided (`now - at > MAX`), so a sample
	// stamped in the FUTURE by a skewed worker clock scored a negative age,
	// counted as not-stale, and painted the green CONNECTED badge this
	// very check exists to withhold — and an unparseable `at` did the same
	// through NaN. The helper answers both, with the symmetric window.
	const sampleStale = !heartbeatSampleFresh(lastHeartbeat, nowMs);
	return (
		<div className="mt-2 space-y-3">
			<div className="flex flex-wrap items-center gap-3">
				<Badge
					tone={
						sampleStale
							? "neutral"
							: statusTone(view.ingestStatus, view.healthy)
					}
				>
					{t("uiX.ingestStatusBadge", { status: view.ingestStatus })}
				</Badge>
				{sampleStale ? (
					<span className="text-xs text-zinc-500">{t("uiX.sampleStale")}</span>
				) : null}
				{view.healthy !== null ? (
					<span className="text-xs text-zinc-400">
						{t(view.healthy ? "uiX.healthy" : "uiX.unhealthy")}
					</span>
				) : null}
				<span className="text-xs text-zinc-500">
					{t("uiX.asOfSweep", {
						when: view.at ? formatDateTime(view.at) : "—",
					})}
				</span>
				{view.streams.length > 0 ? (
					<HelpOverlay
						label={t("uiX.moreInformationFor", {
							label: t("heartbeat.stream"),
						})}
					>
						{t("heartbeat.initialMetadata")}
					</HelpOverlay>
				) : null}
			</div>

			<dl className="grid gap-x-5 gap-y-2 rounded-md border border-zinc-800 bg-zinc-900/40 p-3 sm:grid-cols-2 lg:grid-cols-4">
				{COUNTER_LABELS.map(({ key, labelKey }) => {
					const delta = view.deltas[key];
					const total = view.totals[key];
					return (
						<div key={key} className="min-w-0 space-y-0.5">
							<dt className="text-xs text-zinc-400">{t(labelKey)}</dt>
							<dd
								data-live-text="detail-value"
								className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs tabular-nums"
							>
								<span
									className={`min-w-0 wrap-anywhere font-medium ${
										(delta ?? 0) > 0 ? "text-amber-300" : "text-zinc-200"
									}`}
								>
									{delta !== undefined ? `+${delta}` : "—"}
								</span>
								<span className="min-w-0 wrap-anywhere text-zinc-500">
									{t("uiX.thisPollLifetime", { total: total ?? "—" })}
								</span>
							</dd>
						</div>
					);
				})}
			</dl>
			<p className="text-xs text-zinc-500">{t("prose.heartbeatDeltas")}</p>

			{view.streams.length > 0 ? (
				<div className="max-w-full overflow-x-auto rounded-md border border-zinc-800">
					<table className="min-w-max w-full text-xs whitespace-nowrap">
						<thead>
							<tr className="border-zinc-800 border-b text-left text-zinc-500">
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.stream")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.type")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.codec")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.resolution")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.aspectRatio")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.audioChannels")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.audioChannelFormat")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.rate")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.bitrate")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.keyframeAvg")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.keyframeMax")}
								</th>
								<th className="px-2 py-1.5 font-medium">
									{t("heartbeat.keyframeLastMinute")}
								</th>
							</tr>
						</thead>
						<tbody className="divide-y divide-zinc-800/70">
							{view.streams.map((stream) => (
								<tr key={stream.id}>
									<td className="px-2 py-1.5 font-mono text-zinc-400">
										{stream.id}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.mediaType}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">{stream.codec}</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.resolution}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.aspectRatio}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.audioChannels}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.audioChannelFormat}
									</td>
									<td className="px-2 py-1.5 text-zinc-300">{stream.rate}</td>
									<td className="px-2 py-1.5 text-zinc-300">
										{stream.bitrate}
									</td>
									<td className="px-2 py-1.5 font-mono text-zinc-300">
										{stream.keyframeAvg}
									</td>
									<td className="px-2 py-1.5 font-mono text-zinc-300">
										{stream.keyframeMax}
									</td>
									<td className="px-2 py-1.5 font-mono text-zinc-300">
										{stream.keyframeLastMinute}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<p className="text-xs text-zinc-500">
					{t("heartbeat.noStreamDetails")}
				</p>
			)}

			{/*
			 * Events are connect/disconnect/warning transitions Bitmovin reports
			 * only when they happen — a healthy stream reports none after the
			 * initial FIRST_CONNECT. Keep the section (and its header) always
			 * visible with an explicit healthy-state line so an empty list reads
			 * as "nothing to report", not "the panel is broken". Live status,
			 * the "as of" timestamp and packet deltas above are the liveness
			 * signal that keeps updating every 30s sweep.
			 */}
			<div>
				<DetailTitle>{t("heartbeat.events")}</DetailTitle>
				{!warningEvidenceAvailable ? (
					<p className="mt-1 text-xs text-zinc-500">{t("status.unknown")}</p>
				) : view.events.length > 0 ? (
					<ul className="mt-1 space-y-1">
						{view.events.map((event, index) => (
							<li
								key={index}
								className="flex flex-wrap gap-x-2 gap-y-1 rounded border border-zinc-800/70 px-2 py-1 text-xs"
							>
								<span className="shrink-0 text-zinc-500">
									{event.time === "—" ? "—" : formatDateTime(event.time)}
								</span>
								{event.eventType !== "—" ? (
									<span
										className={`min-w-0 wrap-anywhere font-mono ${
											event.eventType === "WARNING" ||
											event.eventType === "ERROR"
												? "text-amber-300"
												: "text-zinc-400"
										}`}
									>
										{event.eventType}
									</span>
								) : null}
								{event.text !== event.eventType ? (
									<span className="min-w-0 break-all text-zinc-300">
										{event.text}
									</span>
								) : null}
							</li>
						))}
					</ul>
				) : (
					<p className="mt-1 text-xs text-zinc-500">
						{t("prose.noConnectEvents")}
					</p>
				)}
			</div>
		</div>
	);
}
