"use client";

import { useQuery } from "@tanstack/react-query";
import type { AisaPlaybackMoment } from "@/lib/aisa-live/playback";
import {
	missingRecordingState,
	recordingErrorCode,
} from "@/lib/aisa-live/recording-state";
import { readAisaRecordingTimeline } from "@/lib/aisa-live/recording-timeline";
import { useSession } from "@/lib/auth/use-session";
import { bindPassiveRequestUrl } from "@/lib/passive-request";

export type AisaMomentPlayRequest = { identity: string; token: number };
export type AisaSourceSelection = {
	range: AisaPlaybackMoment;
	recordingUrl: string;
	token: number;
};

export const aisaRecordingTimelineKey = (url: string) =>
	["aisa-recording-timeline", url] as const;

export function useAisaRecordingTimeline(
	url: string,
	isFinal: boolean,
	enabled = true,
) {
	const recording = useQuery({
		queryKey: aisaRecordingTimelineKey(url),
		enabled: Boolean(url) && enabled,
		queryFn: ({ signal }) => readAisaRecordingTimeline(url, signal),
		refetchInterval: (query) =>
			recordingErrorCode(query.state.error) === "RECORDING_EXPIRED" ||
			(isFinal && query.state.status === "success" && query.state.data?.endList)
				? false
				: 10000,
		staleTime: 5000,
		retry: false,
	});
	return {
		data: recording.data,
		isSuccess: recording.isSuccess,
		isError: recording.isError,
		unavailableState: missingRecordingState(recording.error),
		refetch: recording.refetch,
	};
}

export function useAisaRecordingUrl(
	accountId: string,
	analysisId: string,
	encodingId: string,
) {
	const session = useSession();
	const current = session.status === "success" ? session.data : undefined;
	const organizationId =
		current?.configured && current.authenticated
			? current.organizationId ||
				(current.mode === "password" || current.mode === "none"
					? "00000000-0000-4000-8000-000000000001"
					: "")
			: "";
	return organizationId
		? bindPassiveRequestUrl(
				`/api/live/analyses/${analysisId}/recording?bitmovinAccountId=${accountId}&encodingId=${encodingId}`,
				organizationId,
			)
		: "";
}

export function momentPlaybackIdentity(
	url: string,
	origin: number,
	moment: AisaPlaybackMoment & { id: string; lastUpdatedSequence: number },
) {
	return JSON.stringify([
		url,
		origin,
		moment.id,
		moment.lastUpdatedSequence,
		moment.startInSeconds,
		moment.endInSeconds,
		moment.anchorInSeconds,
	]);
}
