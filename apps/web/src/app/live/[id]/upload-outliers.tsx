"use client";

import type { LiveUploadOutlier } from "@bitovp/core";
import { useT } from "@/lib/i18n/context";
import { broadcastTime } from "./broadcast-clock";
import { DetailSummary } from "./detail-typography";

export function UploadOutliers({
	uploads,
	utc = true,
	onOpenChange,
}: {
	uploads?: LiveUploadOutlier[];
	utc?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const { t } = useT();
	if (!uploads?.length) return null;
	return (
		<details
			className="mt-1 text-xs"
			onToggle={(event) => onOpenChange?.(event.currentTarget.open)}
		>
			<DetailSummary>
				{t("heartbeatLog.slowUploads", { count: uploads.length })}
			</DetailSummary>
			<ul className="max-h-64 w-[min(20rem,90cqi)] space-y-2 overflow-y-auto whitespace-normal py-1 font-mono text-zinc-300">
				{uploads.map((item, index) => (
					<li
						key={[
							item.encodingReferenceMuxingId,
							item.segmentNumber,
							item.uploadStartTime,
							item.segmentOutputPath,
							index,
						].join(":")}
						className="space-y-0.5 wrap-anywhere"
					>
						<div className="text-amber-300">
							{item.durationMs} ms
							{item.segmentNumber !== undefined
								? " · #" + item.segmentNumber
								: null}
						</div>
						{item.segmentOutputPath ? (
							<div>{item.segmentOutputPath}</div>
						) : null}
						{item.uploadStartTime ? (
							<div>
								{t("heartbeatLog.uploadStarted")}{" "}
								<time dateTime={item.uploadStartTime}>
									{broadcastTime(item.uploadStartTime, utc)}
								</time>
							</div>
						) : null}
						{item.encodingReferenceMuxingId ? (
							<div className="text-zinc-400">
								Muxing {item.encodingReferenceMuxingId}
							</div>
						) : null}
					</li>
				))}
			</ul>
		</details>
	);
}
