import type { CredentialSummaryWire } from "@bitovp/core";
import type {
	VodInputFavoriteWire,
	VodInputTimelineDocument,
	VodInputTimelineSourceFacts,
} from "@bitovp/core/vod-input-timeline";
import type { WizardInputFile } from "../build-plan";
import type { ImageOutputLocation } from "./image-placement-dialog";
import type {
	TimelinePreparation,
	TimelinePreparationSettings,
} from "./timeline-preparation";

export type InputTimelineReadiness = {
	ready: boolean;
	probeId: string | null;
	facts: VodInputTimelineSourceFacts[];
	error: string | null;
};
export type VodInputTimelineEditorProps = {
	document: VodInputTimelineDocument;
	onChange: (next: VodInputTimelineDocument) => void;
	sources: WizardInputFile[];
	onAddSource: () => void;
	onUseFavorite?: (favorite: VodInputFavoriteWire) => void;
	canUseLogo?: boolean;
	canUseMedia?: boolean;
	imageOutput?: ImageOutputLocation;
	imageCredentials?: CredentialSummaryWire[];
	onImportPreparedSource?: (source: WizardInputFile) => void;
	previewNotice?: string;
	disabled?: boolean;
	onReadinessChange?: (state: InputTimelineReadiness) => void;
	preparationSettings?: TimelinePreparationSettings;
	preparationRejected?: boolean;
	onPreparationChange?: (value: TimelinePreparation | null) => void;
};
