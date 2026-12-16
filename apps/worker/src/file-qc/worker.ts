import { rm } from "node:fs/promises";
import {
	FILE_QC_ALGORITHM_VERSION,
	mayAcceptFileQcAcquisitionEvidence,
	standardFileQcStageChecks,
	supportsFileQcRemediationOutputProfile,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	authorizeFileQcSpoolReclaim,
	type CommittedFileQcIdentity,
	claimFileQcJob,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	type FileQcDiscoveryCursor,
	type FileQcShadowDraft,
	failFileQcJob,
	finalizeFastStructuralFileQcJob,
	finalizeFileQcJobWithReceipt,
	pageClaimableFileQcJobs,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	persistFileQcShadowRun,
	renewFileQcLease,
	tenantOrganizationId,
} from "@bitovp/db";
import type { BrowserCredential } from "@bitovp/storage";
import {
	evaluateFileQcSignals,
	fileQcDetectionLength,
} from "./evaluate-signals";
import { createFileQcEvidenceReclaimer } from "./evidence-cleanup";
import { ffmpegVersion } from "./ffmpeg-version";
import { supportsFileQcShadow } from "./filter-graph";
import { FileQcMediaError, withSpooledFileQcObject } from "./media-job";
import {
	estimateFileQcScanBytes,
	FILE_QC_STRUCTURAL_PROBE_BYTES,
	type FileQcQualityWork,
	fileQcAdmissionFailure,
} from "./quality-work";
import { readFileQcRangePreflight } from "./range-preflight";
import { createObservedFileQcIntakeComparison } from "./reference-comparison";
import {
	inspectRemediationDecodedVideo,
	needsDecodedOrder,
	recordDecodedOrder,
} from "./remediation-decoded-video";
import { readRemediationVerification } from "./remediation-verification";
import { scanFileQcSignals } from "./scan";
import { readFileQcScratchBudget, reclaimFileQcSpools } from "./scratch";
import { unavailable } from "./shadow/budget";
import { inspectFileQcStructure } from "./structure";
import { captureFileQcThumbnails, fileQcEvidenceDirectory } from "./thumbnails";
import {
	type FileQcVideoTimeline,
	fileQcVideoTimelineSchema,
} from "./timeline";

const LEASE_MS = 120_000;
const HEARTBEAT_MS = 20_000;
const CLAIM_CANDIDATES = 8;
// Process-local conflict metrics. Neither job nor tenant identifiers are labels.
const shadowRejections = {
	REJECTED_IDENTITY_MISMATCH: 0,
	CONFLICT_EXISTING_RUN: 0,
};
export const FILE_QC_SWEEP_INTERVAL_MS = 5_000;
export { FILE_QC_ALGORITHM_VERSION };

type FileQcWorkerOptions = {
	prisma: AppPrismaClient;
	resolveCredential(id: string): Promise<BrowserCredential>;
	allowNewWork(): Promise<boolean>;
	qualityWork: FileQcQualityWork;
	scratchRoot: string;
	evidenceRoot: string;
	ffmpegPath: string;
	ffprobePath: string;
	mediaInfoPath: string;
	endpointAllowlist?: readonly string[];
};

