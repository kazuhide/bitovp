"use client";

import { useQuery } from "@tanstack/react-query";
import type { Ref } from "react";
import { z } from "zod";
import {
	BandingIntervalPlayer,
	type IntervalTransport,
} from "@/app/qc/[id]/banding-interval-player";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";

const descriptor = z.object({
	grant: z.string().min(1).max(100),
	range: z.object({
		startSeconds: z.number().nonnegative(),
		endSeconds: z.number().positive(),
	}),
});

export function FileQcFindingPlayback({
	jobId,
	findingId,
	organizationId,
	label,
	onClose,
	onPosition,
	transport,
	frameInterval,
}: {
	jobId: string;
	findingId: string;
	organizationId: string;
	label: string;
	onClose: () => void;
	onPosition?: (seconds: number) => void;
	transport?: Ref<IntervalTransport>;
	frameInterval?: number;
}) {
	const { t } = useT();
	const path = `/api/file-qc/jobs/${jobId}/findings/${findingId}/preview`;
	const preview = useQuery({
		queryKey: ["file-qc-finding-preview", organizationId, jobId, findingId],
		queryFn: async ({ signal }) =>
			descriptor.parse(
				await apiFetch(bindPassiveRequestUrl(path, organizationId), { signal }),
			),
		retry: false,
		gcTime: 0,
		staleTime: Infinity,
	});
	if (preview.isPending)
		return (
			<p role="status" className="text-sm text-zinc-400">
				{t("common.loading")}
			</p>
		);
	if (!preview.data)
		return (
			<p role="alert" className="text-sm text-red-300">
				{t("fileQc.playbackUnavailable")}
			</p>
		);
	return (
		<BandingIntervalPlayer
			url={bindPassiveRequestUrl(
				`${path}?grant=${encodeURIComponent(preview.data.grant)}`,
				organizationId,
			)}
			label={label}
			ariaLabel={t("fileQc.playbackTitle", { label })}
			range={preview.data.range}
			onClose={onClose}
			transport={transport}
			onPosition={onPosition}
			frameInterval={frameInterval}
		/>
	);
}
