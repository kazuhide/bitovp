import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
	compileFileQcStagingOperations,
	compilePlan,
	type EncodingJobCreateData,
	type EncodingPlanInput,
	encodingPlanSchema,
	expectedFileQcStagingOperations,
	type FileQcPublicationAdmission,
	type FileQcTargetIdentity,
	initStepLog,
	intakeQcSource,
	type StandardFileQcProfile,
	submitFileQcEncodingJob,
	verificationRequestSha256,
} from "@bitovp/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import stagedWakeFixture from "../../../verification/lean/file-qc/fixtures_stage_wake.json";
import type { FileQcJob, FileQcVerdict, Prisma } from "../generated/client";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
} from "./client";
import { findOrganizationDeliveryPreset } from "./delivery-presets";
import {
	createFileQcJob,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	type FileQcSourceIdentity,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	prepareFileQcJobData,
} from "./file-qc-admission";
import { readFileQcDownload } from "./file-qc-download";
import { assertIntakeQcForSubmission, readIntakeQc } from "./file-qc-intake";
import {
	authorizeFileQcSpoolReclaim,
	claimFileQcJob,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	failFileQcJob,
	fileQcDatabaseTime,
	finalizeFastStructuralFileQcJob,
	finalizeFileQcJob,
	findClaimableFileQcJobs,
	pageClaimableFileQcJobs,
	renewFileQcLease,
	requestFileQcCancellation,
} from "./file-qc-jobs";
import {
	admitFileQcPublication,
	assertFileQcPackageReady,
	authorizeFileQcStageStart,
	beginFileQcPromotion,
	claimFileQcPublicationAttempt,
	claimFileQcPublicationAttemptForDelivery,
	completeFileQcPublication,
	createAndPinFileQcPublicationReport,
	ENCODING_ATTEMPT_LEASE_MS,
	type FileQcPublicationLease,
	fileQcPublicationTriggerKey,
	findRecoverableFileQcPublications,
	findTerminalFileQcPublicationIds,
	loadFileQcPromotion,
	pinFileQcPublicationReport,
	prepareFileQcPublication,
	prepareFileQcPublicationAdmission,
	readFileQcPromotionCandidate,
	recordAbandonedFileQcStagingFailure,
	rejectFirstFileQcPublicationConflict,
	rejectOccupiedFileQcDestination,
	updateFileQcPublicationAttempt,
	updateFileQcStagingAttempt,
	type VerifiedFileQcDelivery,
} from "./file-qc-publication";
import { createAdmittedFileQcEncodingJob } from "./file-qc-publication-submission";
import {
	createQcProfile,
	reviewFileQcFinding,
	updateQcProfile,
} from "./file-qc-review";
import {
	attachRemediationValidation,
	authorizeRemediationSpoolReclaim,
	beginRemediationRenderAfterMissingOutput,
	claimRemediationJob,
	commitRemediationDestinationDigest,
	createRemediationJob,
	failRemediationJob,
	findReconcilableRemediationJobs,
	pageClaimableRemediationJobs,
	reconcileRemediationValidation,
	renewRemediationLease,
	requestRemediationCancellation,
} from "./remediation-jobs";
import { createTenantPrismaClient } from "./tenant-client";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const digest = "a".repeat(64);
const snapshot = { revision: 1, rules: { silenceSeconds: 3 } };

function profileData() {
	return { slug: randomUUID(), name: "QC integration", rules: snapshot.rules };
}

function credentialData() {
	return {
		label: "QC fixture storage",
		provider: "AWS_S3" as const,
		encryptedSecret: "fixture",
	};
}

function jobData(credentialId: string) {
	return {
		direction: "INTAKE" as const,
		requestHash: digest,
		credentialId,
		namespaceId: "source-storage",
		bucket: "media",
		objectKey: "original.mov",
		profileSnapshot: snapshot,
	};
}

const runtimeProfile = {
	formatVersion: 1,
	standardProfile: "STANDARD_FULL_GUARD",
};
const sourceIdentity = { versionId: "published-version", size: 42 };

const publicationSourceVersion = {
	size: 160,
	versionId: "input-version",
	etag: '"input"',
};
const publicationStagedVersion = {
	size: 144,
	versionId: "staged-version",
	etag: '"staged"',
};
const publicationOutputVersion = {
	size: 144,
	versionId: "output-version",
	etag: '"output"',
};
const publicationDigest = "b".repeat(64);
const publicationProfile = {
	formatVersion: 1,
	rules: runtimeProfile,
	artifactConstraints: [
		{
			id: "FRAME_COUNT",
			requirement: "20 video frames",
			path: "video.0.frameCount",
			expect: { eq: 20 },
		},
	],
};
const timelineFixture = {
	clock: "FILTER_PRESENTATION",
	streamIndex: 0,
	timeBase: { num: 1, den: 25 },
	frameCount: 20,
	firstPts: 0,
	lastPts: 19,
	cadenceTicks: 1,
};
const publicationScan = {
	completed: true,
	progress: { ended: true },
	decodeErrors: { count: 0 },
	processErrors: { count: 0 },
};

function runtimeJobData(credentialId: string) {
	return {
		direction: "INTAKE" as const,
		credentialId,
		namespaceId: "source-storage",
		bucket: "media",
		objectKey: "runtime-fixture.mov",
		sourceIdentity,
		profileSnapshot: { formatVersion: 1, rules: runtimeProfile },
	};
}

function reportEvidence(
	job: FileQcJob,
	identity: FileQcSourceIdentity,
	sha256: string,
	verdict: FileQcVerdict = "PASS",
) {
	return {
		verdict,
		sourceIdentity: identity,
		targetSha256: sha256,
		targetBytes: BigInt(identity.size),
		provenance: {
			target: {
				orgId: job.organizationId,
				credentialId: job.credentialId,
				namespaceId: job.namespaceId,
				bucket: job.bucket,
				key: job.objectKey,
				objectVersion: verificationRequestSha256(identity),
				sha256,
				profileDigest: parseFileQcProfileSnapshot(job.profileSnapshot)
					.profileDigest,
				algorithmVersion: "file-qc-fixture-v1",
			},
		},
		structuralProbe: {},
	};
}

const inspectionTools = {
	ffprobeVersion: "n8.1.3-fileqc4",
	mediaInfoVersion: "23.04",
};
const structuralResult = {
	sourceIdentity,
	structuralProbe: {
		tools: { ...inspectionTools, mediaInfoAvailable: true },
		container: {
			formats: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
			durationMs: 5_000,
			mediaInfoFormat: "MPEG-4",
			rangeFamily: "MOV",
			rangeEvidence: {
				ffprobeMajorBrand: "qt  ",
				mediaInfoMajorBrand: "qt  ",
				ffprobeCompatibleBrands: "qt  ",
				mediaInfoCompatibleBrands: ["qt  "],
				mediaInfoProfile: "QuickTime",
				legacyQuickTimePcmTag: null,
			},
		},
		video: [{ index: 0, codec: "h264" }],
		audio: [],
	},
	acquisition: {
		bytesTransferred: 36,
		requests: { head: 0, range: 2 },
		tools: inspectionTools,
	},
};

function completedJobData(credentialId: string) {
	return {
		...jobData(credentialId),
		status: "FINISHED" as const,
		targetSha256: digest,
		sourceIdentity: { versionId: "version-1", etag: "fixture" },
	};
}

function findingData(qcJobId: string) {
	return {
		qcJobId,
		ruleId: "AUDIO_SILENCE",
		category: "AUDIO_DEFECT" as const,
		severity: "ERROR" as const,
		startSec: 1,
		endSec: 5,
		measured: { seconds: 4 },
		message: "Measured silence",
	};
}

function timeSeriesData(qcJobId: string) {
	return {
		qcJobId,
		streamTag: "a0",
		metric: "LOUDNESS_S",
		intervalMs: 1000,
	};
}

function remediationData(sourceQcJobId: string, credentialId: string) {
	const source = jobData(credentialId);
	return {
		sourceQcJobId,
		recipes: [{ kind: "LOUDNESS_2PASS_NORMALIZE" }],
		srcCredentialId: credentialId,
		srcNamespaceId: source.namespaceId,
		srcBucket: source.bucket,
		srcKey: source.objectKey,
		srcSha256: digest,
		dstCredentialId: credentialId,
		dstNamespaceId: source.namespaceId,
		dstBucket: source.bucket,
		dstKey: "adjusted.mov",
	};
}

