import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	buildFileQcCommand,
	type FileQcGraphRules,
	requireAbsoluteFileQcPath,
} from "./filter-graph";
import { createFileQcParser, type FileQcParserEvent } from "./parser";
import type { NormalizedStructuralProbe } from "./structure";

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
	ffmpegPath?: string;
	signal?: AbortSignal;
	onEvent?: (event: FileQcParserEvent) => void;
}) {
	const { structure, signal } = options;
	signal?.throwIfAborted();
	const inputPath = requireAbsoluteFileQcPath(options.inputPath);
	const scratch = await mkdtemp(join(options.scratchDir, "scan-"));
	try {
		const filterInstanceSuffix = randomBytes(16).toString("hex");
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
				})),
			},
			rules: options.rules,
			threads: options.threads,
			filterInstanceSuffix,
		});
		const parser = createFileQcParser({
			durationMs: structure.container.durationMs,
			minimumBlackMs: options.rules?.minimumBlackMs,
			minimumFreezeMs: options.rules?.minimumFreezeMs,
			filterInstanceSuffix,
			loudnessStreams: command.loudnessStreams,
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
			privatePaths: [
				inputPath,
				options.inputPath,
				scratch,
				...command.phaseFiles.map(({ path }) => path),
				...command.loudnessFiles.map(({ path }) => path),
			],
			onEvent: options.onEvent,
		});

		signal?.throwIfAborted();
		const child = spawn(
			options.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg",
			command.args,
			{
				cwd: command.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				killSignal: "SIGKILL",
				signal,
			},
		);
		const exitCode = await new Promise<number | null>((resolve, reject) => {
			let processError: Error | null = null;
			const consume =
				(parse: (chunk: Uint8Array) => void) => (chunk: Uint8Array) => {
					if (processError) return;
					try {
						parse(chunk);
					} catch {
						processError = new Error("File QC could not read FFmpeg evidence");
						child.kill("SIGKILL");
					}
				};
			child.stdout.on("data", consume(parser.writeProgress));
			child.stderr.on("data", consume(parser.writeStderr));
			child.once("error", () => {
				processError ??= new Error("File QC could not run FFmpeg");
			});
			child.once("close", (code) => {
				if (processError) reject(processError);
				else resolve(code);
			});
		}).catch((error: unknown) => {
			signal?.throwIfAborted();
			throw error;
		});
		signal?.throwIfAborted();
		if (exitCode === 0) {
			for (const { index, path } of command.loudnessFiles) {
				try {
					for await (const chunk of createReadStream(path, { signal })) {
						parser.writeLoudness(index, chunk);
					}
				} catch {
					signal?.throwIfAborted();
					throw new Error("File QC could not read loudness measurements");
				}
			}
			for (const { index, path } of command.phaseFiles) {
				for await (const chunk of createReadStream(path, { signal })) {
					parser.writePhase(index, chunk);
				}
			}
		}
		return { exitCode, analysis: parser.finish({ completed: exitCode === 0 }) };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
