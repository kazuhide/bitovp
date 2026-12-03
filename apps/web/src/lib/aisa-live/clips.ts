import type { createAisaLiveReadClient } from "@bitovp/core/aisa-live-client";
import type { AisaPlaybackMoment } from "./playback";

export type AisaLiveClipPage = Awaited<
	ReturnType<ReturnType<typeof createAisaLiveReadClient>["clips"]>
>;

export type AisaLiveClipSource =
	| { sourceAvailability: "available"; sourceRanges: AisaPlaybackMoment[] }
	| { sourceAvailability: "pending" | "unavailable"; sourceRanges: [] };

export type AisaLiveClipRender = AisaLiveClipSource & {
	analysisId: string;
	clipId: string;
	renderId: string;
	status: AisaLiveClipPage["items"][number]["renderStatus"];
	mediaReady: boolean;
	durationInSeconds?: number;
	width?: number;
	height?: number;
	availableUntil?: string;
};
