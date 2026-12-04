import type { VodClipState } from "@bitovp/core";

export type StandaloneVodAnalysisView = {
	state: VodClipState;
	clipState?: VodClipState;
	metadataUrl?: string;
	clips: Array<{
		id: string;
		title: string;
		width?: number;
		height?: number;
		downloadUrl: string;
	}>;
};
