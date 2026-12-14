import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createNodeProcessRunner } from "../feeder/process-runner";
import type { ProcessRunner } from "../feeder/supervisor";
import { requireAbsoluteFileQcPath } from "./filter-graph";
import { FileQcMediaError } from "./media-job";
import { createLineReader } from "./parser-lines";
import type { RemediationAvcTarget } from "./remediation-avc";
import type { RemediationTelecineEvidence } from "./remediation-cadence";
import {
	inspectRemediationDecodedVideo,
	needsDecodedOrder,
	recordDecodedOrder,
	remediationFrameCount,
} from "./remediation-decoded-video";
import {
	buildRemediationCommand,
	buildRemediationLoudnessAnalysis,
	createRemediationCadenceAnalysis,
	parseRemediationLoudnessStats,
	type RemediationLoudnessStats,
	type RemediationRecipe,
	remediationRecipeSchema,
	type VerifiedRemediationInput,
} from "./remediation-recipes";
import {
	expectedRemediationCadence,
	type RemediationCadence,
	type RemediationCadencePoint,
	remediationStructureMismatches,
	type StoredRemediationLoudnessTarget,
} from "./remediation-verification";
import {
	isFileQcScratchCapacityError,
	readFileQcScratchBudget,
} from "./scratch";
import {
	inspectFileQcStructure,
	type NormalizedStructuralProbe,
} from "./structure";

const exec = promisify(execFile);
const algorithmVersion = "file-qc-remediation-v1";
const NATIVE_IDLE_TIMEOUT_MS = 120_000;
const logLine =
	/^(?:\[[^\]]+\][ \t]+)?\[(panic|fatal|error|warning|info|verbose|debug|trace)\](?:[ \t]|$)/u;
const loudnessHeader =
	/^\[loudnorm@remediation @ 0x[0-9a-f]+\] \[info\][ \t]*$/iu;

type RemediationStepReceipt = {
	recipe: RemediationRecipe;
	redactedArgv: string[][];
	pass1Stats?: RemediationLoudnessStats;
	telecineEvidence?: RemediationTelecineEvidence;
};

export type RemediationReceipt = {
	sha256: string;
	size: number;
	algorithmVersion: string;
	runtime: {
		ffmpegVersion: string;
		ffprobeVersion: string | null;
		mediaInfoVersion: string | null;
		wallClockMs: number;
	};
	steps: RemediationStepReceipt[];
	loudnessTargets: readonly StoredRemediationLoudnessTarget[];
	cadence: RemediationCadence | null;
};

export type LocalRemediationOutput = {
	path: string;
	structure: NormalizedStructuralProbe;
	receipt: RemediationReceipt;
};

type RemediationOptions<T> = {
	input: VerifiedRemediationInput;
	recipes: readonly RemediationRecipe[];
	scratchDir: string;
	maximumOutputBytes?: number;
	fileSizeLimiterPath?: string;
	audioSource?: VerifiedRemediationInput;
	outputFormat?: "mov" | "mkv";
	tools?: {
		ffmpegPath?: string;
		ffprobePath?: string;
		mediaInfoPath?: string;
	};
	threads?: number;
	nativeIdleTimeoutMs?: number;
	signal?: AbortSignal;
	supervisedRunner?: ProcessRunner;
	beforeNativeWork?(): Promise<void>;
	consume(output: LocalRemediationOutput, signal?: AbortSignal): Promise<T>;
};

function sameFileStamp(current: BigIntStats, prior: BigIntStats) {
	return (
		current.dev === prior.dev &&
		current.ino === prior.ino &&
		current.size === prior.size &&
		current.mtimeNs === prior.mtimeNs &&
		current.ctimeNs === prior.ctimeNs
	);
}

async function localFileStamp(path: string): Promise<BigIntStats> {
	const stat = await lstat(path, { bigint: true }).catch(() => {
		throw new Error("Remediation requires an accessible local media file");
	});
	if (
		!stat.isFile() ||
		stat.size < 1n ||
		stat.size > BigInt(Number.MAX_SAFE_INTEGER)
	)
		throw new Error("Remediation requires a nonempty regular media file");
	return stat;
}

