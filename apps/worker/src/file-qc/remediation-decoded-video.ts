import { createNodeProcessRunner } from "../feeder/process-runner";
import type { ProcessRunner } from "../feeder/supervisor";
import {
	FILE_QC_SINGLE_FILE_DEMUXERS,
	requireAbsoluteFileQcPath,
} from "./filter-graph";
import { createLineReader } from "./parser-lines";
import type { RemediationCadencePoint } from "./remediation-verification";
import type { NormalizedStructuralProbe } from "./structure";

const clockLine = /^stream\|time_base=([1-9]\d{0,9})\/([1-9]\d{0,9})$/u;
const signedTick = /^-?\d{1,19}$/u;
const frameDuration = /^[1-9]\d{0,18}$/u;

type Video = NormalizedStructuralProbe["video"][number];
type Order = "TFF" | "BFF" | "PROGRESSIVE";

// MOV and other containers can carry field-coded frames without a stream
// field_order. Keep the complete decode tied to this exact probe without
// rewriting the ffprobe or MediaInfo declarations in the structural report.
const decodedTracks = new WeakMap<
	Video,
	{ order: Order; frameCount: number }
>();

export function needsDecodedOrder(
	video: Video | undefined,
): video is Video & { ffprobeScanOrder: null } {
	return !!video && !video.ffprobeScanOrder && !decodedTracks.has(video);
}

export function remediationFrameCount(video: Video | undefined) {
	return (
		video?.declaredFrameCount ??
		(video && decodedTracks.get(video)?.frameCount) ??
		null
	);
}

// An unpaired ScanType can contradict a proposed order. It cannot establish
// which field is first or identify a container versus a bitstream declaration.
export function conflictsWithScanType(video: Video | undefined, order: Order) {
	switch (video?.scanType?.toLowerCase()) {
		case "interlaced":
			return order === "PROGRESSIVE";
		case "progressive":
			return order !== "PROGRESSIVE";
		case "mixed":
			return true;
		default:
			return false;
	}
}

export function remediationOrders(video: Video | undefined): Order[] {
	if (!video) return [];
	return [
		video.ffprobeScanOrder,
		video.containerScanOrder,
		video.bitstreamScanOrder,
		decodedTracks.get(video)?.order,
	].filter((order) => order != null);
}

export function recordDecodedOrder(
	video: Video,
	decoded: { scanOrder: Order | null; frameCount: number },
) {
	const knownFrames = remediationFrameCount(video);
	if (
		!decoded.scanOrder ||
		!Number.isSafeInteger(decoded.frameCount) ||
		decoded.frameCount < 1 ||
		(knownFrames !== null && knownFrames !== decoded.frameCount) ||
		conflictsWithScanType(video, decoded.scanOrder) ||
		remediationOrders(video).some((order) => order !== decoded.scanOrder)
	)
		throw new Error(
			"Decoded field order differs or lacks consistent evidence across the complete track",
		);
	decodedTracks.set(video, {
		order: decoded.scanOrder,
		frameCount: decoded.frameCount,
	});
}

function scanOrder(
	interlaced: string | undefined,
	top: string | undefined,
): Order | null {
	if (interlaced === "0") return "PROGRESSIVE";
	if (interlaced !== "1") return null;
	return top === "1" ? "TFF" : top === "0" ? "BFF" : null;
}

