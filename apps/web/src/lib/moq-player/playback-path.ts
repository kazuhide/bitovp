import { z } from "zod";

/** Match the standalone page's UUID-only, query-free route. */
export function moqPlaybackPath(channelId: string, runId: string) {
	if (
		!z.uuid().safeParse(channelId).success ||
		!z.uuid().safeParse(runId).success
	)
		return null;
	return `/live/${channelId.toLowerCase()}/runs/${runId.toLowerCase()}/moq#moq-preview`;
}
