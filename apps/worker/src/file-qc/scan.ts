import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createNodeProcessRunner } from "../feeder/process-runner";
import type { ProcessRunner } from "../feeder/supervisor";
import {
	buildFileQcCommand,
	type FileQcGraphRules,
	requireAbsoluteFileQcPath,
	supportsFileQcShadow,
} from "./filter-graph";
import { createFileQcParser, type FileQcParserEvent } from "./parser";
import { ShadowSession } from "./shadow/session";
import {
	hasFileQcChannelConflict,
	type NormalizedStructuralProbe,
} from "./structure";
import { createFileQcTimelineCapture } from "./timeline";

// A pre-release fileqc17 binary also reports version 17, but rejects the
// channel_conflict option during graph initialization. Only query the filter
// for disputed PCM tracks. The probe never opens the input.
async function supportsConflictOption(
	runner: ProcessRunner,
	binary: string,
	cwd: string,
	signal?: AbortSignal,
) {
	const timeout = AbortSignal.timeout(3000);
	const help = await runner
		.run(binary, ["-nostdin", "-hide_banner", "-h", "filter=audioqc"], {
			cwd,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			abortKillAfterMs: 250,
		})
		.catch(() => null);
	signal?.throwIfAborted();
	return (
		help?.code === 0 && /^\s*channel_conflict\s+<boolean>\s/mu.test(help.stdout)
	);
}

function declaredTrackEnds(
	tracks: readonly {
		index: number;
		startMs: number | null;
		durationMs: number | null;
	}[],
	originMs: number | null,
): Record<number, number> {
	const ends: Record<number, number> = {};
	for (const track of tracks) {
		if (track.durationMs === null || track.durationMs <= 0) continue;
		const endMs =
			(track.startMs ?? originMs ?? 0) + track.durationMs - (originMs ?? 0);
		if (Number.isSafeInteger(endMs) && endMs > 0) ends[track.index] = endMs;
	}
	return ends;
}