export function createRemediationDecodedVideoReader(onFrame: () => void) {
	let clock: { num: bigint; den: bigint } | null = null;
	let frames = 0;
	let period: bigint | null = null;
	let expectedNextPts: bigint | null = null;
	let order: Order | null = null;
	let allKeyFrames = true;
	let finalNewline = false;
	const malformed = () => {
		throw new Error("Invalid decoded video evidence from FFprobe");
	};
	const reader = createLineReader(
		2_048,
		(line) => {
			const base = clockLine.exec(line);
			if (base?.[1] && base[2] && !clock && frames > 0) {
				clock = { num: BigInt(base[1]), den: BigInt(base[2]) };
				return;
			}
			if (!line.startsWith("frame|") || clock) return malformed();
			const fields = new Map(
				line
					.split("|")
					.slice(1)
					.map((field) => {
						const separator = field.indexOf("=");
						return [field.slice(0, separator), field.slice(separator + 1)];
					}),
			);
			const key = fields.get("key_frame");
			if (key !== "0" && key !== "1") return malformed();
			allKeyFrames &&= key === "1";
			const scan = scanOrder(
				fields.get("interlaced_frame"),
				fields.get("top_field_first"),
			);
			if (frames === 0 || order !== scan) order = frames === 0 ? scan : null;
			const pts = fields.get("pts") ?? "";
			const duration = fields.get("duration") ?? "";
			if (signedTick.test(pts) && frameDuration.test(duration)) {
				const start = BigInt(pts);
				const ticks = BigInt(duration);
				if (frames === 0) period = ticks;
				else if (ticks !== period || start !== expectedNextPts) period = null;
				expectedNextPts = start + ticks;
			} else {
				period = null;
				expectedNextPts = null;
			}
			frames++;
			if (!Number.isSafeInteger(frames)) return malformed();
			onFrame();
		},
		malformed,
	);
	return {
		write(chunk: Uint8Array) {
			if (chunk.length === 0) return;
			finalNewline = chunk[chunk.length - 1] === 10;
			reader.write(chunk);
		},
		finish() {
			if (!finalNewline || !clock || frames === 0)
				throw new Error("Decoded video evidence is incomplete");
			const { num, den } = clock;
			return {
				frameCount: frames,
				allKeyFrames,
				scanOrder: order,
				matchesCadence(
					expected: RemediationCadencePoint,
					expectedOrder: Order,
				) {
					// Every presentation interval, including the final decoded
					// frame's duration, has the same exact rational period.
					return (
						frames === expected.frameCount &&
						order === expectedOrder &&
						period !== null &&
						period * num * BigInt(expected.rateNumerator) === 1_001n * den
					);
				},
			};
		},
	};
}

/** Observe decoded frame timing and flags without buffering a frame ledger. */
export async function inspectRemediationDecodedVideo(options: {
	path: string;
	streamIndex: number;
	ffprobePath?: string;
	threads?: number;
	idleTimeoutMs: number;
	signal?: AbortSignal;
	supervisedRunner?: ProcessRunner;
}) {
	const { signal, idleTimeoutMs, supervisedRunner } = options;
	signal?.throwIfAborted();
	const args = [
		"-v",
		"error",
		"-protocol_whitelist",
		"file",
		"-format_whitelist",
		FILE_QC_SINGLE_FILE_DEMUXERS,
		"-threads",
		String(options.threads ?? 2),
		"-select_streams",
		String(options.streamIndex),
		"-show_frames",
		"-show_streams",
		"-show_entries",
		"frame=key_frame,pts,duration,interlaced_frame,top_field_first:frame_side_data=:stream=time_base:stream_tags=:stream_disposition=",
		"-of",
		"compact=p=1:nk=0",
		requireAbsoluteFileQcPath(options.path),
	];
	const controller = new AbortController();
	const runSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	let failure: Error | undefined;
	const stop = (error: Error) => {
		failure ??= error;
		controller.abort();
	};
	const idle = setTimeout(
		() =>
			stop(
				new Error(
					"FFprobe stopped advancing during decoded video verification",
				),
			),
		idleTimeoutMs,
	).unref();
	const reader = createRemediationDecodedVideoReader(() => idle.refresh());
	try {
		const { code } = await (supervisedRunner ?? createNodeProcessRunner()).run(
			options.ffprobePath ?? process.env.FFPROBE_PATH ?? "ffprobe",
			args,
			{
				signal: runSignal,
				abortKillAfterMs: 250,
				onStderrChunk: () =>
					stop(new Error("FFprobe reported a decoded video error")),
				onStdoutChunk: (chunk) => {
					if (failure) return;
					try {
						reader.write(chunk);
					} catch (error) {
						stop(
							error instanceof Error
								? error
								: new Error("Invalid decoded video evidence"),
						);
					}
				},
			},
		);
		signal?.throwIfAborted();
		if (failure) throw failure;
		if (code !== 0) throw new Error("FFprobe did not verify the decoded video");
		return reader.finish();
	} finally {
		clearTimeout(idle);
	}
}
