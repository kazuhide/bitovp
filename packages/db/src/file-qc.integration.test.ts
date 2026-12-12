import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
	type StandardFileQcProfile,
	verificationRequestSha256,
} from "@bitovp/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileQcJob, FileQcVerdict, Prisma } from "../generated/client";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
} from "./client";
import {
	createFileQcJob,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	type FileQcSourceIdentity,
	parseFileQcProfileSnapshot,
	prepareFileQcJobData,
} from "./file-qc-admission";
import {
	authorizeFileQcSpoolReclaim,
	claimFileQcJob,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	failFileQcJob,
	finalizeFastStructuralFileQcJob,
	finalizeFileQcJob,
	findClaimableFileQcJobs,
	pageClaimableFileQcJobs,
	renewFileQcLease,
	requestFileQcCancellation,
} from "./file-qc-jobs";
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
				await admin.fileQcJob.deleteMany({ where });
				await admin.qcProfile.deleteMany({ where });
				await admin.encodingJob.deleteMany({ where });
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

		it("serializes File QC admission and credential deletion in both lock orders", async () => {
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
							throw new Error(
								"Contender settled before its transaction started",
							);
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
			await expect(
				createFileQcJob(a, { ...request, compareKnownIntakeFindings: true }),
			).resolves.toMatchObject({
				job: { referenceSnapshot: { measurementSha256: updatedSha256 } },
			});

			await expect(
				reviewFileQcFinding(a, job.id, reportFinding.id, {
					actor,
					reviewStatus: "CONFIRMED",
					expectedReviewedAt: approved.reviewedAt,
					reason: "Intent could not be confirmed",
					confirmedIntentional: false,
				}),
			).resolves.toMatchObject({ confirmedIntentional: false });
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