export function createFileQcWorker(options: FileQcWorkerOptions) {
	const { prisma } = options;
	const reclaimEvidence = createFileQcEvidenceReclaimer(
		options.evidenceRoot,
		async (organizationId, ids) =>
			(
				await prisma.fileQcJob.findMany({
					where: { organizationId, id: { in: ids } },
					select: { id: true },
				})
			).map(({ id }) => id),
	);
	const discoveryCursors = new Map<string, FileQcDiscoveryCursor>();
	let active: AbortController | null = null;
	let stopping = false;

	async function tick() {
		if (active || stopping) return;
		const controller = new AbortController();
		active = controller;
		const { signal } = controller;
		try {
			const organizationId = tenantOrganizationId(prisma);
			if (!organizationId)
				throw new Error(
					"File QC requires an organization-scoped database client",
				);
			const cleanup = await Promise.allSettled([
				reclaimFileQcSpools(
					options.scratchRoot,
					organizationId,
					(owner) => authorizeFileQcSpoolReclaim(prisma, owner),
					signal,
				),
				reclaimEvidence(organizationId, signal),
			]);
			if (
				!signal.aborted &&
				cleanup.some((result) => result.status === "rejected")
			)
				console.warn(
					"[file-qc] temporary file cleanup failed; next sweep retries",
				);
			if (signal.aborted || !(await options.allowNewWork())) return;
			const { candidates, through, hasMore } = await pageClaimableFileQcJobs(
				prisma,
				CLAIM_CANDIDATES,
				discoveryCursors.get(organizationId),
			);
			if (signal.aborted) return;
			const last = candidates.at(-1);
			if (!last) {
				discoveryCursors.delete(organizationId);
				return;
			}
			let scratchBudget:
				| Awaited<ReturnType<typeof readFileQcScratchBudget>>
				| null
				| undefined;
			let job: Awaited<ReturnType<typeof claimFileQcJob>> = null;
			for (const candidate of candidates) {
				if (signal.aborted) return;
				const needsScratch = candidate.mode === "FULL";
				if (needsScratch && scratchBudget === undefined) {
					scratchBudget = await readFileQcScratchBudget(
						options.scratchRoot,
					).catch(() => {
						console.warn(
							"[file-qc] scratch capacity unavailable; full scans will retry",
						);
						return null;
					});
				}
				if (signal.aborted) return;
				if (!needsScratch || scratchBudget) {
					job = await claimFileQcJob(prisma, {
						id: candidate.id,
						leaseMs: LEASE_MS,
						scratchBudget: needsScratch
							? (scratchBudget ?? undefined)
							: undefined,
					});
				}
				// A temporary refusal leaves the row claimable. Continue past this
				// attempt next tick, then return to the head after the pass ends.
				if (candidate.id === last.id && !hasMore)
					discoveryCursors.delete(organizationId);
				else
					discoveryCursors.set(organizationId, { through, after: candidate });
				if (job) break;
			}
			if (!job) return;
			const lease = { id: job.id, leaseToken: job.leaseToken };
			const evidenceDirectory = fileQcEvidenceDirectory(
				options.evidenceRoot,
				job.organizationId,
				job.id,
				job.leaseToken,
			);
			let keepEvidence = false;
			let identity: CommittedFileQcIdentity | null = null;
			let buildShadow: () => Promise<FileQcShadowDraft> = () =>
				unavailable("NOT_APPLICABLE", null, "NO_SIGNAL_SCAN");

			let heartbeat: Promise<void> | null = null;
			const timer = setInterval(() => {
				if (heartbeat || signal.aborted) return;
				heartbeat = renewFileQcLease(prisma, lease, { leaseMs: LEASE_MS })
					.then((stillOwned) => {
						if (!stillOwned) controller.abort();
					})
					.catch(() => controller.abort())
					.finally(() => {
						heartbeat = null;
					});
			}, HEARTBEAT_MS);
			timer.unref();
			const advance = async (
				status: "PROBING" | "ANALYZING" | "EVALUATING",
				progressPct: number,
				currentStage?: string,
			) => {
				signal.throwIfAborted();
				if (
					!(await renewFileQcLease(prisma, lease, {
						leaseMs: LEASE_MS,
						status,
						progressPct,
						currentStage,
					}))
				) {
					controller.abort();
					signal.throwIfAborted();
				}
			};
			const runStructuralProbe = async <T>(
				work: (
					probeSignal: AbortSignal,
					assertOwned: () => Promise<void>,
				) => Promise<T>,
			) => {
				await advance("PROBING", 30, FILE_QC_WAITING_FOR_SCAN_CAPACITY);
				return options.qualityWork.run(
					FILE_QC_STRUCTURAL_PROBE_BYTES,
					signal,
					async (probeSignal, assertOwned) => {
						await advance("PROBING", 30);
						await assertOwned();
						return work(probeSignal, assertOwned);
					},
					{ waitForCapacity: false },
				);
			};
			try {
				signal.throwIfAborted();
				const sourceIdentity = parseFileQcSourceIdentity(job.sourceIdentity);
				const credential = await options.resolveCredential(job.credentialId);
				const source = {
					credential,
					namespaceId: job.namespaceId,
					bucket: job.bucket,
					key: job.objectKey,
					identity: sourceIdentity,
				};
				if (job.mode === "FAST_STRUCTURAL") {
					const finished = await runStructuralProbe(
						async (resourceSignal, assertOwned) => {
							const receipt = await readFileQcRangePreflight(source, {
								ffprobePath: options.ffprobePath,
								mediaInfoPath: options.mediaInfoPath,
								signal: resourceSignal,
								endpointAllowlist: options.endpointAllowlist,
							});
							if (
								!mayAcceptFileQcAcquisitionEvidence({
									required: "STRUCTURAL",
									receipt: {
										scope: receipt.scope,
										completed: true,
										matchesSource: true,
										mandatoryFactsMeasured:
											receipt.structure.tools.mediaInfoAvailable,
									},
								})
							) {
								throw new FileQcMediaError(
									"FILE_QC_RANGE_EVIDENCE_UNAVAILABLE",
								);
							}
							resourceSignal.throwIfAborted();
							await assertOwned();
							return finalizeFastStructuralFileQcJob(prisma, lease, {
								sourceIdentity,
								structuralProbe: receipt.structure,
								acquisition: {
									bytesTransferred: receipt.bytesTransferred,
									requests: { head: 0, range: receipt.requests },
									tools: receipt.tools,
								},
							});
						},
					);
					if (!finished) controller.abort();
					signal.throwIfAborted();
					return;
				}
				const snapshot = parseFileQcProfileSnapshot(job.profileSnapshot);
				const requiresRemediationVerification =
					job.triggerKey?.startsWith("remediation-validation:") === true;
				const verification = requiresRemediationVerification
					? await prisma.remediationJob.findFirst({
							where: {
								outputQcJobId: job.id,
								organizationId: job.organizationId,
							},
							select: {
								dstSha256: true,
								status: true,
								recipes: true,
								pass1Stats: true,
							},
						})
					: null;
				if (
					requiresRemediationVerification &&
					(verification?.status !== "VERIFYING" || !verification.dstSha256)
				) {
					throw new FileQcMediaError("REMEDIATION_VALIDATION_UNAVAILABLE");
				}
				let remediation:
					| ReturnType<typeof readRemediationVerification>
					| undefined;
				if (verification) {
					try {
						remediation = readRemediationVerification(
							verification.recipes,
							verification.pass1Stats,
						);
					} catch {
						throw new FileQcMediaError("REMEDIATION_VALIDATION_UNAVAILABLE");
					}
				}
				const policy = standardFileQcStageChecks(
					snapshot.rules.standardProfile,
					job.direction,
				);
				const signalScan = requiresRemediationVerification
					? "FULL"
					: policy.signalScan;
				const loudness =
					requiresRemediationVerification || policy.loudness !== "OFF";
				const requiresSignals = signalScan !== "STRUCTURE_ONLY";
				const result = await withSpooledFileQcObject(
					source,
					{
						scratchRoot: options.scratchRoot,
						lease: { ...lease, organizationId },
						signal,
						endpointAllowlist: options.endpointAllowlist,
					},
					async (file) => {
						if (verification && verification.dstSha256 !== file.sha256) {
							throw new FileQcMediaError(
								"REMEDIATION_VALIDATION_CONTENT_CHANGED",
							);
						}
						const { structure, ffmpeg } = await runStructuralProbe(
							async (probeSignal) => {
								const structure = await inspectFileQcStructure(file.path, {
									ffprobePath: options.ffprobePath,
									mediaInfoPath: options.mediaInfoPath,
									signal: probeSignal,
								});
								const canScan =
									structure.video.some((stream) => !stream.attachedPicture) ||
									structure.audio.some((stream) => !stream.skipAudioAnalysis);
								// Resolve under the existing probe lease, so legacy builds keep the same
								// graph and the same resource estimate even on a busy host.
								const ffmpeg =
									requiresSignals && canScan
										? await ffmpegVersion(options.ffmpegPath, probeSignal)
										: null;
								return { structure, ffmpeg };
							},
						);
						const allowShadow =
							signalScan === "FULL" && !requiresRemediationVerification;
						let resourceLimited = false;
						let scanStarted = false;
						const evaluate = async (
							signal: AbortSignal,
							assertOwned: () => Promise<void>,
						) => {
							scanStarted = true;
							let analysis = null;
							let observedVideoTimeline: FileQcVideoTimeline | null = null;
							if (ffmpeg) {
								await assertOwned();
								await advance("ANALYZING", 45);

								const scanned = await scanFileQcSignals({
									inputPath: file.path,
									scratchDir: file.directory,
									structure,
									ffmpegPath: options.ffmpegPath,
									ffmpegVersion: ffmpeg,
									signal,
									captureTimeline: true,
									checkIntakeCadence:
										job.direction === "INTAKE" &&
										(snapshot.rules.standardProfile === "STANDARD_FULL_GUARD" ||
											snapshot.rules.standardProfile === "FULL_SIGNAL_REVIEW"),
									supervisedRunner: options.qualityWork.supervisedRunner,
									rules: {
										shadow: allowShadow && !resourceLimited,
										signalScan,
										captureScene:
											signalScan === "FULL" && !requiresRemediationVerification,
										captureAudioClock:
											job.direction === "INTAKE" ||
											!!(
												job.referenceSnapshot &&
												policy.compareKnownIntakeFindings &&
												!requiresRemediationVerification
											),
										loudness,
										loudnessTimeSeries: loudness,
										stereoPhase: signalScan === "FULL",
										minimumBlackMs: fileQcDetectionLength(
											snapshot.rules,
											"VIDEO_BLACK",
											500,
										),
										minimumFreezeMs: fileQcDetectionLength(
											snapshot.rules,
											"VIDEO_FREEZE",
											2_000,
										),
										minimumSilenceMs: fileQcDetectionLength(
											snapshot.rules,
											"AUDIO_SILENCE",
											2_000,
										),
									},
								});
								const primary = structure.video.find((t) => !t.attachedPicture);
								if (
									(remediation?.cadence ||
										remediation?.recipes.some(
											(recipe) =>
												recipe.kind === "PILLARBOX_SCALE_PAD" ||
												recipe.kind === "NORMALIZE_INTERMEDIATE_CODEC",
										)) &&
									needsDecodedOrder(primary)
								) {
									await assertOwned();
									recordDecodedOrder(
										primary,
										await inspectRemediationDecodedVideo({
											path: file.path,
											streamIndex: primary.index,
											ffprobePath: options.ffprobePath,
											signal,
											idleTimeoutMs: 60_000,
											supervisedRunner: options.qualityWork.supervisedRunner,
										}),
									);
								}
								buildShadow =
									scanned.buildShadow ??
									(() =>
										allowShadow && !supportsFileQcShadow(ffmpeg ?? undefined)
											? unavailable(
													"NOT_SUPPORTED_BUILD",
													ffmpeg,
													"UNSUPPORTED_BUILD",
												)
											: unavailable(
													"NOT_APPLICABLE",
													ffmpeg,
													resourceLimited
														? "INSUFFICIENT_SHADOW_CAPACITY"
														: requiresRemediationVerification
															? "REMEDIATION"
															: signalScan === "FULL"
																? "NO_ELIGIBLE_TRACKS"
																: signalScan,
												));
								analysis = scanned.analysis;
								observedVideoTimeline = scanned.timeline;
							}
							await advance("EVALUATING", 95);
							const referenceQcJob = job.referenceQcJobId
								? await prisma.fileQcJob.findUnique({
										where: {
											id: job.referenceQcJobId,
											organizationId: job.organizationId,
										},
										select: {
											id: true,
											mode: true,
											direction: true,
											status: true,
											structuralProbe: true,
											targetSha256: true,
											...(job.referenceSnapshot
												? { provenance: true, signalSummary: true }
												: {}),
										},
									})
								: null;
							const referenceProbe = referenceQcJob?.structuralProbe;
							const referenceTimeline =
								referenceQcJob?.direction === "INTAKE" &&
								referenceQcJob.mode === "FULL" &&
								referenceQcJob.status === "FINISHED" &&
								referenceQcJob.targetSha256 &&
								typeof referenceProbe === "object" &&
								referenceProbe !== null &&
								"observedVideoTimeline" in referenceProbe
									? fileQcVideoTimelineSchema.safeParse(
											referenceProbe.observedVideoTimeline,
										)
									: null;
							const knownIntakeComparison =
								job.referenceSnapshot &&
								policy.compareKnownIntakeFindings &&
								!requiresRemediationVerification
									? createObservedFileQcIntakeComparison({
											profile: snapshot.rules.standardProfile,
											jobId: job.id,
											organizationId: job.organizationId,
											expected: job.referenceSnapshot,
											reference: referenceQcJob,
											file,
											outputAlgorithmVersion: FILE_QC_ALGORITHM_VERSION,
											outputTools: {
												...structure.tools,
												ffmpegVersion: ffmpeg,
											},
											outputAnalysis: analysis,
											outputTimeline: observedVideoTimeline,
										})
									: undefined;
							const report = await evaluateFileQcSignals({
								profile: snapshot.rules,
								structure,
								analysis,
								artifactConstraints: snapshot.artifactConstraints,
								direction: job.direction,
								requiresSignals,
								requiresMeasuredLoudness: requiresRemediationVerification,
								remediation,
								observedVideoTimeline,
								referenceVideoTimeline: referenceTimeline?.success
									? referenceTimeline.data
									: null,
								referenceRequested: job.referenceQcJobId !== null,
								referenceAudioTracks:
									referenceQcJob?.direction === "INTAKE" &&
									referenceQcJob.status === "FINISHED" &&
									referenceQcJob.mode === "FULL" &&
									referenceQcJob.targetSha256 &&
									typeof referenceProbe === "object" &&
									referenceProbe !== null &&
									"audio" in referenceProbe &&
									Array.isArray(referenceProbe.audio)
										? referenceProbe.audio.length
										: undefined,
								compareKnownIntakeFinding: knownIntakeComparison,
								remediationEnabled:
									credential.provider === "AWS_S3" &&
									!requiresRemediationVerification &&
									supportsFileQcRemediationOutputProfile(
										snapshot.rules.standardProfile,
									),
								signal,
							});
							const video = structure.video.find(
								(candidate) => !candidate.attachedPicture,
							);
							if (analysis?.completed && video) {
								await assertOwned();
								await captureFileQcThumbnails({
									findings: report.findings,
									directory: evidenceDirectory,
									leaseToken: job.leaseToken,
									path: file.path,
									videoStreamIndex: video.index,
									ffmpegPath: options.ffmpegPath,
									supervisedRunner: options.qualityWork.supervisedRunner,
									assertOwned,
									signal,
								});
							}
							return {
								...report,
								sourceIdentity,
								targetSha256: file.sha256,
								targetBytes: BigInt(file.bytes),
								provenance: {
									target: {
										orgId: job.organizationId,
										credentialId: job.credentialId,
										namespaceId: job.namespaceId,
										bucket: job.bucket,
										key: job.objectKey,
										objectVersion: verificationRequestSha256(sourceIdentity),
										sha256: file.sha256,
										profileDigest: snapshot.profileDigest,
										algorithmVersion: FILE_QC_ALGORITHM_VERSION,
									},
									runtime: { ...structure.tools, ffmpegVersion: ffmpeg },
								},
								structuralProbe: { ...structure, observedVideoTimeline },
							};
						};
						if (!ffmpeg) {
							return evaluate(signal, async () => signal.throwIfAborted());
						}
						const reserveShadow = allowShadow && supportsFileQcShadow(ffmpeg);
						const estimatedBytes = estimateFileQcScanBytes(
							structure,
							reserveShadow,
						);
						await advance("PROBING", 40, FILE_QC_WAITING_FOR_SCAN_CAPACITY);
						try {
							return await options.qualityWork.run(
								estimatedBytes,
								signal,
								evaluate,
								{ waitForCapacity: false },
							);
						} catch (error) {
							// Admission may deny the additional reservation. Once evaluation has
							// started, never retry a scan or release a reservation underneath it.
							const reason = fileQcAdmissionFailure(error)?.code;
							if (
								!reserveShadow ||
								scanStarted ||
								signal.aborted ||
								(reason !== "FILE_QC_RESOURCE_CAPACITY_EXCEEDED" &&
									reason !== "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE")
							)
								throw error;
							resourceLimited = true;
							return options.qualityWork.run(
								estimateFileQcScanBytes(structure),
								signal,
								evaluate,
								{ waitForCapacity: false },
							);
						}
					},
				);
				signal.throwIfAborted();
				// After a lost database response, the terminal transaction might
				// have committed. Retain evidence until its DB ownership can be read.
				keepEvidence = true;
				identity = await finalizeFileQcJobWithReceipt(prisma, lease, result);
				keepEvidence = identity !== null;
				if (!keepEvidence) {
					// A cancellation can arrive between our last abort check and the
					// row lock. The normal lease-guarded failure path resolves it.
					controller.abort();
					signal.throwIfAborted();
				}
			} catch (error) {
				const failure =
					error instanceof FileQcMediaError
						? error
						: fileQcAdmissionFailure(error);
				await failFileQcJob(prisma, lease, {
					error: failure?.code ?? "FILE_QC_PROCESSING_FAILED",
					retry: signal.aborted || failure?.retry,
					waitForScratch: failure?.code === "FILE_QC_SCRATCH_FULL",
					waitForScanCapacity:
						!signal.aborted &&
						failure?.code === "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
				});
			} finally {
				clearInterval(timer);
				await heartbeat;
				if (!keepEvidence)
					await rm(evidenceDirectory, { recursive: true, force: true });
			}
			// The heartbeat and the v2 failure/cleanup path have both ended.
			// An uncertain shadow write never retries a completed QC job.
			if (identity && !stopping) {
				try {
					const draft = await buildShadow();
					if (!stopping) {
						const outcome = await persistFileQcShadowRun(
							prisma,
							identity,
							draft,
							{ timeoutMs: 5000 },
						);
						if (
							outcome === "REJECTED_IDENTITY_MISMATCH" ||
							outcome === "CONFLICT_EXISTING_RUN"
						)
							console.warn("[file-qc] shadow observation rejected", {
								metric: "file_qc_shadow_rejections_total",
								outcome,
								value: ++shadowRejections[outcome],
							});
					}
				} catch {
					console.warn("[file-qc] shadow observation persistence unconfirmed");
				}
			}
		} finally {
			active = null;
		}
	}

	return {
		tick,
		stop() {
			stopping = true;
			discoveryCursors.clear();
			active?.abort();
		},
	};
}