async function verifyStagedInput(input: VerifiedRemediationInput) {
	const path = requireAbsoluteFileQcPath(input.path);
	const stamp = await localFileStamp(path);
	if (
		input.structure.container.sizeBytes !== null &&
		input.structure.container.sizeBytes !== Number(stamp.size)
	) {
		throw new Error("Remediation source differs from its structural evidence");
	}
	return { ...input, path, stamp };
}

async function assertStable(artifact: { path: string; stamp: BigIntStats }) {
	if (!sameFileStamp(await localFileStamp(artifact.path), artifact.stamp)) {
		throw new Error("A remediation media file changed during processing");
	}
}

async function digestFile(
	artifact: { path: string; stamp: BigIntStats },
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const file = await open(
		artifact.path,
		constants.O_RDONLY | constants.O_NOFOLLOW,
	).catch(() => {
		throw new Error("Cannot open the completed remediation output");
	});
	try {
		if (!sameFileStamp(await file.stat({ bigint: true }), artifact.stamp))
			throw new Error("Remediation output changed before hashing");
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of file.createReadStream({
			autoClose: false,
			signal,
		})) {
			size += chunk.length;
			hash.update(chunk);
		}
		if (
			size !== Number(artifact.stamp.size) ||
			!sameFileStamp(await file.stat({ bigint: true }), artifact.stamp)
		) {
			throw new Error("Remediation output changed during hashing");
		}
		await assertStable(artifact);
		signal?.throwIfAborted();
		return { sha256: hash.digest("hex"), size };
	} finally {
		await file.close();
	}
}

async function ffmpegVersion(binary: string, signal?: AbortSignal) {
	try {
		const { stdout } = await exec(binary, ["-version"], {
			encoding: "utf8",
			timeout: 5_000,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024,
			signal,
		});
		const version =
			/^ffmpeg version ([0-9a-z][0-9a-z.+~-]{0,79})(?:[ \t\r\n]|$)/iu.exec(
				stdout,
			)?.[1];
		if (version) return version;
	} catch {
		signal?.throwIfAborted();
	}
	throw new Error("Cannot identify the FFmpeg remediation runtime");
}

