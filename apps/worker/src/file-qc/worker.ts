import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import {
	standardFileQcStageChecks,
	supportsFileQcRemediationOutputProfile,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	authorizeFileQcSpoolReclaim,
	claimFileQcJob,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	type FileQcDiscoveryCursor,
	failFileQcJob,
	finalizeFileQcJob,
	pageClaimableFileQcJobs,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	renewFileQcLease,
	tenantOrganizationId,
} from "@bitovp/db";
import type { BrowserCredential } from "@bitovp/storage";
import {
	evaluateFileQcSignals,
	fileQcDetectionLength,
} from "./evaluate-signals";
import { createFileQcEvidenceReclaimer } from "./evidence-cleanup";
import { FileQcMediaError, withSpooledFileQcObject } from "./media-job";
import {
	estimateFileQcScanBytes,
	type FileQcQualityWork,
	fileQcAdmissionFailure,
} from "./quality-work";
import { readRemediationVerification } from "./remediation-verification";
import { scanFileQcSignals } from "./scan";
import { readFileQcScratchBudget, reclaimFileQcSpools } from "./scratch";
import { inspectFileQcStructure } from "./structure";
import { captureFileQcThumbnails, fileQcEvidenceDirectory } from "./thumbnails";
import {
	type FileQcVideoTimeline,
	fileQcVideoTimelineSchema,
} from "./timeline";

const spawnFile = promisify(execFile);
const LEASE_MS = 120_000;
const HEARTBEAT_MS = 20_000;
const CLAIM_CANDIDATES = 8;
export const FILE_QC_SWEEP_INTERVAL_MS = 5_000;
export const FILE_QC_ALGORITHM_VERSION = "file-qc-v1";

async function ffmpegVersion(path: string, signal: AbortSignal) {
	const { stdout } = await spawnFile(path, ["-version"], {
		signal,
		timeout: 10_000,
		killSignal: "SIGKILL",
		maxBuffer: 64 * 1_024,
	});
	const version = /^ffmpeg version ([A-Za-z0-9.+_-]{1,100})\s/m.exec(
		stdout,
	)?.[1];
	if (!version)
		throw new FileQcMediaError("FILE_QC_FFMPEG_VERSION_UNAVAILABLE");
	return version;
}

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
			const scratchBudget = await readFileQcScratchBudget(options.scratchRoot);
			let job: Awaited<ReturnType<typeof claimFileQcJob>> = null;
			for (const candidate of candidates) {
				if (signal.aborted) return;
				job = await claimFileQcJob(prisma, {
					id: candidate.id,
					leaseMs: LEASE_MS,
					scratchBudget,
				});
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
			try {
				signal.throwIfAborted();
				const sourceIdentity = parseFileQcSourceIdentity(job.sourceIdentity);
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
				const credential = await options.resolveCredential(job.credentialId);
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
					{
						credential,
						namespaceId: job.namespaceId,
						bucket: job.bucket,
						key: job.objectKey,
						identity: sourceIdentity,
					},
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
						await advance("PROBING", 30);
						const structure = await inspectFileQcStructure(file.path, {
							ffprobePath: options.ffprobePath,
							mediaInfoPath: options.mediaInfoPath,
							signal,
						});
						const canScan =
							structure.video.some((stream) => !stream.attachedPicture) ||
							structure.audio.some((stream) => !stream.skipAudioAnalysis);
						const shouldScan = requiresSignals && canScan;
						const evaluate = async (
							signal: AbortSignal,
							assertOwned: () => Promise<void>,
						) => {
							let ffmpeg: string | null = null;
							let analysis = null;
							let observedVideoTimeline: FileQcVideoTimeline | null = null;
							if (shouldScan) {
								await assertOwned();
								await advance("ANALYZING", 45);
								ffmpeg = await ffmpegVersion(options.ffmpegPath, signal);
								const scanned = await scanFileQcSignals({
									inputPath: file.path,
									scratchDir: file.directory,
									structure,
									ffmpegPath: options.ffmpegPath,
									signal,
									captureTimeline: true,
									supervisedRunner: options.qualityWork.supervisedRunner,
									rules: {
										signalScan,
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
											direction: true,
											status: true,
											structuralProbe: true,
											targetSha256: true,
										},
									})
								: null;
							const referenceProbe = referenceQcJob?.structuralProbe;
							const referenceTimeline =
								referenceQcJob?.direction === "INTAKE" &&
								referenceQcJob.status === "FINISHED" &&
								referenceQcJob.targetSha256 &&
								typeof referenceProbe === "object" &&
								referenceProbe !== null &&
								"observedVideoTimeline" in referenceProbe
									? fileQcVideoTimelineSchema.safeParse(
											referenceProbe.observedVideoTimeline,
										)
									: null;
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
						if (!shouldScan) {
							return evaluate(signal, async () => signal.throwIfAborted());
						}
						const estimatedBytes = estimateFileQcScanBytes(structure);
						await advance("PROBING", 40, FILE_QC_WAITING_FOR_SCAN_CAPACITY);
						return options.qualityWork.run(estimatedBytes, signal, evaluate, {
							waitForCapacity: false,
						});
					},
				);
				signal.throwIfAborted();
				// After a lost database response, the terminal transaction might
				// have committed. Retain evidence until its DB ownership can be read.
				keepEvidence = true;
				keepEvidence = await finalizeFileQcJob(prisma, lease, result);
				if (!keepEvidence) controller.abort();
				signal.throwIfAborted();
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
