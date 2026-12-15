"use client";

import { useQuery } from "@tanstack/react-query";
import { type Ref, useState } from "react";
import { z } from "zod";
import {
	BandingIntervalPlayer,
	type IntervalTransport,
} from "@/app/qc/[id]/banding-interval-player";
import { ProxyLabel } from "@/app/qc/[id]/review-controls";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { readReviewDescriptor, reviewMediaPath } from "./review-media";

const windowSchema = z
	.object({
		startSeconds: z.number().nonnegative(),
		endSeconds: z.number().positive(),
	})
	.refine((r) => r.startSeconds < r.endSeconds);
const descriptor = z
	.object({
		grant: z.string().min(1).max(100),
		range: windowSchema,
		context: windowSchema.optional(),
		proxy: z.boolean().optional(),
		outputAudio: z.int().nonnegative().nullish(),
	})
	.refine(
		({ context, range }) =>
			!context ||
			(context.startSeconds <= range.startSeconds &&
				context.endSeconds >= range.endSeconds &&
				context.startSeconds >= range.startSeconds - 5 - 1e-8 &&
				context.endSeconds <= range.endSeconds + 5 + 1e-8),
	);

export function FileQcFindingPlayback({
	jobId,
	findingId,
	audioStream,
	initialSeconds,
	organizationId,
	label,
	onClose,
	onPosition,
	transport,
	frameInterval,
}: {
	jobId: string;
	findingId?: string;
	audioStream?: number;
	initialSeconds?: number;
	organizationId: string;
	label: string;
	onClose: () => void;
	onPosition?: (seconds: number) => void;
	transport?: Ref<IntervalTransport>;
	frameInterval?: number;
}) {
	const { t, locale } = useT();
	const [context, expand] = useState<boolean>();
	const path = reviewMediaPath(jobId, findingId, audioStream);
	const preview = useQuery({
		queryKey: [
			"file-qc-finding-preview",
			organizationId,
			jobId,
			findingId,
			audioStream,
		],
		queryFn: async ({ signal }) =>
			descriptor.parse(
				await readReviewDescriptor(path, organizationId, signal),
			),
		retry: false,
		gcTime: 0,
		staleTime: Infinity,
	});
	if (!preview.data) {
		const waiting = preview.isPending || preview.isFetching;
		return (
			<div className="flex flex-wrap items-center gap-2">
				{waiting ? (
					<span role="status" className="text-sm text-zinc-400">
						{locale === "ja"
							? "レビュー映像を準備中"
							: "Preparing review video"}
					</span>
				) : (
					<>
						<span role="alert" className="text-sm text-red-300">
							{t("fileQc.playbackUnavailable")}
						</span>
						<Button
							size="sm"
							variant="secondary"
							onClick={() => void preview.refetch()}
						>
							{t("fileQc.videoCompare.retry")}
						</Button>
					</>
				)}
				<Button size="sm" variant="secondary" onClick={onClose}>
					{t("banding.previewClose")}
				</Button>
			</div>
		);
	}
	const data = preview.data;
	const scoped = context ?? !!data.proxy;
	const range = data.context && scoped ? data.context : data.range;
	const windowLabel = locale === "ja" ? "前後5秒" : "±5 s";
	return (
		<>
			{data.context || data.proxy ? (
				<div className="mt-1 flex items-center gap-2">
					{data.proxy ? <ProxyLabel /> : null}
					{data.context ? (
						<>
							<Button
								variant="secondary"
								size="sm"
								aria-pressed={scoped}
								className="aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
								onClick={() => expand(!scoped)}
							>
								{windowLabel}
							</Button>
							<InfoHint
								labelFor={windowLabel}
								text={
									locale === "ja"
										? "指摘の前後を最大5秒ずつ含め、区間の先頭から再生します。"
										: "Restart the interval with up to five seconds of context on each side."
								}
							/>
						</>
					) : null}
				</div>
			) : null}
			<BandingIntervalPlayer
				key={`${path}:${scoped}`}
				audioStream={
					audioStream === undefined || audioStream === data.outputAudio
						? data.outputAudio
						: null
				}
				fileReview
				initialSeconds={findingId ? undefined : initialSeconds}
				url={bindPassiveRequestUrl(
					`${path}${path.includes("?") ? "&" : "?"}grant=${encodeURIComponent(preview.data.grant)}`,
					organizationId,
				)}
				label={label}
				ariaLabel={t("fileQc.playbackTitle", { label })}
				range={range}
				onClose={onClose}
				transport={transport}
				onPosition={onPosition}
				frameInterval={frameInterval}
			/>
		</>
	);
}