/** Keep only the named loudnorm report. Other diagnostic text never reaches a receipt. */
function readDiagnostics(expectLoudness: boolean, requireStableVideo = false) {
	let report = "";
	let collecting = false;
	let opened = false;
	let completed = false;
	const malformed = () => {
		throw new Error("Malformed FFmpeg remediation diagnostics");
	};
	const pipe = createLineReader(
		8192,
		(line) => {
			if (line === "") return;
			if (collecting) {
				if (!opened) {
					if (line !== "{") malformed();
					opened = true;
				}
				report += `${line}\n`;
				if (report.length > 4096) malformed();
				if (line === "}") {
					collecting = false;
					completed = true;
				}
				return;
			}
			const level = logLine.exec(line)?.[1];
			if (!level || line.includes("\u0000")) {
				malformed();
			}
			if (level === "panic" || level === "fatal" || level === "error")
				throw new Error("FFmpeg reported a remediation error");
			if (
				requireStableVideo &&
				/^\[(?:vf#\d+:\d+|fc#\d+) @ 0x[0-9a-f]+\] \[info\] Reconfiguring filter graph\b/u.test(
					line,
				)
			)
				throw new Error(
					"FFmpeg reconfigured the video filter graph during inverse telecine",
				);
			if (loudnessHeader.test(line)) {
				if (!expectLoudness || completed) malformed();
				report = `${line}\n`;
				collecting = true;
			}
		},
		malformed,
	);
	return {
		write: pipe.write,
		finish() {
			pipe.finish();
			if (collecting || (expectLoudness && !completed)) malformed();
			return expectLoudness ? parseRemediationLoudnessStats(report) : undefined;
		},
	};
}

function readProgress(onAdvance: () => void) {
	let ended = false;
	let payload = false;
	let furthestFrame = 0;
	let furthestTimeUs = 0;
	let advancing = false;
	const malformed = () => {
		throw new Error("Malformed FFmpeg remediation progress");
	};
	const pipe = createLineReader(
		512,
		(line) => {
			if (!/^[A-Za-z0-9_]+=[ -~]*$/u.test(line) || ended) malformed();
			if (!line.startsWith("progress=")) {
				payload = true;
				const metric = /^(frame|out_time_us)=\s*(\d{1,15})$/u.exec(line);
				const value = Number(metric?.[2]);
				if (metric?.[1] === "frame" && value > furthestFrame) {
					furthestFrame = value;
					advancing = true;
				} else if (metric?.[1] === "out_time_us" && value > furthestTimeUs) {
					furthestTimeUs = value;
					advancing = true;
				}
				return;
			}
			if (!payload || (line !== "progress=continue" && line !== "progress=end"))
				malformed();
			ended = line === "progress=end";
			if (advancing && !ended) onAdvance();
			advancing = false;
			payload = false;
		},
		malformed,
	);
	return {
		write: pipe.write,
		finish() {
			pipe.finish();
			if (!ended)
				throw new Error("FFmpeg remediation did not report progress=end");
		},
	};
}

async function runPass(
	binary: string,
	args: string[],
	cwd: string,
	options: {
		idleTimeoutMs: number;
		expectLoudness?: boolean;
		requireStableVideo?: boolean;
		cadenceFd?: 3 | 4;
		readCadence?: (chunk: Uint8Array) => void;
		signal?: AbortSignal;
		supervisedRunner?: ProcessRunner;
	},
) {
	const {
		signal,
		idleTimeoutMs,
		expectLoudness = false,
		requireStableVideo,
		cadenceFd = 3,
		readCadence,
		supervisedRunner,
	} = options;
	signal?.throwIfAborted();
	const diagnostics = readDiagnostics(expectLoudness, requireStableVideo);
	const controller = new AbortController();
	const runSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	let failure: Error | undefined;
	const watchdog = setTimeout(() => {
		failure ??= new Error("FFmpeg remediation stopped making progress");
		controller.abort();
	}, idleTimeoutMs).unref();
	const progress = readProgress(() => watchdog.refresh());
	const feed = (write: (chunk: Uint8Array) => void) => (chunk: Uint8Array) => {
		if (failure) return;
		try {
			write(chunk);
		} catch (error) {
			failure =
				error instanceof Error
					? error
					: new Error("Malformed FFmpeg remediation stream");
			controller.abort();
		}
	};

	let cadenceEnded = !readCadence;
	try {
		const { code } = await (supervisedRunner ?? createNodeProcessRunner()).run(
			binary,
			args,
			{
				cwd,
				signal: runSignal,
				abortKillAfterMs: 250,
				onStdoutChunk: feed(progress.write),
				onStderrChunk: feed(diagnostics.write),
				extraOutput: readCadence
					? {
							fd: cadenceFd,
							onChunk: feed(readCadence),
							onEnd: () => {
								cadenceEnded = true;
							},
						}
					: undefined,
			},
		);
		signal?.throwIfAborted();
		if (failure) throw failure;
		if (code !== 0 || !cadenceEnded)
			throw new Error("FFmpeg remediation did not complete successfully");
		progress.finish();
		return diagnostics.finish();
	} finally {
		clearTimeout(watchdog);
	}
}

function fileFormat(value: string) {
	if (value !== "mov" && value !== "mkv")
		throw new Error("Invalid remediation output format");
	return value;
}

function assertRemediationStructure(
	recipes: readonly RemediationRecipe[],
	structure: NormalizedStructuralProbe,
	avcTarget?: RemediationAvcTarget,
) {
	const [issue] = remediationStructureMismatches(recipes, structure, avcTarget);
	if (issue) throw new Error(issue.message);
}

function outputScratchFull(nativeWorkStarted: boolean) {
	return new FileQcMediaError(
		nativeWorkStarted ? "REMEDIATION_SCRATCH_FULL" : "FILE_QC_SCRATCH_FULL",
		true,
	);
}

/** The output and its directory are owned until the consumer settles. */
export async function executeRemediation<T>(
	options: RemediationOptions<T>,
): Promise<{
	receipt: RemediationReceipt;
	result: T;
}> {
	const {
		audioSource,
		signal,
		threads,
		tools,
		maximumOutputBytes,
		supervisedRunner,
	} = options;
	// The Linux process guardian reserves FD 3 for its control pipe.
	const cadenceFd = supervisedRunner ? 4 : 3;
	signal?.throwIfAborted();
	if (
		maximumOutputBytes !== undefined &&
		(!Number.isSafeInteger(maximumOutputBytes) || maximumOutputBytes < 1)
	)
		throw new RangeError("Invalid remediation output size limit");
	const idleTimeoutMs = options.nativeIdleTimeoutMs ?? NATIVE_IDLE_TIMEOUT_MS;
	if (
		!Number.isSafeInteger(idleTimeoutMs) ||
		idleTimeoutMs < 1 ||
		idleTimeoutMs > NATIVE_IDLE_TIMEOUT_MS
	)
		throw new RangeError("Invalid FFmpeg remediation idle timeout");
	const startedAt = performance.now();
	const outputFormat = fileFormat(options.outputFormat ?? "mov");
	const recipes = remediationRecipeSchema.array().min(1).parse(options.recipes);
	const needsAudioSource = recipes.some(
		({ kind }) => kind === "REMUX_AUDIO_PASSTHROUGH",
	);
	if (Boolean(audioSource) !== needsAudioSource)
		throw new Error(
			"Remediation audio rewrap requires its verified audio source",
		);

	const original = await verifyStagedInput({
		...options.input,
		structure: {
			...options.input.structure,
			video: options.input.structure.video.map((video) => ({ ...video })),
		},
	});
	const donor = audioSource ? await verifyStagedInput(audioSource) : undefined;
	const root = await realpath(requireAbsoluteFileQcPath(options.scratchDir));
	signal?.throwIfAborted();
	const scratch = await mkdtemp(join(root, "remediation-")).catch((error) => {
		signal?.throwIfAborted();
		if (isFileQcScratchCapacityError(error)) throw outputScratchFull(false);
		throw error;
	});
	try {
		const binary = tools?.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg";
		const version = await ffmpegVersion(binary, signal);
		let nativeWorkStarted = false;
		const beginNativeWork = async () => {
			if (nativeWorkStarted) return;
			await options.beforeNativeWork?.();
			signal?.throwIfAborted();
			nativeWorkStarted = true;
		};
		const steps: RemediationStepReceipt[] = [];
		const loudnessTargets = new Map<number, StoredRemediationLoudnessTarget>();
		const inspectDecodedVideo = ({
			path,
			structure,
		}: VerifiedRemediationInput) => {
			const primary = structure.video.filter((track) => !track.attachedPicture);
			if (primary.length !== 1 || !primary[0])
				throw new Error(
					"Remediation verification requires one decoded video stream",
				);
			return inspectRemediationDecodedVideo({
				path,
				streamIndex: primary[0].index,
				ffprobePath: tools?.ffprobePath,
				threads,
				idleTimeoutMs,
				signal,
				supervisedRunner,
			});
		};
		let sourceCadence: RemediationCadencePoint | undefined;
		let outputCadence: RemediationCadencePoint | undefined;
		let avcTarget: RemediationAvcTarget | undefined;
		let input = original;
		for (const [index, recipe] of recipes.entries()) {
			signal?.throwIfAborted();
			await assertStable(input);
			const audio =
				recipe.kind === "REMUX_AUDIO_PASSTHROUGH" ? donor : undefined;
			if (audio) await assertStable(audio);
			const step: RemediationStepReceipt = { recipe, redactedArgv: [] };
			const loudness = recipe.kind === "LOUDNESS_2PASS_NORMALIZE";
			let stepCadence: RemediationCadence | null = null;
			const sourcePicture = input.structure.video.find(
				(t) => !t.attachedPicture,
			);
			if (loudness) {
				const first = buildRemediationLoudnessAnalysis({
					input,
					recipe,
					threads,
				});
				step.redactedArgv.push(first.redactedArgv);
				await beginNativeWork();
				step.pass1Stats = await runPass(binary, first.args, scratch, {
					idleTimeoutMs,
					expectLoudness: true,
					signal,
					supervisedRunner,
				});
				await assertStable(input);
			}
			if (recipe.kind === "INVERSE_TELECINE") {
				const cadence = createRemediationCadenceAnalysis({
					input,
					recipe,
					threads,
					outputFd: cadenceFd,
				});
				step.redactedArgv.push(cadence.redactedArgv);
				await beginNativeWork();
				await runPass(binary, cadence.args, scratch, {
					idleTimeoutMs,
					requireStableVideo: true,
					cadenceFd,
					readCadence: cadence.write,
					signal,
					supervisedRunner,
				});
				step.telecineEvidence = cadence.finish();
				stepCadence = expectedRemediationCadence(
					recipe,
					step.telecineEvidence.sourceFrameCount,
				);
				await assertStable(input);
			} else if (recipe.kind === "HARD_TELECINE") {
				await beginNativeWork();
				const decoded = await inspectDecodedVideo(input);
				if (sourcePicture) recordDecodedOrder(sourcePicture, decoded);
				stepCadence = expectedRemediationCadence(recipe, decoded.frameCount);
				if (!decoded.matchesCadence(stepCadence.source, "PROGRESSIVE"))
					throw new Error(
						"Hard telecine requires a complete decoded progressive source on its original clock",
					);
				await assertStable(input);
			}

			if (
				(recipe.kind === "PILLARBOX_SCALE_PAD" ||
					recipe.kind === "NORMALIZE_INTERMEDIATE_CODEC") &&
				needsDecodedOrder(sourcePicture)
			) {
				await beginNativeWork();
				recordDecodedOrder(sourcePicture, await inspectDecodedVideo(input));
				await assertStable(input);
			}

			const extension = index + 1 === recipes.length ? outputFormat : "mov";
			const path = join(scratch, `step-${index + 1}.${extension}`);
			const second = buildRemediationCommand({
				input,
				outputPath: path,
				recipe,
				audioSource: audio,
				threads,
				loudnessStats: step.pass1Stats,
				telecineEvidence: step.telecineEvidence,
			});
			step.redactedArgv.push(second.redactedArgv);
			if (recipe.kind === "LOUDNESS_2PASS_NORMALIZE") {
				const audioOrdinal = second.loudnessAudioOrdinal;
				if (audioOrdinal === undefined || audioOrdinal < 0)
					throw new Error("Cannot identify the rendered loudness target track");
				loudnessTargets.set(audioOrdinal, {
					audioOrdinal,
					recipeIndex: index,
					targetCentiLufs: Math.round(recipe.targetLufs * 100),
					maximumCentiDbTp: Math.round(recipe.truePeakDbtp * 100),
				});
			} else if (recipe.kind === "REMUX_AUDIO_PASSTHROUGH") {
				loudnessTargets.clear();
			}
			// Limit bytes before FFmpeg opens the new file. The kernel limit
			// applies even while the muxer is writing or seeking its trailer.
			let renderBinary = binary;
			let renderArgs = second.args;
			let outputBudget: { limit: bigint; error: FileQcMediaError } | undefined;
			if (maximumOutputBytes !== undefined) {
				const { availableBytes } = await readFileQcScratchBudget(scratch).catch(
					(error) => {
						signal?.throwIfAborted();
						if (isFileQcScratchCapacityError(error))
							throw outputScratchFull(nativeWorkStarted);
						throw error;
					},
				);
				if (availableBytes === 0n) throw outputScratchFull(nativeWorkStarted);
				const maximum = BigInt(maximumOutputBytes);
				const limit = maximum < availableBytes ? maximum : availableBytes;
				outputBudget = {
					limit,
					error:
						limit < maximum
							? new FileQcMediaError("REMEDIATION_SCRATCH_FULL", true)
							: new FileQcMediaError("REMEDIATION_OUTPUT_TOO_LARGE"),
				};
				renderBinary = requireAbsoluteFileQcPath(
					options.fileSizeLimiterPath ?? "/usr/bin/prlimit",
				);
				renderArgs = [
					`--fsize=${limit}:${limit}`,
					"--core=0:0",
					"--",
					binary,
					...second.args,
				];
			}
			await beginNativeWork();
			try {
				await runPass(renderBinary, renderArgs, scratch, {
					idleTimeoutMs,
					expectLoudness: loudness,
					requireStableVideo: step.telecineEvidence !== undefined,
					signal,
					supervisedRunner,
				});
			} catch (error) {
				signal?.throwIfAborted();
				if (outputBudget) {
					const partial = await lstat(path, { bigint: true }).catch(() => null);
					if (partial?.size === outputBudget.limit) throw outputBudget.error;
				}
				throw error;
			}
			await assertStable(input);
			if (audio) await assertStable(audio);
			const stamp = await localFileStamp(path);
			if (outputBudget && stamp.size > outputBudget.limit)
				throw outputBudget.error;
			const structure = await inspectFileQcStructure(path, {
				...tools,
				signal,
			});
			if (
				!structure.video.some(
					({ attachedPicture, codec }) => !attachedPicture && codec,
				) &&
				!structure.audio.some(({ codec }) => codec)
			) {
				throw new Error(
					"Remediation output has no identifiable playable streams",
				);
			}
			if (
				structure.container.sizeBytes !== null &&
				structure.container.sizeBytes !== Number(stamp.size)
			) {
				throw new Error(
					"Remediation output differs from its structural evidence",
				);
			}
			const generated = { path, stamp, structure };
			avcTarget = second.avcTarget ?? avcTarget;
			const activeCadence = stepCadence?.output ?? outputCadence;
			const outputPicture = structure.video.find((t) => !t.attachedPicture);
			const decoded =
				activeCadence ||
				second.avcTarget?.intra ||
				(avcTarget && needsDecodedOrder(outputPicture))
					? await inspectDecodedVideo(generated)
					: undefined;
			if (decoded && outputPicture) recordDecodedOrder(outputPicture, decoded);
			assertRemediationStructure([recipe], structure, avcTarget);
			if (decoded) {
				if (
					activeCadence &&
					!decoded.matchesCadence(
						activeCadence,
						activeCadence.rateNumerator === 30_000 ? "TFF" : "PROGRESSIVE",
					)
				)
					throw new Error(
						"The decoded output cadence, field order, or duration does not match the requested correction",
					);
				if (second.avcTarget?.intra) {
					if (!decoded.allKeyFrames)
						throw new Error(
							"The decoded output contains non-keyframes after intermediate codec normalization",
						);
					const sourceFrames = remediationFrameCount(sourcePicture);
					if (
						!stepCadence &&
						sourceFrames != null &&
						sourceFrames !== decoded.frameCount
					)
						throw new Error(
							"Intermediate normalization changed the source video frame count",
						);
				}
			}
			if (stepCadence) {
				sourceCadence ??= stepCadence.source;
				outputCadence = stepCadence.output;
			}
			await assertStable(generated);
			if (input !== original) await rm(input.path);
			input = generated;
			steps.push(step);
		}
		assertRemediationStructure(recipes, input.structure, avcTarget);
		const digest = await digestFile(input, signal);
		await assertStable(original);
		if (donor) await assertStable(donor);
		const receipt = {
			...digest,
			algorithmVersion: avcTarget
				? "file-qc-remediation-avc-v2"
				: algorithmVersion,
			runtime: {
				ffmpegVersion: version,
				ffprobeVersion: input.structure.tools.ffprobeVersion,
				mediaInfoVersion: input.structure.tools.mediaInfoVersion,
				wallClockMs: Math.round(performance.now() - startedAt),
			},
			steps,
			loudnessTargets: [...loudnessTargets.values()].sort(
				(a, b) => a.audioOrdinal - b.audioOrdinal,
			),
			cadence:
				sourceCadence && outputCadence
					? { source: sourceCadence, output: outputCadence }
					: null,
		};
		signal?.throwIfAborted();
		const result = await options.consume(
			{ path: input.path, structure: input.structure, receipt },
			signal,
		);
		signal?.throwIfAborted();
		return { receipt, result };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
