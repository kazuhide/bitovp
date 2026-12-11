import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "../generated/client";
import { type AppPrismaClient, createPrismaClient } from "./client";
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
				await admin.organization.deleteMany({
					where: { id: { in: organizations } },
				});
			} finally {
				await app?.$disconnect();
				await admin?.$disconnect();
			}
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
