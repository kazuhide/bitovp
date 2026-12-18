import { isLocalGpuEnabled, remediationRecipeSchema } from "@bitovp/core";
import { localGpuAllowsRemediation } from "@bitovp/core/local-gpu";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import {
	type AppPrismaClient,
	assertRemediationOutputProfileSupported,
	attachRemediationValidation,
	authorizeRemediationSpoolReclaim,
	beginRemediationRenderAfterMissingOutput,
	claimRemediationJob,
	commitRemediationDestinationDigest,
	type FileQcDiscoveryCursor,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	type FileQcSourceIdentity,
	failRemediationJob,
	findReconcilableRemediationJobs,
	pageClaimableRemediationJobs,
	parseFileQcSourceIdentity,
	reconcileRemediationValidation,
	renewRemediationLease,
	tenantOrganizationId,
} from "@bitovp/db";
import type { BrowserCredential } from "@bitovp/storage";
import { z } from "zod";
import { FileQcMediaError, withSpooledFileQcObject } from "./media-job";
import {
	estimateFileQcRemediationBytes,
	FILE_QC_STRUCTURAL_PROBE_BYTES,
	type FileQcQualityWork,
	fileQcAdmissionFailure,
} from "./quality-work";
import { executeRemediation } from "./remediation-executor";
import {
	recoverRemediationOutput,
	saveRemediationOutput,
} from "./remediation-storage";
import { reclaimFileQcSpools } from "./scratch";
import { inspectFileQcStructure } from "./structure";

const leaseMs = 120_000;
const heartbeatMs = 20_000;
const claimCandidates = 8;
const recipesSchema = z.array(remediationRecipeSchema).min(1).max(8);

type RemediationWorkerOptions = {
	prisma: AppPrismaClient;
	resolveCredential(id: string): Promise<BrowserCredential>;
	allowNewWork(): Promise<boolean>;
	qualityWork: FileQcQualityWork;
	scratchRoot: string;
	ffmpegPath: string;
	ffprobePath: string;
	mediaInfoPath: string;
	fileSizeLimiterPath?: string;
	endpointAllowlist?: readonly string[];
};

