import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
	FEATURE_FLAGS_KEY,
	FILE_QC_ALGORITHM_VERSION,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	claimFileQcJob,
	createFileQcJob,
	createPrismaClient,
	createTenantPrismaClient,
	finalizeFastStructuralFileQcJob,
	finalizeFileQcJobWithReceipt,
	parseFileQcProfileSnapshot,
	persistFileQcShadowRun,
	reviewFileQcFinding,
	type UserRole,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as report } from "@/app/api/file-qc/jobs/[id]/report/route";
import { GET as detail } from "@/app/api/file-qc/jobs/[id]/route";
import { GET } from "@/app/api/file-qc/jobs/[id]/shadow/route";
import { reviewSummary } from "@/app/qc/files/[id]/review-summary";
import type { FileQcDetail } from "@/app/qc/files/file-qc-shared";
import { messagesFor } from "@/lib/i18n";
import {
	shadowDraft,
	shadowPayload,
} from "../../../../../packages/db/src/file-qc-shadow.fixture";

const context = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/context", () => ({ getServerContext: context }));

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

describe.runIf(Boolean(adminUrl && appUrl))(
	"File QC observation API in PostgreSQL",
	() => {
		const organizationId = randomUUID(),
			other = randomUUID();
		let admin: AppPrismaClient,
			runtime: AppPrismaClient,
			prisma: AppPrismaClient,
			foreign: AppPrismaClient;
		let credentialId: string;
		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(appUrl);
			await admin.organization.createMany({
				data: [organizationId, other].map((id) => ({
					id,
					slug: id,
					name: "File QC observation API",
				})),
			});
			prisma = createTenantPrismaClient(runtime, organizationId);
			foreign = createTenantPrismaClient(runtime, other);
			for (const client of [prisma, foreign])
				await client.appSetting.create({
					data: { key: FEATURE_FLAGS_KEY, value: { qcVmaf: true } },
				});
			credentialId = (
				await prisma.credential.create({
					data: {
						label: "QC source",
						provider: "AWS_S3",
						encryptedSecret: "unused",
					},
				})
			).id;
		});
		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId: { in: [organizationId, other] } };
				await admin.fileQcJob.deleteMany({ where });
				await admin.auditLog.deleteMany({ where });
				await admin.credential.deleteMany({ where });
				await admin.appSetting.deleteMany({ where });
				await admin.organization.deleteMany({
					where: { id: where.organizationId },
				});
			} finally {
				await runtime?.$disconnect();
				await admin?.$disconnect();
			}
		});
		function session(
			role: UserRole = "ADMIN",
			org: string = organizationId,
			isImpersonating = false,
		) {
			context.mockResolvedValue({
				prisma: org === organizationId ? prisma : foreign,
				tenant: { role, organizationId: org, isImpersonating },
			});
		}
		const sourceIdentity = { size: 42, versionId: "sample" };
		const source = {
			direction: "INTAKE" as const,
			namespaceId: "s3:aws",
			bucket: "media",
			objectKey: "sample.mov",
			sourceIdentity,
		};
		async function start(mode: "FULL" | "FAST_STRUCTURAL") {
			const { job } = await createFileQcJob(prisma, {
				...source,
				mode,
				credentialId,
				profileSnapshot: {
					formatVersion: 1,
					rules: { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" },
				},
			});
			const lease = await claimFileQcJob(prisma, {
				id: job.id,
				leaseMs: 30000,
			});
			if (!lease) throw new Error("Expected QC lease");
			return lease;
		}
		async function finish() {
			const lease = await start("FULL");
			const sha256 = "e".repeat(64);
			const identity = await finalizeFileQcJobWithReceipt(prisma, lease, {
				sourceIdentity,
				verdict: "PASS_WITH_WARNINGS",
				targetSha256: sha256,
				targetBytes: 42n,
				provenance: {
					target: {
						orgId: organizationId,
						credentialId,
						namespaceId: source.namespaceId,
						bucket: source.bucket,
						key: source.objectKey,
						objectVersion: verificationRequestSha256(sourceIdentity),
						sha256,
						profileDigest: parseFileQcProfileSnapshot(lease.profileSnapshot)
							.profileDigest,
						algorithmVersion: FILE_QC_ALGORITHM_VERSION,
					},
					runtime: {
						mediaInfoAvailable: true,
						ffmpegVersion: "9.1",
						ffprobeVersion: "9.1",
					},
				},
				structuralProbe: {
					video: [{ index: 0, attachedPicture: false }],
					audio: [],
					observedVideoTimeline: {
						clock: "FILTER_PRESENTATION",
						streamIndex: 0,
						timeBase: { num: 1, den: 24 },
						frameCount: 24,
						firstPts: 0,
						lastPts: 23,
						cadenceTicks: 1,
					},
				},
				signalSummary: {
					completed: true,
					progress: { ended: true },
					decodeErrors: { count: 0 },
					processErrors: { count: 0 },
					truncated: {
						stderrLines: 0,
						progressLines: 0,
						phaseLines: 0,
						intervals: 0,
						intervalEdges: 0,
						samples: 0,
						filterInstances: 0,
					},
					video: [
						{
							stream: 0,
							idet: [
								{
									counts: {
										tff: 0,
										bff: 0,
										progressive: 24,
										undetermined: 0,
										repeatNeither: 24,
										repeatTop: 0,
										repeatBottom: 0,
									},
								},
							],
							black: [{ startMs: 0, endMs: 750 }],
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
					audio: [],
				},
				findingCounts: { INFO: 0, WARN: 1, ERROR: 0, FATAL: 0 },
				findings: [
					{
						ruleId: "VIDEO_BLACK",
						category: "VIDEO_DEFECT",
						severity: "WARN",
						streamIndex: 0,
						startSec: 0,
						endSec: 0.75,
						message: "Black opening",
						measured: { seconds: 0.75 },
					},
				],
			});
			if (!identity) throw new Error("Expected committed QC receipt");
			return identity;
		}
		function get(id: string) {
			return GET(
				new Request(`http://localhost/api/file-qc/jobs/${id}/shadow`),
				{ params: Promise.resolve({ id }) },
			);
		}

		it("restricts observations to active administrators in the same organization with QC enabled", async () => {
			const identity = await finish();
			const { qcJobId: id } = identity;
			await persistFileQcShadowRun(prisma, identity, shadowDraft());
			for (const role of ["VIEWER", "OPERATOR"] as const) {
				session(role);
				expect((await get(id)).status).toBe(403);
			}
			session("ADMIN", organizationId, true);
			expect((await get(id)).status).toBe(403);
			session("ADMIN", other);
			expect((await get(id)).status).toBe(404);
			session();
			expect((await get("invalid")).status).toBe(400);
			expect((await get(randomUUID())).status).toBe(404);
			expect((await get(id)).status).toBe(200);
			await prisma.appSetting.update({
				where: { key: FEATURE_FLAGS_KEY },
				data: { value: { qcVmaf: false } },
			});
			try {
				expect((await get(id)).status).toBe(404);
			} finally {
				await prisma.appSetting.update({
					where: { key: FEATURE_FLAGS_KEY },
					data: { value: { qcVmaf: true } },
				});
			}
		});

		it("distinguishes missing full evidence and structural inspections from all five persisted states", async () => {
			session();
			const fast = await start("FAST_STRUCTURAL");
			const tools = { ffprobeVersion: "n9.1", mediaInfoVersion: "23.04" };
			expect(
				await finalizeFastStructuralFileQcJob(prisma, fast, {
					sourceIdentity,
					structuralProbe: {
						tools: { ...tools, mediaInfoAvailable: true },
						container: {
							formats: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
							durationMs: 1000,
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
						tools,
					},
				}),
			).toBe(true);
			expect(
				await prisma.fileQcJob.findUnique({
					where: { id: fast.id },
					select: { status: true, shadowRun: true },
				}),
			).toEqual({ status: "FINISHED", shadowRun: null });
			expect(await (await get(fast.id)).json()).toEqual({
				qcJobId: fast.id,
				persisted: false,
				status: "NOT_APPLICABLE",
				reason: "FAST_STRUCTURAL",
			});
			for (const status of [
				"COMPLETE",
				"TRUNCATED_AT_CAP",
				"INVALID_OR_INCOMPLETE",
				"NOT_APPLICABLE",
				"NOT_SUPPORTED_BUILD",
			] as const) {
				const identity = await finish();
				const { qcJobId } = identity;
				expect(await (await get(qcJobId)).json()).toEqual({
					qcJobId,
					persisted: false,
					status: "NOT_PERSISTED",
				});
				const draft = shadowDraft(status);
				await persistFileQcShadowRun(prisma, identity, draft);
				const response = await get(qcJobId);
				expect(response.status).toBe(200);
				expect(response.headers.get("cache-control")).toBe("private, no-store");
				const body = await response.json();
				expect(body).toMatchObject({
					qcJobId,
					status,
					persisted: true,
					shadowSchemaVer: 1,
					receipts: draft.receiptsJson,
					reconciliation: draft.reconciliationJson,
					byteStats: draft.byteStatsJson,
				});
				if (status === "COMPLETE") {
					expect(body.receipts.totalEmitted).toBe(0);
					expect(body.payloads).toEqual([shadowPayload(0)]);
				} else if (status === "TRUNCATED_AT_CAP") {
					expect(body.receipts.totalEmitted).toBe(1);
					expect(body.receipts.streams[0].parser_dropped).toBe(1);
				} else expect(body.receipts).not.toHaveProperty("totalEmitted");
				expect(JSON.stringify(body)).not.toContain("sample.mov");
				if (status === "NOT_SUPPORTED_BUILD") {
					await prisma.fileQcShadowRun.update({
						where: { qcJobId },
						data: { overallStatus: "NOT_APPLICABLE" },
					});
					expect(await (await get(qcJobId)).json()).toEqual({
						qcJobId,
						persisted: true,
						status: "INVALID_OR_INCOMPLETE",
						reason: "EVIDENCE_MISMATCH",
					});
				}
			}
		});

		it("returns verifiable compressed events privately and leaves detail, gate and report bytes unchanged", async () => {
			session();
			const identity = await finish();
			const { qcJobId: id } = identity;
			const url = `http://localhost/api/file-qc/jobs/${id}`;
			const params = Promise.resolve({ id });
			const readDetail = () => detail(new Request(url), { params });
			const open: FileQcDetail = await (await readDetail()).json();
			expect(open.stageGate).toBe("REVIEW_REQUIRED");
			const finding = open.findings[0];
			if (!finding) throw new Error("Missing warning");
			const approval = await reviewFileQcFinding(prisma, id, finding.id, {
				actor: "operator",
				reviewStatus: "CONFIRMED",
				confirmedIntentional: true,
				reason: "Intentional black opening",
				expectedReviewedAt: null,
			});
			expect(approval?.confirmedIntentional).toBe(true);
			const ordinary = async () => {
				const response = await readDetail();
				expect(response.status).toBe(200);
				const raw = await response.text();
				const job: FileQcDetail = JSON.parse(raw);
				expect(job.stageGate).toBe("PASSED");
				expect(job.findings[0]).toMatchObject({
					reviewStatus: "CONFIRMED",
					confirmedIntentional: true,
				});
				const html = (["ja", "en"] as const).map((lang) =>
					reviewSummary(
						lang,
						messagesFor(lang).fileQc,
						job,
						job.findings,
						null,
					),
				);
				const downloads = await Promise.all(
					["json", "pdf", "notice-en", "notice-ja"].map(async (format) => {
						const result = await report(
							new Request(`${url}/report?format=${format}`),
							{ params },
						);
						expect(result.status).toBe(200);
						return Buffer.from(await result.arrayBuffer()).toString("base64");
					}),
				);
				const reviewed = await prisma.fileQcFinding.findUnique({
					where: { id: finding.id },
				});
				expect(reviewed).toEqual(approval);
				return { raw, html, downloads, reviewed };
			};
			const before = await ordinary();
			const events = Array.from({ length: 500 }, (_, seq) => ({
				seq,
				kind: "vqc_black",
				feature: "a".repeat(48),
			}));
			const draft = shadowDraft("COMPLETE", [shadowPayload(0, events)]);
			await persistFileQcShadowRun(prisma, identity, draft);
			const body = await (await get(id)).json();
			expect(body.status).toBe("COMPLETE");
			expect(
				JSON.parse(
					gunzipSync(
						Buffer.from(body.payloads[0].eventsGzip, "base64"),
					).toString(),
				),
			).toEqual(events);
			expect(await ordinary()).toEqual(before);
			await prisma.fileQcShadowPayload.deleteMany({
				where: { shadowRun: { qcJobId: id } },
			});
			expect(await persistFileQcShadowRun(prisma, identity, draft)).toBe(
				"CONFLICT_EXISTING_RUN",
			);
			expect(await (await get(id)).json()).toEqual({
				qcJobId: id,
				persisted: true,
				status: "INVALID_OR_INCOMPLETE",
				reason: "EVIDENCE_MISMATCH",
			});
		});
	},
);
