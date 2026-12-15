"use client";

import { useId } from "react";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { checks, readingLimits } from "./subtitle-reading";
import type { SubtitleFile, SubtitleTrack } from "./subtitle-track";

export function ReadingControls({
	track,
	reading,
}: {
	track: SubtitleTrack;
	reading: SubtitleFile["reading"];
}) {
	const { t } = useT();
	const id = useId();
	const { policy, unavailable, pending, choose } = reading;
	if (!policy) return null;
	const summary = track.reading;
	return (
		<fieldset className="mt-3 min-w-0 rounded-md border border-zinc-700 bg-zinc-900 px-3 pb-3">
			<legend
				className="px-1 font-medium text-sm text-zinc-100"
				aria-live="polite"
			>
				{summary
					? t("fileQc.reading.overview", { count: summary.flagged })
					: t("fileQc.reading.title")}
			</legend>
			{pending ? (
				<p role="status" className="mt-2 text-xs text-zinc-300">
					{t("fileQc.reading.waiting")}
				</p>
			) : null}
			{unavailable ? (
				<p role="alert" className="mt-2 text-amber-300 text-xs">
					{t("fileQc.reading.unavailable")}
				</p>
			) : null}
			{summary ? (
				<div className="@container">
					<div className="mt-2 grid @3xl:grid-cols-4 @sm:grid-cols-2 grid-cols-1 gap-x-4 gap-y-3">
						{checks.map((key) => {
							const { field, values } = readingLimits[key];
							const count = summary.counts[key];
							return (
								<div key={key} className="min-w-0 text-xs text-zinc-200">
									<span className="flex flex-wrap items-center justify-between gap-x-1 gap-y-1">
										<span className="inline-flex items-center gap-1">
											<label htmlFor={`${id}-${key}`}>
												{t(`fileQc.reading.${field}`)}
											</label>
											<InfoHint
												labelFor={t(`fileQc.reading.${field}`)}
												text={
													t("fileQc.reading.hint") +
													" " +
													t("fileQc.reading.basis")
												}
											/>
										</span>
										<span
											className={
												count
													? "text-amber-300 tabular-nums"
													: "text-zinc-400 tabular-nums"
											}
										>
											{t("fileQc.reading.hits", { count })}
										</span>
									</span>
									<SelectNative
										id={`${id}-${key}`}
										aria-label={t(`fileQc.reading.${field}`)}
										className="mt-1.5 h-8 w-full py-0 font-mono text-sm"
										value={policy[field]}
										onChange={(event) => {
											const value = Number(event.currentTarget.value);
											if (values.some((item) => item === value))
												choose({ ...policy, [field]: value });
										}}
									>
										{values.map((value) => (
											<option value={value} key={value}>
												{value}
											</option>
										))}
									</SelectNative>
								</div>
							);
						})}
					</div>
				</div>
			) : null}
		</fieldset>
	);
}
