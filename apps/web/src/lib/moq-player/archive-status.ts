import type { MoqArchiveIssue, MoqRecordingState } from "./recording";

export type MoqArchiveSave = { sessionId: string; startedAt: string } & (
	| {
			state: Exclude<MoqRecordingState, "idle" | "unavailable" | "unconfirmed">;
	  }
	| { state: "unconfirmed"; confirmUntilMs: number; issue?: MoqArchiveIssue }
);

/**
 * A recording-started event alone says nothing about the upload outcome.
 * Use a saved recording only after a fresh history read and document binding.
 * A local receipt can precede the history refresh. Never synthesize a URL.
 */
export function moqArchiveStatus(evidence: {
	hasMetadata: boolean;
	hasBoundUrl: boolean;
	mediaError: boolean;
	captureStarted: boolean;
	local: MoqArchiveSave["state"] | null;
}) {
	if (evidence.hasMetadata) {
		if (!evidence.hasBoundUrl) return "unavailable";
		return evidence.mediaError ? "playbackFailed" : "ready";
	}
	return (
		evidence.local ?? (evidence.captureStarted ? "startedOnly" : "missing")
	);
}