describe.runIf(Boolean(adminUrl && appUrl))(
	"PostgreSQL file QC data invariants",
	() => {
		const orgA = randomUUID();
		const orgB = randomUUID();
		const organizations = [orgA, orgB];
		let admin: AppPrismaClient;
		let app: AppPrismaClient;
		let a: AppPrismaClient;
		let b: AppPrismaClient;
		let credentialA: string;
		let credentialB: string;

		function remediationInput(sourceQcJobId: string, maxAttempts = 1) {
			const id = randomUUID();
			return {
				id,
				sourceQcJobId,
				destination: {
					credentialId: credentialA,
					namespaceId: "source-storage",
					bucket: "media",
					key: `qc/derived/${id}/fixed.mov`,
				},
				recipes: [{ kind: "LOUDNESS_2PASS_NORMALIZE" }],
				maxAttempts,
			};
		}

		async function finishedRemediationSource(
			referenceQcJobId?: string,
			standardProfile: StandardFileQcProfile = "STANDARD_FULL_GUARD",
		) {
			const { job } = await createFileQcJob(a, {
				...runtimeJobData(credentialA),
				profileSnapshot: {
					formatVersion: 1,
					rules: { ...runtimeProfile, standardProfile },
				},
				...(referenceQcJobId ? { direction: "OUTPUT", referenceQcJobId } : {}),
			});
			const lease = await claimFileQcJob(a, { id: job.id, leaseMs: 30_000 });
			if (!lease) throw new Error("Could not claim source report");
			const evidence = reportEvidence(
				job,
				sourceIdentity,
				digest,
				"NEEDS_REMEDIATION",
			);
			expect(await finalizeFileQcJob(a, lease, evidence)).toBe(true);
			return job;
		}

		async function finishPublicationReport(
			report: FileQcJob,
			sha256: string,
			options: {
				warning?: boolean;
				sceneWarning?: boolean;
				missingConstraint?: boolean;
				missingTimeline?: boolean;
				missingAudio?: boolean;
				audioStreamCount?: number;
				mp4?: boolean;
				audio?: { channels: number | null; channelLayout: string | null };
			} = {},
		) {
			const identity = parseFileQcSourceIdentity(report.sourceIdentity);
			const { profileDigest, artifactConstraints } = parseFileQcProfileSnapshot(
				report.profileSnapshot,
			);
			const target: FileQcTargetIdentity = {
				orgId: report.organizationId,
				credentialId: report.credentialId,
				namespaceId: report.namespaceId,
				bucket: report.bucket,
				key: report.objectKey,
				objectVersion: verificationRequestSha256(identity),
				sha256,
				profileDigest,
				algorithmVersion: "file-qc-v2",
			};
			const staged = !!report.encodingJobId;
			const lease = await claimFileQcJob(a, { id: report.id, leaseMs: 30_000 });
			if (!lease) throw new Error("Missing fixture QC lease");
			const { qcJobId: _reportId, ...issue } = findingData(report.id);
			expect(
				await finalizeFileQcJob(a, lease, {
					verdict: options.warning ? "PASS_WITH_WARNINGS" : "PASS",
					findings: options.warning
						? [
								{
									...issue,
									severity: "WARN",
									...(options.sceneWarning
										? { streamIndex: 1, startSec: 0.1, endSec: 0.6 }
										: {}),
								},
							]
						: [],
					sourceIdentity: identity,
					targetBytes: BigInt(identity.size),
					targetSha256: sha256,
					provenance: {
						target,
						runtime: {
							ffmpegVersion: "fixture",
							ffprobeVersion: "fixture",
							mediaInfoAvailable: true,
						},
					},
					findingCounts: {
						INFO: 0,
						WARN: options.warning ? 1 : 0,
						ERROR: 0,
						FATAL: 0,
					},
					structuralProbe: options.missingTimeline
						? {}
						: {
								observedVideoTimeline: timelineFixture,
								tools: { mediaInfoAvailable: true },
								...(options.audioStreamCount === undefined
									? {}
									: {
											container: { audioStreamCount: options.audioStreamCount },
										}),
								...(options.mp4
									? {
											container: {
												formats: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
												mediaInfoFormat: "MPEG-4",
												formatProfile: "Base Media",
											},
										}
									: {}),
								audio: options.missingAudio
									? []
									: [
											{
												index: 1,
												codec: "aac",
												sampleRate: 48000,
												...(options.audio ?? {
													channels: 2,
													channelLayout: "stereo",
												}),
											},
										],
								video: [
									{
										index: 0,
										attachedPicture: false,
										codec: "h264",
										width: 320,
										height: staged ? 720 : 180,
									},
								],
							},
					signalSummary: {
						...publicationScan,
						video: [
							{
								stream: 0,
								idet: [
									{
										pointer: "0x1",
										counts: {
											tff: 0,
											bff: 0,
											progressive: 20,
											undetermined: 0,
											repeatNeither: 20,
											repeatTop: 0,
											repeatBottom: 0,
										},
									},
								],
								black: [],
								freeze: [],
								openFreezeAtMs: null,
								cropSampleCount: 1,
								activeArea: {
									version: 1,
									observations: 1,
									unknown: { signal: 0, clock: 0, format: 0 },
									samplesSha256: "a".repeat(64),
								},
							},
						],
						audio: options.missingAudio
							? []
							: [
									{
										track: { stream: 1 },
										silence: [],
										openSilenceAtMs: null,
										loudness: {
											integratedCentiLufs: -2300,
											truePeakCentiDbTp: -350,
										},
									},
								],
						truncated: {
							stderrLines: 0,
							progressLines: 0,
							phaseLines: 0,
							intervals: 0,
							intervalEdges: 0,
							samples: 0,
							filterInstances: 0,
						},
						...(options.missingConstraint
							? {}
							: {
									artifactConstraintResults: artifactConstraints.map(
										({ id, requirement, path, severity }) => ({
											id,
											requirement,
											path,
											severity,
											outcome: "pass",
										}),
									),
								}),
					},
				}),
			).toBe(true);
			return target;
		}

		it("delivers only the current manual pair and renews the receipt on either review", async () => {
			const profileSnapshot = {
				formatVersion: 1,
				rules: { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" },
			};
			const path = randomUUID();
			const source = {
				...runtimeJobData(credentialA),
				namespaceId: "s3:aws",
				objectKey: `${path}/input.mov`,
				sourceIdentity: publicationSourceVersion,
				profileSnapshot,
			};
			const { job: input } = await createFileQcJob(a, source);
			await finishPublicationReport(input, digest, { warning: true });
			const delivery = {
				...source,
				direction: "OUTPUT" as const,
				referenceQcJobId: input.id,
				objectKey: `${path}/encoded.mp4`,
				sourceIdentity: publicationOutputVersion,
			};
			const { job: output } = await createFileQcJob(a, delivery);
			await finishPublicationReport(output, publicationDigest, {
				warning: true,
				mp4: true,
			});
			const read = () => readFileQcDownload(a, output.id, input.id);
			async function review(job: FileQcJob, reason: string) {
				const issue = await a.fileQcFinding.findFirstOrThrow({
					where: { qcJobId: job.id },
				});
				expect(
					await reviewFileQcFinding(a, job.id, issue.id, {
						actor: "user:delivery",
						reviewStatus: "WAIVED",
						reason,
						expectedReviewedAt: issue.reviewedAt,
					}),
				).not.toBeNull();
			}
			expect(await read()).toBeNull();
			await review(output, "Checked the output");
			expect(await read()).toBeNull();
			await review(input, "Checked the source");
			const first = await read();
			expect(first).toMatchObject({
				input: {
					id: input.id,
					key: source.objectKey,
					sha256: digest,
					...publicationSourceVersion,
				},
				output: {
					id: output.id,
					key: delivery.objectKey,
					sha256: publicationDigest,
					...publicationOutputVersion,
				},
				receipt: expect.stringMatching(/^[a-f0-9]{64}$/u),
			});
			expect(await read()).toEqual(first);
			expect(await readFileQcDownload(b, output.id, input.id)).toBeNull();
			await review(input, "Checked the master again");
			const second = await read();
			expect(second).not.toBeNull();
			expect(second?.receipt).not.toBe(first?.receipt);
			await review(output, "Checked delivery again");
			const third = await read();
			expect(third).not.toBeNull();
			expect(third?.receipt).not.toBe(second?.receipt);
			const alias = await a.credential.create({ data: credentialData() });
			const newer = await createFileQcJob(a, {
				...source,
				credentialId: alias.id,
			});
			expect(await read()).toBeNull();
			await requestFileQcCancellation(a, newer.job.id);
			expect(await read()).toBeNull();
		});

		it("requires exact, complete, versioned evidence for every rendition in one tenant", async () => {
			async function evidence(
				staged?: "source" | "output" | "duplicate" | "intent" | "silent",
			) {
				const { job: source } = await createFileQcJob(a, {
					...runtimeJobData(credentialA),
					...(staged === "source"
						? { objectKey: "bitovp-file-qc-staging/reserved-input.mp4" }
						: {}),
					sourceIdentity: publicationSourceVersion,
				});
				await finishPublicationReport(source, digest, {
					warning: staged === "intent",
					sceneWarning: staged === "intent",
					missingAudio: staged === "silent",
				});
				if (staged === "intent") {
					const issue = await a.fileQcFinding.findFirstOrThrow({
						where: { qcJobId: source.id },
					});
					expect(
						await reviewFileQcFinding(a, source.id, issue.id, {
							actor: "user:quality",
							reviewStatus: "CONFIRMED",
							reason: "The opening silence is intentional",
							confirmedIntentional: true,
							expectedReviewedAt: null,
						}),
					).toMatchObject({ confirmedIntentional: true });
				}
				const renditions = [];
				for (const [n, identity] of [
					publicationStagedVersion,
					{ generation: "123456789012345678", size: 160 },
				].entries()) {
					const { job } = await createFileQcJob(a, {
						...runtimeJobData(credentialA),
						direction: "OUTPUT",
						referenceQcJobId: source.id,
						...(staged === "intent"
							? {
									profileSnapshot: {
										formatVersion: 1,
										rules: {
											formatVersion: 1,
											standardProfile: "FULL_SIGNAL_REVIEW",
										},
									},
									compareKnownIntakeFindings: true,
								}
							: {}),
						objectKey:
							staged === "output" && n === 0
								? "bitovp-file-qc-staging/reserved-output.mp4"
								: staged === "duplicate"
									? "same-key.mp4"
									: `output-${n}.mp4`,
						sourceIdentity: identity,
					});
					const sha256 = String(n + 1).repeat(64);
					const { profileDigest } = await finishPublicationReport(job, sha256, {
						missingAudio: staged === "silent",
					});
					renditions.push({
						reportId: job.id,
						sha256,
						profileDigest,
						bytes: identity.size,
						width: 320,
						height: 180,
						frameCount: 20,
						timescale: 25,
						duration: 20,
					});
				}
				return { source, renditions };
			}
			const { source, renditions } = await evidence();
			for (const staged of ["source", "output", "duplicate"] as const) {
				const reserved = await evidence(staged);
				await expect(
					assertFileQcPackageReady(
						a,
						reserved.source.id,
						reserved.renditions,
						"file-qc-v2",
					),
				).rejects.toThrow();
			}
			const algorithm = "file-qc-v2";
			const bound = await evidence("intent");
			const verify = () =>
				assertFileQcPackageReady(
					a,
					bound.source.id,
					bound.renditions,
					algorithm,
				);
			await expect(verify()).resolves.toBeUndefined();
			const decision = await a.fileQcFinding.findFirstOrThrow({
				where: { qcJobId: bound.source.id },
			});
			expect(
				await reviewFileQcFinding(a, bound.source.id, decision.id, {
					actor: "user:quality",
					reviewStatus: "WAIVED",
					reason: "Waive this input only",
					expectedReviewedAt: decision.reviewedAt,
				}),
			).toMatchObject({ confirmedIntentional: false });
			await expect(verify()).rejects.toThrow(
				"Incomplete or mismatched package QC evidence",
			);
			await expect(
				assertFileQcPackageReady(a, source.id, renditions, algorithm),
			).resolves.toBeUndefined();
			await expect(
				assertFileQcPackageReady(b, source.id, renditions, algorithm),
			).rejects.toThrow();
			const [first, second] = renditions;
			if (!first || !second) throw new Error("Missing renditions");
			const silent = await evidence("silent");
			await expect(
				assertFileQcPackageReady(
					a,
					silent.source.id,
					silent.renditions,
					algorithm,
				),
			).resolves.toBeUndefined();
			// All reports carry a recorded PASS. With audio in the source,
			// neither the frozen rule alone nor an empty stream list suffices.
			for (const [audioStreamCount, requireMeasured, severity, allowed] of [
				[undefined, true, "ERROR", false],
				[1, true, "ERROR", false],
				[0, false, "ERROR", false],
				[0, true, "WARN", false],
				[0, true, "ERROR", true],
				[0, true, "FATAL", true],
			] as const) {
				const { job: videoOnly } = await createFileQcJob(a, {
					...runtimeJobData(credentialA),
					direction: "OUTPUT",
					referenceQcJobId: source.id,
					objectKey: "video-only.mp4",
					sourceIdentity: publicationStagedVersion,
					profileSnapshot: {
						formatVersion: 1,
						rules: runtimeProfile,
						artifactConstraints: [
							{
								id: "VIDEO_ONLY",
								requirement: "Video only",
								path: "container.audioStreamCount",
								expect: { eq: 0 },
								requireMeasured,
								severity,
							},
						],
					},
				});
				const { profileDigest } = await finishPublicationReport(
					videoOnly,
					first.sha256,
					{ missingAudio: true, audioStreamCount },
				);
				const admission = assertFileQcPackageReady(
					a,
					source.id,
					[{ ...first, reportId: videoOnly.id, profileDigest }, second],
					algorithm,
				);
				if (allowed) await expect(admission).resolves.toBeUndefined();
				else
					await expect(admission).rejects.toThrow(
						"Incomplete or mismatched package QC evidence",
					);
			}
			for (const patch of [
				{ reportId: source.id },
				{ duration: 21 },
				{ width: 640 },
				{ height: 360 },
				{ frameCount: 19 },
				{ sha256: digest },
				{ bytes: 0 },
				{ profileDigest: digest },
			]) {
				await expect(
					assertFileQcPackageReady(
						a,
						source.id,
						[first, { ...second, ...patch }],
						algorithm,
					),
				).rejects.toThrow();
			}
			await expect(
				assertFileQcPackageReady(a, source.id, renditions, "different-version"),
			).rejects.toThrow();
			// Establish the gate's snapshot with an ignored error still present.
			// Simulate the finding deletion phase of a reset from another connection.
			const finding = await a.fileQcFinding.create({
				data: { ...findingData(first.reportId), ignoredByRegion: true },
			});
			let deleted = false;
			const base = new Proxy(app, {
				get(target, property, receiver) {
					if (property !== "$transaction")
						return Reflect.get(target, property, receiver);
					return (
						run: (tx: AppTransactionClient) => Promise<unknown>,
						options: Parameters<AppPrismaClient["$transaction"]>[1],
					) =>
						target.$transaction(async (tx) => {
							await tx.$queryRaw`SELECT txid_current_snapshot()::text`;
							await a.fileQcFinding.delete({ where: { id: finding.id } });
							deleted = true;
							return run(tx);
						}, options);
				},
			});
			await expect(
				assertFileQcPackageReady(
					createTenantPrismaClient(base, orgA),
					source.id,
					renditions,
					algorithm,
				),
			).rejects.toThrow("Incomplete or mismatched package QC evidence");
			expect(deleted).toBe(true);
			await expect(
				assertFileQcPackageReady(a, source.id, renditions, algorithm),
			).resolves.toBeUndefined();
		});

		async function publicationFixture(
			beforeOutput?: (referenceReportId: string) => Promise<void>,
			retiredPreset?: "VOD_VERYHIGH_SPEED",
		) {
			const [stagingCredential, destinationCredential] = await Promise.all([
				a.credential.create({ data: credentialData() }),
				a.credential.create({ data: credentialData() }),
			]);
			const id = randomUUID();
			const plan: EncodingPlanInput = {
				planVersion: 1,
				name: "Publication fixture",
				bitmovin: {},
				inputs: [
					{
						key: "input",
						kind: "S3",
						bucket: "source-bucket",
						credentialId: credentialA,
					},
				],
				outputs: [
					{
						key: "delivery",
						kind: "S3",
						bucket: "delivery-bucket",
						credentialId: destinationCredential.id,
					},
				],
				ingest: [
					{
						key: "video",
						inputKey: "input",
						inputPath: "incoming/source.mp4",
						selectionMode: "VIDEO_RELATIVE",
					},
					{
						key: "audio",
						inputKey: "input",
						inputPath: "incoming/source.mp4",
						selectionMode: "AUDIO_RELATIVE",
					},
				],
				renditions: [
					{
						key: "video",
						ingestKey: "video",
						codec: "H264",
						height: 720,
						bitrate: 2_000_000,
						...(retiredPreset ? { presetConfiguration: retiredPreset } : {}),
					},
					{
						key: "audio",
						ingestKey: "audio",
						codec: "AAC",
						bitrate: 128_000,
						rate: 48_000,
					},
				],
				muxings: [
					{
						key: "download",
						kind: "MP4",
						streamKey: "video",
						additionalStreamKeys: ["audio"],
						filename: `${id}.mp4`,
						destination: {
							outputKey: "delivery",
							path: "/delivery/files/",
							acl: "PRIVATE",
						},
					},
				],
				generation: { timing: "POST_ENCODING" },
				qc: { vmaf: false, fileQc: { onFail: "BLOCK_PUBLISH" } },
			};
			const { job: source } = await createFileQcJob(a, {
				direction: "INTAKE",
				credentialId: credentialA,
				namespaceId: "s3:aws",
				bucket: "source-bucket",
				objectKey: "incoming/source.mp4",
				sourceIdentity: publicationSourceVersion,
				profileSnapshot: { formatVersion: 1, rules: runtimeProfile },
			});
			const referenceTarget = await finishPublicationReport(source, digest);
			const stagingTarget = {
				credentialId: stagingCredential.id,
				bucket: "staging-bucket",
				objectKey: `bitovp-file-qc-staging/${id}/encoded.mp4`,
			};
			const steps = initStepLog(
				retiredPreset
					? expectedFileQcStagingOperations(plan, stagingTarget)
					: compileFileQcStagingOperations(plan, stagingTarget),
			);
			await a.encodingJob.create({
				data: {
					id,
					status: "QUEUED",
					name: plan.name,
					plan: JSON.parse(JSON.stringify(plan)),
					stepLog: JSON.parse(JSON.stringify(steps)),
				},
			});
			const admission = {
				stagingOwnerAccountId: "100000000001",
				staging: {
					orgId: orgA,
					credentialId: stagingCredential.id,
					object: {
						namespaceId: "s3:aws",
						bucket: stagingTarget.bucket,
						key: stagingTarget.objectKey,
					},
				},
				destinationOwnerAccountId: "100000000002",
				destination: {
					orgId: orgA,
					credentialId: destinationCredential.id,
					object: {
						namespaceId: "s3:aws",
						bucket: "delivery-bucket",
						key: `delivery/files/${id}.mp4`,
					},
				},
				referenceReportId: source.id,
				referenceTarget,
				outputToReferenceOffsetSeconds: { num: 0, den: 1 },
				profileSnapshot: publicationProfile,
				presetRevision: null,
				algorithmVersion: "file-qc-v2",
			} satisfies FileQcPublicationAdmission;
			if (retiredPreset) {
				expect(await admitFileQcPublication(a, id, admission)).toBe(false);
				// Reproduce an admission from before the preset was retired.
				await a.encodingJob.update({
					where: { id },
					data: {
						fileQcPublicationPhase: "ADMITTED",
						fileQcPublicationContext: {
							...admission,
							profileSnapshot: parseFileQcProfileSnapshot(publicationProfile),
						},
					},
				});
			} else {
				expect(await admitFileQcPublication(a, id, admission)).toBe(true);
			}
			await beforeOutput?.(source.id);
			const attemptClaimedAt = new Date(Date.now() - 1_000);
			const lease = { id, attemptClaimedAt };
			const bitmovinEncodingId = randomUUID();
			await a.encodingJob.update({
				where: { id },
				data: {
					status: "RUNNING",
					bitmovinEncodingId,
					attemptClaimedAt,
					stepLog: JSON.parse(
						JSON.stringify(
							steps.map((step) => ({
								...step,
								status: "DONE",
								...(step.kind === "CREATE_ENCODING"
									? { resourceId: bitmovinEncodingId }
									: {}),
								...(step.kind === "AWAIT_ENCODING"
									? { response: { status: "FINISHED" } }
									: {}),
							})),
						),
					),
				},
			});
			const outputRequest = {
				direction: "OUTPUT" as const,
				encodingJobId: id,
				referenceQcJobId: source.id,
				...stagingTarget,
				namespaceId: "s3:aws",
				sourceIdentity: publicationStagedVersion,
				profileSnapshot: publicationProfile,
			};
			const { job: output } = await createFileQcJob(a, {
				...outputRequest,
				triggerKey: fileQcPublicationTriggerKey(
					id,
					publicationStagedVersion,
					parseFileQcProfileSnapshot(publicationProfile).profileDigest,
				),
			});
			const staged = {
				reportId: output.id,
				stagingIdentity: publicationStagedVersion,
				bucketOwnerAccountId: admission.stagingOwnerAccountId,
			};
			const readback = {
				stagingIdentity: publicationStagedVersion,
				stagingSha256: publicationDigest,
				bucketOwnerAccountId: admission.stagingOwnerAccountId,
			};
			const delivery = {
				credentialId: destinationCredential.id,
				bucketOwnerAccountId: admission.destinationOwnerAccountId,
				sourceIdentity: publicationOutputVersion,
				receipt: {
					ownerJobId: id,
					object: admission.destination.object,
					objectVersion: publicationOutputVersion.versionId,
					sha256: publicationDigest,
					byteCount: publicationOutputVersion.size,
				},
			} satisfies VerifiedFileQcDelivery;
			return {
				admission,
				delivery,
				lease,
				output,
				outputRequest,
				plan,
				readback,
				staged,
			};
		}

		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			app = createPrismaClient(appUrl);
			a = createTenantPrismaClient(app, orgA);
			b = createTenantPrismaClient(app, orgB);
			await admin.organization.createMany({
				data: organizations.map((id) => ({
					id,
					name: "File QC integration",
					slug: `qc-${id}`,
				})),
			});
			const [first, second] = await Promise.all([
				a.credential.create({ data: credentialData() }),
				b.credential.create({ data: credentialData() }),
			]);
			credentialA = first.id;
			credentialB = second.id;
		});

		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId: { in: organizations } };
				await admin.remediationJob.deleteMany({ where });
				await admin.encodingJob.deleteMany({ where });
				await admin.fileQcJob.deleteMany({ where });
				await admin.qcProfile.deleteMany({ where });
				await admin.bitmovinAccount.deleteMany({ where });
				await admin.preset.deleteMany({ where });
				await admin.credential.deleteMany({ where });
				await admin.auditLog.deleteMany({ where });
				await admin.organization.deleteMany({
					where: { id: { in: organizations } },
				});
			} finally {
				await app?.$disconnect();
				await admin?.$disconnect();
			}
		});

		it("releases terminal File QC and remediation credentials while retaining reports and review audit", async () => {
			const source = await a.credential.create({ data: credentialData() });
			const destination = await a.credential.create({ data: credentialData() });
			const provenance = {
				target: { credentialId: source.id, sha256: digest },
			};
			const completed = await a.fileQcJob.create({
				data: {
					...completedJobData(source.id),
					provenance,
					structuralProbe: { durationMs: 5000 },
					signalSummary: { durationMs: 5000 },
				},
			});
			const canceled = await createFileQcJob(a, runtimeJobData(source.id));
			await expect(
				requestFileQcCancellation(a, canceled.job.id),
			).resolves.toMatchObject({
				status: "CANCELED",
			});
			const finding = await a.fileQcFinding.create({
				data: findingData(completed.id),
			});
			await a.fileQcTimeSeries.create({
				data: { ...timeSeriesData(completed.id), samplesJson: [-23] },
			});
			await reviewFileQcFinding(a, completed.id, finding.id, {
				actor: "user:fixture",
				reviewStatus: "WAIVED",
				reason: "Accepted measurement for this delivery",
				expectedReviewedAt: null,
			});
			const repair = {
				...remediationData(completed.id, source.id),
				dstCredentialId: destination.id,
			};
			const output = await a.fileQcJob.create({
				data: {
					...completedJobData(destination.id),
					direction: "OUTPUT",
					verdict: "PASS",
					objectKey: repair.dstKey,
				},
			});
			const remediation = await a.remediationJob.create({
				data: {
					...repair,
					status: "VERIFYING",
					outputQcJobId: output.id,
					dstSha256: digest,
				},
			});
			await expect(
				a.fileQcJob.create({ data: completedJobData(credentialB) }),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				a.remediationJob.create({
					data: { ...repair, status: "CANCELED", dstCredentialId: credentialB },
				}),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				b.credential.delete({ where: { id: source.id } }),
			).rejects.toMatchObject({
				code: "P2025",
			});
			for (const id of [source.id, destination.id]) {
				await expect(
					a.credential.delete({ where: { id } }),
				).rejects.toMatchObject({
					code: "P2003",
				});
			}
			await a.remediationJob.update({
				where: { id: remediation.id },
				data: { status: "FINISHED" },
			});
			await a.credential.delete({ where: { id: source.id } });
			await a.credential.delete({ where: { id: destination.id } });
			await expect(
				a.fileQcJob.findUniqueOrThrow({
					where: { id: completed.id },
					include: { findings: true, timeSeries: true },
				}),
			).resolves.toMatchObject({
				credentialId: source.id,
				provenance,
				structuralProbe: completed.structuralProbe,
				signalSummary: completed.signalSummary,
				findings: [{ id: finding.id, reviewStatus: "WAIVED" }],
				timeSeries: [{ samplesJson: [-23] }],
			});
			await expect(
				a.fileQcJob.findUnique({ where: { id: canceled.job.id } }),
			).resolves.toMatchObject({
				credentialId: source.id,
				status: "CANCELED",
			});
			await expect(
				a.remediationJob.findUnique({ where: { id: remediation.id } }),
			).resolves.toMatchObject({
				status: "FINISHED",
				srcCredentialId: source.id,
				dstCredentialId: destination.id,
				outputQcJobId: output.id,
				dstSha256: digest,
			});
			await expect(
				a.auditLog.findFirst({
					where: {
						path: `/api/file-qc/jobs/${completed.id}/findings/${finding.id}`,
					},
				}),
			).resolves.toMatchObject({
				actor: "user:fixture",
				request: {
					reviewStatus: "WAIVED",
					reason: "Accepted measurement for this delivery",
				},
			});
		});

		function barrier<T>() {
			let resolve!: (value: T) => void;
			const promise = new Promise<T>((done) => {
				resolve = done;
			});
			return { promise, resolve };
		}
		async function backendPid(tx: AppTransactionClient) {
			const [row] = await tx.$queryRaw<
				{ pid: number }[]
			>`SELECT pg_backend_pid() AS pid`;
			if (!row) throw new Error("Missing transaction backend");
			return row.pid;
		}
		async function runPastPublicationAttemptDeadline<T>(
			id: string,
			lock: (tx: AppTransactionClient) => Promise<unknown>,
			waitingQuery: string,
			run: (lease: FileQcPublicationLease) => Promise<T>,
		) {
			const locked = barrier<number>();
			const release = barrier<void>();
			const holder = admin.$transaction(
				async (tx) => {
					await lock(tx);
					locked.resolve(await backendPid(tx));
					await release.promise;
				},
				{ timeout: 10_000 },
			);
			let request: Promise<T>;
			let settled: Promise<unknown> | undefined;
			try {
				const holderPid = await Promise.race([
					locked.promise,
					holder.then(() => {
						throw new Error("Lock holder settled before the wait");
					}),
				]);
				const now = await fileQcDatabaseTime(admin);
				const expiresAt = new Date(now.getTime() + 1_800);
				const lease = {
					id,
					attemptClaimedAt: new Date(
						expiresAt.getTime() - ENCODING_ATTEMPT_LEASE_MS,
					),
				};
				await a.encodingJob.update({
					where: { id },
					data: { attemptClaimedAt: lease.attemptClaimedAt },
				});
				request = run(lease);
				settled = Promise.allSettled([request]);
				await expect
					.poll(
						async () => {
							const [row] = await admin.$queryRaw<{ waiting: boolean }[]>`
								SELECT EXISTS (
									SELECT 1 FROM pg_stat_activity
									WHERE datname = current_database() AND query LIKE ${waitingQuery}
										AND ${holderPid}::integer = ANY(pg_blocking_pids(pid))
								) AS waiting`;
							return row?.waiting;
						},
						{ timeout: 1_500 },
					)
					.toBe(true);
				await admin.$queryRaw`
					SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (
						${expiresAt}::timestamp - (clock_timestamp() AT TIME ZONE 'UTC')
					))))::text`;
			} finally {
				release.resolve();
				await Promise.all([holder, settled]);
			}
			return request;
		}
		async function overlap<T, U>(
			first: (tx: AppTransactionClient) => Promise<T>,
			second: (tx: AppTransactionClient) => Promise<U>,
		) {
			const written = barrier<number>();
			const release = barrier<void>();
			const waiting = barrier<number>();
			const owner = a.$transaction(async (tx) => {
				const pid = await backendPid(tx);
				const result = await first(tx);
				written.resolve(pid);
				await release.promise;
				return result;
			});
			const ownerPid = await Promise.race([
				written.promise,
				owner.then(() => {
					throw new Error("Owner settled before its write barrier");
				}),
			]);
			const contender = a.$transaction(async (tx) => {
				waiting.resolve(await backendPid(tx));
				return second(tx);
			});
			const outcomes = Promise.allSettled([owner, contender]);
			try {
				const pid = await Promise.race([
					waiting.promise,
					contender.then(() => {
						throw new Error("Contender settled before its transaction started");
					}),
				]);
				await expect
					.poll(async () => {
						const [row] = await admin.$queryRaw<{ blocked: boolean }[]>`
							SELECT ${ownerPid}::integer = ANY(pg_blocking_pids(${pid}::integer)) AS blocked`;
						return row?.blocked;
					})
					.toBe(true);
			} finally {
				release.resolve();
				await outcomes;
			}
			return outcomes;
		}

		it("serializes File QC admission and credential deletion in both lock orders", async () => {
			const inUse = await a.credential.create({ data: credentialData() });
			const [admitted, refused] = await overlap(
				(tx) => tx.fileQcJob.create({ data: jobData(inUse.id) }),
				(tx) => tx.credential.delete({ where: { id: inUse.id } }),
			);
			expect(admitted.status).toBe("fulfilled");
			expect(refused).toMatchObject({
				status: "rejected",
				reason: { code: "P2003" },
			});
			expect(
				await a.credential.findUnique({ where: { id: inUse.id } }),
			).not.toBeNull();
			const removed = await a.credential.create({ data: credentialData() });
			const [deleted, lost] = await overlap(
				(tx) => tx.credential.delete({ where: { id: removed.id } }),
				(tx) => tx.fileQcJob.create({ data: jobData(removed.id) }),
			);
			expect(deleted.status).toBe("fulfilled");
			expect(lost).toMatchObject({
				status: "rejected",
				reason: { code: "P2003" },
			});
			expect(
				await a.fileQcJob.count({ where: { credentialId: removed.id } }),
			).toBe(0);
		});

		it("isolates the five tables in the runtime role and preserves report evidence", async () => {
			const profile = await a.qcProfile.create({ data: profileData() });
			const qc = await a.fileQcJob.create({
				data: {
					...completedJobData(credentialA),
					qcProfileId: profile.id,
					qcProfileRevision: profile.revision,
					targetBytes: 6_000_000_000n,
					provenance: { ffmpegVersion: "fixture", algorithmVersion: "q1" },
					structuralProbe: { video: [{ codec: "h264" }] },
					signalSummary: { decodeErrorCount: 0 },
					recommendedActions: [{ kind: "LOUDNESS_2PASS_NORMALIZE" }],
				},
			});
			const output = await a.fileQcJob.create({
				data: {
					...jobData(credentialA),
					direction: "OUTPUT",
					objectKey: "adjusted.mov",
					referenceQcJobId: qc.id,
				},
			});
			const finding = await a.fileQcFinding.create({
				data: { ...findingData(qc.id), ignoredByRegion: true },
			});
			const series = await a.fileQcTimeSeries.create({
				data: {
					...timeSeriesData(qc.id),
					samplesGzip: new Uint8Array(gzipSync("[-24,-23]")),
				},
			});
			const repair = await a.remediationJob.create({
				data: {
					...remediationData(qc.id, credentialA),
					outputQcJobId: output.id,
				},
			});

			expect(
				[profile, qc, output, finding, series, repair].map(
					(row) => row.organizationId,
				),
			).toEqual(Array.from({ length: 6 }, () => orgA));
			await expect(
				a.fileQcJob.findUnique({
					where: { id: qc.id },
					include: {
						findings: true,
						timeSeries: true,
						remediations: true,
						comparedByJobs: true,
					},
				}),
			).resolves.toMatchObject({
				targetBytes: 6_000_000_000n,
				targetSha256: digest,
				sourceIdentity: qc.sourceIdentity,
				profileSnapshot: snapshot,
				findings: [{ id: finding.id, ignoredByRegion: true }],
				timeSeries: [{ id: series.id, samplesGzip: series.samplesGzip }],
				remediations: [{ id: repair.id, outputQcJobId: output.id }],
				comparedByJobs: [{ id: output.id }],
			});

			for (const client of [b, app]) {
				await expect(
					Promise.all([
						client.qcProfile.findUnique({ where: { id: profile.id } }),
						client.fileQcJob.findUnique({ where: { id: qc.id } }),
						client.fileQcFinding.findUnique({ where: { id: finding.id } }),
						client.fileQcTimeSeries.findUnique({ where: { id: series.id } }),
						client.remediationJob.findUnique({ where: { id: repair.id } }),
					]),
				).resolves.toEqual([null, null, null, null, null]);
			}
			await expect(
				b.fileQcJob.updateMany({
					where: { id: qc.id },
					data: { status: "ERROR" },
				}),
			).resolves.toEqual({ count: 0 });
			await expect(
				app.qcProfile.create({ data: profileData() }),
			).rejects.toThrow();
		});

		it("enforces same-organization foreign keys even for a migration-role write", async () => {
			const foreignQc = await b.fileQcJob.create({
				data: completedJobData(credentialB),
			});
			const ownedQc = await a.fileQcJob.create({
				data: completedJobData(credentialA),
			});
			const foreignProfile = await b.qcProfile.create({ data: profileData() });
			const foreignEncoding = await b.encodingJob.create({
				data: { name: "Foreign encoding", plan: {} },
			});
			const foreignPreset = await b.preset.create({
				data: { kind: "FULL_PLAN", name: randomUUID(), body: {} },
			});
			const job = { ...jobData(credentialA), organizationId: orgA };
			const repair = {
				...remediationData(ownedQc.id, credentialA),
				organizationId: orgA,
			};
			const invalidLinks = [
				[
					"encoding job",
					() =>
						admin.fileQcJob.create({
							data: { ...job, encodingJobId: foreignEncoding.id },
						}),
				],
				[
					"preset",
					() =>
						admin.fileQcJob.create({
							data: { ...job, presetId: foreignPreset.id, presetRevision: 1 },
						}),
				],
				[
					"profile",
					() =>
						admin.fileQcJob.create({
							data: {
								...job,
								qcProfileId: foreignProfile.id,
								qcProfileRevision: 1,
							},
						}),
				],
				[
					"credential",
					() =>
						admin.fileQcJob.create({
							data: { ...job, credentialId: credentialB },
						}),
				],
				[
					"reference",
					() =>
						admin.fileQcJob.create({
							data: {
								...job,
								direction: "OUTPUT",
								referenceQcJobId: foreignQc.id,
							},
						}),
				],
				[
					"finding",
					() =>
						admin.fileQcFinding.create({
							data: { ...findingData(foreignQc.id), organizationId: orgA },
						}),
				],
				[
					"series",
					() =>
						admin.fileQcTimeSeries.create({
							data: {
								...timeSeriesData(foreignQc.id),
								organizationId: orgA,
								samplesJson: [-24],
							},
						}),
				],
				[
					"remediation source report",
					() =>
						admin.remediationJob.create({
							data: { ...repair, sourceQcJobId: foreignQc.id },
						}),
				],
				[
					"remediation output report",
					() =>
						admin.remediationJob.create({
							data: { ...repair, outputQcJobId: foreignQc.id },
						}),
				],
				[
					"remediation source credential",
					() =>
						admin.remediationJob.create({
							data: { ...repair, srcCredentialId: credentialB },
						}),
				],
				[
					"remediation destination credential",
					() =>
						admin.remediationJob.create({
							data: { ...repair, dstCredentialId: credentialB },
						}),
				],
			] as const;
			for (const [link, write] of invalidLinks) {
				await expect(write(), link).rejects.toMatchObject({ code: "P2003" });
			}
		});

		it("deduplicates concurrent triggers by organization and accepts distinct manual runs", async () => {
			const triggerKey = randomUUID();
			const data = { ...jobData(credentialA), triggerKey };
			const racing = await Promise.allSettled([
				a.fileQcJob.create({ data }),
				a.fileQcJob.create({ data }),
			]);
			expect(
				racing.filter((result) => result.status === "fulfilled"),
			).toHaveLength(1);
			const rejected = racing.find((result) => result.status === "rejected");
			expect(rejected?.reason).toMatchObject({ code: "P2002" });
			await expect(a.fileQcJob.count({ where: { triggerKey } })).resolves.toBe(
				1,
			);
			await expect(
				b.fileQcJob.create({
					data: { ...jobData(credentialB), triggerKey },
				}),
			).resolves.toMatchObject({ organizationId: orgB, triggerKey });

			const first = await a.fileQcJob.create({ data: jobData(credentialA) });
			const second = await a.fileQcJob.create({ data: jobData(credentialA) });
			expect(second.id).not.toBe(first.id);
			expect(first.triggerKey).toBeNull();
			expect(second.triggerKey).toBeNull();
		});

		it("admits only one profile CAS write and keeps the in-flight snapshot immutable", async () => {
			const profile = await a.qcProfile.create({ data: profileData() });
			const job = await a.fileQcJob.create({
				data: {
					...jobData(credentialA),
					qcProfileId: profile.id,
					qcProfileRevision: profile.revision,
				},
			});
			const edits = await Promise.all(
				[4, 5].map((silenceSeconds) =>
					a.qcProfile.updateMany({
						where: { id: profile.id, revision: profile.revision },
						data: { rules: { silenceSeconds }, revision: { increment: 1 } },
					}),
				),
			);
			expect(edits.map(({ count }) => count).sort()).toEqual([0, 1]);
			await expect(
				a.qcProfile.findUnique({
					where: { id: profile.id },
				}),
			).resolves.toMatchObject({ revision: 2 });

			const sourceIdentity = { versionId: "verified-version" };
			await expect(
				a.fileQcJob.update({
					where: { id: job.id },
					data: { sourceIdentity, targetSha256: digest, progressPct: 50 },
				}),
			).resolves.toMatchObject({
				profileSnapshot: snapshot,
				qcProfileRevision: 1,
			});
			for (const data of [
				{ profileSnapshot: { revision: 2 } },
				{ namespaceId: "different-store" },
				{ sourceIdentity: { versionId: "replacement" } },
				{ targetSha256: "b".repeat(64) },
			]) {
				await expect(
					a.fileQcJob.update({
						where: { id: job.id },
						data,
					}),
				).rejects.toThrow(
					"File QC request and recorded evidence are immutable",
				);
			}
			await expect(
				a.fileQcJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				profileSnapshot: snapshot,
				sourceIdentity,
				targetSha256: digest,
				progressPct: 50,
			});
		});

		it("keeps live attribution, clears it only on deletion, and cascades findings and samples", async () => {
			const createAttribution = () =>
				Promise.all([
					a.encodingJob.create({
						data: { name: "Attributed encoding", plan: {} },
					}),
					a.preset.create({
						data: { kind: "FULL_PLAN", name: randomUUID(), body: {} },
					}),
					a.qcProfile.create({ data: profileData() }),
				] as const);
			const [encoding, preset, profile] = await createAttribution();
			const [otherEncoding, otherPreset, otherProfile] =
				await createAttribution();
			const qc = await a.fileQcJob.create({
				data: {
					...jobData(credentialA),
					encodingJobId: encoding.id,
					presetId: preset.id,
					presetRevision: preset.revision,
					qcProfileId: profile.id,
					qcProfileRevision: profile.revision,
				},
			});
			const finding = await a.fileQcFinding.create({
				data: findingData(qc.id),
			});
			const series = await a.fileQcTimeSeries.create({
				data: { ...timeSeriesData(qc.id), samplesJson: [-24.1] },
			});
			async function expectReattributionRejected() {
				for (const data of [
					{ encodingJobId: otherEncoding.id },
					{ presetId: otherPreset.id },
					{ qcProfileId: otherProfile.id },
				]) {
					await expect(
						a.fileQcJob.update({ where: { id: qc.id }, data }),
					).rejects.toThrow(
						"File QC request and recorded evidence are immutable",
					);
				}
			}
			await expectReattributionRejected();
			for (const data of [
				{ encodingJobId: null },
				{ presetId: null },
				{ qcProfileId: null },
			]) {
				await expect(
					a.fileQcJob.update({ where: { id: qc.id }, data }),
				).rejects.toThrow(
					"File QC request and recorded evidence are immutable",
				);
			}
			await expect(
				a.fileQcJob.findUnique({ where: { id: qc.id } }),
			).resolves.toMatchObject({
				encodingJobId: encoding.id,
				presetId: preset.id,
				qcProfileId: profile.id,
			});
			await a.encodingJob.delete({ where: { id: encoding.id } });
			await a.preset.delete({ where: { id: preset.id } });
			await a.qcProfile.delete({ where: { id: profile.id } });
			await expect(
				a.fileQcJob.findUnique({ where: { id: qc.id } }),
			).resolves.toMatchObject({
				encodingJobId: null,
				presetId: null,
				qcProfileId: null,
				presetRevision: 1,
				qcProfileRevision: 1,
				profileSnapshot: snapshot,
			});
			await expectReattributionRejected();
			await a.fileQcJob.delete({ where: { id: qc.id } });
			await expect(
				a.fileQcFinding.findUnique({ where: { id: finding.id } }),
			).resolves.toBeNull();
			await expect(
				a.fileQcTimeSeries.findUnique({ where: { id: series.id } }),
			).resolves.toBeNull();
		});

		it("binds the remediation source and validation target and protects the original", async () => {
			const alias = await a.credential.create({ data: credentialData() });
			const pending = await a.fileQcJob.create({ data: jobData(credentialA) });
			const qc = await a.fileQcJob.create({
				data: completedJobData(credentialA),
			});
			const differentOutput = await a.fileQcJob.create({
				data: { ...jobData(alias.id), objectKey: "unrelated.mov" },
			});
			const data = remediationData(qc.id, credentialA);
			for (const change of [
				{ sourceQcJobId: pending.id },
				{ srcNamespaceId: "unrelated-store" },
				{ srcKey: "different-master.mov" },
				{ srcSha256: "b".repeat(64) },
			]) {
				await expect(
					a.remediationJob.create({ data: { ...data, ...change } }),
				).rejects.toMatchObject({ code: "P2003" });
			}
			await expect(
				a.remediationJob.create({
					data: { ...data, dstCredentialId: alias.id, dstKey: data.srcKey },
				}),
			).rejects.toThrow("RemediationJob_destination_check");
			const rem = await a.remediationJob.create({
				data: { ...data, dstCredentialId: alias.id, maxAttempts: 2 },
			});
			const updateResult = (data: Prisma.RemediationJobUncheckedUpdateInput) =>
				a.remediationJob.update({ where: { id: rem.id }, data });
			await expect(
				updateResult({ outputQcJobId: differentOutput.id }),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				a.remediationJob.findUnique({ where: { id: rem.id } }),
			).resolves.toMatchObject({ outputQcJobId: null });
			await expect(
				updateResult({ dstKey: "other-adjusted.mov" }),
			).rejects.toThrow(
				"Remediation request targets and retry limit are immutable",
			);
			await expect(updateResult({ attempts: 3 })).rejects.toThrow(
				"RemediationJob_attempts_check",
			);
			await expect(
				updateResult({ attempts: 1, status: "RUNNING" }),
			).resolves.toMatchObject({
				attempts: 1,
				maxAttempts: 2,
				status: "RUNNING",
			});

			const destination = {
				...jobData(alias.id),
				objectKey: data.dstKey,
			};
			const competingOutput = await a.fileQcJob.create({ data: destination });
			const bindOutput = (dstSha256: string | null | undefined) =>
				a.remediationJob.create({
					data: {
						...data,
						dstCredentialId: alias.id,
						outputQcJobId: competingOutput.id,
						status: "VERIFYING",
						dstSha256,
					},
				});
			const commitments = await Promise.allSettled(
				[digest, "b".repeat(64)].map(bindOutput),
			);
			const accepted = commitments.filter(
				(commitment) => commitment.status === "fulfilled",
			);
			expect(accepted).toHaveLength(1);
			expect(
				commitments.find((commitment) => commitment.status === "rejected")
					?.reason,
			).toMatchObject({
				message: expect.stringContaining(
					"Remediation validation has a different output SHA-256 commitment",
				),
			});
			const agreedSha256 = accepted[0]?.value.dstSha256;
			expect(agreedSha256).toMatch(/^[0-9a-f]{64}$/);
			await expect(bindOutput(agreedSha256)).resolves.toMatchObject({
				outputQcJobId: competingOutput.id,
				dstSha256: agreedSha256,
			});
			await expect(
				a.fileQcJob.update({
					where: { id: competingOutput.id },
					data: { targetSha256: agreedSha256 },
				}),
			).resolves.toMatchObject({ targetSha256: agreedSha256 });

			const wrongBytes = await a.fileQcJob.create({
				data: {
					...destination,
					status: "FINISHED",
					verdict: "PASS",
					targetSha256: "b".repeat(64),
				},
			});
			await expect(
				updateResult({
					outputQcJobId: wrongBytes.id,
					dstSha256: digest,
					status: "VERIFYING",
				}),
			).rejects.toThrow(
				"Remediation validation SHA-256 does not match the stored output",
			);
			await expect(
				updateResult({ status: "FINISHED", dstSha256: digest }),
			).rejects.toThrow(
				"Remediation completion requires a matching completed QC pass",
			);

			const unmeasured = await a.fileQcJob.create({ data: destination });
			await expect(
				updateResult({
					outputQcJobId: unmeasured.id,
					dstSha256: digest,
					status: "VERIFYING",
				}),
			).resolves.toMatchObject({ status: "VERIFYING" });
			await expect(updateResult({ status: "FINISHED" })).rejects.toThrow(
				"Remediation completion requires a matching completed QC pass",
			);
			await expect(
				a.fileQcJob.update({
					where: { id: unmeasured.id },
					data: { targetSha256: "b".repeat(64) },
				}),
			).rejects.toThrow(
				"Remediation validation SHA-256 does not match the stored output",
			);

			await a.fileQcJob.update({
				where: { id: unmeasured.id },
				data: {
					status: "FINISHED",
					verdict: "PASS_WITH_WARNINGS",
					targetSha256: digest,
				},
			});
			await expect(updateResult({ status: "FINISHED" })).rejects.toThrow(
				"Remediation completion requires a matching completed QC pass",
			);
			await expect(
				updateResult({
					status: "RUNNING",
					attempts: 2,
					outputQcJobId: null,
					dstSha256: null,
				}),
			).resolves.toMatchObject({
				status: "RUNNING",
				attempts: 2,
				outputQcJobId: null,
			});

			const verified = await a.fileQcJob.create({
				data: {
					...destination,
					status: "FINISHED",
					verdict: "PASS",
					targetSha256: digest,
				},
			});
			await expect(
				updateResult({ status: "FINISHED", outputQcJobId: verified.id }),
			).rejects.toThrow(
				"Remediation completion requires a matching completed QC pass",
			);
			let signalSnapshot!: () => void;
			const snapshotReady = new Promise<void>((resolve) => {
				signalSnapshot = resolve;
			});
			let allowWrite!: () => void;
			const writeAllowed = new Promise<void>((resolve) => {
				allowWrite = resolve;
			});
			const staleWriter = a
				.$transaction(
					async (tx) => {
						const before = await tx.remediationJob.findUnique({
							where: { id: rem.id },
						});
						expect(before?.status).toBe("RUNNING");
						signalSnapshot();
						await writeAllowed;
						await tx.fileQcJob.update({
							where: { id: verified.id },
							data: { verdict: "FAIL" },
						});
					},
					{ isolationLevel: "RepeatableRead", timeout: 10_000 },
				)
				.then(
					() => ({ error: null }),
					(error: unknown) => ({ error }),
				)
				.finally(signalSnapshot);
			try {
				await snapshotReady;
				await expect(
					updateResult({
						status: "FINISHED",
						outputQcJobId: verified.id,
						dstSha256: digest,
					}),
				).resolves.toMatchObject({
					status: "FINISHED",
					outputQcJobId: verified.id,
					dstSha256: digest,
				});
			} finally {
				allowWrite();
			}
			await expect(staleWriter).resolves.toMatchObject({
				error: { code: "P2034" },
			});
			for (const mutation of [
				{ status: "VERIFYING" },
				{ outputQcJobId: null },
				{ dstSha256: null },
				{ dstSha256: "b".repeat(64) },
				{ outputQcJobId: wrongBytes.id, dstSha256: wrongBytes.targetSha256 },
			] satisfies Prisma.RemediationJobUncheckedUpdateInput[]) {
				await expect(updateResult(mutation)).rejects.toThrow(
					"Finished remediation status and validation evidence are immutable",
				);
			}
			await expect(
				a.remediationJob.findUnique({ where: { id: rem.id } }),
			).resolves.toMatchObject({
				status: "FINISHED",
				outputQcJobId: verified.id,
				dstSha256: digest,
			});
			await expect(
				a.fileQcJob.update({
					where: { id: verified.id },
					data: { verdict: "FAIL" },
				}),
			).rejects.toThrow("A finished remediation requires its recorded QC pass");
			await expect(
				a.$transaction(async (tx) => {
					await tx.fileQcJob.delete({ where: { id: verified.id } });
					await tx.fileQcJob.create({
						data: {
							...destination,
							id: verified.id,
							status: "FINISHED",
							verdict: "PASS",
							targetSha256: wrongBytes.targetSha256,
						},
					});
				}),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				a.fileQcJob.findUnique({ where: { id: verified.id } }),
			).resolves.toMatchObject({ targetSha256: digest, verdict: "PASS" });
		});

		it("validates and freezes a selected profile while deduplicating a captured object", async () => {
			const profile = await createQcProfile(a, {
				slug: randomUUID(),
				name: "Runtime QC profile",
				direction: "INTAKE",
				rules: runtimeProfile,
			});
			const triggerKey = randomUUID();
			const data = {
				...runtimeJobData(credentialA),
				triggerKey,
				qcProfileId: profile.id,
				qcProfileRevision: profile.revision,
			};
			const [first, second] = await Promise.all([
				createFileQcJob(a, data),
				createFileQcJob(a, {
					...data,
					sourceIdentity: { size: 42, versionId: "published-version" },
				}),
			]);
			expect(first.job.id).toBe(second.job.id);
			expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
			expect(first.job.profileSnapshot).toEqual(
				parseFileQcProfileSnapshot(data.profileSnapshot),
			);
			await expect(
				createFileQcJob(b, { ...runtimeJobData(credentialB), triggerKey }),
			).resolves.toMatchObject({
				job: { organizationId: orgB },
				replayed: false,
			});
			await expect(
				createFileQcJob(a, { ...data, objectKey: "another.mov" }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);
			await expect(
				createFileQcJob(a, {
					...data,
					triggerKey: randomUUID(),
					profileSnapshot: { formatVersion: 1, rules: {} },
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			await expect(
				createFileQcJob(a, {
					...data,
					triggerKey: randomUUID(),
					sourceIdentity: { size: 42, versionId: "null" },
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);

			const changes = await Promise.all([
				updateQcProfile(a, profile.id, { expectedRevision: 1, name: "Edit A" }),
				updateQcProfile(a, profile.id, { expectedRevision: 1, name: "Edit B" }),
			]);
			expect(changes.filter(Boolean)).toHaveLength(1);
			expect(changes.find(Boolean)?.revision).toBe(2);
			await expect(
				updateQcProfile(b, profile.id, {
					expectedRevision: 2,
					name: "Other org",
				}),
			).resolves.toBeNull();
			await expect(
				createFileQcJob(a, { ...data, triggerKey: randomUUID() }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);
			await expect(createFileQcJob(a, data)).resolves.toMatchObject({
				job: { id: first.job.id, qcProfileRevision: 1 },
				replayed: true,
			});
		});

		it("pages tied timestamps past scratch refusals and a removed cursor while excluding arrivals in the same pass", async () => {
			const organizationId = randomUUID();
			organizations.push(organizationId);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "QC sweep fixture",
					slug: `qc-${organizationId}`,
				},
			});
			const tenant = createTenantPrismaClient(app, organizationId);
			const credential = await tenant.credential.create({
				data: credentialData(),
			});
			const [clockEdge] = await tenant.$queryRaw<
				{ now: Date; createdAt: Date }[]
			>`
				SELECT observed AS "now", observed::timestamp(3) AS "createdAt"
				FROM (VALUES (TIMESTAMP '2026-01-01 00:00:00.000750')) AS clock(observed)
			`;
			if (!clockEdge) throw new Error("Missing fixture clock");
			const tied = clockEdge.createdAt;
			expect(tied.getTime()).toBe(clockEdge.now.getTime() + 1);
			const entry = (position: number, size: number, createdAt = tied) => ({
				...jobData(credential.id),
				id: `00000000-0000-4000-8000-${position.toString().padStart(12, "0")}`,
				createdAt,
				sourceIdentity: { size, versionId: "fixture" },
			});
			const older = Array.from({ length: 8 }, (_, i) => entry(i + 1, 80));
			const smaller = entry(9, 25);
			await tenant.fileQcJob.createMany({
				data: [smaller, ...older.toReversed()],
			});
			const first = await pageClaimableFileQcJobs(tenant, 8);
			expect(first.candidates.map(({ id }) => id)).toEqual(
				older.map(({ id }) => id),
			);
			expect(first.hasMore).toBe(true);
			const scratchBudget = { availableBytes: 50n, maximumBytes: 100n };
			for (const { id } of first.candidates)
				await expect(
					claimFileQcJob(tenant, { id, scratchBudget, leaseMs: 30_000 }),
				).resolves.toBeNull();
			const unclaimed = await tenant.fileQcJob.findMany({
				where: { id: { in: older.map(({ id }) => id) } },
				select: { status: true, attempts: true, leaseToken: true },
			});
			expect(unclaimed).toEqual(
				older.map(() => ({ status: "PENDING", attempts: 0, leaseToken: null })),
			);

			const after = first.candidates.at(-1);
			if (!after) throw new Error("Missing discovery cursor");
			const cursor = { through: first.through, after };
			await tenant.fileQcJob.delete({ where: { id: after.id } });
			await tenant.fileQcJob.update({
				where: { id: smaller.id },
				data: { createdAt: first.through },
			});
			const arrival = entry(10, 25, new Date(first.through.getTime() + 1));
			await tenant.fileQcJob.create({ data: arrival });
			const second = await pageClaimableFileQcJobs(tenant, 8, cursor);
			expect(second).toMatchObject({
				through: first.through,
				hasMore: false,
				candidates: [{ id: smaller.id, organizationId }],
			});
			await expect(
				pageClaimableFileQcJobs(b, 8, cursor),
			).resolves.toMatchObject({
				candidates: expect.not.arrayContaining([
					expect.objectContaining({ organizationId }),
				]),
			});
			const owners = await Promise.all([
				claimFileQcJob(tenant, {
					id: smaller.id,
					scratchBudget,
					leaseMs: 30_000,
				}),
				claimFileQcJob(tenant, {
					id: smaller.id,
					scratchBudget,
					leaseMs: 30_000,
				}),
			]);
			expect(owners.filter(Boolean)).toHaveLength(1);
			expect(owners.find(Boolean)).toMatchObject({
				status: "STAGING",
				attempts: 1,
			});
			const nextPass = await pageClaimableFileQcJobs(tenant, 8);
			expect(nextPass.candidates.map(({ id }) => id)).toEqual([
				...older.slice(0, -1).map(({ id }) => id),
				arrival.id,
			]);
		});

		it("deduplicates within an acquisition mode without changing full request identity", async () => {
			const data = runtimeJobData(credentialA);
			const triggerKey = randomUUID();
			const { job } = await createFileQcJob(a, { ...data, triggerKey });
			expect(job.mode).toBe("FULL");
			expect(job.requestHash).toBe(
				verificationRequestSha256({
					...data,
					encodingJobId: null,
					presetId: null,
					presetRevision: null,
					qcProfileId: null,
					qcProfileRevision: null,
					referenceQcJobId: null,
					profileSnapshot: parseFileQcProfileSnapshot(data.profileSnapshot),
				}),
			);
			await expect(
				createFileQcJob(a, { ...data, mode: "FULL", triggerKey }),
			).resolves.toMatchObject({ job: { id: job.id }, replayed: true });
			await expect(
				createFileQcJob(a, { ...data, mode: "FAST_STRUCTURAL", triggerKey }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);

			const fast = {
				...data,
				mode: "FAST_STRUCTURAL" as const,
				triggerKey: randomUUID(),
			};
			const rejectedTrigger = randomUUID();
			for (const identity of [
				...[0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1].map(
					(size) => ({ ...sourceIdentity, size }),
				),
				{ size: sourceIdentity.size, etag: "*" },
				{ size: sourceIdentity.size, etag: 'W/"weak"' },
				{ size: sourceIdentity.size, etag: '"one", "two"' },
				{ size: sourceIdentity.size, versionId: "line\nbreak" },
				{ size: sourceIdentity.size, etag: '"valid"', generation: "1" },
			]) {
				await expect(
					createFileQcJob(a, {
						...fast,
						triggerKey: rejectedTrigger,
						sourceIdentity: identity,
					}),
				).rejects.toBeInstanceOf(FileQcInvalidRequest);
			}
			await expect(
				a.fileQcJob.count({ where: { triggerKey: rejectedTrigger } }),
			).resolves.toBe(0);
			await expect(
				createFileQcJob(a, {
					...data,
					sourceIdentity: { ...sourceIdentity, size: 0 },
				}),
			).resolves.toMatchObject({
				job: { mode: "FULL", sourceIdentity: { ...sourceIdentity, size: 0 } },
				replayed: false,
			});
			const { job: canonical } = await createFileQcJob(a, {
				...fast,
				triggerKey: randomUUID(),
				sourceIdentity: { ...sourceIdentity, etag: "*" },
			});
			expect(canonical.sourceIdentity).toEqual(sourceIdentity);
			await expect(
				createFileQcJob(a, { ...fast, triggerKey: canonical.triggerKey }),
			).resolves.toMatchObject({ job: { id: canonical.id }, replayed: true });
			const strongTag = { size: sourceIdentity.size, etag: '"strong"' };
			const { job: tagOnly } = await createFileQcJob(a, {
				...fast,
				triggerKey: null,
				sourceIdentity: { ...strongTag, versionId: "null" },
			});
			expect(tagOnly.sourceIdentity).toEqual(strongTag);
			const matches = await Promise.all([
				createFileQcJob(a, fast),
				createFileQcJob(a, fast),
			]);
			expect(matches[0]?.job.id).toBe(matches[1]?.job.id);
			expect(matches.map(({ replayed }) => replayed).sort()).toEqual([
				false,
				true,
			]);
			expect(matches[0]?.job).toMatchObject({
				mode: "FAST_STRUCTURAL",
				acquisition: null,
			});
			await expect(
				createFileQcJob(a, { ...fast, mode: "FULL" }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);
			await expect(
				createFileQcJob(b, { ...fast, credentialId: credentialB }),
			).resolves.toMatchObject({
				job: { organizationId: orgB, mode: "FAST_STRUCTURAL" },
				replayed: false,
			});
			await expect(
				createFileQcJob(a, {
					...fast,
					triggerKey: null,
					encodingJobId: randomUUID(),
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			await expect(
				createFileQcJob(a, {
					...fast,
					triggerKey: null,
					objectKey: "sample.mxf",
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			const unsupported = await a.credential.create({
				data: { ...credentialData(), provider: "GCS_SERVICE_ACCOUNT" },
			});
			await expect(
				createFileQcJob(a, {
					...fast,
					triggerKey: null,
					credentialId: unsupported.id,
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
		});

		it("seals a structural inspection under its live lease without full-report eligibility", async () => {
			const data = runtimeJobData(credentialA);
			const { job } = await createFileQcJob(a, {
				...data,
				mode: "FAST_STRUCTURAL",
			});
			const { job: full } = await createFileQcJob(a, data);
			const noScratch = { availableBytes: 0n, maximumBytes: 0n };
			const claimInput = {
				id: job.id,
				leaseMs: 30_000,
				scratchBudget: noScratch,
			};
			await expect(
				claimFileQcJob(a, { ...claimInput, id: full.id }),
			).resolves.toBeNull();
			await expect(
				a.fileQcJob.findUnique({ where: { id: full.id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				error: "FILE_QC_SCRATCH_CAPACITY_EXCEEDED",
			});
			const { job: stillFull } = await createFileQcJob(a, data);
			const fullLease = await claimFileQcJob(a, {
				id: stillFull.id,
				leaseMs: 30_000,
			});
			if (!fullLease) throw new Error("Expected the full File QC lease");
			await expect(
				finalizeFastStructuralFileQcJob(a, fullLease, structuralResult),
			).resolves.toBe(false);
			await failFileQcJob(a, fullLease, { error: "fixture" });
			const firstLease = await claimFileQcJob(a, claimInput);
			if (!firstLease) throw new Error("Expected a structural lease");
			await a.fileQcJob.update({
				where: { id: job.id },
				data: { leaseUntil: new Date(0) },
			});
			const lease = await claimFileQcJob(a, claimInput);
			if (!lease) throw new Error("Expected a structural takeover");
			await expect(
				finalizeFastStructuralFileQcJob(a, firstLease, structuralResult),
			).resolves.toBe(false);
			await expect(
				finalizeFastStructuralFileQcJob(b, lease, structuralResult),
			).resolves.toBe(false);
			await expect(
				finalizeFileQcJob(a, lease, {
					verdict: "PASS",
					targetSha256: digest,
					targetBytes: BigInt(sourceIdentity.size),
					sourceIdentity,
					provenance: { ffmpegVersion: "fixture" },
					structuralProbe: structuralResult.structuralProbe,
				}),
			).resolves.toBe(false);
			await expect(
				finalizeFastStructuralFileQcJob(a, lease, {
					...structuralResult,
					sourceIdentity: { ...sourceIdentity, versionId: "another-version" },
				}),
			).rejects.toThrow("File QC evidence does not match the pinned source");
			await expect(
				finalizeFastStructuralFileQcJob(a, lease, {
					...structuralResult,
					structuralProbe: {
						...structuralResult.structuralProbe,
						tools: { mediaInfoAvailable: false },
					},
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			const { acquisition } = structuralResult;
			const byteLimit = 32 * 1024 ** 2;
			const rangeLimit = 128;
			for (const unbounded of [
				{ ...acquisition, requests: { ...acquisition.requests, head: 1 } },
				{ ...acquisition, requests: { head: 0, range: rangeLimit + 1 } },
				{ ...acquisition, bytesTransferred: byteLimit + 1 },
				{
					...acquisition,
					bytesTransferred: 4 * 1024 ** 2 + 1,
					requests: { head: 0, range: 1 },
				},
			]) {
				await expect(
					finalizeFastStructuralFileQcJob(a, lease, {
						...structuralResult,
						acquisition: unbounded,
					}),
				).rejects.toBeInstanceOf(FileQcInvalidRequest);
			}
			await expect(
				a.fileQcJob.findUniqueOrThrow({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "PROBING",
				leaseToken: lease.leaseToken,
				acquisition: null,
				structuralProbe: null,
				provenance: null,
				finishedAt: null,
			});
			const zeroSize = { ...sourceIdentity, size: 0 };
			const legacy = await a.fileQcJob.create({
				data: {
					...jobData(credentialA),
					mode: "FAST_STRUCTURAL",
					sourceIdentity: zeroSize,
				},
			});
			const legacyLease = await claimFileQcJob(a, {
				...claimInput,
				id: legacy.id,
			});
			if (!legacyLease) throw new Error("Expected the legacy inspection lease");
			await expect(
				finalizeFastStructuralFileQcJob(a, legacyLease, {
					...structuralResult,
					sourceIdentity: zeroSize,
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			await expect(
				failFileQcJob(a, legacyLease, { retry: true, error: "fixture" }),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUniqueOrThrow({ where: { id: legacy.id } }),
			).resolves.toMatchObject({ status: "PENDING", acquisition: null });
			const maximumRead = { ...sourceIdentity, size: byteLimit };
			const bounded = await a.fileQcJob.create({
				data: {
					...jobData(credentialA),
					mode: "FAST_STRUCTURAL",
					sourceIdentity: { ...maximumRead, etag: "*" },
				},
			});
			const boundedLease = await claimFileQcJob(a, {
				...claimInput,
				id: bounded.id,
			});
			if (!boundedLease)
				throw new Error("Expected an inspection at the read budget");
			await expect(
				finalizeFastStructuralFileQcJob(a, boundedLease, {
					...structuralResult,
					sourceIdentity: maximumRead,
					acquisition: {
						...acquisition,
						bytesTransferred: byteLimit,
						requests: { head: 0, range: rangeLimit },
					},
				}),
			).resolves.toBe(true);
			const measured = await a.fileQcJob.findUniqueOrThrow({
				where: { id: bounded.id },
			});
			expect(measured.provenance).toHaveProperty(
				"source.identity",
				maximumRead,
			);
			const container = structuralResult.structuralProbe.container;
			for (const invalid of [
				{ formats: container.formats },
				{ ...container, rangeFamily: "MP4" },
				{
					...container,
					mediaInfoFormat: "iso6",
					rangeFamily: "MP4",
					rangeEvidence: {
						...container.rangeEvidence,
						ffprobeMajorBrand: "iso6",
						mediaInfoMajorBrand: "iso6",
						ffprobeCompatibleBrands: "iso6mp413gp6",
						mediaInfoCompatibleBrands: ["iso6", "mp41", "3gp6"],
						mediaInfoProfile: null,
					},
				},
				{
					...container,
					rangeFamily: "MP4",
					rangeEvidence: {
						...container.rangeEvidence,
						ffprobeMajorBrand: "3gp6",
						mediaInfoMajorBrand: "3gp6",
						ffprobeCompatibleBrands: "3gp6isomiso2avc1",
						mediaInfoCompatibleBrands: ["3gp6", "isom", "iso2", "avc1"],
						mediaInfoProfile: "3GPP Media Release 6 Basic",
					},
				},
			]) {
				await expect(
					finalizeFastStructuralFileQcJob(a, lease, {
						...structuralResult,
						structuralProbe: {
							...structuralResult.structuralProbe,
							container: invalid,
						},
					}),
				).rejects.toBeInstanceOf(FileQcInvalidRequest);
			}
			await expect(
				finalizeFastStructuralFileQcJob(a, lease, structuralResult),
			).resolves.toBe(true);
			await expect(
				finalizeFastStructuralFileQcJob(a, lease, structuralResult),
			).resolves.toBe(false);

			const saved = await a.fileQcJob.findUniqueOrThrow({
				where: { id: job.id },
				include: { findings: true, timeSeries: true },
			});
			expect(saved).toMatchObject({
				mode: "FAST_STRUCTURAL",
				status: "FINISHED",
				progressPct: 100,
				verdict: null,
				targetSha256: null,
				targetBytes: null,
				structuralProbe: structuralResult.structuralProbe,
				acquisition: structuralResult.acquisition,
				leaseToken: null,
				leaseUntil: null,
				currentStage: null,
				sourceIdentity,
				findings: [],
				timeSeries: [],
			});
			expect(saved.provenance).toEqual({
				mode: "FAST_STRUCTURAL",
				source: {
					orgId: orgA,
					credentialId: credentialA,
					namespaceId: data.namespaceId,
					bucket: data.bucket,
					key: data.objectKey,
					identity: sourceIdentity,
				},
				runtime: inspectionTools,
			});
			await expect(
				createFileQcJob(a, {
					...data,
					direction: "OUTPUT",
					referenceQcJobId: job.id,
				}),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			await expect(
				a.fileQcJob.create({
					data: {
						...jobData(credentialA),
						direction: "OUTPUT",
						referenceQcJobId: job.id,
					},
				}),
			).rejects.toThrow(
				"A structural inspection cannot serve as a File QC reference",
			);
			await expect(
				a.fileQcJob.update({ where: { id: job.id }, data: { mode: "FULL" } }),
			).rejects.toThrow(
				"File QC acquisition mode and completed structural evidence are immutable",
			);
			await expect(
				a.fileQcJob.update({
					where: { id: job.id },
					data: { verdict: "PASS" },
				}),
			).rejects.toThrow("FileQcJob_acquisition_check");
			await expect(
				a.remediationJob.create({
					data: {
						...remediationData(job.id, credentialA),
						srcKey: data.objectKey,
					},
				}),
			).rejects.toMatchObject({ code: "P2003" });

			const { job: pending } = await createFileQcJob(a, {
				...data,
				mode: "FAST_STRUCTURAL",
			});
			const canceled = await claimFileQcJob(a, {
				...claimInput,
				id: pending.id,
			});
			if (!canceled)
				throw new Error("Expected the inspection cancellation lease");
			await requestFileQcCancellation(a, pending.id);
			await expect(
				finalizeFastStructuralFileQcJob(a, canceled, structuralResult),
			).resolves.toBe(false);
			await expect(
				failFileQcJob(a, canceled, { error: "fixture", retry: true }),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id: pending.id } }),
			).resolves.toMatchObject({
				status: "CANCELED",
				leaseToken: null,
				leaseUntil: null,
				acquisition: null,
			});
		});

		it("fences discovery and ownership and settles cancellation and exhausted retries", async () => {
			const {
				job: { id },
			} = await createFileQcJob(a, runtimeJobData(credentialA));
			const request = { id, leaseMs: 30_000 };
			await expect(findClaimableFileQcJobs(a, 100)).resolves.toContainEqual({
				id,
				organizationId: orgA,
				mode: "FULL",
			});
			await expect(findClaimableFileQcJobs(b, 100)).resolves.not.toContainEqual(
				{
					id,
					organizationId: orgA,
					mode: "FULL",
				},
			);
			await expect(claimFileQcJob(b, request)).resolves.toBeNull();
			const pressure = {
				...request,
				scratchBudget: { availableBytes: 20n, maximumBytes: 100n },
			};
			for (let attempt = 0; attempt < 4; attempt++)
				await expect(claimFileQcJob(a, pressure)).resolves.toBeNull();
			await expect(
				a.fileQcJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 0,
				leaseToken: null,
			});
			const oversized = await createFileQcJob(a, runtimeJobData(credentialA));
			await expect(
				claimFileQcJob(a, {
					id: oversized.job.id,
					leaseMs: request.leaseMs,
					scratchBudget: { availableBytes: 20n, maximumBytes: 30n },
				}),
			).resolves.toBeNull();
			await expect(
				a.fileQcJob.findUnique({ where: { id: oversized.job.id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				attempts: 0,
				error: "FILE_QC_SCRATCH_CAPACITY_EXCEEDED",
			});
			const latePressure = await claimFileQcJob(a, request);
			if (!latePressure) throw new Error("Expected a temporary staging claim");
			await expect(
				failFileQcJob(a, latePressure, {
					error: "FILE_QC_SCRATCH_FULL",
					waitForScratch: true,
				}),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 0,
				leaseToken: null,
			});

			const competing = await Promise.all([
				claimFileQcJob(a, request),
				claimFileQcJob(a, request),
			]);
			expect(competing.filter(Boolean)).toHaveLength(1);
			const first = competing.find((row) => row !== null);
			if (!first) throw new Error("Expected the first File QC claim");
			await expect(
				claimFileQcJob(a, {
					...request,
					scratchBudget: { availableBytes: 0n, maximumBytes: 0n },
				}),
			).resolves.toBeNull();
			await expect(authorizeFileQcSpoolReclaim(a, first)).resolves.toBe(false);
			await expect(authorizeFileQcSpoolReclaim(b, first)).resolves.toBe(false);
			await expect(
				renewFileQcLease(a, first, {
					leaseMs: 30_000,
					status: "ANALYZING",
					progressPct: 50,
				}),
			).resolves.toBe(true);
			await expect(
				renewFileQcLease(a, first, {
					leaseMs: 30_000,
					status: "PROBING",
					progressPct: 10,
				}),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				status: "ANALYZING",
				currentStage: "ANALYZING",
				progressPct: 50,
			});
			await a.fileQcJob.update({
				where: { id },
				data: { leaseUntil: new Date(0) },
			});
			await expect(authorizeFileQcSpoolReclaim(a, first)).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				attempts: 1,
				leaseToken: null,
				leaseUntil: null,
			});
			await expect(
				renewFileQcLease(a, first, { leaseMs: 30_000 }),
			).resolves.toBe(false);
			const second = await claimFileQcJob(a, request);
			if (!second) throw new Error("Expected the second File QC claim");
			expect(second.leaseToken).not.toBe(first.leaseToken);
			await expect(authorizeFileQcSpoolReclaim(a, first)).resolves.toBe(true);
			await expect(authorizeFileQcSpoolReclaim(a, second)).resolves.toBe(false);
			await expect(
				failFileQcJob(a, first, { error: "Stale worker" }),
			).resolves.toBe(false);
			await expect(
				renewFileQcLease(b, second, { leaseMs: 30_000 }),
			).resolves.toBe(false);
			await expect(
				failFileQcJob(a, second, { error: "Retry", retry: true }),
			).resolves.toBe(true);
			await expect(claimFileQcJob(a, request)).resolves.toMatchObject({
				attempts: 3,
			});
			await a.fileQcJob.update({
				where: { id },
				data: { leaseUntil: new Date(0) },
			});
			await expect(claimFileQcJob(a, request)).resolves.toBeNull();
			await expect(
				a.fileQcJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				attempts: 3,
				leaseToken: null,
				leaseUntil: null,
			});

			const { job: canceled } = await createFileQcJob(
				a,
				runtimeJobData(credentialA),
			);
			const live = await claimFileQcJob(a, {
				id: canceled.id,
				leaseMs: 30_000,
			});
			if (!live) throw new Error("Expected the live File QC claim");
			await expect(
				requestFileQcCancellation(b, canceled.id),
			).resolves.toBeNull();
			await expect(
				requestFileQcCancellation(a, canceled.id),
			).resolves.toMatchObject({
				status: "STAGING",
				cancelRequestedAt: expect.any(Date),
			});
			await expect(
				renewFileQcLease(a, live, { leaseMs: 30_000 }),
			).resolves.toBe(false);
			await expect(
				failFileQcJob(a, live, { error: "Canceled", retry: true }),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id: canceled.id } }),
			).resolves.toMatchObject({
				status: "CANCELED",
				leaseToken: null,
				error: null,
			});
			await a.fileQcJob.delete({ where: { id: canceled.id } });
			await expect(authorizeFileQcSpoolReclaim(a, live)).resolves.toBe(true);
			await expect(authorizeFileQcSpoolReclaim(b, live)).resolves.toBe(false);
		});

		it("requeues live capacity refusals before probes or scans without consuming attempts", async () => {
			const { job } = await createFileQcJob(a, runtimeJobData(credentialA));
			const claim = async (id = job.id) => {
				const lease = await claimFileQcJob(a, { id, leaseMs: 30_000 });
				if (!lease) throw new Error("Expected an available File QC claim");
				return lease;
			};
			const waitForScanCapacity = {
				error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
				waitForScanCapacity: true,
				retry: true,
			};
			const markWaitingForCapacity = (
				lease: Awaited<ReturnType<typeof claim>>,
			) =>
				renewFileQcLease(a, lease, {
					leaseMs: 30_000,
					status: "PROBING",
					progressPct: 40,
					currentStage: FILE_QC_WAITING_FOR_SCAN_CAPACITY,
				});

			for (let attempts = 1; attempts <= 2; attempts++) {
				const lease = await claim();
				expect(lease.attempts).toBe(attempts);
				await expect(
					failFileQcJob(a, lease, {
						error: "Coordinator unavailable",
						retry: true,
					}),
				).resolves.toBe(true);
			}
			for (let refusal = 0; refusal < 4; refusal++) {
				const lease = await claim();
				expect(lease.attempts).toBe(3);
				await expect(markWaitingForCapacity(lease)).resolves.toBe(true);
				await expect(
					failFileQcJob(b, lease, waitForScanCapacity),
				).resolves.toBe(false);
				await expect(
					failFileQcJob(a, lease, waitForScanCapacity),
				).resolves.toBe(true);
				await expect(
					failFileQcJob(a, lease, waitForScanCapacity),
				).resolves.toBe(false);
				await expect(
					a.fileQcJob.findUnique({ where: { id: job.id } }),
				).resolves.toMatchObject({
					status: "PENDING",
					attempts: 2,
					leaseToken: null,
					leaseUntil: null,
					currentStage: null,
					progressPct: 0,
					finishedAt: null,
					error: waitForScanCapacity.error,
				});
			}
			const analyzing = await claim();
			await expect(markWaitingForCapacity(analyzing)).resolves.toBe(true);
			await expect(
				renewFileQcLease(a, analyzing, {
					leaseMs: 30_000,
					status: "ANALYZING",
					progressPct: 45,
				}),
			).resolves.toBe(true);
			await expect(
				failFileQcJob(a, analyzing, waitForScanCapacity),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				attempts: 3,
				leaseToken: null,
			});

			const { job: canceled } = await createFileQcJob(
				a,
				runtimeJobData(credentialA),
			);
			const lease = await claim(canceled.id);
			await expect(markWaitingForCapacity(lease)).resolves.toBe(true);
			await requestFileQcCancellation(a, canceled.id);
			await expect(failFileQcJob(a, lease, waitForScanCapacity)).resolves.toBe(
				true,
			);
			await expect(
				a.fileQcJob.findUnique({ where: { id: canceled.id } }),
			).resolves.toMatchObject({
				status: "CANCELED",
				attempts: 1,
				leaseToken: null,
				error: null,
			});

			const { job: fast } = await createFileQcJob(a, {
				...runtimeJobData(credentialA),
				mode: "FAST_STRUCTURAL",
				triggerKey: randomUUID(),
			});
			const waiting = await claim(fast.id);
			expect(waiting).toMatchObject({ status: "PROBING", attempts: 1 });
			await expect(markWaitingForCapacity(waiting)).resolves.toBe(true);
			await expect(
				failFileQcJob(a, waiting, waitForScanCapacity),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id: fast.id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 0,
				leaseToken: null,
				currentStage: null,
			});
			const admitted = await claim(fast.id);
			await expect(markWaitingForCapacity(admitted)).resolves.toBe(true);
			await expect(
				renewFileQcLease(a, admitted, {
					leaseMs: 30_000,
					status: "PROBING",
					progressPct: 40,
				}),
			).resolves.toBe(true);
			await expect(
				failFileQcJob(a, admitted, waitForScanCapacity),
			).resolves.toBe(true);
			await expect(
				a.fileQcJob.findUnique({ where: { id: fast.id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 1,
				leaseToken: null,
			});
		});

		it("publishes findings and series atomically and retains the audit of one review CAS", async () => {
			const { job } = await createFileQcJob(a, runtimeJobData(credentialA));
			const claim = await claimFileQcJob(a, { id: job.id, leaseMs: 30_000 });
			if (!claim) throw new Error("Expected a File QC claim");
			const { qcJobId: _findingJob, ...finding } = findingData(job.id);
			const { qcJobId: _seriesJob, ...sample } = timeSeriesData(job.id);
			const input = {
				verdict: "FAIL" as const,
				sourceIdentity,
				targetSha256: digest,
				targetBytes: 42n,
				provenance: { ffmpegVersion: "fixture" },
				structuralProbe: { durationMs: 5000 },
				findings: [finding],
				timeSeries: [{ ...sample, samplesJson: [-23] }],
			};
			await expect(finalizeFileQcJob(b, claim, input)).resolves.toBe(false);
			await expect(
				finalizeFileQcJob(a, { ...claim, leaseToken: randomUUID() }, input),
			).resolves.toBe(false);
			await expect(
				finalizeFileQcJob(a, claim, { ...input, targetBytes: 41n }),
			).rejects.toThrow("File QC evidence does not match the pinned source");
			await expect(
				finalizeFileQcJob(a, claim, {
					...input,
					timeSeries: [{ ...sample, intervalMs: 0, samplesJson: [-23] }],
				}),
			).rejects.toThrow("FileQcTimeSeries_samples_check");
			await expect(
				a.fileQcJob.findUnique({
					where: { id: job.id },
					include: { findings: true, timeSeries: true },
				}),
			).resolves.toMatchObject({
				status: "STAGING",
				verdict: null,
				leaseToken: claim.leaseToken,
				findings: [],
				timeSeries: [],
			});
			await expect(finalizeFileQcJob(a, claim, input)).resolves.toBe(true);
			await expect(finalizeFileQcJob(a, claim, input)).resolves.toBe(false);
			const result = await a.fileQcJob.findUniqueOrThrow({
				where: { id: job.id },
				include: { findings: true, timeSeries: true },
			});
			expect(result).toMatchObject({
				status: "FINISHED",
				verdict: "FAIL",
				leaseToken: null,
				progressPct: 100,
				targetSha256: digest,
				targetBytes: 42n,
				findings: [{ ...finding, reviewStatus: "OPEN" }],
				timeSeries: [{ ...sample, samplesJson: [-23] }],
			});
			const reportFinding = result.findings[0];
			if (!reportFinding) throw new Error("Expected a File QC finding");
			const review = {
				actor: "user:fixture",
				reviewStatus: "WAIVED" as const,
				expectedReviewedAt: null,
			};
			await expect(
				reviewFileQcFinding(a, job.id, reportFinding.id, review),
			).rejects.toBeInstanceOf(FileQcInvalidRequest);
			await expect(
				reviewFileQcFinding(b, job.id, reportFinding.id, {
					...review,
					reason: "Other org",
				}),
			).resolves.toBeNull();
			const reviews = await Promise.all([
				reviewFileQcFinding(a, job.id, reportFinding.id, {
					...review,
					reason: "Approved A",
				}),
				reviewFileQcFinding(a, job.id, reportFinding.id, {
					...review,
					reason: "Approved B",
				}),
			]);
			expect(reviews.filter(Boolean)).toHaveLength(1);
			const written = reviews.find(Boolean);
			expect(written).toMatchObject({
				reviewStatus: "WAIVED",
				reviewedBy: "user:fixture",
			});
			await expect(
				a.auditLog.findMany({
					where: {
						path: `/api/file-qc/jobs/${job.id}/findings/${reportFinding.id}`,
					},
				}),
			).resolves.toMatchObject([
				{
					actor: "user:fixture",
					request: { reviewStatus: "WAIVED", reason: written?.reviewNote },
				},
			]);
		});

		it("retains only reviewed intentional findings and freezes their reference evidence", async () => {
			const job = await a.fileQcJob.create({
				data: {
					...prepareFileQcJobData(orgA, runtimeJobData(credentialA)),
					id: "a0000000-0000-4000-8000-000000000001",
				},
			});
			const lease = await claimFileQcJob(a, { id: job.id, leaseMs: 30_000 });
			if (!lease) throw new Error("Expected a File QC claim");
			const { qcJobId: _findingJob, ...finding } = findingData(job.id);
			const initialTrack = {
				track: { stream: 0, isDolbyE: false },
				silence: [{ startMs: 1_000, endMs: 5_000 }],
			};
			const signalSummary = { completed: true, audio: [initialTrack] };
			const evidence = {
				...reportEvidence(job, sourceIdentity, digest, "FAIL"),
				signalSummary,
			};
			await expect(
				finalizeFileQcJob(a, lease, {
					...evidence,
					findings: [{ ...finding, streamIndex: 0 }],
				}),
			).resolves.toBe(true);
			const reportFinding = await a.fileQcFinding.findFirstOrThrow({
				where: { qcJobId: job.id },
			});
			const actor = "user:fixture";
			const ordinary = await reviewFileQcFinding(a, job.id, reportFinding.id, {
				actor,
				reviewStatus: "CONFIRMED",
				reason: "Confirmed the observation",
				expectedReviewedAt: null,
			});
			expect(ordinary).toMatchObject({ confirmedIntentional: false });
			if (!ordinary) throw new Error("Expected the confirmation");
			const request = {
				...runtimeJobData(credentialA),
				direction: "OUTPUT" as const,
				referenceQcJobId: job.id,
				profileSnapshot: {
					formatVersion: 1,
					rules: { ...runtimeProfile, standardProfile: "STRICT_DUAL_FULL" },
				},
			};
			const { job: legacy } = await createFileQcJob(a, request);
			expect(legacy.referenceSnapshot).toBeNull();
			const { job: unapproved } = await createFileQcJob(a, {
				...request,
				compareKnownIntakeFindings: true,
			});
			expect(unapproved.referenceSnapshot).toMatchObject({ findings: [] });
			const approved = await reviewFileQcFinding(a, job.id, reportFinding.id, {
				actor,
				reviewStatus: "CONFIRMED",
				reason: "Intentional silence during the slate",
				expectedReviewedAt: ordinary.reviewedAt,
				confirmedIntentional: true,
			});
			expect(approved).toMatchObject({ confirmedIntentional: true });
			if (!approved) throw new Error("Expected the intentional confirmation");
			const boundRequest = {
				...request,
				referenceQcJobId: job.id.toUpperCase(),
				compareKnownIntakeFindings: true,
				triggerKey: randomUUID(),
			};
			const { job: bound } = await createFileQcJob(a, boundRequest);
			const { job: reviewBound } = await createFileQcJob(a, {
				...boundRequest,
				triggerKey: randomUUID(),
				profileSnapshot: {
					formatVersion: 1,
					rules: { ...runtimeProfile, standardProfile: "FULL_SIGNAL_REVIEW" },
				},
			});
			expect(reviewBound.referenceSnapshot).toEqual(bound.referenceSnapshot);
			const matchedResult = (output: FileQcJob) => ({
				...reportEvidence(output, sourceIdentity, publicationDigest),
				findings: [
					{
						...finding,
						streamIndex: 0,
						severity: "INFO" as const,
						measured: {
							referenceComparison: {
								status: "MATCHED",
								matchedIntakeReportId: job.id,
								originalSeverity: "ERROR",
								effectiveSeverity: "INFO",
							},
						},
					},
				],
			});
			const validLease = await claimFileQcJob(a, {
				id: reviewBound.id,
				leaseMs: 30_000,
			});
			if (!validLease) throw new Error("Expected an output lease");
			expect(
				await finalizeFileQcJob(a, validLease, matchedResult(reviewBound)),
			).toBe(true);
			const select = {
				provenance: true,
				structuralProbe: true,
				signalSummary: true,
			} as const;
			const initialMeasurements = await a.fileQcJob.findUniqueOrThrow({
				where: { id: job.id },
				select,
			});
			const measurementSha256 = verificationRequestSha256(initialMeasurements);
			expect(bound.referenceQcJobId).toBe(job.id);
			expect(bound.referenceSnapshot).toMatchObject({
				reportId: job.id,
				target: evidence.provenance.target,
				byteCount: 42,
				measurementSha256,
				findings: [
					{
						findingId: reportFinding.id,
						streamIndex: 0,
						ruleId: "AUDIO_SILENCE",
						interval: { startMs: 1000, endMs: 5000 },
					},
				],
			});
			await expect(
				a.fileQcJob.update({
					where: { id: bound.id },
					data: { referenceSnapshot: {} },
				}),
			).rejects.toThrow(/reference snapshot is immutable/u);
			await expect(
				createFileQcJob(b, {
					...request,
					credentialId: credentialB,
					compareKnownIntakeFindings: true,
				}),
			).rejects.toBeInstanceOf(FileQcRequestConflict);

			const updatedMeasurements = await a.fileQcJob.update({
				where: { id: job.id },
				data: {
					signalSummary: {
						...signalSummary,
						audio: [
							{
								...initialTrack,
								observedClock: {
									firstPts: 0,
									endPts: 240_000,
									sampleRate: 48_000,
								},
							},
						],
					},
				},
				select,
			});
			const updatedSha256 = verificationRequestSha256(updatedMeasurements);
			expect(updatedSha256).not.toBe(measurementSha256);
			await expect(createFileQcJob(a, boundRequest)).resolves.toMatchObject({
				replayed: true,
				job: { id: bound.id, referenceSnapshot: { measurementSha256 } },
			});
			const { job: running } = await createFileQcJob(a, {
				...request,
				compareKnownIntakeFindings: true,
			});
			expect(running.referenceSnapshot).toMatchObject({
				measurementSha256: updatedSha256,
			});
			const runningLease = await claimFileQcJob(a, {
				id: running.id,
				leaseMs: 30_000,
			});
			if (!runningLease) throw new Error("Expected a running output lease");
			const pendingResult = matchedResult(running);

			await expect(
				reviewFileQcFinding(a, job.id, reportFinding.id, {
					actor,
					reviewStatus: "OPEN",
					expectedReviewedAt: approved.reviewedAt,
					reason: "Intent could not be confirmed",
					confirmedIntentional: false,
				}),
			).resolves.toMatchObject({ confirmedIntentional: false });
			// The immutable admission snapshot is unchanged. A report prepared
			// from it must not persist an approval revoked while the scan ran.
			expect(await finalizeFileQcJob(a, runningLease, pendingResult)).toBe(
				false,
			);
			expect(
				await failFileQcJob(a, runningLease, { error: "retry", retry: true }),
			).toBe(false);
			await expect(
				a.fileQcJob.findUniqueOrThrow({
					where: { id: running.id },
					include: { findings: true, timeSeries: true },
				}),
			).resolves.toMatchObject({
				status: "ERROR",
				error: "FILE_QC_INTAKE_APPROVAL_CHANGED",
				verdict: null,
				finishedAt: expect.any(Date),
				leaseToken: null,
				leaseUntil: null,
				findings: [],
				timeSeries: [],
				referenceSnapshot: running.referenceSnapshot,
			});
			await expect(
				createFileQcJob(a, { ...request, compareKnownIntakeFindings: true }),
			).resolves.toMatchObject({
				job: { referenceSnapshot: { findings: [] } },
			});
			await expect(
				a.fileQcJob.findUniqueOrThrow({ where: { id: bound.id } }),
			).resolves.toMatchObject({ referenceSnapshot: bound.referenceSnapshot });
		});

		it("admits a remediation once against exact tenant source evidence and a distinct destination", async () => {
			const source = await finishedRemediationSource();
			const input = remediationInput(source.id);
			const [first, replay] = await Promise.all([
				createRemediationJob(a, input),
				createRemediationJob(a, input),
			]);
			expect(replay.id).toBe(first.id);
			expect(first).toMatchObject({
				organizationId: orgA,
				sourceQcJobId: source.id,
				srcSha256: digest,
				dstKey: input.destination.key,
				status: "PENDING",
			});
			await expect(createRemediationJob(b, input)).rejects.toBeInstanceOf(
				FileQcInvalidRequest,
			);
			await expect(
				createRemediationJob(a, { ...input, recipes: [{ kind: "IVTC" }] }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);
			const alias = await a.credential.create({ data: credentialData() });
			await expect(
				createRemediationJob(a, {
					...remediationInput(source.id),
					destination: {
						...input.destination,
						credentialId: alias.id,
						key: source.objectKey,
					},
				}),
			).rejects.toThrow("distinct destination");
			const { job: pending } = await createFileQcJob(
				a,
				runtimeJobData(credentialA),
			);
			await expect(
				createRemediationJob(a, remediationInput(pending.id)),
			).rejects.toThrow("sealed source");
			const badProof = reportEvidence(pending, sourceIdentity, digest);
			const lease = await claimFileQcJob(a, {
				id: pending.id,
				leaseMs: 30_000,
			});
			if (!lease) throw new Error("Could not claim malformed evidence fixture");
			await finalizeFileQcJob(a, lease, {
				...badProof,
				provenance: { target: { sha256: digest } },
			});
			await expect(
				createRemediationJob(a, remediationInput(pending.id)),
			).rejects.toThrow("sealed source");
			for (const standardProfile of [
				"STRICT_DUAL_FULL",
				"OUTPUT_FOCUSED",
			] as const) {
				const source = await finishedRemediationSource(
					undefined,
					standardProfile,
				);
				const request = remediationInput(source.id);
				await expect(createRemediationJob(a, request)).rejects.toThrow(
					"required perceptual quality evidence",
				);
				expect(
					await a.remediationJob.findUnique({ where: { id: request.id } }),
				).toBeNull();
			}
		});

		it("rejects invalid remediation recovery counts at claim, under a live lease, and at verification", async () => {
			const source = await finishedRemediationSource();
			const outputDigest = "c".repeat(64);
			for (const recoveryAttempts of [-1, 4]) {
				const job = await createRemediationJob(
					a,
					remediationInput(source.id, 2),
				);
				const where = { id: job.id };
				const request = { id: job.id, leaseMs: 30_000 };
				const running = await claimRemediationJob(a, request);
				if (!running) throw new Error("Missing remediation lease");
				await expect(
					commitRemediationDestinationDigest(a, running, {
						sha256: outputDigest,
					}),
				).resolves.toBe(true);

				// Simulate a damaged retained counter, outside the supported application transitions.
				const corrupt = await admin.remediationJob.update({
					where,
					data: { recoveryAttempts },
				});
				await expect(renewRemediationLease(a, running, request)).resolves.toBe(
					false,
				);
				await expect(
					beginRemediationRenderAfterMissingOutput(a, running),
				).resolves.toBe(false);
				await expect(
					commitRemediationDestinationDigest(a, running, {
						sha256: outputDigest,
					}),
				).resolves.toBe(false);
				await expect(
					attachRemediationValidation(a, running, {
						destinationIdentity: sourceIdentity,
					}),
				).resolves.toBeNull();
				await expect(
					failRemediationJob(a, running, {
						error: "FILE_QC_SCRATCH_FULL",
						retry: true,
						waitForCapacity: corrupt,
					}),
				).resolves.toBe(false);
				await expect(a.remediationJob.findUnique({ where })).resolves.toEqual(
					corrupt,
				);

				await admin.remediationJob.update({
					where,
					data: { leaseUntil: new Date(0) },
				});
				await expect(claimRemediationJob(b, request)).resolves.toBeNull();
				await expect(
					a.remediationJob.findUnique({ where }),
				).resolves.toMatchObject({
					leaseToken: running.leaseToken,
				});
				await expect(claimRemediationJob(a, request)).resolves.toBeNull();
				await expect(
					a.remediationJob.findUnique({ where }),
				).resolves.toMatchObject({
					status: "ERROR",
					attempts: 1,
					recoveryAttempts,
					leaseToken: null,
					dstSha256: outputDigest,
					error: "Remediation recovery attempt count is invalid",
				});
			}

			const job = await createRemediationJob(a, remediationInput(source.id));
			const running = await claimRemediationJob(a, {
				id: job.id,
				leaseMs: 30_000,
			});
			if (!running) throw new Error("Missing validation fixture lease");
			await commitRemediationDestinationDigest(a, running, {
				sha256: outputDigest,
			});
			const validation = await attachRemediationValidation(a, running, {
				destinationIdentity: sourceIdentity,
			});
			if (!validation) throw new Error("Missing validation fixture");
			const verifier = await claimFileQcJob(a, {
				id: validation.id,
				leaseMs: 30_000,
			});
			if (!verifier) throw new Error("Missing validation fixture QC lease");
			await expect(
				finalizeFileQcJob(
					a,
					verifier,
					reportEvidence(validation, sourceIdentity, outputDigest),
				),
			).resolves.toBe(true);
			await admin.remediationJob.update({
				where: { id: job.id },
				data: { recoveryAttempts: 4 },
			});
			await expect(
				reconcileRemediationValidation(a, job.id),
			).resolves.toMatchObject({
				status: "ERROR",
				recoveryAttempts: 4,
				outputQcJobId: validation.id,
				error: "Remediation recovery attempt count is invalid",
			});
		});

		it("uses the same rounded database time for QC admission and discovery", async () => {
			const source = await finishedRemediationSource();
			const createdAt = new Date("2001-02-03T04:05:06.001Z");
			let databaseClock = "2001-02-03 04:05:06.000501+00";

			// Override only this fixture's database clock. PostgreSQL still
			// rounds the timestamp, and requests keep the ordinary runtime role and RLS.
			await admin.$executeRaw`CREATE SCHEMA bitovp_test_discovery_clock`;
			try {
				await admin.$executeRaw`
					CREATE FUNCTION bitovp_test_discovery_clock.clock_timestamp()
					RETURNS timestamptz LANGUAGE SQL STABLE
					AS $clock$ SELECT current_setting('bitovp.test_discovery_now')::timestamptz $clock$
				`;
				await admin.$executeRaw`GRANT USAGE ON SCHEMA bitovp_test_discovery_clock TO PUBLIC`;
				const base = new Proxy(app, {
					get(target, property, receiver) {
						if (property !== "$transaction")
							return Reflect.get(target, property, receiver);
						return (run: (tx: AppTransactionClient) => Promise<unknown>) =>
							target.$transaction(async (tx) => {
								await tx.$queryRaw`SELECT
									set_config('search_path', 'bitovp_test_discovery_clock, pg_catalog, public', true),
									set_config('bitovp.test_discovery_now', ${databaseClock}, true)
								`;
								return run(tx);
							});
					},
				});
				const clocked = createTenantPrismaClient(base, orgA);
				const correction = remediationInput(source.id, 2);
				const triggered = {
					...runtimeJobData(credentialA),
					triggerKey: randomUUID(),
				};
				const remediation = await createRemediationJob(clocked, correction);
				const manualQc = (
					await createFileQcJob(clocked, runtimeJobData(credentialA))
				).job;
				const automaticQc = (await createFileQcJob(clocked, triggered)).job;

				const remediationPage = await pageClaimableRemediationJobs(
					clocked,
					100,
				);
				expect(remediationPage.through).toEqual(createdAt);
				expect(remediation.createdAt).toEqual(createdAt);
				expect(remediationPage.candidates).toContainEqual({
					id: remediation.id,
					organizationId: orgA,
					createdAt,
				});

				const lease = await claimRemediationJob(clocked, {
					id: remediation.id,
					leaseMs: 30_000,
				});
				if (!lease) throw new Error("Missing remediation lease");
				await expect(
					commitRemediationDestinationDigest(clocked, lease, {
						sha256: "b".repeat(64),
					}),
				).resolves.toBe(true);
				const validation = await attachRemediationValidation(clocked, lease, {
					destinationIdentity: {
						...sourceIdentity,
						versionId: "remediation-validation",
					},
				});
				if (!validation) throw new Error("Missing remediation validation");

				const qcPage = await pageClaimableFileQcJobs(clocked, 100);
				expect(qcPage.through).toEqual(createdAt);
				for (const job of [manualQc, automaticQc, validation]) {
					expect(job.createdAt).toEqual(createdAt);
					expect(qcPage.candidates).toContainEqual({
						id: job.id,
						mode: job.mode,
						organizationId: orgA,
						createdAt,
					});
				}

				databaseClock = "2001-02-03 04:05:07.000501+00";
				await expect(
					createRemediationJob(clocked, correction),
				).resolves.toMatchObject({
					id: remediation.id,
					createdAt,
				});
				await expect(
					createFileQcJob(clocked, triggered),
				).resolves.toMatchObject({
					replayed: true,
					job: { id: automaticQc.id, createdAt },
				});
			} finally {
				await admin.$executeRaw`DROP SCHEMA bitovp_test_discovery_clock CASCADE`;
			}
		});

		it("bounds remediation leases and preserves the committed digest across retries", async () => {
			const source = await finishedRemediationSource();
			const job = await createRemediationJob(a, remediationInput(source.id, 2));
			const request = { id: job.id, leaseMs: 30_000 };
			expect(
				(await pageClaimableRemediationJobs(a, 100)).candidates,
			).toContainEqual({
				id: job.id,
				organizationId: orgA,
				createdAt: job.createdAt,
			});
			await expect(claimRemediationJob(b, request)).resolves.toBeNull();
			const claims = await Promise.all([
				claimRemediationJob(a, request),
				claimRemediationJob(a, request),
			]);
			const [first] = claims.filter((claim) => claim !== null);
			expect(claims.filter(Boolean)).toHaveLength(1);
			if (!first) throw new Error("Missing remediation lease");
			expect(first.sourceQcJob.sourceIdentity).toMatchObject(sourceIdentity);
			await expect(authorizeRemediationSpoolReclaim(a, first)).resolves.toBe(
				false,
			);
			await expect(authorizeRemediationSpoolReclaim(b, first)).resolves.toBe(
				false,
			);
			const outputDigest = "c".repeat(64);
			await expect(
				commitRemediationDestinationDigest(a, first, {
					sha256: outputDigest,
					pass1Stats: { iteration: 1 },
				}),
			).resolves.toBe(true);
			await a.remediationJob.update({
				where: { id: job.id },
				data: { leaseUntil: new Date(0) },
			});
			await expect(authorizeRemediationSpoolReclaim(a, first)).resolves.toBe(
				true,
			);
			await expect(
				renewRemediationLease(a, first, { leaseMs: 30_000 }),
			).resolves.toBe(false);
			await expect(
				commitRemediationDestinationDigest(a, first, { sha256: outputDigest }),
			).resolves.toBe(false);
			let next = await claimRemediationJob(a, request);
			if (!next) throw new Error("Missing renewed remediation");
			expect(next).toMatchObject({
				attempts: 1,
				recoveryAttempts: 1,
				dstSha256: outputDigest,
			});
			expect(next.leaseToken).not.toBe(first.leaseToken);
			await expect(
				failRemediationJob(a, next, {
					error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE",
					retry: true,
					waitForCapacity: next,
				}),
			).resolves.toBe(true);
			await expect(
				a.remediationJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 1,
				recoveryAttempts: 0,
				dstSha256: outputDigest,
				leaseToken: null,
			});
			next = await claimRemediationJob(a, request);
			if (!next) throw new Error("Missing recovery lease after capacity wait");
			expect(next).toMatchObject({ attempts: 1, recoveryAttempts: 1 });
			await expect(
				failRemediationJob(a, first, { error: "stale" }),
			).resolves.toBe(false);
			await expect(
				commitRemediationDestinationDigest(b, next, { sha256: outputDigest }),
			).resolves.toBe(false);
			await expect(
				commitRemediationDestinationDigest(a, next, { sha256: digest }),
			).rejects.toBeInstanceOf(FileQcRequestConflict);
			await expect(
				commitRemediationDestinationDigest(a, next, {
					sha256: outputDigest,
					pass1Stats: { iteration: 2 },
				}),
			).resolves.toBe(true);
			await expect(
				renewRemediationLease(a, next, { leaseMs: 30_000 }),
			).resolves.toBe(true);
			await expect(
				beginRemediationRenderAfterMissingOutput(a, next),
			).resolves.toBe(true);
			await expect(
				beginRemediationRenderAfterMissingOutput(a, next),
			).resolves.toBe(false);
			// A worker can vanish after the last render's PUT and before attachment.
			await a.remediationJob.update({
				where: { id: job.id },
				data: { leaseUntil: new Date(0) },
			});
			for (const recoveryAttempts of [2, 3]) {
				const recovery = await claimRemediationJob(a, request);
				if (!recovery) throw new Error("Missing recovery lease");
				expect(recovery).toMatchObject({
					attempts: 2,
					recoveryAttempts,
					dstSha256: outputDigest,
				});
				await expect(
					beginRemediationRenderAfterMissingOutput(a, recovery),
				).resolves.toBe(false);
				await expect(
					failRemediationJob(a, recovery, {
						error: "fixture failure",
						retry: true,
					}),
				).resolves.toBe(true);
			}
			await expect(claimRemediationJob(a, request)).resolves.toBeNull();
			await expect(
				a.remediationJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				leaseToken: null,
				recoveryAttempts: 3,
				dstSha256: outputDigest,
				pass1Stats: { iteration: 1 },
			});
			const cancel = await createRemediationJob(
				a,
				remediationInput(source.id, 2),
			);
			const running = await claimRemediationJob(a, {
				id: cancel.id,
				leaseMs: 30_000,
			});
			if (!running) throw new Error("Missing cancellable remediation");
			await expect(
				requestRemediationCancellation(b, cancel.id),
			).resolves.toBeNull();
			await expect(
				requestRemediationCancellation(a, cancel.id),
			).resolves.toMatchObject({
				status: "RUNNING",
				cancelRequestedAt: expect.any(Date),
			});
			await expect(
				renewRemediationLease(a, running, { leaseMs: 30_000 }),
			).resolves.toBe(false);
			await expect(
				commitRemediationDestinationDigest(a, running, {
					sha256: outputDigest,
				}),
			).resolves.toBe(false);
			await expect(
				failRemediationJob(a, running, {
					error: "FILE_QC_SCRATCH_FULL",
					retry: true,
					waitForCapacity: running,
				}),
			).resolves.toBe(true);
			await expect(
				requestRemediationCancellation(a, cancel.id),
			).resolves.toMatchObject({
				status: "CANCELED",
				error: null,
				attempts: 1,
			});
		});

		it("keeps a final render reservation available and pages past a temporary capacity refusal", async () => {
			const source = await finishedRemediationSource();
			const jobs = await Promise.all([
				createRemediationJob(a, remediationInput(source.id)),
				createRemediationJob(a, remediationInput(source.id)),
			]);
			const [job, later] = jobs.sort((left, right) =>
				left.id.localeCompare(right.id),
			);
			const createdAt = new Date("2000-01-01T00:00:00Z");
			await a.remediationJob.updateMany({
				where: { id: { in: jobs.map(({ id }) => id) } },
				data: { createdAt },
			});
			const head = await pageClaimableRemediationJobs(a, 1);
			const [firstCandidate] = head.candidates;
			if (!firstCandidate)
				throw new Error("Missing first remediation candidate");
			expect(head).toMatchObject({
				candidates: [{ id: job.id, organizationId: orgA, createdAt }],
				hasMore: true,
			});
			const request = { id: job.id, leaseMs: 30_000 };
			const initial = await claimRemediationJob(a, request);
			if (!initial) throw new Error("Missing initial remediation lease");
			const refusal = {
				error: "FILE_QC_SCRATCH_FULL",
				retry: true,
				waitForCapacity: initial,
			};
			await expect(failRemediationJob(b, initial, refusal)).resolves.toBe(
				false,
			);
			const releases = await Promise.all([
				failRemediationJob(a, initial, refusal),
				failRemediationJob(a, initial, refusal),
			]);
			expect(releases.sort()).toEqual([false, true]);
			await expect(
				a.remediationJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "PENDING",
				attempts: 0,
				leaseToken: null,
				finishedAt: null,
			});
			const cursor = { through: head.through, after: firstCandidate };
			const next = await pageClaimableRemediationJobs(a, 1, cursor);
			expect(next.candidates).toEqual([
				{ id: later.id, organizationId: orgA, createdAt },
			]);
			expect(
				(await pageClaimableRemediationJobs(b, 100, cursor)).candidates,
			).not.toContainEqual(expect.objectContaining({ id: later.id }));
			const fitting = await claimRemediationJob(a, {
				...request,
				id: later.id,
			});
			expect(fitting?.attempts).toBe(1);
			if (!fitting) throw new Error("Missing fitting remediation");
			await expect(
				failRemediationJob(a, fitting, { error: "Fixture cleanup" }),
			).resolves.toBe(true);
			const owner = await claimRemediationJob(a, request);
			if (!owner) throw new Error("Missing later remediation lease");
			await expect(failRemediationJob(a, initial, refusal)).resolves.toBe(
				false,
			);
			await expect(
				failRemediationJob(a, owner, {
					error: "Actual render failure",
					retry: true,
				}),
			).resolves.toBe(true);
			await expect(
				a.remediationJob.findUnique({ where: { id: job.id } }),
			).resolves.toMatchObject({
				status: "ERROR",
				attempts: 1,
				leaseToken: null,
			});
		});

		it("hands off an exact OUTPUT verifier and accepts only its completed sealed pass", async () => {
			const reference = await finishedRemediationSource();
			const source = await finishedRemediationSource(reference.id);
			const outputDigest = "d".repeat(64);
			const destinationIdentity = {
				size: 64,
				etag: '"adjusted"',
				versionId: "adjusted-version",
			};
			const validation = {
				destinationIdentity,
			};
			for (const verdict of [
				"PASS",
				"PASS_WITH_WARNINGS",
				"CANCELED",
			] as const) {
				const request = await createRemediationJob(
					a,
					remediationInput(source.id),
				);
				let owner = await claimRemediationJob(a, {
					id: request.id,
					leaseMs: 30_000,
				});
				if (!owner) throw new Error("Missing remediation handoff lease");
				await expect(
					attachRemediationValidation(a, owner, validation),
				).rejects.toThrow("output digest is required");
				await expect(
					commitRemediationDestinationDigest(a, owner, {
						sha256: outputDigest,
					}),
				).resolves.toBe(true);
				if (verdict === "PASS") {
					await a.remediationJob.update({
						where: { id: request.id },
						data: { leaseUntil: new Date(0) },
					});
					owner = await claimRemediationJob(a, {
						id: request.id,
						leaseMs: 30_000,
					});
					if (!owner)
						throw new Error("Missing verification-only recovery lease");
					expect(owner).toMatchObject({ attempts: 1, recoveryAttempts: 1 });
				}
				await expect(
					attachRemediationValidation(b, owner, validation),
				).resolves.toBeNull();
				const output = await attachRemediationValidation(a, owner, validation);
				expect(output).toMatchObject({
					direction: "OUTPUT",
					referenceQcJobId: reference.id,
					sourceIdentity: destinationIdentity,
					profileSnapshot: source.profileSnapshot,
					credentialId: request.dstCredentialId,
					namespaceId: request.dstNamespaceId,
					bucket: request.dstBucket,
					objectKey: request.dstKey,
					targetSha256: null,
				});
				if (!output) throw new Error("Missing OUTPUT verifier");
				await expect(
					attachRemediationValidation(a, owner, validation),
				).resolves.toBeNull();
				await expect(
					failRemediationJob(a, owner, { error: "late" }),
				).resolves.toBe(false);
				await expect(
					reconcileRemediationValidation(b, request.id),
				).resolves.toBeNull();
				await expect(
					reconcileRemediationValidation(a, request.id),
				).resolves.toMatchObject({
					status: "VERIFYING",
					outputQcJobId: output.id,
					leaseToken: null,
				});
				if (verdict === "CANCELED") {
					await expect(
						requestRemediationCancellation(a, request.id),
					).resolves.toMatchObject({
						status: "CANCELED",
						outputQcJobId: output.id,
					});
					await expect(
						a.fileQcJob.findUnique({ where: { id: output.id } }),
					).resolves.toMatchObject({ cancelRequestedAt: expect.any(Date) });
					continue;
				}
				const qcOwner = await claimFileQcJob(a, {
					id: output.id,
					leaseMs: 30_000,
				});
				if (!qcOwner) throw new Error("Missing output QC lease");
				if (verdict === "PASS") {
					await expect(
						finalizeFileQcJob(
							a,
							qcOwner,
							reportEvidence(output, destinationIdentity, digest, verdict),
						),
					).rejects.toThrow("SHA-256 does not match");
				}
				await expect(
					finalizeFileQcJob(
						a,
						qcOwner,
						reportEvidence(output, destinationIdentity, outputDigest, verdict),
					),
				).resolves.toBe(true);
				await expect(
					findReconcilableRemediationJobs(a),
				).resolves.toContainEqual({ organizationId: orgA, id: request.id });
				await expect(
					reconcileRemediationValidation(a, request.id),
				).resolves.toMatchObject({
					status: verdict === "PASS" ? "FINISHED" : "ERROR",
					outputQcJobId: output.id,
					dstSha256: outputDigest,
					finishedAt: expect.any(Date),
				});
			}
		});

		it("requires an automatic staged report and yields publication to earlier cancellation", async () => {
			const f = await publicationFixture(async (referenceReportId) => {
				await expect(
					a.fileQcJob.delete({ where: { id: referenceReportId } }),
				).rejects.toMatchObject({ code: "P2003" });
			});
			const { job: manual } = await createFileQcJob(a, f.outputRequest);
			expect(
				await pinFileQcPublicationReport(a, f.lease, {
					...f.staged,
					reportId: manual.id,
				}),
			).toBe(false);
			expect(await pinFileQcPublicationReport(b, f.lease, f.staged)).toBe(
				false,
			);
			expect(
				await pinFileQcPublicationReport(a, f.lease, {
					...f.staged,
					bucketOwnerAccountId: f.admission.destinationOwnerAccountId,
				}),
			).toBe(false);
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			await finishPublicationReport(f.output, publicationDigest);
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: { cancelRequested: true },
			});
			expect(await beginFileQcPromotion(a, f.lease, f.readback)).toBeNull();
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				cancelRequested: true,
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPromotionIntent: null,
			});
			await expect(
				updateFileQcPublicationAttempt(a, f.lease, "RENEW"),
			).resolves.toBeNull();
			const expired = {
				id: f.lease.id,
				attemptClaimedAt: new Date(
					Date.now() - ENCODING_ATTEMPT_LEASE_MS - 1_000,
				),
			};
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: {
					attemptClaimedAt: expired.attemptClaimedAt,
					updatedAt: new Date(Date.now() - 60_000),
				},
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual({
				organizationId: orgA,
				id: f.lease.id,
			});
			await expect(prepareFileQcPublication(a, expired)).resolves.toBeNull();
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: { attemptClaimedAt: f.lease.attemptClaimedAt },
			});
			await expect(
				updateFileQcPublicationAttempt(a, f.lease, "PARK"),
			).resolves.toEqual({ phase: "CANCELED", attemptClaimedAt: null });
			await expect(
				a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).resolves.toMatchObject({
				status: "CANCELED",
				fileQcPublicationPhase: "CANCELED",
				activeFileQcStagingCredentialId: null,
				activeFileQcDestinationCredentialId: null,
				activeFileQcIntakeReportId: null,
				attemptClaimedAt: null,
			});
		});

		it("serializes publication credential deletion and admission within the owning tenant", async () => {
			const f = await publicationFixture();
			const stage = await a.credential.create({ data: credentialData() });
			const destination = await a.credential.create({ data: credentialData() });
			const publication = {
				...f.admission,
				staging: {
					...f.admission.staging,
					credentialId: stage.id,
					object: {
						...f.admission.staging.object,
						key: `bitovp-file-qc-staging/${randomUUID()}/encoded.mp4`,
					},
				},
				destination: {
					...f.admission.destination,
					credentialId: destination.id,
					object: { ...f.admission.destination.object, key: "other/final.mp4" },
				},
			};
			const createAdmitted = (
				tx: AppTransactionClient,
				context: FileQcPublicationAdmission,
			) =>
				tx.encodingJob.create({
					data: {
						name: "Publication credential fixture",
						status: "QUEUED",
						plan: {},
						fileQcPublicationPhase: "ADMITTED",
						fileQcPublicationContext: JSON.parse(JSON.stringify(context)),
					},
				});
			await expect(
				createAdmitted(a, {
					...publication,
					staging: { ...publication.staging, credentialId: credentialB },
				}),
			).rejects.toMatchObject({ code: "P2003" });
			const [admitted, refused] = await overlap(
				(tx) => createAdmitted(tx, publication),
				(tx) => tx.credential.delete({ where: { id: destination.id } }),
			);
			expect(admitted.status).toBe("fulfilled");
			expect(refused).toMatchObject({
				status: "rejected",
				reason: { code: "P2003" },
			});
			if (admitted.status !== "fulfilled") throw admitted.reason;
			await expect(
				a.encodingJob.update({
					where: { id: admitted.value.id },
					data: {
						activeFileQcStagingCredentialId: null,
						activeFileQcDestinationCredentialId: null,
					},
				}),
			).resolves.toMatchObject({
				activeFileQcStagingCredentialId: stage.id,
				activeFileQcDestinationCredentialId: destination.id,
			});
			const unbound = await a.credential.create({ data: credentialData() });
			const [removed, disqualified] = await overlap(
				(tx) => tx.credential.delete({ where: { id: unbound.id } }),
				(tx) =>
					prepareFileQcPublicationAdmission(tx, orgA, f.plan, null, {
						...f.admission,
						staging: { ...f.admission.staging, credentialId: unbound.id },
					}),
			);
			expect(removed.status).toBe("fulfilled");
			expect(disqualified).toEqual({ status: "fulfilled", value: null });
		});

		it("rejects a retired preset at admission but checks the original tracks for an already admitted publication", async () => {
			const f = await publicationFixture(undefined, "VOD_VERYHIGH_SPEED");
			expect(encodingPlanSchema.safeParse(f.plan).success).toBe(false);
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			await finishPublicationReport(f.output, publicationDigest);
			expect(await prepareFileQcPublication(a, f.lease)).toMatchObject({
				decision: "AUTHORIZED",
			});
			expect(await beginFileQcPromotion(a, f.lease, f.readback)).not.toBeNull();
			expect(await completeFileQcPublication(a, f.lease, f.delivery)).toBe(
				true,
			);

			const invalid = await publicationFixture(undefined, "VOD_VERYHIGH_SPEED");
			expect(
				await pinFileQcPublicationReport(a, invalid.lease, invalid.staged),
			).toBe(true);
			await finishPublicationReport(invalid.output, publicationDigest, {
				missingAudio: true,
			});
			expect(await prepareFileQcPublication(a, invalid.lease)).toEqual({
				decision: "DENIED",
			});
		});

		it("holds a staged output across early worker wakes until its warning has a recorded decision", async () => {
			const f = await publicationFixture();
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			await finishPublicationReport(f.output, publicationDigest, {
				warning: true,
			});
			for (let wake = 0; wake < 2; wake++) {
				expect(await prepareFileQcPublication(a, f.lease)).toEqual({
					decision: "PENDING",
				});
				expect(await readFileQcPromotionCandidate(a, f.lease)).toBeNull();
				expect(await beginFileQcPromotion(a, f.lease, f.readback)).toBeNull();
			}
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPublicationReportId: f.output.id,
			});
			const issue = await a.fileQcFinding.findFirstOrThrow({
				where: { qcJobId: f.output.id },
			});
			await reviewFileQcFinding(a, f.output.id, issue.id, {
				actor: "user:fixture",
				reviewStatus: "WAIVED",
				expectedReviewedAt: null,
				reason: "Confirmed silent passage in the master",
			});
			expect(await prepareFileQcPublication(a, f.lease)).toMatchObject({
				decision: "AUTHORIZED",
			});
			expect(await beginFileQcPromotion(a, f.lease, f.readback)).not.toBeNull();
			expect(await completeFileQcPublication(a, f.lease, f.delivery)).toBe(
				true,
			);

			const invalid = await publicationFixture();
			expect(
				await pinFileQcPublicationReport(a, invalid.lease, invalid.staged),
			).toBe(true);
			await finishPublicationReport(invalid.output, publicationDigest, {
				warning: true,
				missingAudio: true,
			});
			expect(await prepareFileQcPublication(a, invalid.lease)).toEqual({
				decision: "DENIED",
			});
		});

		it("binds live ownership, protected evidence, and the exact delivered version even when other bytes have the same size", async () => {
			const f = await publicationFixture();
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			expect(await readFileQcPromotionCandidate(a, f.lease)).toBeNull();
			expect(await beginFileQcPromotion(a, f.lease, f.readback)).toBeNull();
			await finishPublicationReport(f.output, publicationDigest);
			expect(
				await beginFileQcPromotion(a, f.lease, {
					...f.readback,
					stagingSha256: "c".repeat(64),
				}),
			).toBeNull();
			expect(
				await beginFileQcPromotion(a, f.lease, {
					...f.readback,
					stagingIdentity: {
						...publicationStagedVersion,
						versionId: "changed-version",
					},
				}),
			).toBeNull();
			const expired = {
				id: f.lease.id,
				attemptClaimedAt: new Date(
					Date.now() - ENCODING_ATTEMPT_LEASE_MS - 2_000,
				),
			};
			await a.encodingJob.update({
				where: { id: expired.id },
				data: { attemptClaimedAt: expired.attemptClaimedAt },
			});
			expect(await beginFileQcPromotion(a, expired, f.readback)).toBeNull();
			for (const action of ["RENEW", "PARK"] as const) {
				await expect(
					updateFileQcPublicationAttempt(a, expired, action),
				).resolves.toBeNull();
			}
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: { attemptClaimedAt: f.lease.attemptClaimedAt },
			});
			const initialLease = { ...f.lease };
			await expect(
				updateFileQcPublicationAttempt(b, initialLease, "RENEW"),
			).resolves.toBeNull();
			const renewed = await updateFileQcPublicationAttempt(
				a,
				initialLease,
				"RENEW",
			);
			expect(renewed?.phase).toBe("AWAITING_FILE_QC");
			if (!renewed?.attemptClaimedAt) throw new Error("Lease not renewed");
			f.lease.attemptClaimedAt = renewed.attemptClaimedAt;
			await expect(
				updateFileQcPublicationAttempt(a, initialLease, "PARK"),
			).resolves.toBeNull();
			const candidate = await readFileQcPromotionCandidate(a, f.lease);
			expect(candidate?.stagingIdentity).toEqual(publicationStagedVersion);
			expect(await readFileQcPromotionCandidate(b, f.lease)).toBeNull();
			await expect(prepareFileQcPublication(a, f.lease)).resolves.toMatchObject(
				{
					decision: "AUTHORIZED",
				},
			);
			const activityLocked = barrier<number>();
			const releaseActivity = barrier<void>();
			const deactivation = admin.$transaction(
				async (tx) => {
					await tx.organization.update({
						where: { id: orgA },
						data: { active: false },
					});
					activityLocked.resolve(await backendPid(tx));
					await releaseActivity.promise;
				},
				{ timeout: 10_000 },
			);
			try {
				const holder = await Promise.race([
					activityLocked.promise,
					deactivation.then(() => {
						throw new Error(
							"Organization update settled before the lock check",
						);
					}),
				]);
				let settled = false;
				let waitedForActivity = false;
				const attempt = beginFileQcPromotion(a, f.lease, f.readback).finally(
					() => {
						settled = true;
					},
				);
				const outcomes = Promise.allSettled([deactivation, attempt]);
				try {
					await expect
						.poll(async () => {
							const [state] = await admin.$queryRaw<{ waiting: boolean }[]>`
							SELECT EXISTS (
								SELECT 1 FROM pg_stat_activity
								WHERE datname = current_database() AND query LIKE '%UPDATE%"EncodingJob"%'
									AND ${holder}::integer = ANY(pg_blocking_pids(pid))
							) AS waiting`;
							waitedForActivity ||= state?.waiting === true;
							return waitedForActivity || settled;
						})
						.toBe(true);
				} finally {
					releaseActivity.resolve();
					await outcomes;
				}
				await deactivation;
				const racedIntent = await attempt;
				// Release a fixture promotion before a failed assertion so teardown can remove it.
				if (racedIntent)
					await completeFileQcPublication(a, f.lease, f.delivery);
				expect(racedIntent).toBeNull();
				expect(waitedForActivity).toBe(true);
				await expect(prepareFileQcPublication(a, f.lease)).resolves.toBeNull();
				await expect(
					readFileQcPromotionCandidate(a, f.lease),
				).resolves.toBeNull();
				await expect(
					a.encodingJob.findUniqueOrThrow({ where: { id: f.lease.id } }),
				).resolves.toMatchObject({
					fileQcPublicationPhase: "AWAITING_FILE_QC",
					fileQcPublicationReportId: f.output.id,
					fileQcPromotionIntent: null,
					fileQcPublicationReceipt: null,
					attemptClaimedAt: f.lease.attemptClaimedAt,
				});
			} finally {
				await admin.organization.update({
					where: { id: orgA },
					data: { active: true },
				});
			}
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPromotionIntent: null,
			});
			const activeCredentials = [
				f.admission.staging.credentialId,
				f.admission.destination.credentialId,
			];
			for (const id of activeCredentials)
				await expect(
					a.credential.delete({ where: { id } }),
				).rejects.toMatchObject({
					code: "P2003",
				});
			const firstCreateToken = randomUUID();
			const intent = await beginFileQcPromotion(a, f.lease, {
				...f.readback,
				firstCreateToken,
			});
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					f.lease.id,
					"Synthetic late queue failure",
				),
			).resolves.toBe(false);
			expect(candidate?.intent).toEqual(intent);
			for (const id of activeCredentials)
				await expect(
					a.credential.delete({ where: { id } }),
				).rejects.toMatchObject({
					code: "P2003",
				});
			expect(intent).toMatchObject({
				encodingJobId: f.lease.id,
				reportId: f.output.id,
				byteCount: publicationStagedVersion.size,
				expected: { sha256: publicationDigest },
			});
			await expect(
				runPastPublicationAttemptDeadline(
					f.lease.id,
					(tx) =>
						tx.$queryRaw`SELECT id FROM "FileQcJob" WHERE id = ${f.output.id}::uuid FOR UPDATE`,
					'%"FileQcJob"%FOR SHARE%',
					(lease) => loadFileQcPromotion(a, lease),
				),
			).resolves.toBeNull();
			const resumedAt = await claimFileQcPublicationAttempt(a, f.lease.id);
			if (!resumedAt) throw new Error("Expired promotion was not reclaimable");
			f.lease.attemptClaimedAt = resumedAt;
			await expect(loadFileQcPromotion(a, f.lease)).resolves.toEqual({
				intent,
				context: candidate?.context,
				stagingIdentity: publicationStagedVersion,
			});
			await expect(
				a.encodingJob.update({
					where: { id: f.lease.id },
					data: { cancelRequested: true },
				}),
			).rejects.toThrow();
			await expect(
				a.encodingJob.delete({ where: { id: f.lease.id } }),
			).rejects.toThrow(/delivery confirmation/u);
			await expect(
				a.fileQcJob.delete({ where: { id: f.output.id } }),
			).rejects.toThrow(/retained File QC publication report/u);
			await expect(
				a.encodingJob.update({
					where: { id: f.lease.id },
					data: { fileQcPublicationPhase: "BLOCKED" },
				}),
			).rejects.toThrow();
			await expect(
				updateFileQcPublicationAttempt(a, f.lease, "PARK"),
			).resolves.toEqual({ phase: "PROMOTING", attemptClaimedAt: null });
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: { updatedAt: new Date(Date.now() - 60_000) },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual({
				organizationId: orgA,
				id: f.lease.id,
			});
			await expect(
				updateFileQcPublicationAttempt(a, f.lease, "RENEW"),
			).resolves.toBeNull();
			f.lease.attemptClaimedAt = new Date();
			await a.encodingJob.update({
				where: { id: f.lease.id },
				data: { attemptClaimedAt: f.lease.attemptClaimedAt },
			});
			expect(await completeFileQcPublication(a, expired, f.delivery)).toBe(
				false,
			);
			expect(await completeFileQcPublication(b, f.lease, f.delivery)).toBe(
				false,
			);
			expect(
				await completeFileQcPublication(a, f.lease, {
					...f.delivery,
					bucketOwnerAccountId: f.admission.stagingOwnerAccountId,
				}),
			).toBe(false);
			expect(
				await completeFileQcPublication(a, f.lease, {
					...f.delivery,
					receipt: { ...f.delivery.receipt, sha256: "c".repeat(64) },
				}),
			).toBe(false);
			expect(
				await completeFileQcPublication(a, f.lease, {
					...f.delivery,
					receipt: { ...f.delivery.receipt, ownerJobId: randomUUID() },
				}),
			).toBe(false);
			expect(
				await completeFileQcPublication(a, f.lease, {
					...f.delivery,
					receipt: {
						...f.delivery.receipt,
						objectVersion: "different-version",
					},
				}),
			).toBe(false);
			await admin.organization.update({
				where: { id: orgA },
				data: { active: false },
			});
			try {
				await expect(loadFileQcPromotion(a, f.lease)).resolves.toEqual(
					candidate,
				);
				expect(await completeFileQcPublication(a, f.lease, f.delivery)).toBe(
					true,
				);
			} finally {
				await admin.organization.update({
					where: { id: orgA },
					data: { active: true },
				});
			}
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					f.lease.id,
					"Synthetic late queue failure",
				),
			).resolves.toBe(false);
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				fileQcPublicationPhase: "PUBLISHED",
				activeFileQcStagingCredentialId: null,
				activeFileQcDestinationCredentialId: null,
				status: "FINISHED",
				finishedAt: expect.any(Date),
				attemptClaimedAt: null,
				fileQcPromotionIntent: {
					...intent,
					firstCreateTokenSha256: verificationRequestSha256(firstCreateToken),
				},
				fileQcPublicationReceipt: {
					...f.delivery.receipt,
					credentialId: f.delivery.credentialId,
					bucketOwnerAccountId: f.delivery.bucketOwnerAccountId,
					sourceIdentity: publicationOutputVersion,
				},
			});
			await expect(
				a.encodingJob.update({
					where: { id: f.lease.id },
					data: { fileQcPublicationReceipt: {} },
				}),
			).rejects.toThrow();
			for (const id of activeCredentials)
				await expect(
					a.credential.delete({ where: { id } }),
				).resolves.toMatchObject({ id });
			await expect(
				a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).resolves.toMatchObject({
				fileQcPublicationContext: {
					staging: { credentialId: f.admission.staging.credentialId },
					destination: { credentialId: f.admission.destination.credentialId },
				},
			});
			await expect(
				a.fileQcJob.delete({ where: { id: f.output.id } }),
			).resolves.toMatchObject({ id: f.output.id });

			const occupied = await publicationFixture();
			expect(
				await pinFileQcPublicationReport(a, occupied.lease, occupied.staged),
			).toBe(true);
			await finishPublicationReport(occupied.output, publicationDigest);
			const availableProof = await readFileQcPromotionCandidate(
				a,
				occupied.lease,
			);
			if (!availableProof) throw new Error("Missing verified staging proof");
			await expect(
				rejectOccupiedFileQcDestination(
					b,
					occupied.lease,
					availableProof.intent,
				),
			).resolves.toBe(false);
			await expect(
				rejectOccupiedFileQcDestination(
					a,
					{ id: occupied.lease.id, attemptClaimedAt: expired.attemptClaimedAt },
					availableProof.intent,
				),
			).resolves.toBe(false);
			await expect(
				runPastPublicationAttemptDeadline(
					occupied.lease.id,
					(tx) =>
						tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgA}::uuid FOR UPDATE`,
					'%INSERT INTO%"AuditLog"%',
					(lease) =>
						rejectOccupiedFileQcDestination(a, lease, availableProof.intent),
				),
			).resolves.toBe(false);
			await expect(
				a.encodingJob.findUniqueOrThrow({ where: { id: occupied.lease.id } }),
			).resolves.toMatchObject({ fileQcPublicationPhase: "AWAITING_FILE_QC" });
			await expect(
				a.auditLog.count({
					where: {
						request: { path: ["encodingJobId"], equals: occupied.lease.id },
					},
				}),
			).resolves.toBe(0);
			const resumedOccupiedAt = await claimFileQcPublicationAttempt(
				a,
				occupied.lease.id,
			);
			if (!resumedOccupiedAt)
				throw new Error("Expired destination check was not reclaimable");
			occupied.lease.attemptClaimedAt = resumedOccupiedAt;
			await expect(
				rejectOccupiedFileQcDestination(
					a,
					occupied.lease,
					availableProof.intent,
				),
			).resolves.toBe(true);
			await expect(
				a.encodingJob.findUniqueOrThrow({ where: { id: occupied.lease.id } }),
			).resolves.toMatchObject({
				fileQcPublicationPhase: "BLOCKED",
				status: "QC_FAILED",
				attemptClaimedAt: null,
				fileQcPromotionIntent: null,
				fileQcPublicationReceipt: null,
			});
			await expect(
				a.auditLog.findMany({ where: { actor: "worker:file-qc-publication" } }),
			).resolves.toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						request: { encodingJobId: occupied.lease.id },
						response: {
							phase: "BLOCKED",
							reason: "DESTINATION_OCCUPIED",
							reportId: occupied.output.id,
						},
					}),
				]),
			);

			const raced = await publicationFixture();
			expect(
				await pinFileQcPublicationReport(a, raced.lease, raced.staged),
			).toBe(true);
			await finishPublicationReport(raced.output, publicationDigest);
			const raceToken = randomUUID();
			const raceIntent = await beginFileQcPromotion(a, raced.lease, {
				...raced.readback,
				firstCreateToken: raceToken,
			});
			if (!raceIntent) throw new Error("Missing first promotion intent");
			const contender = {
				status: "QUEUED" as const,
				name: "Reservation after a first conditional refusal",
				plan: JSON.parse(JSON.stringify(raced.plan)),
				stepLog: [],
				fileQcPublicationPhase: "ADMITTED" as const,
				fileQcPublicationContext: {
					...raced.admission,
					staging: {
						...raced.admission.staging,
						object: {
							...raced.admission.staging.object,
							key: `bitovp-file-qc-staging/${randomUUID()}/encoded.mp4`,
						},
					},
				},
			};
			await expect(
				a.encodingJob.create({ data: contender }),
			).rejects.toMatchObject({
				code: "P2002",
			});
			const proof = {
				intent: raceIntent,
				firstCreateToken: raceToken,
				observedVersionId: "competing-destination-version",
			};
			const auditEvent = {
				actor: "worker:file-qc-publication",
				method: "BLOCK",
				path: "worker:file-qc-publication",
				request: { encodingJobId: raced.lease.id },
				response: {
					phase: "BLOCKED",
					reason: "FIRST_CONDITIONAL_CREATE_CONFLICT",
					reportId: raced.output.id,
					observedVersionId: proof.observedVersionId,
					firstCreateTokenSha256: verificationRequestSha256(raceToken),
				},
			};
			const priorAudit = await a.auditLog.create({ data: auditEvent });
			await expect(
				a.encodingJob.update({
					where: { id: raced.lease.id },
					data: {
						fileQcPublicationPhase: "BLOCKED",
						status: "QC_FAILED",
						attemptClaimedAt: null,
					},
				}),
			).rejects.toThrow(/state and recorded evidence/u);
			await admin.auditLog.delete({ where: { id: priorAudit.id } });
			await expect(
				rejectFirstFileQcPublicationConflict(b, raced.lease, proof),
			).resolves.toBe(false);
			await expect(
				rejectFirstFileQcPublicationConflict(a, raced.lease, {
					...proof,
					firstCreateToken: randomUUID(),
				}),
			).resolves.toBe(false);
			await expect(
				rejectFirstFileQcPublicationConflict(a, raced.lease, {
					...proof,
					intent: { ...raceIntent, byteCount: raceIntent.byteCount + 1 },
				}),
			).resolves.toBe(false);
			const raceRenewal = await updateFileQcPublicationAttempt(
				a,
				raced.lease,
				"RENEW",
			);
			if (!raceRenewal?.attemptClaimedAt) throw new Error("Lease not renewed");
			await expect(
				rejectFirstFileQcPublicationConflict(a, raced.lease, proof),
			).resolves.toBe(false);
			raced.lease.attemptClaimedAt = raceRenewal.attemptClaimedAt;
			await expect(
				rejectFirstFileQcPublicationConflict(a, raced.lease, proof),
			).resolves.toBe(true);
			await expect(
				rejectFirstFileQcPublicationConflict(a, raced.lease, proof),
			).resolves.toBe(false);
			await expect(
				a.encodingJob.findUniqueOrThrow({ where: { id: raced.lease.id } }),
			).resolves.toMatchObject({
				fileQcPublicationPhase: "BLOCKED",
				status: "QC_FAILED",
				attemptClaimedAt: null,
				activeFileQcStagingCredentialId: null,
				activeFileQcDestinationCredentialId: null,
				activeFileQcIntakeReportId: null,
				fileQcPublicationReportId: raced.output.id,
				fileQcPublicationReceipt: null,
				fileQcPromotionIntent: {
					...raceIntent,
					firstCreateTokenSha256: verificationRequestSha256(raceToken),
				},
			});
			await expect(
				a.auditLog.findMany({
					where: {
						request: { path: ["encodingJobId"], equals: raced.lease.id },
					},
				}),
			).resolves.toMatchObject([auditEvent]);
			await expect(
				a.encodingJob.create({ data: contender }),
			).resolves.toMatchObject({
				fileQcPublicationPhase: "ADMITTED",
			});
		}, 15_000);

		it("rediscovers completed private staging when the attempt parks or expires", async () => {
			const f = await publicationFixture();
			const where = { id: f.lease.id };
			const scheduled = { ...where, organizationId: orgA };
			const old = new Date(Date.now() - 60_000);
			const resumeStaging = { recoverStaging: true };
			const expiredWhileWaiting = new Date(
				Date.now() - ENCODING_ATTEMPT_LEASE_MS - 1_000,
			);
			const job = await a.encodingJob.findUniqueOrThrow({ where });
			const { defaults, cases } = stagedWakeFixture;
			expect(cases.length).toBeGreaterThan(0);
			for (const { name, input, expected } of cases) {
				const {
					status,
					fileQcPublicationPhase,
					cancelRequested,
					qcOverridden,
					bitmovinAccountId,
					allowUnstarted,
					doneSteps,
					bitmovinEncodingId,
					stepLog,
				} = { ...defaults, ...input };
				expect(job, name).toMatchObject({
					status,
					fileQcPublicationPhase,
					cancelRequested,
					bitmovinAccountId,
				});
				expect(job.qcOverriddenAt !== null, name).toBe(qcOverridden);
				await a.encodingJob.update({
					where,
					data: {
						doneSteps,
						bitmovinEncodingId,
						stepLog,
						attemptClaimedAt: null,
						updatedAt: old,
					},
				});
				const recovered = await findRecoverableFileQcPublications(a, {
					...resumeStaging,
					allowNewPromotion: allowUnstarted,
				});
				expect(
					recovered.some(({ id }) => id === where.id),
					name,
				).toBe(expected !== "HOLD");
				if (!allowUnstarted)
					await admin.organization.update({
						where: { id: orgA },
						data: { active: false },
					});
				try {
					expect(
						await claimFileQcPublicationAttemptForDelivery(a, where.id),
						name,
					).toEqual(expected === "HOLD" ? "STAGING_HOLD" : expect.any(Date));
				} finally {
					if (!allowUnstarted)
						await admin.organization.update({
							where: { id: orgA },
							data: { active: true },
						});
				}
			}
			const completed = (job.stepLog as Prisma.InputJsonObject[]).map((step) =>
				step.kind === "START_ENCODING"
					? { ...step, response: { started: true } }
					: step.kind === "AWAIT_ENCODING"
						? step
						: { ...step, resourceId: step.resourceId ?? randomUUID() },
			);
			const last = completed.at(-1) as Prisma.InputJsonObject;
			const stillEncoding = [
				...completed.slice(0, -1),
				{ ...last, status: "RUNNING", response: null },
			];
			await a.encodingJob.update({
				where,
				data: {
					stepLog: stillEncoding,
					doneSteps: stillEncoding.length - 1,
					bitmovinEncodingId: job.bitmovinEncodingId,
					attemptClaimedAt: f.lease.attemptClaimedAt,
					updatedAt: old,
				},
			});
			await expect(
				findRecoverableFileQcPublications(a, resumeStaging),
			).resolves.not.toContainEqual(scheduled);
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					where.id,
					"Synthetic lost queue delivery",
				),
			).resolves.toBe(false);
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: expiredWhileWaiting, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			await expect(
				findRecoverableFileQcPublications(a, resumeStaging),
			).resolves.toContainEqual(scheduled);
			await expect(
				findRecoverableFileQcPublications(b, resumeStaging),
			).resolves.not.toContainEqual(scheduled);
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					where.id,
					"Late queue failure during verified provider wait",
				),
			).resolves.toBe(false);
			await expect(a.encodingJob.findUnique({ where })).resolves.toMatchObject({
				status: "RUNNING",
				fileQcPublicationPhase: "ADMITTED",
				stepLog: stillEncoding,
			});
			await a.encodingJob.update({
				where,
				data: { bitmovinEncodingId: randomUUID(), updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a, resumeStaging),
			).resolves.not.toContainEqual(scheduled);
			await a.encodingJob.update({
				where,
				data: {
					bitmovinEncodingId: job.bitmovinEncodingId,
					stepLog: completed,
					attemptClaimedAt: f.lease.attemptClaimedAt,
					updatedAt: old,
				},
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: null, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual(scheduled);
			const failure = "Synthetic late queue failure";
			await expect(
				recordAbandonedFileQcStagingFailure(a, where.id, failure),
			).resolves.toBe(false);
			await expect(
				findRecoverableFileQcPublications(b),
			).resolves.not.toContainEqual(scheduled);
			await expect(
				claimFileQcPublicationAttempt(b, where.id),
			).resolves.toBeNull();
			const databaseBefore = await a.$transaction(fileQcDatabaseTime);
			const expired = new Date(
				databaseBefore.getTime() - ENCODING_ATTEMPT_LEASE_MS - 1_000,
			);
			const future = new Date(databaseBefore.getTime() + 3 * 60 * 60 * 1_000);
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: future, updatedAt: future },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual(scheduled);
			await expect(
				recordAbandonedFileQcStagingFailure(a, where.id, failure),
			).resolves.toBe(false);
			const contenders = await Promise.all([
				claimFileQcPublicationAttempt(a, where.id),
				claimFileQcPublicationAttempt(a, where.id),
			]);
			const live = contenders.find((value) => value !== null);
			if (!live) throw new Error("Missing recovered File QC publication lease");
			expect(contenders).toContain(null);
			expect(live.getTime()).toBeGreaterThanOrEqual(databaseBefore.getTime());
			expect(live.getTime()).toBeLessThanOrEqual(
				(await a.$transaction(fileQcDatabaseTime)).getTime(),
			);
			await expect(a.encodingJob.findUnique({ where })).resolves.toMatchObject({
				attemptClaimedAt: live,
				updatedAt: live,
			});
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ ...where, attemptClaimedAt: future },
					{ data: {}, guard: {}, release: true },
				),
			).resolves.toBeNull();
			await expect(
				updateFileQcStagingAttempt(a, f.lease, {
					data: {},
					guard: {},
					release: true,
				}),
			).resolves.toBeNull();
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ ...where, attemptClaimedAt: live },
					{ data: {}, guard: {}, release: true },
				),
			).resolves.toEqual({ attemptClaimedAt: null });
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			const abandoned = await publicationFixture();
			const abandonedWhere = { id: abandoned.lease.id };
			const retained = await a.encodingJob.findUniqueOrThrow({
				where: abandonedWhere,
			});
			const retainedLog = retained.stepLog as Prisma.InputJsonObject[];
			const prepared = retainedLog.map<Prisma.InputJsonObject>((step) => {
				if (step.kind === "START_ENCODING")
					return { ...step, status: "PENDING" };
				if (step.kind === "AWAIT_ENCODING") {
					const { response: _response, ...pending } = step;
					return { ...pending, status: "PENDING" };
				}
				return { ...step, resourceId: step.resourceId ?? randomUUID() };
			});
			const done = prepared.length - 2;
			await a.encodingJob.update({
				where: abandonedWhere,
				data: {
					stepLog: prepared,
					doneSteps: done,
					attemptClaimedAt: expired,
					updatedAt: old,
				},
			});
			const staleDelivery = (
				await findRecoverableFileQcPublications(a, resumeStaging)
			).find(({ id }) => id === abandonedWhere.id);
			if (!staleDelivery) throw new Error("Expected a prepared staging job");
			const starter = await claimFileQcPublicationAttempt(a, staleDelivery.id);
			if (!starter) throw new Error("Expected the first staging claim");
			const unfinished = prepared.map((step) =>
				step.kind === "START_ENCODING"
					? { ...step, status: "RUNNING", startedAt: old.toISOString() }
					: step,
			);
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ id: staleDelivery.id, attemptClaimedAt: starter },
					{
						data: { stepLog: unfinished, doneSteps: done },
						guard: {},
						release: false,
					},
				),
			).resolves.toMatchObject({ attemptClaimedAt: expect.any(Date) });
			await expect(
				recordAbandonedFileQcStagingFailure(a, abandonedWhere.id, failure),
			).resolves.toBe(false);
			await a.encodingJob.update({
				where: abandonedWhere,
				data: { attemptClaimedAt: expired, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a, resumeStaging),
			).resolves.not.toContainEqual(staleDelivery);
			await expect(
				claimFileQcPublicationAttemptForDelivery(a, staleDelivery.id),
			).resolves.toBe("STAGING_HOLD");
			await expect(
				a.encodingJob.findUnique({ where: abandonedWhere }),
			).resolves.toMatchObject({
				status: "RUNNING",
				fileQcPublicationPhase: "ADMITTED",
				attemptClaimedAt: expired,
				stepLog: unfinished,
			});
			await expect(
				recordAbandonedFileQcStagingFailure(b, abandonedWhere.id, failure),
			).resolves.toBe(false);
			// A callback that read the initial enqueue may enter the fallback
			// transaction after ownership has moved to the next attempt.
			await a.encodingJob.update({
				where: abandonedWhere,
				data: { queueGeneration: 2 },
			});
			await expect(
				recordAbandonedFileQcStagingFailure(a, abandonedWhere.id, failure, 0),
			).resolves.toBe(false);
			await expect(
				recordAbandonedFileQcStagingFailure(a, abandonedWhere.id, failure, 2),
			).resolves.toBe(true);
			await expect(
				a.encodingJob.findUnique({ where: abandonedWhere }),
			).resolves.toMatchObject({
				status: "ERROR",
				fileQcPublicationPhase: "BLOCKED",
				attemptClaimedAt: null,
				error: failure,
				stepLog: unfinished,
			});
			await expect(
				recordAbandonedFileQcStagingFailure(a, abandonedWhere.id, failure),
			).resolves.toBe(false);

			const canceled = await publicationFixture();
			const canceledWhere = { id: canceled.lease.id };
			const { staging } = canceled.admission;
			await a.encodingJob.update({
				where: canceledWhere,
				data: {
					status: "QUEUED",
					cancelRequested: true,
					attemptClaimedAt: null,
					bitmovinEncodingId: null,
					stepLog: JSON.parse(
						JSON.stringify(
							initStepLog(
								compileFileQcStagingOperations(canceled.plan, {
									credentialId: staging.credentialId,
									bucket: staging.object.bucket,
									objectKey: staging.object.key,
								}),
							),
						),
					),
				},
			});
			await expect(
				recordAbandonedFileQcStagingFailure(a, canceledWhere.id, failure),
			).resolves.toBe(false);
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual({ ...canceledWhere, organizationId: orgA });
			await a.encodingJob.update({
				where,
				data: {
					cancelRequested: true,
					attemptClaimedAt: expired,
					updatedAt: old,
				},
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual(scheduled);
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ ...where, attemptClaimedAt: expired },
					{ data: {}, guard: {}, release: false },
				),
			).resolves.toBeNull();
			const cancelOwner = await claimFileQcPublicationAttempt(a, where.id);
			if (!cancelOwner) throw new Error("Missing File QC cancellation lease");
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ ...where, attemptClaimedAt: cancelOwner },
					{
						data: { status: "CANCELED", fileQcPublicationPhase: "CANCELED" },
						guard: { cancelRequested: true },
						release: true,
					},
				),
			).resolves.toEqual({ attemptClaimedAt: null });
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
		});

		it("wakes and settles an awaiting job with no retained report evidence", async () => {
			const f = await publicationFixture();
			const where = { id: f.lease.id };
			const scheduled = { ...where, organizationId: orgA };
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			await a.fileQcJob.delete({ where: { id: f.output.id } });
			await a.encodingJob.update({
				where,
				data: {
					attemptClaimedAt: null,
					updatedAt: new Date(Date.now() - 60_000),
				},
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual(scheduled);
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					where.id,
					"Synthetic late queue failure",
				),
			).resolves.toBe(false);
			await expect(prepareFileQcPublication(a, f.lease)).resolves.toBeNull();
			const attemptClaimedAt = await claimFileQcPublicationAttempt(a, where.id);
			if (!attemptClaimedAt) throw new Error("Missing File QC delivery lease");
			const live = { ...where, attemptClaimedAt };
			await expect(
				beginFileQcPromotion(a, live, f.readback),
			).resolves.toBeNull();
			await expect(prepareFileQcPublication(a, live)).resolves.toEqual({
				decision: "DENIED",
			});
			await expect(a.encodingJob.findUnique({ where })).resolves.toMatchObject({
				status: "QC_FAILED",
				fileQcPublicationPhase: "BLOCKED",
				fileQcPublicationReportId: null,
				fileQcPromotionIntent: null,
				attemptClaimedAt: null,
			});
			await expect(
				a.auditLog.findMany({
					where: {
						path: "worker:file-qc-publication",
						request: { path: ["encodingJobId"], equals: where.id },
					},
				}),
			).resolves.toMatchObject([
				{
					response: {
						phase: "BLOCKED",
						reason: "REPORT_MISSING",
						reportId: null,
						referenceReportId: f.admission.referenceReportId,
					},
				},
			]);
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
		});

		it("wakes only ready unowned reports and records a bound denial once", async () => {
			const f = await publicationFixture();
			const scheduled = { id: f.lease.id, organizationId: orgA };
			const old = new Date(Date.now() - 60_000);
			const where = { id: f.lease.id };
			const audit = {
				path: "worker:file-qc-publication",
				request: { path: ["encodingJobId"], equals: f.lease.id },
			};
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			await expect(prepareFileQcPublication(a, f.lease)).resolves.toEqual({
				decision: "PENDING",
			});
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: null, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			await finishPublicationReport(f.output, publicationDigest, {
				missingConstraint: true,
			});
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: f.lease.attemptClaimedAt, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			const expired = {
				id: f.lease.id,
				attemptClaimedAt: new Date(
					Date.now() - ENCODING_ATTEMPT_LEASE_MS - 1_000,
				),
			};
			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: expired.attemptClaimedAt, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.toContainEqual(scheduled);
			await expect(
				findRecoverableFileQcPublications(b),
			).resolves.not.toContainEqual(scheduled);
			await expect(prepareFileQcPublication(a, expired)).resolves.toBeNull();
			await expect(prepareFileQcPublication(b, f.lease)).resolves.toBeNull();
			await expect(
				runPastPublicationAttemptDeadline(
					f.lease.id,
					(tx) =>
						tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgA}::uuid FOR UPDATE`,
					'%INSERT INTO%"AuditLog"%',
					(lease) => prepareFileQcPublication(a, lease),
				),
			).resolves.toBeNull();
			await expect(a.auditLog.count({ where: audit })).resolves.toBe(0);
			await expect(a.encodingJob.findUnique({ where })).resolves.toMatchObject({
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPublicationReportId: f.output.id,
				status: "RUNNING",
			});

			await a.encodingJob.update({
				where,
				data: { attemptClaimedAt: f.lease.attemptClaimedAt },
			});
			const outcomes = await Promise.all([
				prepareFileQcPublication(a, f.lease),
				prepareFileQcPublication(a, f.lease),
			]);
			expect(outcomes).toContainEqual({ decision: "DENIED" });
			expect(outcomes).toContain(null);
			await expect(a.encodingJob.findUnique({ where })).resolves.toMatchObject({
				status: "QC_FAILED",
				fileQcPublicationPhase: "BLOCKED",
				activeFileQcStagingCredentialId: null,
				activeFileQcDestinationCredentialId: null,
				fileQcPublicationReportId: f.output.id,
				fileQcPromotionIntent: null,
				attemptClaimedAt: null,
			});
			await expect(
				a.auditLog.findMany({ where: audit }),
			).resolves.toMatchObject([
				{
					actor: "worker:file-qc-publication",
					response: {
						phase: "BLOCKED",
						reason: "REQUIRED_EVIDENCE_MISSING",
						reportId: f.output.id,
						referenceReportId: f.admission.referenceReportId,
						reportStatus: "FINISHED",
						measuredVerdict: "PASS",
						sha256: publicationDigest,
						objectVersion: verificationRequestSha256(publicationStagedVersion),
					},
				},
			]);
			await a.encodingJob.update({ where, data: { updatedAt: old } });
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
		});

		it("discovers authorized promotion behind an inactive organization's full awaiting backlog", async () => {
			const younger = await publicationFixture();
			expect(
				await pinFileQcPublicationReport(a, younger.lease, younger.staged),
			).toBe(true);
			await finishPublicationReport(younger.output, publicationDigest);
			expect(
				await beginFileQcPromotion(a, younger.lease, younger.readback),
			).not.toBeNull();
			await expect(
				updateFileQcPublicationAttempt(a, younger.lease, "PARK"),
			).resolves.toEqual({ phase: "PROMOTING", attemptClaimedAt: null });
			await a.encodingJob.update({
				where: { id: younger.lease.id },
				data: { updatedAt: new Date(Date.now() - 60_000) },
			});

			const olderIds: string[] = [];
			for (let i = 0; i < 20; i++) {
				const older = await publicationFixture();
				expect(
					await pinFileQcPublicationReport(a, older.lease, older.staged),
				).toBe(true);
				await finishPublicationReport(older.output, publicationDigest);
				await a.encodingJob.update({
					where: { id: older.lease.id },
					data: { attemptClaimedAt: null, updatedAt: new Date(i + 1) },
				});
				olderIds.push(older.lease.id);
			}
			const promote = { id: younger.lease.id, organizationId: orgA };
			const activeBatch = await findRecoverableFileQcPublications(a);
			expect(activeBatch.map(({ id }) => id)).toEqual(olderIds);
			const canceledAwaiting = olderIds[0];
			if (!canceledAwaiting) throw new Error("Missing awaiting fixture");
			const inactive = await admin.organization.update({
				where: { id: orgA },
				data: { active: false },
				select: { active: true },
			});
			let recovered: Awaited<
				ReturnType<typeof findRecoverableFileQcPublications>
			>;
			let foreign: typeof recovered;
			try {
				await a.encodingJob.update({
					where: { id: canceledAwaiting },
					data: { cancelRequested: true },
				});
				const mode = { allowNewPromotion: inactive.active };
				[recovered, foreign] = await Promise.all([
					findRecoverableFileQcPublications(a, mode),
					findRecoverableFileQcPublications(b, mode),
				]);
				const promotion = await claimFileQcPublicationAttempt(
					a,
					younger.lease.id,
				);
				if (!promotion) throw new Error("Expected a recoverable promotion");
				expect(
					await completeFileQcPublication(
						a,
						{ id: younger.lease.id, attemptClaimedAt: promotion },
						younger.delivery,
					),
				).toBe(true);
			} finally {
				await admin.organization.update({
					where: { id: orgA },
					data: { active: true },
				});
			}
			await a.encodingJob.updateMany({
				where: { id: { in: olderIds } },
				data: { cancelRequested: true },
			});
			for (const id of olderIds) {
				const attemptClaimedAt = await claimFileQcPublicationAttempt(a, id);
				if (!attemptClaimedAt) throw new Error("Expected a cancellation claim");
				await expect(
					updateFileQcPublicationAttempt(a, { id, attemptClaimedAt }, "PARK"),
				).resolves.toEqual({ phase: "CANCELED", attemptClaimedAt: null });
			}
			expect(recovered).toContainEqual(promote);
			expect(recovered).toContainEqual({
				id: canceledAwaiting,
				organizationId: orgA,
			});
			expect(recovered.filter(({ id }) => olderIds.includes(id))).toHaveLength(
				1,
			);
			expect(foreign).not.toContainEqual(promote);
		}, 20_000);

		it("settles a terminal QC execution without asserting that bytes were measured", async () => {
			for (const status of ["ERROR", "CANCELED"] as const) {
				const f = await publicationFixture();
				expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(
					true,
				);
				if (status === "CANCELED") {
					await expect(
						requestFileQcCancellation(a, f.output.id),
					).resolves.toMatchObject({ status });
				} else {
					const qcLease = await claimFileQcJob(a, {
						id: f.output.id,
						leaseMs: 30_000,
					});
					if (!qcLease) throw new Error("Missing output QC lease");
					await expect(
						failFileQcJob(a, qcLease, { error: "Synthetic report failure" }),
					).resolves.toBe(true);
				}
				await expect(prepareFileQcPublication(a, f.lease)).resolves.toEqual({
					decision: "DENIED",
				});
				await expect(
					a.auditLog.findMany({
						where: {
							path: "worker:file-qc-publication",
							request: { path: ["encodingJobId"], equals: f.lease.id },
						},
					}),
				).resolves.toMatchObject([
					{
						response: {
							phase: "BLOCKED",
							reason: status === "ERROR" ? "REPORT_ERROR" : "REPORT_CANCELED",
							reportId: f.output.id,
							reportStatus: status,
							measuredVerdict: null,
							sha256: null,
						},
					},
				]);
			}
		});

		it("requires measured constraints and lets a report deletion that owns the parent lock win", async () => {
			for (const missingEvidence of [
				{ missingConstraint: true },
				{ missingTimeline: true },
			]) {
				const missing = await publicationFixture();
				await finishPublicationReport(
					missing.output,
					publicationDigest,
					missingEvidence,
				);
				expect(
					await pinFileQcPublicationReport(a, missing.lease, missing.staged),
				).toBe(true);
				expect(
					await beginFileQcPromotion(a, missing.lease, missing.readback),
				).toBeNull();
			}

			const f = await publicationFixture();
			await finishPublicationReport(f.output, publicationDigest);
			expect(await pinFileQcPublicationReport(a, f.lease, f.staged)).toBe(true);
			let releaseLocked = () => {};
			let releaseRemoveReport = () => {};
			const locked = new Promise<void>((resolve) => {
				releaseLocked = resolve;
			});
			const removeReport = new Promise<void>((resolve) => {
				releaseRemoveReport = resolve;
			});
			const reset = a.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${f.lease.id}::uuid FOR UPDATE`;
				releaseLocked();
				await removeReport;
				await tx.fileQcJob.delete({ where: { id: f.output.id } });
			});
			await locked;
			const attempt = prepareFileQcPublication(a, f.lease);
			releaseRemoveReport();
			await expect(reset).resolves.toBeUndefined();
			expect(await attempt).toEqual({ decision: "DENIED" });
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				status: "QC_FAILED",
				fileQcPublicationPhase: "BLOCKED",
				fileQcPublicationReportId: null,
				fileQcPromotionIntent: null,
			});
		}, 15_000);

		it("atomically creates one automatic output report and safely releases and resumes the encoding attempt", async () => {
			const f = await publicationFixture();
			await a.fileQcJob.delete({ where: { id: f.output.id } });
			expect(
				await createAndPinFileQcPublicationReport(
					a,
					{
						id: f.lease.id,
						attemptClaimedAt: new Date(f.lease.attemptClaimedAt.getTime() - 1),
					},
					f.staged,
				),
			).toBeNull();
			expect(
				await createAndPinFileQcPublicationReport(b, f.lease, f.staged),
			).toBeNull();
			expect(
				await createAndPinFileQcPublicationReport(a, f.lease, {
					...f.staged,
					bucketOwnerAccountId: f.admission.destinationOwnerAccountId,
				}),
			).toBeNull();
			expect(
				await a.fileQcJob.count({ where: { encodingJobId: f.lease.id } }),
			).toBe(0);

			const attempts = await Promise.all([
				createAndPinFileQcPublicationReport(a, f.lease, f.staged),
				createAndPinFileQcPublicationReport(a, f.lease, f.staged),
			]);
			const saved = attempts.find((result) => result !== null);
			if (!saved) throw new Error("No automatic output report was pinned");
			expect(attempts.filter(Boolean)).toHaveLength(1);
			expect(saved).toMatchObject({
				job: {
					direction: "OUTPUT",
					encodingJobId: f.lease.id,
					referenceQcJobId: f.admission.referenceReportId,
					sourceIdentity: publicationStagedVersion,
					status: "PENDING",
				},
				replayed: false,
			});
			expect(
				await a.encodingJob.findUnique({ where: { id: f.lease.id } }),
			).toMatchObject({
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				fileQcPublicationReportId: saved.job.id,
				attemptClaimedAt: null,
			});
			const lease = {
				id: f.lease.id,
				attemptClaimedAt: new Date(Date.now() - 100),
			};
			await a.encodingJob.update({
				where: { id: lease.id },
				data: { attemptClaimedAt: lease.attemptClaimedAt },
			});
			expect(
				await createAndPinFileQcPublicationReport(a, lease, {
					...f.staged,
					stagingIdentity: {
						...publicationStagedVersion,
						versionId: "different",
					},
				}),
			).toBeNull();
			expect(
				await createAndPinFileQcPublicationReport(a, lease, f.staged),
			).toMatchObject({
				job: { id: saved.job.id },
				replayed: true,
			});
			expect(
				await a.fileQcJob.count({ where: { encodingJobId: f.lease.id } }),
			).toBe(1);
			await a.fileQcJob.delete({ where: { id: saved.job.id } });
			await a.encodingJob.update({
				where: { id: lease.id },
				data: { attemptClaimedAt: lease.attemptClaimedAt },
			});
			expect(
				await createAndPinFileQcPublicationReport(a, lease, f.staged),
			).toBeNull();
			expect(
				await a.fileQcJob.count({ where: { encodingJobId: f.lease.id } }),
			).toBe(0);
		}, 15_000);

		it("rolls back the new automatic output when its attempt expires while inserting", async () => {
			const f = await publicationFixture();
			await a.fileQcJob.delete({ where: { id: f.output.id } });
			let signalLocked = () => {};
			let releaseCredential = () => {};
			const locked = new Promise<void>((resolve) => {
				signalLocked = resolve;
			});
			const unblock = new Promise<void>((resolve) => {
				releaseCredential = resolve;
			});
			const holder = a.$transaction(
				async (tx) => {
					await tx.$queryRaw`SELECT id FROM "Credential" WHERE id = ${f.admission.staging.credentialId}::uuid FOR UPDATE`;
					signalLocked();
					await unblock;
				},
				{ timeout: 10_000 },
			);
			await locked;

			const [clock] = await admin.$queryRaw<
				{ now: Date }[]
			>`SELECT clock_timestamp() AS now`;
			if (!clock) throw new Error("Missing fixture database clock");
			const expiresAt = clock.now.getTime() + 1_800;
			const lease = {
				id: f.lease.id,
				attemptClaimedAt: new Date(expiresAt - ENCODING_ATTEMPT_LEASE_MS),
			};
			await a.encodingJob.update({
				where: { id: lease.id },
				data: { attemptClaimedAt: lease.attemptClaimedAt },
			});
			const request = createAndPinFileQcPublicationReport(a, lease, f.staged);
			let observedInsert = false;
			try {
				while (Date.now() < expiresAt) {
					const [state] = await admin.$queryRaw<{ waiting: boolean }[]>`
						SELECT EXISTS (
							SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
							  AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO%"FileQcJob"%'
						) AS waiting
					`;
					if (state?.waiting) {
						observedInsert = true;
						break;
					}
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				await new Promise((resolve) =>
					setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 80)),
				);
			} finally {
				releaseCredential();
				await holder;
			}
			const result = await request;
			expect(observedInsert).toBe(true);
			expect(result).toBeNull();
			expect(
				await a.fileQcJob.count({ where: { encodingJobId: lease.id } }),
			).toBe(0);
			expect(
				await a.encodingJob.findUnique({ where: { id: lease.id } }),
			).toMatchObject({
				fileQcPublicationPhase: "ADMITTED",
				fileQcPublicationReportId: null,
				attemptClaimedAt: lease.attemptClaimedAt,
			});
			const fresh = {
				id: lease.id,
				attemptClaimedAt: new Date(Date.now() - 100),
			};
			await a.encodingJob.update({
				where: { id: lease.id },
				data: {
					attemptClaimedAt: fresh.attemptClaimedAt,
					cancelRequested: true,
				},
			});
			expect(
				await createAndPinFileQcPublicationReport(a, fresh, f.staged),
			).toBeNull();
			expect(
				await a.fileQcJob.count({ where: { encodingJobId: lease.id } }),
			).toBe(0);
		}, 15_000);

		it("orders File QC staging START after cancellation and organization deactivation", async () => {
			async function authorizeAfterLock(
				lease: FileQcPublicationLease,
				owner: AppPrismaClient,
				lock: (tx: AppTransactionClient) => Promise<unknown>,
				waitingQuery: string,
			) {
				const locked = barrier<number>();
				const release = barrier<void>();
				const change = owner.$transaction(
					async (tx) => {
						await lock(tx);
						locked.resolve(await backendPid(tx));
						await release.promise;
					},
					{ timeout: 10_000 },
				);
				let authorization: ReturnType<typeof authorizeFileQcStageStart>;
				let settled: Promise<unknown> | undefined;
				let ended = false;
				let waited = false;
				try {
					const holder = await Promise.race([
						locked.promise,
						change.then(() => {
							throw new Error("Expected a concurrent authorization lock");
						}),
					]);
					authorization = authorizeFileQcStageStart(a, lease).finally(() => {
						ended = true;
					});
					settled = Promise.allSettled([authorization]);
					await expect
						.poll(async () => {
							const [state] = await admin.$queryRaw<{ waiting: boolean }[]>`
							SELECT EXISTS (
								SELECT 1 FROM pg_stat_activity
								WHERE datname = current_database() AND query LIKE ${waitingQuery}
									AND ${holder}::integer = ANY(pg_blocking_pids(pid))
							) AS waiting`;
							waited ||= state?.waiting === true;
							return waited || ended;
						})
						.toBe(true);
				} finally {
					release.resolve();
					await Promise.all([change, settled]);
				}
				return { decision: await authorization, waited };
			}

			// Even complete measurements cannot qualify a rendition missing planned audio.
			const silent = await publicationFixture();
			expect(
				await pinFileQcPublicationReport(a, silent.lease, silent.staged),
			).toBe(true);
			await finishPublicationReport(silent.output, publicationDigest, {
				missingAudio: true,
			});
			await expect(prepareFileQcPublication(a, silent.lease)).resolves.toEqual({
				decision: "DENIED",
			});

			for (const audio of [
				{ channels: 1, channelLayout: "mono" },
				{ channels: 2, channelLayout: null },
				{ channels: null, channelLayout: "stereo" },
				{ channels: 1, channelLayout: "stereo" },
				{ channels: 2, channelLayout: "mono" },
			]) {
				const mismatch = await publicationFixture();
				expect(
					await pinFileQcPublicationReport(a, mismatch.lease, mismatch.staged),
				).toBe(true);
				await finishPublicationReport(mismatch.output, publicationDigest, {
					audio,
				});
				await expect(
					prepareFileQcPublication(a, mismatch.lease),
				).resolves.toEqual({ decision: "DENIED" });
			}

			const gated = await publicationFixture();
			const plan = encodingPlanSchema.parse({ ...gated.plan, qc: undefined });
			const source = intakeQcSource(plan);
			if (!source) throw new Error("Invalid intake fixture");
			const inspected = await readIntakeQc(a, source);
			if (inspected.status !== "PASSED") throw new Error(inspected.status);
			expect(inspected.reportId).toBe(gated.admission.referenceReportId);
			expect(await readIntakeQc(b, source)).toEqual({ status: "NOT_FOUND" });
			const recheck = () =>
				a.$transaction((tx) =>
					assertIntakeQcForSubmission(tx, orgA, {
						...plan,
						intakeQc: inspected.selection,
					}),
				);
			expect(await recheck()).toBe(true);
			await a.fileQcFinding.create({ data: findingData(inspected.reportId) });
			expect(await recheck()).toBe(false);
			await expect(authorizeFileQcStageStart(a, gated.lease)).resolves.toBe(
				"QC_FAILED",
			);

			const canceled = await publicationFixture();
			const paused = await publicationFixture();
			const canceledWhere = { id: canceled.lease.id };
			const pausedWhere = { id: paused.lease.id };
			await expect(authorizeFileQcStageStart(a, canceled.lease)).resolves.toBe(
				"AUTHORIZED",
			);
			await expect(authorizeFileQcStageStart(b, canceled.lease)).resolves.toBe(
				"LEASE_LOST",
			);
			await expect(
				authorizeFileQcStageStart(a, {
					...canceled.lease,
					attemptClaimedAt: new Date(
						canceled.lease.attemptClaimedAt.getTime() - 1,
					),
				}),
			).resolves.toBe("LEASE_LOST");

			await expect(
				authorizeAfterLock(
					canceled.lease,
					a,
					(tx) =>
						tx.encodingJob.update({
							where: canceledWhere,
							data: { cancelRequested: true },
						}),
					'%"EncodingJob"%FOR UPDATE%',
				),
			).resolves.toEqual({ decision: "CANCELED", waited: true });
			await expect(
				a.encodingJob.findUniqueOrThrow({ where: canceledWhere }),
			).resolves.toMatchObject({
				fileQcPublicationPhase: "ADMITTED",
				status: "RUNNING",
				cancelRequested: true,
				attemptClaimedAt: canceled.lease.attemptClaimedAt,
			});

			const activityQuery = "%bitovp_lock_file_qc_publication_active_org()%";
			try {
				await expect(
					authorizeAfterLock(
						paused.lease,
						admin,
						(tx) =>
							tx.organization.update({
								where: { id: orgA },
								data: { active: false },
							}),
						activityQuery,
					),
				).resolves.toEqual({ decision: "INACTIVE", waited: true });
				await expect(
					a.encodingJob.findUniqueOrThrow({ where: pausedWhere }),
				).resolves.toMatchObject({
					fileQcPublicationPhase: "ADMITTED",
					status: "RUNNING",
					cancelRequested: false,
					attemptClaimedAt: paused.lease.attemptClaimedAt,
				});
			} finally {
				await admin.organization.update({
					where: { id: orgA },
					data: { active: true },
				});
			}
			await expect(authorizeFileQcStageStart(a, paused.lease)).resolves.toBe(
				"AUTHORIZED",
			);
			await expect(
				runPastPublicationAttemptDeadline(
					paused.lease.id,
					(tx) =>
						tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgA}::uuid FOR UPDATE`,
					activityQuery,
					(lease) => authorizeFileQcStageStart(a, lease),
				),
			).resolves.toBe("LEASE_LOST");
		}, 15_000);

		it("commits only a qualified staged submission and atomically reserves its distinct object keys", async () => {
			const f = await publicationFixture();
			const account = await a.bitmovinAccount.create({
				data: { label: "Publication case", encryptedApiKey: "fixture" },
			});
			const profile = await createQcProfile(a, {
				slug: randomUUID(),
				name: "Qualification case",
				direction: "OUTPUT",
				rules: runtimeProfile,
			});
			const name = "Atomic staged submission";
			const spec = await a.preset.create({
				data: {
					kind: "FULL_PLAN",
					name,
					body: {},
					spec: {
						formatVersion: 2,
						constraints: [
							{
								requirement: "Match submitted name",
								path: "name",
								expect: { eq: name },
							},
						],
						artifactConstraints: publicationProfile.artifactConstraints,
						qcProfileId: profile.id,
					},
				},
			});
			const muxing = f.plan.muxings[0];
			if (muxing?.kind !== "MP4")
				throw new Error("Expected the single MP4 fixture");
			const filename = `${randomUUID()}.mp4`;
			const plan = {
				...f.plan,
				name,
				bitmovin: { accountId: account.id },
				delivery: { specId: spec.id, onDeviation: "REFUSE" },
				muxings: [{ ...muxing, filename }],
				qc: { vmaf: false, fileQc: { onFail: "BLOCK_PUBLISH" } },
			} satisfies EncodingPlanInput;
			const context = {
				...f.admission,
				staging: {
					...f.admission.staging,
					object: {
						...f.admission.staging.object,
						key: `bitovp-file-qc-staging/${randomUUID()}/encoded.mp4`,
					},
				},
				destination: {
					...f.admission.destination,
					object: {
						...f.admission.destination.object,
						key: `delivery/files/${filename}`,
					},
				},
			};
			const ids: string[] = [];
			const deps = {
				validationOptions: {},
				loadAccountDefaults: async () => ({ defaults: {} }),
				loadDeliveryPreset: (id: string) =>
					findOrganizationDeliveryPreset(a, orgA, id),
				recordEgress: async () => {},
				createAdmittedJob: (
					data: EncodingJobCreateData,
					admission: FileQcPublicationAdmission,
				) => createAdmittedFileQcEncodingJob(a, data, admission),
				enqueue: async (id: string) => {
					const row = await a.encodingJob.findUniqueOrThrow({ where: { id } });
					expect(row).toMatchObject({
						status: "QUEUED",
						fileQcPublicationPhase: "ADMITTED",
						fileQcPublicationContext: {
							staging: context.staging,
							destination: context.destination,
						},
					});
					expect(JSON.stringify(row.stepLog)).not.toContain(filename);
					ids.push(id);
				},
				markEnqueueFailed: async () => {
					throw new Error("The fixture queue must succeed");
				},
			};
			const where = { name };
			await expect(
				submitFileQcEncodingJob(
					plan,
					{
						...context,
						profileSnapshot: { ...publicationProfile, artifactConstraints: [] },
					},
					deps,
				),
			).resolves.toMatchObject({ ok: false, code: "FILE_QC_UNAVAILABLE" });
			await expect(
				submitFileQcEncodingJob(plan, context, {
					...deps,
					createAdmittedJob: (data, admission) =>
						deps.createAdmittedJob(
							{
								...data,
								stepLog: initStepLog(compilePlan(data.plan)),
							},
							admission,
						),
				}),
			).resolves.toMatchObject({ ok: false, code: "FILE_QC_UNAVAILABLE" });
			expect(await a.encodingJob.count({ where })).toBe(0);
			expect(ids).toEqual([]);

			const submitted = await Promise.all([
				submitFileQcEncodingJob(plan, context, deps),
				submitFileQcEncodingJob(plan, context, deps),
			]);
			expect(submitted.filter((result) => result.ok)).toHaveLength(1);
			expect(submitted.filter((result) => !result.ok)).toMatchObject([
				{ code: "FILE_QC_UNAVAILABLE" },
			]);
			expect(ids).toHaveLength(1);
			expect(await a.encodingJob.count({ where })).toBe(1);

			const anotherStage = `${context.staging.object.key}/another-encoded.mp4`;
			await expect(
				a.encodingJob.create({
					data: {
						name: "Cross-role storage collision",
						status: "QUEUED",
						plan: JSON.parse(JSON.stringify(plan)),
						stepLog: [],
						fileQcPublicationPhase: "ADMITTED",
						fileQcPublicationContext: {
							...context,
							staging: {
								...context.staging,
								object: { ...context.staging.object, key: anotherStage },
							},
							destination: {
								...context.destination,
								object: context.staging.object,
							},
						},
					},
				}),
			).rejects.toThrow("EncodingJob_file_qc_publication_key_roles");

			// No Redis delivery was created. The committed row remains the recovery source.
			const [id] = ids;
			if (!id) throw new Error("The staged encoding was not admitted");
			const job = { id, organizationId: orgA };
			const recovery = { recoverStaging: true };
			const now = await a.$transaction(fileQcDatabaseTime);
			const old = new Date(now.getTime() - 60_000);
			const scheduled = expect.objectContaining({ id });
			await a.encodingJob.update({ where: { id }, data: { updatedAt: now } });
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.not.toContainEqual(scheduled);
			await a.encodingJob.update({ where: { id }, data: { updatedAt: old } });
			await expect(
				findRecoverableFileQcPublications(a),
			).resolves.not.toContainEqual(scheduled);
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.toContainEqual({
				...job,
				initialDelivery: true,
			});
			await expect(
				findRecoverableFileQcPublications(b, recovery),
			).resolves.not.toContainEqual(scheduled);

			let attemptClaimedAt = await claimFileQcPublicationAttempt(a, id);
			if (!attemptClaimedAt)
				throw new Error("The queued encoding could not be claimed");
			const running = await updateFileQcStagingAttempt(
				a,
				{ id, attemptClaimedAt },
				{
					data: { status: "RUNNING" },
					guard: {},
					release: false,
				},
			);
			if (!running?.attemptClaimedAt)
				throw new Error("The initial RUNNING write did not commit");
			await a.encodingJob.update({ where: { id }, data: { updatedAt: old } });
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.not.toContainEqual(scheduled);
			const expired = new Date(
				now.getTime() - ENCODING_ATTEMPT_LEASE_MS - 1_000,
			);
			await a.encodingJob.update({
				where: { id },
				data: { attemptClaimedAt: expired, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.toContainEqual(job);
			attemptClaimedAt = await claimFileQcPublicationAttempt(a, id);
			if (!attemptClaimedAt)
				throw new Error("Expected a pristine RUNNING recovery claim");
			const { stepLog } = await a.encodingJob.findUniqueOrThrow({
				where: { id },
			});
			const [first, ...remaining] = stepLog as Prisma.InputJsonObject[];
			if (first?.kind !== "CREATE_INPUT_S3")
				throw new Error("Expected the first staged input");
			const confirmed = [
				{
					...first,
					status: "DONE",
					resourceId: randomUUID(),
					finishedAt: now.toISOString(),
				},
				...remaining,
			];
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ id, attemptClaimedAt },
					{
						data: { stepLog: confirmed, doneSteps: 1 },
						guard: {},
						release: false,
					},
				),
			).resolves.toMatchObject({ attemptClaimedAt: expect.any(Date) });
			await a.encodingJob.update({
				where: { id },
				data: { attemptClaimedAt: expired, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.toContainEqual(job);
			await expect(
				recordAbandonedFileQcStagingFailure(
					a,
					id,
					"Late queue failure after the confirmed input",
				),
			).resolves.toBe(false);
			await expect(
				a.encodingJob.findUnique({ where: { id } }),
			).resolves.toMatchObject({
				status: "RUNNING",
				stepLog: confirmed,
				doneSteps: 1,
			});
			await expect(
				findRecoverableFileQcPublications(a, {
					...recovery,
					allowNewPromotion: false,
				}),
			).resolves.not.toContainEqual(scheduled);
			for (const unsafeJournal of [
				[{ ...first, status: "DONE" }, ...remaining],
				[
					first,
					...remaining.map((step, index) =>
						index === 0
							? { ...step, status: "DONE", resourceId: randomUUID() }
							: step,
					),
				],
				confirmed.map((step) =>
					step.kind === "START_ENCODING"
						? { ...step, startedAt: now.toISOString() }
						: step,
				),
			]) {
				await a.encodingJob.update({
					where: { id },
					data: { stepLog: unsafeJournal, updatedAt: old },
				});
				await expect(
					findRecoverableFileQcPublications(a, recovery),
				).resolves.not.toContainEqual(scheduled);
			}
			await a.encodingJob.update({
				where: { id },
				data: { stepLog: confirmed, updatedAt: old },
			});
			attemptClaimedAt = await claimFileQcPublicationAttempt(a, id);
			if (!attemptClaimedAt)
				throw new Error("Expected a confirmed prefix recovery claim");
			await a.encodingJob.update({
				where: { id },
				data: { cancelRequested: true, updatedAt: old },
			});
			await expect(
				findRecoverableFileQcPublications(a, recovery),
			).resolves.not.toContainEqual(scheduled);
			await expect(findTerminalFileQcPublicationIds(a, [id])).resolves.toEqual(
				[],
			);
			await expect(
				updateFileQcStagingAttempt(
					a,
					{ id, attemptClaimedAt },
					{
						data: { status: "CANCELED", fileQcPublicationPhase: "CANCELED" },
						guard: { cancelRequested: true },
						release: true,
					},
				),
			).resolves.toEqual({ attemptClaimedAt: null });
			await expect(
				findTerminalFileQcPublicationIds(a, [id, f.lease.id]),
			).resolves.toEqual([id]);
			await expect(findTerminalFileQcPublicationIds(b, [id])).resolves.toEqual(
				[],
			);
		}, 15_000);

		it("keeps leases paired and preserves review and series evidence boundaries", async () => {
			const qc = await a.fileQcJob.create({ data: jobData(credentialA) });
			const leaseToken = randomUUID();
			await expect(
				a.fileQcJob.update({
					where: { id: qc.id },
					data: { leaseToken },
				}),
			).rejects.toThrow("FileQcJob_lease_check");
			const leaseUntil = new Date("2030-01-01T00:00:00Z");
			await expect(
				a.fileQcJob.update({
					where: { id: qc.id },
					data: { leaseToken, leaseUntil, cancelRequestedAt: leaseUntil },
				}),
			).resolves.toMatchObject({
				leaseToken,
				leaseUntil,
				cancelRequestedAt: leaseUntil,
			});
			await expect(
				a.fileQcFinding.create({
					data: { ...findingData(qc.id), reviewStatus: "WAIVED" },
				}),
			).rejects.toThrow("FileQcFinding_waive_audit_check");
			await expect(
				a.fileQcFinding.create({
					data: {
						...findingData(qc.id),
						reviewStatus: "WAIVED",
						reviewNote: "Approved interval",
						reviewedBy: "user:fixture",
						reviewedAt: leaseUntil,
					},
				}),
			).resolves.toMatchObject({
				reviewStatus: "WAIVED",
				reviewedBy: "user:fixture",
			});
			const series = timeSeriesData(qc.id);
			await expect(a.fileQcTimeSeries.create({ data: series })).rejects.toThrow(
				"FileQcTimeSeries_samples_check",
			);
			await expect(
				a.fileQcTimeSeries.create({
					data: {
						...series,
						samplesJson: [-24],
						samplesGzip: new Uint8Array(gzipSync("[-24]")),
					},
				}),
			).rejects.toThrow("FileQcTimeSeries_samples_check");
			await expect(
				a.fileQcTimeSeries.create({
					data: { ...series, samplesJson: [-24] },
				}),
			).resolves.toMatchObject({ samplesJson: [-24] });
		});
	},
);
