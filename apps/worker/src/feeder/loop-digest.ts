import type { ProcessRunner } from "./supervisor";

/**
 * Bound replay to the AVC and AAC actually pushed. A hardware encoder can
 * insert a different clock value in SEI on each run even with identical
 * pictures. Ignore SEI in the digest only. Include the SPS/PPS by converting
 * the MP4 sample description to Annex B. This never changes the loop file.
 */
export async function digestNormalizedLoop(
	deps: { runner: ProcessRunner; ffmpegPath: string },
	path: string,
	signal?: AbortSignal,
) {
	const digest = await deps.runner.run(
		deps.ffmpegPath,
		[
			"-nostdin",
			"-v",
			"error",
			"-xerror",
			"-i",
			path,
			"-map",
			"0:V:0",
			"-map",
			"0:a:0?",
			"-c",
			"copy",
			"-bsf:v",
			"h264_mp4toannexb,filter_units=remove_types=6",
			"-f",
			"hash",
			"-hash",
			"sha256",
			"pipe:1",
		],
		{ signal },
	);
	const sha = /^SHA256=([a-f0-9]{64})$/.exec(digest.stdout.trim())?.[1];
	if (digest.code !== 0 || !sha)
		throw new Error("Cannot hash the normalized loop");
	return sha;
}