export async function scanFileQcSignals(options: {
	inputPath: string;
	scratchDir: string;
	structure: NormalizedStructuralProbe;
	rules?: FileQcGraphRules;
	threads?: number;
	captureTimeline?: boolean;
	checkIntakeCadence?: boolean;
	ffmpegPath?: string;
	ffmpegVersion: string;
	supervisedRunner?: ProcessRunner;
	signal?: AbortSignal;
	onEvent?: (event: FileQcParserEvent) => void;
}) {
	const { structure, signal } = options;
	signal?.throwIfAborted();
	const inputPath = requireAbsoluteFileQcPath(options.inputPath);
	const scratch = await mkdtemp(join(options.scratchDir, "scan-"));
	try {
		const filterInstanceSuffix = randomBytes(16).toString("hex");
		const runner = options.supervisedRunner ?? createNodeProcessRunner();
		const binary = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg";
		const nativeConflict =
			options.rules?.shadow === true &&
			(options.rules.signalScan ?? "FULL") === "FULL" &&
			supportsFileQcShadow(options.ffmpegVersion) &&
			structure.audio.some(
				(track) =>
					!track.skipAudioAnalysis &&
					!track.isDolbyE &&
					hasFileQcChannelConflict(track),
			) &&
			(await supportsConflictOption(runner, binary, scratch, signal));
		const command = buildFileQcCommand({
			inputPath,
			scratchDir: scratch,
			probe: {
				videoStreams: structure.video,
				audioStreams: structure.audio.map((track) => ({
					index: track.index,
					channels: track.channels ?? undefined,
					channelLayout: track.channelLayout ?? undefined,
					sampleRate: track.sampleRate ?? undefined,
					codec: track.codec ?? undefined,
					isDolbyE: track.isDolbyE === true,
					excludeFromAnalysis: track.skipAudioAnalysis,
					channelConflict: hasFileQcChannelConflict(track)
						? nativeConflict
							? "native"
							: "worker"
						: undefined,
				})),
			},
			rules: options.rules,
			threads: options.threads,
			ffmpegVersion: options.ffmpegVersion,
			filterInstanceSuffix,
		});
		const fullVideo =
			command.video !== null && options.rules?.signalScan !== "TARGETED";
		const shadow = command.shadowTracks.length
			? new ShadowSession({
					suffix: filterInstanceSuffix,
					tracks: command.shadowTracks,
					ffmpegVersion: options.ffmpegVersion,
					minimumBlackMs: options.rules?.minimumBlackMs ?? 500,
					minimumSilenceMs: options.rules?.minimumSilenceMs ?? 2000,
					captureAudioClock: options.rules?.captureAudioClock === true,
					loudness: options.rules?.loudnessTimeSeries === true,
				})
			: undefined;
		const parser = createFileQcParser({
			shadow,
			durationMs: structure.container.durationMs,
			captureAudioClock:
				options.rules?.captureAudioClock === true &&
				options.rules?.signalScan !== "TARGETED",
			minimumBlackMs: options.rules?.minimumBlackMs,
			minimumFreezeMs: options.rules?.minimumFreezeMs,
			requireActiveArea: fullVideo,
			captureScene: fullVideo && options.rules?.captureScene === true,
			requireExactVideoEnd: fullVideo,
			filterInstanceSuffix,
			analyzedAudioStreams: command.analyzedAudioStreams,
			loudnessStreams: command.loudnessStreams,
			loudnessTimeSeries: options.rules?.loudnessTimeSeries,
			phaseStreams: command.phaseStreams,
			reviewPairs: command.reviewPairs,
			waveTaps: command.waveTaps,
			channelCounts: Object.fromEntries(
				structure.audio.map((t) => [t.index, t.channels ?? undefined]),
			),
			videoTrackEndsMs: declaredTrackEnds(
				structure.video,
				structure.container.startMs,
			),
			audioTrackEndsMs: declaredTrackEnds(
				structure.audio,
				structure.container.startMs,
			),
			videoTracks: command.video ? [command.video.index] : [],
			audioTracks: command.audioTracks.map((track) => ({
				stream: track.index,
				isDolbyE: track.isDolbyE,
			})),
			privatePaths: [inputPath, options.inputPath, scratch],
			onEvent: options.onEvent,
		});

		const intake =
			fullVideo && options.checkIntakeCadence
				? structure.video.find((track) => track.index === command.video?.index)
				: undefined;
		const candidate =
			intake?.frameRateMode === "CFR" &&
			intake.frameRate &&
			(!intake.nominalFrameRate ||
				(intake.frameRate.num === intake.nominalFrameRate.num &&
					intake.frameRate.den === intake.nominalFrameRate.den))
				? intake.frameRate
				: undefined;
		const timelineCapture =
			options.captureTimeline && command.video
				? createFileQcTimelineCapture(
						command.video.index,
						candidate,
						shadow?.clock,
					)
				: null;
		// Output options precede the null muxer destination. The stats pipe
		// is drained during the scan so it retains no per-frame file.
		// The Linux guardian consumes FD 3 for its parent heartbeat.
		const timelineFd = options.supervisedRunner ? 4 : 3;
		const args = timelineCapture
			? [
					...command.args.slice(0, -1),
					"-enc_time_base:v:0",
					"filter",
					"-stats_enc_pre:v:0",
					`pipe:${timelineFd}`,
					"-stats_enc_pre_fmt:v:0",
					"{n} {tb} {pts}",
					"-",
				]
			: command.args;

		signal?.throwIfAborted();
		let timelineEnded = false;
		const { code: exitCode } = await runner
			.run(binary, args, {
				cwd: command.cwd,
				signal,
				abortKillAfterMs: 250,
				onStdoutChunk: parser.writeProgress,
				onStderrChunk: parser.writeStderr,
				extraOutput: timelineCapture
					? {
							fd: timelineFd,
							onChunk: timelineCapture.write,
							onEnd: () => {
								timelineEnded = true;
							},
						}
					: undefined,
			})
			.catch((error: unknown) => {
				signal?.throwIfAborted();
				throw error;
			});
		signal?.throwIfAborted();
		const analysis = parser.finish({ completed: exitCode === 0 });
		const timeline = timelineCapture?.finish(
			timelineEnded &&
				analysis.completed &&
				analysis.progress.ended &&
				analysis.decodeErrors.count === 0 &&
				analysis.processErrors.count === 0,
		);
		return {
			exitCode,
			analysis,
			timeline: timeline ?? null,
			...(shadow
				? { buildShadow: () => shadow.build(analysis, timeline ?? null) }
				: {}),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
