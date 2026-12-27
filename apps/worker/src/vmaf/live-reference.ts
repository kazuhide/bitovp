// signalstats reports YAVG and YDIF in native code values. Measure both
// signatures on the same grid, retaining Main 10 detail. The reference cuts
// and libvmaf still read the original decoded pictures.
export const LIVE_SIGNATURE_FORMAT = "format=yuv420p10le";

// Matroska/TS with early audio can start the video a fraction of a slot
// from zero. The scoring graph rebases video before its fps filter too.
export function liveSignatureFilter(fps: number) {
	return `setpts=PTS-STARTPTS,${LIVE_SIGNATURE_FORMAT},fps=${fps},signalstats,metadata=print:file=-`;
}

// The fps filter sets a time base of exactly 1/fps. Integer N in that
// time base avoids truncating a floating-point division by one frame.
// Never insert a lossy encode between the decoded push and libvmaf.
export function referencePieceArgs(
	input: string,
	start: number,
	count: number,
	output: string,
	fps: number,
) {
	return [
		"-hide_banner",
		"-nostdin",
		"-v",
		"error",
		"-i",
		input,
		"-vf",
		`fps=${fps},select='gte(n\\,${start})',setpts=N`,
		"-frames:v",
		String(count),
		"-an",
		"-fps_mode",
		"passthrough",
		"-c:v",
		"ffv1",
		"-threads:v",
		"2",
		output,
	];
}

// A NUT file's last packet time can be less than its duration by one
// frame. Give concat the exact length of each cut, including a 1-frame cut.
export function referenceList(
	pieces: readonly { path: string; frames: number }[],
	fps: number,
) {
	return pieces
		.map(({ path, frames }) => {
			if (/[\r\n]/.test(path))
				throw new Error("Invalid aligned reference path");
			return (
				"file '" +
				path.replace(/'/g, "'\\''") +
				"'\nduration " +
				(frames / fps).toFixed(9) +
				"\n"
			);
		})
		.join("");
}
export function referenceJoinArgs(list: string, dest: string) {
	return [
		"-hide_banner",
		"-nostdin",
		"-v",
		"error",
		"-f",
		"concat",
		"-safe",
		"0",
		"-i",
		list,
		"-c",
		"copy",
		dest,
	];
}