export function createRemediationWorker(options: RemediationWorkerOptions) {
	const { prisma } = options;
	const discoveryCursors = new Map<string, FileQcDiscoveryCursor>();
	let active: AbortController | null = null;
	let stopping = false;

	async function tick() {
		if (stopping || active) return;
		const controller = new AbortController();
		active = controller;
		const { signal } = controller;
		try {
			const organizationId = tenantOrganizationId(prisma);
			if (!organizationId)
				throw new Error(
					"Remediation requires an organization-scoped database client",
				);
			try {
				await reclaimFileQcSpools(
					options.scratchRoot,
					organizationId,
					(owner) => authorizeRemediationSpoolReclaim(prisma, owner),
					signal,
					"remediation",
				);
			} catch {
				if (!signal.aborted)
					console.warn("[file-qc-remediation] spool reclaim failed");
			}
			if (signal.aborted || !(await options.allowNewWork())) return;
			for (const candidate of await findReconcilableRemediationJobs(
				prisma,
				5,
			)) {
				signal.throwIfAborted();
				await reconcileRemediationValidation(prisma, candidate.id);
			}
			const { candidates, through, hasMore } =
				await pageClaimableRemediationJobs(
					prisma,
					claimCandidates,
					discoveryCursors.get(organizationId),
				);
			const last = candidates.at(-1);
			if (!last) {
				discoveryCursors.delete(organizationId);
				return;
			}
			let job: Awaited<ReturnType<typeof claimRemediationJob>> = null;
			for (const candidate of candidates) {
				if (signal.aborted) return;
				job = await claimRemediationJob(prisma, {
					id: candidate.id,
					leaseMs,
				});
				if (candidate.id === last.id && !hasMore)
					discoveryCursors.delete(organizationId);
				else
					discoveryCursors.set(organizationId, { through, after: candidate });
				if (job) break;
			}
			if (!job) return;

			const lease = { id: job.id, leaseToken: job.leaseToken };
			const { attempts, recoveryAttempts, dstSha256 } = job;
			let nativeWorkStarted = false;
			let heartbeat: Promise<void> | null = null;
			const verifyLease = async () => {
				signal.throwIfAborted();
				if (!(await renewRemediationLease(prisma, lease, { leaseMs }))) {
					controller.abort();
					signal.throwIfAborted();
				}
			};
			const timer = setInterval(() => {
				if (heartbeat || signal.aborted) return;
				heartbeat = verifyLease()
					.catch(() => controller.abort())
					.finally(() => {
						heartbeat = null;
					});
			}, heartbeatMs);
			timer.unref();
			try {
				try {
					assertRemediationOutputProfileSupported(
						job.sourceQcJob.profileSnapshot,
					);
				} catch (error) {
					if (!(error instanceof FileQcInvalidRequest)) throw error;
					throw new FileQcMediaError("REMEDIATION_OUTPUT_PROFILE_UNSUPPORTED");
				}
				const source = {
					namespaceId: job.srcNamespaceId,
					bucket: job.srcBucket,
					key: job.srcKey,
				};
				const destination = {
					namespaceId: job.dstNamespaceId,
					bucket: job.dstBucket,
					key: job.dstKey,
				};
				const dstCredential = await options.resolveCredential(
					job.dstCredentialId,
				);
				const destinationOptions = {
					source,
					destination,
					credential: dstCredential,
					signal,
					verifyLease,
					endpointAllowlist: options.endpointAllowlist,
				};
				const attachValidation = async (
					destinationIdentity: FileQcSourceIdentity,
				) => {
					try {
						if (
							!(await attachRemediationValidation(prisma, lease, {
								destinationIdentity,
							}))
						) {
							controller.abort();
							signal.throwIfAborted();
						}
					} catch (error) {
						signal.throwIfAborted();
						if (
							error instanceof FileQcInvalidRequest ||
							error instanceof FileQcRequestConflict
						)
							throw error;
						throw new FileQcMediaError(
							"REMEDIATION_VALIDATION_ATTACH_UNCONFIRMED",
							true,
						);
					}
				};
				if (dstSha256 !== null) {
					const recovered = await recoverRemediationOutput({
						...destinationOptions,
						expectedSha256: dstSha256,
					});
					if (recovered) {
						await attachValidation(recovered);
						return;
					}
					if (attempts >= job.maxAttempts)
						throw new FileQcMediaError(
							"REMEDIATION_OUTPUT_NOT_YET_FOUND",
							true,
						);
				}

				const recipes = recipesSchema.parse(job.recipes);
				const gpuEnabled = isLocalGpuEnabled();
				if (
					recipes.some(
						(recipe) => !localGpuAllowsRemediation(recipe.kind, gpuEnabled),
					)
				)
					throw new FileQcMediaError("LOCAL_GPU_DISABLED", false);
				const identity = parseFileQcSourceIdentity(
					job.sourceQcJob.sourceIdentity,
				);
				const srcCredential =
					job.srcCredentialId === job.dstCredentialId
						? dstCredential
						: await options.resolveCredential(job.srcCredentialId);
				const tools = {
					ffmpegPath: options.ffmpegPath,
					ffprobePath: options.ffprobePath,
					mediaInfoPath: options.mediaInfoPath,
				};
				await withSpooledFileQcObject(
					{
						...source,
						credential: srcCredential,
						identity,
					},
					{
						scratchRoot: options.scratchRoot,
						lease: { ...lease, organizationId, kind: "remediation" },
						signal,
						endpointAllowlist: options.endpointAllowlist,
					},
					async (input) => {
						if (input.sha256 !== job.srcSha256) {
							throw new FileQcMediaError("REMEDIATION_SOURCE_CONTENT_CHANGED");
						}
						const structure = await options.qualityWork.run(
							FILE_QC_STRUCTURAL_PROBE_BYTES,
							signal,
							async (probeSignal, assertOwned) => {
								await verifyLease();
								await assertOwned();
								return inspectFileQcStructure(input.path, {
									...tools,
									signal: probeSignal,
								});
							},
							{ waitForCapacity: false },
						);
						const estimate = estimateFileQcRemediationBytes(structure, recipes);
						await options.qualityWork.run(
							estimate,
							signal,
							async (ownedSignal, assertOwned) => {
								const verifyOwnedLease = async () => {
									await assertOwned();
									await verifyLease();
									ownedSignal.throwIfAborted();
								};
								await verifyOwnedLease();
								await executeRemediation({
									input: { path: input.path, structure },
									recipes,
									audioSource: recipes.some(
										(recipe) => recipe.kind === "REMUX_AUDIO_PASSTHROUGH",
									)
										? { path: input.path, structure }
										: undefined,
									scratchDir: input.directory,
									maximumOutputBytes: MAX_VOD_INPUT_PREPARATION_BYTES,
									fileSizeLimiterPath: options.fileSizeLimiterPath,
									signal: ownedSignal,
									threads: 1,
									supervisedRunner: options.qualityWork.supervisedRunner,
									tools,
									beforeNativeWork: async () => {
										await verifyOwnedLease();
										if (
											dstSha256 !== null &&
											!(await beginRemediationRenderAfterMissingOutput(
												prisma,
												lease,
											))
										)
											throw new FileQcMediaError(
												"REMEDIATION_OUTPUT_NOT_YET_FOUND",
												true,
											);
										nativeWorkStarted = true;
									},
									consume: async ({ path, receipt }) => {
										if (receipt.size > MAX_VOD_INPUT_PREPARATION_BYTES)
											throw new FileQcMediaError(
												"REMEDIATION_OUTPUT_TOO_LARGE",
											);
										await verifyOwnedLease();
										if (
											!(await commitRemediationDestinationDigest(
												prisma,
												lease,
												{
													sha256: receipt.sha256,
													pass1Stats: {
														measurements: receipt.steps.flatMap(
															({ pass1Stats }) =>
																pass1Stats ? [pass1Stats] : [],
														),
														runtime: receipt.runtime,
														algorithmVersion: receipt.algorithmVersion,
														loudnessTargets: receipt.loudnessTargets,
														cadence: receipt.cadence,
													},
													redactedArgv: receipt.steps.flatMap(
														({ redactedArgv }) => redactedArgv,
													),
												},
											))
										) {
											controller.abort();
											signal.throwIfAborted();
										}
										const destinationIdentity = await saveRemediationOutput({
											...destinationOptions,
											signal: ownedSignal,
											verifyLease: verifyOwnedLease,
											localPath: path,
											expectedBytes: receipt.size,
											expectedSha256: receipt.sha256,
										});
										await verifyOwnedLease();
										await attachValidation(destinationIdentity);
									},
								});
							},
							{ waitForCapacity: false },
						);
					},
				);
			} catch (error) {
				const mediaError =
					error instanceof FileQcMediaError
						? error
						: fileQcAdmissionFailure(error);
				const waitForCapacity =
					!signal.aborted &&
					!nativeWorkStarted &&
					(mediaError?.code === "FILE_QC_SCRATCH_FULL" ||
						mediaError?.code === "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE");
				await failRemediationJob(prisma, lease, {
					error: mediaError?.code ?? "REMEDIATION_PROCESSING_FAILED",
					retry: signal.aborted || mediaError?.retry,
					...(waitForCapacity && {
						waitForCapacity: { attempts, recoveryAttempts, dstSha256 },
					}),
				});
			} finally {
				clearInterval(timer);
				await heartbeat;
			}
		} finally {
			active = null;
		}
	}

	return {
		tick,
		stop() {
			stopping = true;
			active?.abort();
		},
	};
}
