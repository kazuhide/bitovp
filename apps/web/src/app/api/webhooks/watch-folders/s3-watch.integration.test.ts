import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEATURE_FLAGS_KEY } from "@bitovp/core";
import { samplePresetPlan } from "@bitovp/core/presets";
import {
	type AppPrismaClient,
	autoTriggerKey,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import {
	afterAll,
	assert,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	GET as previewReset,
	POST as reset,
} from "@/app/api/admin/reset/route";
import { POST as overrideQc } from "@/app/api/encoding-jobs/[id]/qc-override/route";
import { POST as retry } from "@/app/api/encoding-jobs/[id]/retry/route";
import { PATCH as editPreset } from "@/app/api/presets/[id]/route";
import { POST as retryMeasurement } from "@/app/api/vmaf-jobs/[id]/retry/route";
import { POST as startMeasurement } from "@/app/api/vmaf-jobs/route";
import { POST as issue } from "@/app/api/watch-rules/[id]/event-token/route";
import { POST as approve } from "@/app/api/watch-rules/[id]/objects/[objectId]/approve-revision/route";
import { POST as reArm } from "@/app/api/watch-rules/[id]/re-arm/route";
import { POST as replay } from "@/app/api/watch-rules/[id]/replay-event/route";
import { GET as revisions } from "@/app/api/watch-rules/[id]/revisions/route";
import {
	DELETE as remove,
	GET as ruleDetails,
	PATCH as updateRule,
} from "@/app/api/watch-rules/[id]/route";
import { POST as createRule } from "@/app/api/watch-rules/route";
import { disarmWatchFoldersForReset } from "@/lib/server/reset";
import { completeWatchSync } from "@/lib/watch/aws-route-sync";
import { blockedVmafFixture } from "@/test/blocked-vmaf";
import { POST as receive } from "./[organizationId]/[id]/route";

const scope = vi.hoisted(() => ({
	app: undefined as AppPrismaClient | undefined,
	prisma: undefined as AppPrismaClient | undefined,
	role: "OPERATOR",
	enqueue: vi.fn(),
	measure: vi.fn(),
	head: vi.fn(),
}));

vi.mock("@/lib/server/storage", async (original) => ({
	...(await original<typeof import("@/lib/server/storage")>()),
	browserForCredentialId: async () => ({ headObject: scope.head }),
}));

vi.mock("@/lib/server/queue", async (original) => ({
	...(await original<typeof import("@/lib/server/queue")>()),
	getOrchestratorQueue: () => ({ add: scope.enqueue }),
	getVmafQueue: () => ({ getJob: async () => null, add: scope.measure }),
}));

vi.mock("@bitovp/db", async (original) => {
	const db = await original<typeof import("@bitovp/db")>();
	return {
		...db,
		getIdentityPrisma: () => ({ organization: scope.app?.organization }),
		getTenantPrisma: (organizationId: string) => {
			if (!scope.app) throw new Error("Missing restricted PostgreSQL");
			return db.createTenantPrismaClient(scope.app, organizationId);
		},
	};
});
vi.mock("@/lib/server/context", async (original) => ({
	...(await original<typeof import("@/lib/server/context")>()),
	getServerContext: () => ({
		prisma: scope.prisma,
		tenant: {
			actor: "user:operator",
			role: scope.role,
			isImpersonating: false,
		},
	}),
}));

const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const orgId = randomUUID();
const otherOrgId = randomUUID();
const mainRecord = {
	eventVersion: "2.1",
	eventSource: "aws:s3",
	eventName: "ObjectCreated:CompleteMultipartUpload",
	s3: {
		bucket: { name: "source-bucket" },
		object: {
			key: "in%2F%E6%98%A0%E5%83%8F+clip%2B%2520.MP4",
			size: 2048,
			eTag: "abcdef-2",
			versionId: "sample-version",
			sequencer: "0001Af",
		},
	},
};

describe.runIf(appUrl && adminUrl)(
	"S3 webhook with restricted PostgreSQL",
	() => {
		let admin: AppPrismaClient;
		let prisma: AppPrismaClient;
		let credentialId: string;
		let presetId: string;
		let id: string;
		let token: string;
		const objects = new Map<string, { size: number; lastModified: string }>();

		function remember(key: string, size: number, mtime: number) {
			objects.set(key, { size, lastModified: new Date(mtime).toISOString() });
		}

		function issueRequest(rotate = false) {
			return issue(
				new Request("http://test/event-token", {
					method: "POST",
					body: JSON.stringify({ rotate }),
				}),
				{ params: Promise.resolve({ id }) },
			);
		}

		function send(body: unknown, organizationId = orgId, bearer = token) {
			return receive(
				new Request("http://test/s3-hook", {
					method: "POST",
					headers: { authorization: `Bearer ${bearer}` },
					body: JSON.stringify(body),
				}),
				{ params: Promise.resolve({ organizationId, id }) },
			);
		}

		function removeRule() {
			return remove(new Request("http://test/rule", { method: "DELETE" }), {
				params: Promise.resolve({ id }),
			});
		}

		async function expectHistoryProtected(jobId: string) {
			const code = "WATCH_S3_HANDOFF_PENDING";
			const receipt = await prisma.watchedObject.findFirstOrThrow({
				where: { watchRuleId: id, encodingJobId: jobId },
				select: { id: true, state: true },
			});
			const result = await removeRule();
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({ details: { code } });
			const prior = scope.role;
			scope.role = "ADMIN";
			try {
				const headers = { "x-bitovp-actor": "session" };
				const preview = await previewReset(
					new Request("http://test/reset?categories=watchFolderHistory", {
						headers,
					}),
				);
				expect(preview.status).toBe(200);
				expect(await preview.json()).toMatchObject({
					selectionBlocked: true,
					selectionBlocker: code,
				});
				const historyReset = await reset(
					new Request("http://test/reset", {
						method: "POST",
						headers,
						body: JSON.stringify({
							confirm: "RESET",
							categories: ["watchFolderHistory"],
						}),
					}),
				);
				expect(historyReset.status).toBe(409);
				expect(await historyReset.json()).toMatchObject({ details: { code } });
			} finally {
				scope.role = prior;
			}
			expect(
				await prisma.watchedObject.findUnique({ where: { id: receipt.id } }),
			).toMatchObject({ ...receipt, encodingJobId: jobId });
			expect(
				await prisma.watchRule.findUnique({ where: { id } }),
			).toMatchObject({ eventEnabled: true });
		}

		function retryJob(jobId: string) {
			return retry(new Request("http://test/retry", { method: "POST" }), {
				params: Promise.resolve({ id: jobId }),
			});
		}

		async function expectBlockedRetry(jobId: string, code: string) {
			const before = scope.enqueue.mock.calls.length;
			const response = await retryJob(jobId);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ details: { code } });
			expect(scope.enqueue).toHaveBeenCalledTimes(before);
			expect(
				await prisma.encodingJob.findUnique({ where: { id: jobId } }),
			).toMatchObject({ status: "ERROR", queueGeneration: 0 });
		}

		async function checkPollRetryOrder() {
			const poll = await prisma.watchRule.create({
				data: {
					name: randomUUID(),
					credentialId,
					presetId,
					bucket: "source-bucket",
					outputPrefixTemplate: "out/{uuid}",
					maxConcurrentJobs: 1,
				},
			});
			// Legacy re-arms created in the same millisecond, including a
			// nested attempt and another upload with a similar size:mtime.
			const createdAt = new Date();
			async function failed(contentId: string, objectKey = "in/sample.mp4") {
				const [size = 0, mtimeMs = 0] = (contentId.split("#", 1)[0] ?? "")
					.split(":")
					.map(Number);
				remember(objectKey, size, mtimeMs);
				const job = await prisma.encodingJob.create({
					data: {
						name: contentId,
						plan: {},
						status: "ERROR",
						createdBy: "worker:watch-sweep",
					},
				});
				await prisma.watchedObject.create({
					data: {
						watchRuleId: poll.id,
						objectKey,
						contentId,
						size: BigInt(size),
						mtimeMs,
						createdAt: new Date(createdAt.getTime() + mtimeMs),
						watchOutputPrefix: `out/${job.id}`,
						encodingJobId: job.id,
						state: "ERROR",
					},
				});
				return job.id;
			}
			await failed("10:1");
			const older = await failed("10:1#rearm-13");
			const latest = await failed("10:1#rearm-11#rearm-14");
			expect((await retryJob(older)).status).toBe(409);
			expect((await retryJob(latest)).status).toBe(200);
			await prisma.encodingJob.update({
				where: { id: latest },
				data: { status: "FINISHED", watchHandoff: null },
			});
			expect((await retryJob(older)).status).toBe(409);
			const ambiguous = await failed("10:1#rearm-12#rearm-14");
			expect((await retryJob(ambiguous)).status).toBe(409);
			const distinct = await failed("10:10");
			const stale = await failed("55:12", "in/changed.mp4");
			const root = await prisma.watchedObject.findFirstOrThrow({
				where: { encodingJobId: stale },
			});
			const rearmStale = () =>
				reArm(
					new Request("http://test/re-arm", {
						method: "POST",
						body: JSON.stringify({ objectId: root.id }),
					}),
					{ params: Promise.resolve({ id: poll.id }) },
				);
			// A migrated job without a usable plan cannot rule out a collision
			// with another key. An explicit, separate directory removes that
			// ambiguity without establishing anything about the current source.
			await prisma.watchedObject.update({
				where: { id: root.id },
				data: { watchOutputPrefix: null },
			});
			await expectBlockedRetry(stale, "WATCH_UPLOAD_CHANGED");
			await prisma.watchedObject.update({
				where: { id: root.id },
				data: { watchOutputPrefix: root.watchOutputPrefix },
			});
			// Replacement at storage before the next sweep.
			scope.head.mockResolvedValueOnce({
				size: 55,
				lastModified: new Date(13).toISOString(),
			});
			await expectBlockedRetry(stale, "WATCH_SOURCE_CHANGED");
			scope.head.mockResolvedValueOnce({
				size: 56,
				lastModified: new Date(12).toISOString(),
			});
			expect((await rearmStale()).status).toBe(409);
			// Even if storage looks like the old version again, the database
			// saw a different upload in the same millisecond or later.
			const changed = await prisma.watchedObject.create({
				data: {
					watchRuleId: poll.id,
					objectKey: root.objectKey,
					contentId: "56:12",
					size: 56n,
					mtimeMs: 12,
					createdAt: root.createdAt,
					state: "SEEN",
				},
			});
			await expectBlockedRetry(stale, "WATCH_SOURCE_CHANGED");
			for (const state of ["STABLE", "SKIPPED", "ERROR"] as const) {
				await prisma.watchedObject.update({
					where: { id: changed.id },
					data: { state, createdAt: new Date(root.createdAt.getTime() + 1) },
				});
				await expectBlockedRetry(stale, "WATCH_SOURCE_CHANGED");
				expect((await rearmStale()).status).toBe(409);
			}
			const finished = await submitWithoutRedis(changed.id);
			await prisma.encodingJob.update({
				where: { id: finished.id },
				data: { status: "FINISHED" },
			});
			await expectBlockedRetry(stale, "WATCH_SOURCE_CHANGED");
			// Another worker has reserved the sole slot. It stays occupied
			// across linking and the transition to a running, leased job.
			const reserved = await prisma.watchedObject.create({
				data: {
					watchRuleId: poll.id,
					objectKey: "in/other.mp4",
					contentId: "20:20",
					state: "SUBMITTED",
				},
			});
			await expectBlockedRetry(distinct, "WATCH_RULE_CAPACITY");
			const running = await submitWithoutRedis(reserved.id);
			await prisma.encodingJob.update({
				where: { id: running.id },
				data: { status: "RUNNING", attemptClaimedAt: new Date() },
			});
			await expectBlockedRetry(distinct, "WATCH_RULE_CAPACITY");
			await prisma.encodingJob.update({
				where: { id: running.id },
				data: { status: "AWAITING_QC", attemptClaimedAt: null },
			});
			await expectBlockedRetry(distinct, "WATCH_RULE_CAPACITY");
			await prisma.watchRule.update({
				where: { id: poll.id },
				data: { enabled: false, maxConcurrentJobs: 3 },
			});
			await expectBlockedRetry(distinct, "WATCH_RULE_DISABLED");
			await prisma.watchRule.update({
				where: { id: poll.id },
				data: { enabled: true },
			});
			expect((await retryJob(distinct)).status).toBe(200);
			// An ERROR receipt with a retried QUEUED job and a SUBMITTED
			// receipt awaiting QC both exclude newer uploads by key.
			await expectBlockedRetry(await failed("10:11"), "WATCH_OBJECT_BUSY");
			await expectBlockedRetry(
				await failed("20:21", "in/other.mp4"),
				"WATCH_OBJECT_BUSY",
			);
			const third = await failed("30:1", "in/third.mp4");
			const fourth = await failed("40:1", "in/fourth.mp4");
			const before = scope.enqueue.mock.calls.length;
			const attempts = await Promise.all([retryJob(third), retryJob(fourth)]);
			expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
			expect(scope.enqueue).toHaveBeenCalledTimes(before + 1);
			expect(
				await attempts.find(({ status }) => status === 409)?.json(),
			).toMatchObject({
				details: { code: "WATCH_RULE_CAPACITY" },
			});
		}

		function submitWithoutRedis(objectId: string) {
			return prisma.$transaction(async (tx) => {
				const job = await tx.encodingJob.create({
					data: {
						name: "Watch handoff",
						plan: {},
						status: "QUEUED",
						createdBy: "worker:watch-sweep",
					},
				});
				await tx.watchedObject.update({
					where: { id: objectId },
					data: {
						state: "SUBMITTED",
						encodingJobId: job.id,
						watchOutputPrefix: `out/${job.id}`,
					},
				});
				return job;
			});
		}

		async function checkFinishedMeasurementOwnership() {
			const rule = await prisma.watchRule.create({
				data: {
					name: randomUUID(),
					credentialId,
					presetId,
					bucket: "source-bucket",
					outputPrefixTemplate: "out/{basename}",
					maxConcurrentJobs: 1,
				},
			});
			const { plan } = blockedVmafFixture();
			const makeJob = () =>
				prisma.encodingJob.create({
					data: {
						name: "Finished Watch upload",
						plan,
						status: "FINISHED",
						queueGeneration: 4,
						createdBy: "legacy-operator",
					},
				});
			const job = await makeJob();
			const key = "in/unchanged.mp4";
			remember(key, 100, 1);
			const receipt = await prisma.watchedObject.create({
				data: {
					watchRuleId: rule.id,
					objectKey: key,
					contentId: "100:1",
					size: 100n,
					mtimeMs: 1,
					state: "ERROR",
					encodingJobId: job.id,
				},
			});
			const arm = (objectId: string) =>
				reArm(
					new Request("http://test/re-arm", {
						method: "POST",
						body: JSON.stringify({ objectId }),
					}),
					{ params: Promise.resolve({ id: rule.id }) },
				);
			const lab = (encodingJobId: string, kind?: "BANDING") =>
				startMeasurement(
					new Request("http://test/lab", {
						method: "POST",
						body: JSON.stringify({ encodingJobId, kind }),
					}),
				);
			const retry = (id: string) =>
				retryMeasurement(new Request("http://test/retry", { method: "POST" }), {
					params: Promise.resolve({ id }),
				});
			const failed = await prisma.vmafJob.create({
				data: {
					encodingJobId: job.id,
					mode: "VOD",
					model: "vmaf_v0.6.1",
					status: "ERROR",
					triggerKey: autoTriggerKey(job.id),
				},
			});
			// A FINISHED encoding can still have an active measurement. The
			// rule cannot reuse that output while either run reads it.
			async function protect(response: Response) {
				expect(response.status).toBe(201);
				const { id } = await response.json();
				for (const status of ["PENDING", "RUNNING"] as const) {
					if (status === "RUNNING")
						await prisma.vmafJob.update({ where: { id }, data: { status } });
					const blocked = await arm(receipt.id);
					expect(blocked.status).toBe(409);
					expect(await blocked.json()).toMatchObject({
						details: { code: "WATCH_OBJECT_BUSY" },
					});
				}
				await prisma.vmafJob.update({
					where: { id },
					data: { status: "ERROR" },
				});
				return id;
			}
			const automatic = await protect(await retry(failed.id));
			const manual = await protect(await lab(job.id, "BANDING"));
			const rearmed = await arm(receipt.id);
			expect(rearmed.status).toBe(201);
			const objectId = (await rearmed.json()).id;
			const replacement = await makeJob();
			const nextReceipt = await prisma.watchedObject.update({
				where: { id: objectId },
				data: {
					encodingJobId: replacement.id,
					state: "SUBMITTED",
					// Legacy re-arms can share the original receipt's timestamp.
					createdAt: receipt.createdAt,
				},
			});
			const count = scope.measure.mock.calls.length;
			for (const response of [
				await retry(automatic),
				await retry(manual),
				await lab(job.id),
				await lab(job.id, "BANDING"),
			]) {
				expect(response.status).toBe(409);
				expect(await response.json()).toMatchObject({
					details: { code: "WATCH_UPLOAD_CHANGED" },
				});
			}
			expect(scope.measure).toHaveBeenCalledTimes(count);
			expect(
				await prisma.vmafJob.findUnique({ where: { id: automatic } }),
			).toMatchObject({ triggerKey: autoTriggerKey(job.id), status: "ERROR" });
			expect(
				await prisma.encodingJob.findUnique({ where: { id: job.id } }),
			).toMatchObject({
				createdBy: "legacy-operator",
				queueGeneration: 4,
				status: "FINISHED",
			});
			// A same-time peer with the same final suffix has no proven order.
			const peer = await prisma.watchedObject.create({
				data: {
					watchRuleId: rule.id,
					objectKey: key,
					contentId: nextReceipt.contentId.replace(
						"#rearm-",
						"#rearm-0#rearm-",
					),
					state: "ERROR",
					createdAt: nextReceipt.createdAt,
					size: 100n,
					mtimeMs: 1,
				},
			});
			expect((await lab(replacement.id, "BANDING")).status).toBe(409);
			await prisma.watchedObject.delete({ where: { id: peer.id } });
			const current = await lab(replacement.id);
			expect(current.status).toBe(201);
			await prisma.vmafJob.update({
				where: { id: (await current.json()).id },
				data: { status: "ERROR" },
			});
			// Both operations target the latest receipt; the one that takes
			// the rule first reserves the key and the other observes it.
			const race = await Promise.all([
				lab(replacement.id, "BANDING"),
				arm(objectId),
			]);
			expect(race.map((result) => result.status).sort()).toEqual([201, 409]);
			expect(scope.measure).toHaveBeenCalledTimes(
				count + 1 + Number(race[0].ok),
			);
		}

		async function checkWatchQcAndDeletion() {
			const rule = await prisma.watchRule.create({
				data: {
					name: randomUUID(),
					credentialId,
					presetId,
					bucket: "source-bucket",
					outputPrefixTemplate: "out/{uuid}",
				},
			});
			const { plan, steps } = blockedVmafFixture();
			async function original(status: "QC_FAILED" | "ERROR") {
				// Legacy Watch jobs can be attributed to an operator or have
				// no creator. Only the receipt establishes their provenance.
				const job = await prisma.encodingJob.create({
					data: {
						name: status,
						plan,
						stepLog: JSON.parse(JSON.stringify(steps)),
						status,
						createdBy: status === "ERROR" ? null : "legacy-operator",
					},
				});
				const receipt = await prisma.watchedObject.create({
					data: {
						watchRuleId: rule.id,
						objectKey: `in/${status}.mp4`,
						contentId: "100:1",
						size: 100n,
						mtimeMs: 1,
						state: status === "QC_FAILED" ? "SUBMITTED" : "ERROR",
						encodingJobId: job.id,
					},
				});
				remember(receipt.objectKey, 100, 1);
				const arm = () =>
					reArm(
						new Request("http://test/re-arm", {
							method: "POST",
							body: JSON.stringify({ objectId: receipt.id }),
						}),
						{ params: Promise.resolve({ id: rule.id }) },
					);
				return { job, arm };
			}
			const qc = await original("QC_FAILED");
			const override = () =>
				overrideQc(new Request("http://test/qc-override", { method: "POST" }), {
					params: Promise.resolve({ id: qc.job.id }),
				});
			const measure = (id: string) =>
				retryMeasurement(
					new Request("http://test/measure", { method: "POST" }),
					{ params: Promise.resolve({ id }) },
				);
			const report = await prisma.vmafJob.create({
				data: {
					encodingJobId: qc.job.id,
					mode: "VOD",
					model: "vmaf_v0.6.1",
					status: "ERROR",
					triggerKey: autoTriggerKey(qc.job.id),
				},
			});
			const beforeHeads = scope.head.mock.calls.length;
			scope.head.mockResolvedValueOnce({
				size: 100,
				lastModified: new Date(9).toISOString(),
			});
			const stale = await measure(report.id);
			expect(stale.status).toBe(409);
			expect(await stale.json()).toMatchObject({
				details: { code: "WATCH_SOURCE_CHANGED" },
			});
			expect(scope.measure).not.toHaveBeenCalled();
			expect(
				await prisma.vmafJob.findUnique({ where: { id: report.id } }),
			).toMatchObject({
				triggerKey: autoTriggerKey(qc.job.id),
				status: "ERROR",
			});
			expect(
				await prisma.encodingJob.findUnique({ where: { id: qc.job.id } }),
			).toMatchObject({ status: "QC_FAILED", queueGeneration: 0 });
			const superseding = await prisma.watchedObject.create({
				data: {
					watchRuleId: rule.id,
					objectKey: "in/QC_FAILED.mp4",
					contentId: "110:2",
					size: 110n,
					mtimeMs: 2,
					state: "ERROR",
					createdAt: new Date(Date.now() + 1000),
				},
			});
			const refusedOverride = await override();
			expect(scope.head).toHaveBeenCalledTimes(beforeHeads + 1);
			for (const response of [refusedOverride, await measure(report.id)]) {
				expect(response.status).toBe(409);
				expect(await response.json()).toMatchObject({
					details: { code: "WATCH_SOURCE_CHANGED" },
				});
			}
			await prisma.watchedObject.delete({ where: { id: superseding.id } });
			const resumed = await measure(report.id);
			expect(resumed.status).toBe(201);
			expect(scope.measure).toHaveBeenCalledOnce();
			expect(scope.head).toHaveBeenCalledTimes(beforeHeads + 3);
			expect(
				await prisma.encodingJob.findUnique({ where: { id: qc.job.id } }),
			).toMatchObject({
				status: "AWAITING_QC",
				queueGeneration: 1,
				watchContinuationId: null,
			});
			expect((await qc.arm()).status).toBe(409);
			const replacement = (await resumed.json()).id;
			await prisma.vmafJob.update({
				where: { id: replacement },
				data: { status: "ERROR" },
			});
			await prisma.encodingJob.update({
				where: { id: qc.job.id },
				data: { status: "QC_FAILED" },
			});
			expect((await qc.arm()).status).toBe(201);
			const failed = await original("ERROR");
			const armed = await failed.arm();
			expect(armed.status).toBe(201);
			const successor = await submitWithoutRedis((await armed.json()).id);
			await prisma.encodingJob.update({
				where: { id: successor.id },
				data: { status: "FINISHED" },
			});
			const before = scope.enqueue.mock.calls.length;
			async function checkBlocked(code: string) {
				await expectBlockedRetry(failed.job.id, code);
				for (const response of [await override(), await measure(replacement)]) {
					expect(response.status).toBe(409);
					expect(await response.json()).toMatchObject({ details: { code } });
				}
				expect(scope.enqueue).toHaveBeenCalledTimes(before);
				expect(scope.measure).toHaveBeenCalledOnce();
				expect(
					await prisma.encodingJob.findUnique({ where: { id: qc.job.id } }),
				).toMatchObject({
					status: "QC_FAILED",
					qcOverriddenAt: null,
					queueGeneration: 1,
				});
			}
			await checkBlocked("WATCH_UPLOAD_CHANGED");
			const deleted = await remove(
				new Request("http://test/rule", { method: "DELETE" }),
				{ params: Promise.resolve({ id: rule.id }) },
			);
			expect(deleted.status).toBe(200);
			await checkBlocked("WATCH_RECEIPT_MISSING");
			for (const { job } of [failed, qc]) {
				expect(
					await prisma.encodingJob.findUnique({ where: { id: job.id } }),
				).toMatchObject({
					organizationId: orgId,
					createdBy: job.createdBy,
					watchSourceDetached: true,
				});
			}
		}

		beforeAll(async () => {
			for (const value of [appUrl, adminUrl]) {
				if (!value) throw new Error("Missing isolated test database");
				const url = new URL(value);
				if (
					!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
					!/^\/bitovp_integration_[a-f0-9]{32}$/.test(url.pathname)
				) {
					throw new Error(
						"S3 webhook tests require dedicated loopback PostgreSQL",
					);
				}
			}
			admin = createPrismaClient(adminUrl);
			scope.app = createPrismaClient(appUrl);
			prisma = createTenantPrismaClient(scope.app, orgId);
			scope.prisma = prisma;
			await admin.organization.createMany({
				data: [orgId, otherOrgId].map((org) => ({
					id: org,
					name: "S3 event test",
					slug: org,
				})),
			});
			await prisma.appSetting.create({
				data: { key: FEATURE_FLAGS_KEY, value: { qcVmaf: true } },
			});
			({ id: credentialId } = await prisma.credential.create({
				data: {
					provider: "AWS_S3",
					label: "S3 fixture",
					encryptedSecret: "fixture",
				},
			}));
			({ id: presetId } = await prisma.preset.create({
				data: { kind: "FULL_PLAN", name: "S3 fixture", body: {} },
			}));
		});

		beforeEach(async () => {
			scope.role = "OPERATOR";
			scope.head.mockReset();
			scope.measure.mockReset();
			({ id } = await prisma.watchRule.create({
				data: {
					name: randomUUID(),
					credentialId,
					presetId,
					bucket: "source-bucket",
					prefix: "in/",
					extensions: ["mp4"],
					outputPrefixTemplate: "out/{uuid}",
					triggerMode: "AWS_S3_EVENT",
					enabled: false,
					eventEnabled: true,
				},
			}));
			const response = await issueRequest();
			expect(response.status).toBe(201);
			expect(response.headers.get("cache-control")).toContain("no-store");
			({ token } = await response.json());
		});

		afterAll(async () => {
			vi.unstubAllEnvs();
			try {
				if (!admin) return;
				// Resolve synthetic work before removing the automatic verdicts
				// and linked receipts from this isolated tenant.
				await prisma?.vmafJob.updateMany({
					where: { status: { in: ["PENDING", "RUNNING"] } },
					data: { status: "ERROR" },
				});
				await prisma?.encodingJob.updateMany({
					data: {
						status: "FINISHED",
						attemptClaimedAt: null,
						watchHandoff: null,
						watchContinuationId: null,
					},
				});
				await prisma?.vmafJob.deleteMany();
				await prisma?.appSetting.deleteMany();
				await prisma?.encodingJob.deleteMany();
				await prisma?.watchRule.deleteMany();
				await prisma?.preset.deleteMany();
				await prisma?.credential.deleteMany();
				await admin.organization.deleteMany({
					where: { id: { in: [orgId, otherOrgId] } },
				});
			} finally {
				await scope.app?.$disconnect();
				await admin?.$disconnect();
			}
		});

		it("requires redetection consent after clearing history even for already paused polling and event rules", async () => {
			assert(scope.app);
			const tenant = createTenantPrismaClient(scope.app, otherOrgId);
			const patch = (
				ruleId: string,
				enabled: boolean,
				acknowledgeRedetection?: true,
			) =>
				updateRule(
					new Request("http://test/rule", {
						method: "PATCH",
						body: JSON.stringify({ enabled, acknowledgeRedetection }),
					}),
					{ params: Promise.resolve({ id: ruleId }) },
				);
			scope.prisma = tenant;
			scope.role = "ADMIN";
			try {
				await tenant.appSetting.create({
					data: { key: FEATURE_FLAGS_KEY, value: { qcVmaf: true } },
				});
				const job = await tenant.encodingJob.create({
					data: {
						name: "Already encoded",
						plan: blockedVmafFixture().plan,
						status: "FINISHED",
						queueGeneration: 7,
						createdBy: null,
					},
				});
				let restorePreset: (() => Promise<unknown>) | undefined;
				const rules = [];
				for (const provider of [
					"AZURE_BLOB",
					"AWS_S3",
					"GCS_SERVICE_ACCOUNT",
				] as const) {
					const azureAccountName = provider === "AZURE_BLOB" ? "sample" : null;
					const credential = await tenant.credential.create({
						data: {
							label: provider,
							provider,
							encryptedSecret: "fixture",
							config: azureAccountName ? { accountName: azureAccountName } : {},
						},
					});
					// Re-enabling also revalidates the current preset against its provider.
					const storage = {
						credentialId: credential.id,
						...(provider === "AZURE_BLOB"
							? { kind: "AZURE", container: "source-bucket" }
							: {
									kind: provider === "AWS_S3" ? "S3" : "GCS_SERVICE_ACCOUNT",
									bucket: "source-bucket",
								}),
					};
					const body = {
						...samplePresetPlan("fixed-bitrate-hls-on-aws"),
						inputs: [{ ...storage, key: "main" }],
						outputs: [{ ...storage, key: "origin" }],
					};
					const preset = await tenant.preset.create({
						data: { kind: "FULL_PLAN", name: provider, body },
					});
					if (provider === "AWS_S3") {
						// Simulate a preset saved before SFTP output was retired.
						const where = { id: preset.id };
						await tenant.preset.update({
							where,
							data: {
								body: {
									...body,
									outputs: [
										{
											key: "origin",
											kind: "SFTP",
											credentialId: credential.id,
										},
									],
								},
							},
						});
						restorePreset = () =>
							tenant.preset.update({ where, data: { body } });
					}
					const base = {
						credentialId: credential.id,
						presetId: preset.id,
						azureAccountName,
						outputPrefixTemplate: "out/{uuid}",
						bucket: "source-bucket",
						prefix: "in/",
						enabled: false,
					};
					const poll = await tenant.watchRule.create({
						data: { ...base, name: provider, scanCursor: "page-2" },
					});
					rules.push(poll);
					await tenant.watchedObject.create({
						data: {
							watchRuleId: poll.id,
							objectKey: "in/archive.mp4",
							contentId: "100:1",
							size: 100n,
							mtimeMs: 1,
							state: "SUBMITTED",
							encodingJobId: job.id,
						},
					});
					if (provider === "AWS_S3") {
						for (const eventEnabled of [true, false])
							rules.push(
								await tenant.watchRule.create({
									data: {
										...base,
										name: eventEnabled ? "active-event" : "paused-event",
										triggerMode: "AWS_S3_EVENT",
										eventEnabled,
										s3EventTokenHash: "a".repeat(64),
									},
								}),
							);
					}
				}
				const response = await reset(
					new Request("http://test/reset", {
						method: "POST",
						headers: { "x-bitovp-actor": "session" },
						body: JSON.stringify({
							confirm: "RESET",
							categories: ["watchFolderHistory"],
						}),
					}),
				);
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					disabledWatchFolders: [{ name: "active-event" }],
				});
				expect(await tenant.watchedObject.count()).toBe(0);
				expect(await tenant.encodingJob.count()).toBe(1);
				expect(
					await tenant.encodingJob.findUnique({ where: { id: job.id } }),
				).toMatchObject({
					organizationId: otherOrgId,
					createdBy: null,
					status: "FINISHED",
					queueGeneration: 7,
					watchSourceDetached: true,
				});
				// A detached reference may not be silently replaced on either
				// Lab submission or retry. Standalone CAMBI reads only outputs.
				const measure = (kind?: "BANDING") =>
					startMeasurement(
						new Request("http://test/measure", {
							method: "POST",
							body: JSON.stringify({ encodingJobId: job.id, kind }),
						}),
					);
				const retryReport = (id: string) =>
					retryMeasurement(
						new Request("http://test/retry-measurement", { method: "POST" }),
						{
							params: Promise.resolve({ id }),
						},
					);
				const prior = await tenant.vmafJob.create({
					data: {
						mode: "VOD",
						model: "vmaf_v0.6.1",
						encodingJobId: job.id,
						status: "ERROR",
						triggerKey: autoTriggerKey(job.id),
					},
				});
				for (const response of [await measure(), await retryReport(prior.id)]) {
					expect(response.status).toBe(409);
					expect(await response.json()).toMatchObject({
						details: { code: "WATCH_RECEIPT_MISSING" },
					});
				}
				expect(scope.measure).not.toHaveBeenCalled();
				expect(
					await tenant.vmafJob.findUnique({ where: { id: prior.id } }),
				).toMatchObject({
					triggerKey: autoTriggerKey(job.id),
					status: "ERROR",
				});
				const banding = await measure("BANDING");
				expect(banding.status).toBe(201);
				const reportId = (await banding.json()).id;
				await tenant.vmafJob.update({
					where: { id: reportId },
					data: { status: "ERROR" },
				});
				expect((await retryReport(reportId)).status).toBe(201);
				expect(scope.measure).toHaveBeenCalledTimes(2);
				expect(scope.head).not.toHaveBeenCalled();
				const reports = await tenant.vmafJob.findMany({
					where: { encodingJobId: job.id, model: "CAMBI" },
				});
				expect(reports).toHaveLength(2);
				for (const report of reports)
					expect(report.params).toMatchObject({
						kind: "BANDING",
						watchParentStatus: "FINISHED",
						watchQueueGeneration: 7,
					});
				for (const rule of rules) {
					const where = { id: rule.id };
					const poll = rule.triggerMode === "POLL";
					// Neither pausing again nor an acknowledgement without enabling
					// may consume the reset marker.
					expect((await patch(rule.id, false, true)).status).toBe(200);
					expect((await patch(rule.id, true)).status, rule.name).toBe(409);
					expect(await tenant.watchRule.findUnique({ where })).toMatchObject({
						enabled: false,
						eventEnabled: false,
						scanCursor: null,
						s3EventTokenHash: null,
						disarmedByResetAt: expect.any(Date),
						azureAccountName: rule.azureAccountName,
					});
					if (rule.name === "AWS_S3") {
						assert(restorePreset);
						expect((await patch(rule.id, true, true)).status).toBe(422);
						expect(await tenant.watchRule.findUnique({ where })).toMatchObject({
							enabled: false,
							disarmedByResetAt: expect.any(Date),
						});
						await restorePreset();
					}
					expect((await patch(rule.id, true, true)).status).toBe(200);
					expect(await tenant.watchRule.findUnique({ where })).toMatchObject({
						enabled: poll,
						eventEnabled: !poll,
						disarmedByResetAt: null,
						s3EventTokenHash: null,
						azureAccountName: rule.azureAccountName,
					});
				}
				// The event rule belonging to the other tenant remains armed.
				expect(
					await prisma.watchRule.findUnique({ where: { id } }),
				).toMatchObject({
					eventEnabled: true,
					disarmedByResetAt: null,
					s3EventTokenHash: expect.any(String),
				});
			} finally {
				scope.prisma = prisma;
				scope.role = "OPERATOR";
				await tenant.vmafJob.updateMany({
					where: { status: "PENDING" },
					data: { status: "ERROR" },
				});
				await tenant.vmafJob.deleteMany();
				await tenant.appSetting.deleteMany();
				await tenant.watchRule.deleteMany();
				await tenant.encodingJob.deleteMany();
				await tenant.credential.deleteMany();
				await tenant.preset.deleteMany();
				await tenant.auditLog.deleteMany();
			}
		});

		it.each([
			"GCS_PUBSUB",
			"AZURE_EVENT_GRID",
		] as const)("binds %s to the selected source and accepts an upload only once", async (triggerMode) => {
			const azure = triggerMode === "AZURE_EVENT_GRID";
			const credential = await prisma.credential.create({
				data: {
					provider: azure ? "AZURE_BLOB" : "GCS_SERVICE_ACCOUNT",
					config: azure ? { accountName: "sample" } : {},
					label: randomUUID(),
					encryptedSecret: "fixture",
				},
			});
			await prisma.watchRule.update({
				where: { id },
				data: {
					credentialId: credential.id,
					azureAccountName: azure ? "sample" : null,
					triggerMode,
					s3EventTokenHash: null,
				},
			});
			({ token } = await (await issueRequest()).json());
			const name = "in/映像+%20.mp4";
			const bucket = "source-bucket";
			const generation = "1724800000000000";
			const metadata = {
				kind: "storage#object",
				name,
				bucket,
				generation,
				size: "2048",
			};
			const gcs = {
				type: "google.cloud.pubsub.topic.v1.messagePublished",
				source: "//pubsub.googleapis.com/projects/fixture/topics/events",
				data: {
					message: {
						attributes: {
							eventType: "OBJECT_FINALIZE",
							payloadFormat: "JSON_API_V1",
							bucketId: bucket,
							objectId: name,
							objectGeneration: generation,
						},
						data: Buffer.from(JSON.stringify(metadata)).toString("base64"),
					},
				},
			};
			function blob(account: string) {
				const encoded = name.split("/").map(encodeURIComponent).join("/");
				return {
					topic:
						"/subscriptions/79c83f63-660f-4f68-bb3d-3953c993bdbf/resourceGroups/sample/providers/Microsoft.Storage/storageAccounts/" +
						account,
					eventType: "Microsoft.Storage.BlobCreated",
					subject: `/blobServices/default/containers/${bucket}/blobs/${encoded}`,
					data: {
						api: "PutBlockList",
						blobType: "BlockBlob",
						contentLength: 2048,
						eTag: "0x123",
						versionId: "2026-12-13T09:14:08.0000000Z",
						url:
							"https://" +
							account +
							".blob.core.windows.net/" +
							bucket +
							"/" +
							encoded,
					},
				};
			}
			const event = azure ? blob("sample") : gcs;
			expect((await send({ Records: [mainRecord] })).status).toBe(400);
			expect((await send(event, otherOrgId)).status).toBe(404);
			if (azure) {
				expect(await (await send(blob("otheraccount"))).json()).toEqual({
					accepted: 0,
				});
				expect(
					(await send({ ...blob("otheraccount"), data: blob("sample").data }))
						.status,
				).toBe(400);
			} else {
				const mismatched = structuredClone(gcs);
				mismatched.data.message.attributes.objectGeneration = "123";
				expect((await send(mismatched)).status).toBe(400);
			}
			expect(await (await send(event)).json()).toEqual({ accepted: 1 });
			expect(await (await send(event)).json()).toEqual({ accepted: 0 });
			const row = await prisma.watchedObject.findFirstOrThrow({
				where: { watchRuleId: id },
			});
			expect(row).toMatchObject({
				objectKey: name,
				state: "STABLE",
				size: 2048n,
			});
			expect(row.s3Event).toEqual(
				azure
					? {
							provider: "AZURE_BLOB",
							accountName: "sample",
							etag: "0x123",
							versionId: blob("sample").data.versionId,
						}
					: { provider: "GCS_SERVICE_ACCOUNT", generation },
			);
			// Keep the exact string for a generation beyond safe JS integers.
			// Only full-reference downloads require the SDK to pin it numerically.
			if (!azure) {
				const next = structuredClone(gcs);
				const name = "in/large-generation.mp4";
				const generation = "123456789012345678";
				next.data.message.attributes.objectId = name;
				next.data.message.attributes.objectGeneration = generation;
				next.data.message.data = Buffer.from(
					JSON.stringify({ ...metadata, name, generation }),
				).toString("base64");
				expect(await (await send(next)).json()).toEqual({ accepted: 1 });
				expect(
					(
						await prisma.watchedObject.findFirstOrThrow({
							where: { watchRuleId: id, objectKey: name },
						})
					).s3Event,
				).toEqual({ provider: "GCS_SERVICE_ACCOUNT", generation });
			}
			const { plan, steps } = blockedVmafFixture();
			const job = await prisma.encodingJob.create({
				data: {
					name: triggerMode,
					status: "QC_FAILED",
					createdBy: "worker:watch-sweep",
					plan,
					stepLog: JSON.parse(JSON.stringify(steps)),
				},
			});
			await prisma.watchedObject.update({
				where: { id: row.id },
				data: { state: "SUBMITTED", encodingJobId: job.id },
			});
			const report = await prisma.vmafJob.create({
				data: {
					encodingJobId: job.id,
					mode: "VOD",
					model: "vmaf_v0.6.1",
					status: "ERROR",
					triggerKey: autoTriggerKey(job.id),
				},
			});
			const measure = () =>
				retryMeasurement(
					new Request("http://test/measure", { method: "POST" }),
					{ params: Promise.resolve({ id: report.id }) },
				);
			const current = azure
				? {
						size: 2048,
						etag: '"0x123"',
						versionId: blob("sample").data.versionId,
					}
				: { size: 2048, generation };
			const changes = azure
				? [{ versionId: "another" }, { etag: "0xdead" }]
				: [{ generation: "1724800000000001" }];
			for (const alteration of changes) {
				scope.head.mockResolvedValueOnce({ ...current, ...alteration });
				const changed = await measure();
				expect(changed.status).toBe(409);
				expect(await changed.json()).toMatchObject({
					details: { code: "WATCH_SOURCE_CHANGED" },
				});
				expect(scope.measure).not.toHaveBeenCalled();
			}
			scope.head.mockResolvedValueOnce(current);
			const started = await measure();
			expect(started.status).toBe(201);
			const activeId = (await started.json()).id;
			expect(scope.measure).toHaveBeenCalledOnce();
			expect(
				await prisma.encodingJob.findUnique({ where: { id: job.id } }),
			).toMatchObject({ status: "AWAITING_QC", queueGeneration: 1 });
			await prisma.encodingJob.update({
				where: { id: job.id },
				data: { status: "FINISHED" },
			});
			// An otherwise finished encoding can still have a pending or
			// running full-reference report. It needs the original upload.
			expect(
				await prisma.vmafJob.findUnique({ where: { id: activeId } }),
			).toMatchObject({ status: "PENDING" });
			await expectHistoryProtected(job.id);
			await prisma.vmafJob.update({
				where: { id: activeId },
				data: { status: "RUNNING" },
			});
			await expectHistoryProtected(job.id);
			await prisma.vmafJob.update({
				where: { id: activeId },
				data: { status: "FINISHED" },
			});
			if (azure) {
				await prisma.credential.update({
					where: { id: credential.id },
					data: { config: { accountName: "otheraccount" } },
				});
				expect((await send(blob("otheraccount"))).status).toBe(409);
			}
			await prisma.watchRule.update({
				where: { id },
				data: { eventEnabled: false },
			});
			expect((await send(event)).status).toBe(409);
			expect((await removeRule()).status).toBe(200);
		});

		it("persists one upload under concurrent duplicate delivery and filters by storage scope", async () => {
			const record = (key: string, bucket = "source-bucket") => ({
				...mainRecord,
				s3: {
					bucket: { name: bucket },
					object: { ...mainRecord.s3.object, key },
				},
			});
			const batch = {
				Records: [
					mainRecord,
					record("in/name.txt"),
					record("in-other/name.mp4"),
					record("in/name.mp4", "another-bucket"),
				],
			};
			const replies = await Promise.all([send(batch), send(batch)]);
			expect(replies.map((reply) => reply.status)).toEqual([202, 202]);
			const counts = await Promise.all(
				replies.map(async (reply) => (await reply.json()).accepted),
			);
			expect(counts.sort()).toEqual([0, 1]);
			const overwritten = structuredClone(mainRecord);
			overwritten.s3.object.sequencer = "1b0";
			overwritten.s3.object.eTag = "different-etag";
			overwritten.s3.object.versionId = "later-version";
			const overwriteReply = await send({ Records: [overwritten] });
			expect(overwriteReply.status).toBe(202);
			expect(await overwriteReply.json()).toEqual({ accepted: 0 });
			const [object] = await prisma.watchedObject.findMany({
				where: { watchRuleId: id },
			});
			expect(object).toMatchObject({
				objectKey: "in/映像 clip+%20.MP4",
				contentId: "s3-upload",
				size: 2048n,
				state: "STABLE",
				s3Event: {
					etag: "abcdef-2",
					sequencer: "1af",
					versionId: "sample-version",
				},
			});
			expect(
				await prisma.watchedObject.count({ where: { watchRuleId: id } }),
			).toBe(1);
		});

		it("limits the token to the rule tenant and requires confirmation to replace it", async () => {
			expect((await issueRequest()).status).toBe(409);
			expect((await send({ Records: [mainRecord] }, otherOrgId)).status).toBe(
				404,
			);
			scope.role = "VIEWER";
			expect((await issueRequest(true)).status).toBe(403);
			scope.role = "OPERATOR";
			const details = await ruleDetails(new Request("http://test/rule"), {
				params: Promise.resolve({ id }),
			});
			const publicRule = await details.json();
			expect(publicRule).toMatchObject({
				eventTokenConfigured: true,
				enabled: true,
				webhookPath: `/api/webhooks/watch-folders/${orgId}/${id}`,
			});
			expect(publicRule).not.toHaveProperty("s3EventTokenHash");
			expect(publicRule).not.toHaveProperty("eventEnabled");
			await prisma.watchRule.update({
				where: { id },
				data: { eventEnabled: false },
			});
			expect((await send({ Records: [mainRecord] })).status).toBe(409);
			await prisma.watchRule.update({
				where: { id },
				data: { eventEnabled: true },
			});
			expect(
				await prisma.watchedObject.count({ where: { watchRuleId: id } }),
			).toBe(0);
			const replacement = await issueRequest(true);
			expect(replacement.status).toBe(201);
			expect((await send({ Records: [mainRecord] })).status).toBe(404);
			expect(
				(
					await send(
						{ Records: [mainRecord] },
						orgId,
						(
							await replacement.json()
						).token,
					)
				).status,
			).toBe(202);
		});

		it("bounds and validates payloads and accepts S3 test events without creating objects", async () => {
			expect((await send("x".repeat(256 * 1024))).status).toBe(413);
			expect(
				(await send({ Records: Array.from({ length: 26 }, () => mainRecord) }))
					.status,
			).toBe(400);
			expect(
				(await send({ Records: [{ ...mainRecord, eventVersion: "3.0" }] }))
					.status,
			).toBe(400);
			const handshake = await send({
				Service: "Amazon S3",
				Event: "s3:TestEvent",
			});
			expect(handshake.status).toBe(202);
			expect(await handshake.json()).toEqual({ accepted: 0 });
			expect(
				await prisma.watchedObject.count({ where: { watchRuleId: id } }),
			).toBe(0);
		});

		it("serializes re-arm and linked retry for event and poll uploads and preserves S3 identity", async () => {
			vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
			scope.head.mockImplementation(async ({ key }: { key: string }) => {
				if (key === source.objectKey)
					return {
						size: 2048,
						etag: '"abcdef-2"',
						versionId: "sample-version",
					};
				const object = objects.get(key);
				if (!object) throw new Error("Unknown fixture key");
				return { ...object, etag: '"current"' };
			});
			expect((await send({ Records: [mainRecord] })).status).toBe(202);
			const source = await prisma.watchedObject.findFirstOrThrow({
				where: { watchRuleId: id },
			});
			const failed = await submitWithoutRedis(source.id);
			const failJob = () =>
				prisma.encodingJob.update({
					where: { id: failed.id },
					data: { status: "ERROR" },
				});
			await failJob();
			await prisma.watchedObject.update({
				where: { id: source.id },
				data: { state: "ERROR" },
			});

			const request = () =>
				reArm(
					new Request("http://test/re-arm", {
						method: "POST",
						body: JSON.stringify({ objectId: source.id }),
					}),
					{ params: Promise.resolve({ id }) },
				);
			// An ERROR receipt can still refer to an active manual retry.
			await prisma.watchRule.update({
				where: { id },
				data: { eventEnabled: false },
			});
			await expectBlockedRetry(failed.id, "WATCH_RULE_DISABLED");
			await prisma.watchRule.update({
				where: { id },
				data: { eventEnabled: true },
			});
			expect((await retryJob(failed.id)).status).toBe(200);
			expect(scope.enqueue).toHaveBeenCalledTimes(1);
			expect(scope.enqueue).toHaveBeenCalledWith(
				"orchestrate",
				{ encodingJobId: failed.id, queueGeneration: 1 },
				expect.objectContaining({ jobId: `${failed.id}-watch-1` }),
			);
			expect(
				await prisma.encodingJob.findUnique({ where: { id: failed.id } }),
			).toMatchObject({
				status: "QUEUED",
				queueGeneration: 1,
				watchHandoff: "RETRY",
			});
			expect((await request()).status).toBe(409);
			await prisma.encodingJob.update({
				where: { id: failed.id },
				data: { status: "RUNNING", watchHandoff: null },
			});
			expect((await request()).status).toBe(409);
			await prisma.encodingJob.update({
				where: { id: failed.id },
				data: { status: "AWAITING_QC" },
			});
			expect((await request()).status).toBe(409);
			await failJob();
			let now = Date.now();
			// Distinct suffixes make the rule lock responsible for deduplication.
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
			try {
				const results = await Promise.all([request(), request()]);
				expect(results.map((result) => result.status).sort()).toEqual([
					201, 409,
				]);
			} finally {
				clock.mockRestore();
			}

			const rows = await prisma.watchedObject.findMany({
				where: { watchRuleId: id, state: "STABLE" },
			});
			expect(rows).toHaveLength(1);
			const receipt = rows[0];
			assert.isDefined(receipt);
			expect(receipt).toMatchObject({
				objectKey: source.objectKey,
				size: source.size,
				s3Event: {
					etag: "abcdef-2",
					sequencer: "1af",
					versionId: "sample-version",
				},
			});

			expect((await retryJob(failed.id)).status).toBe(409);
			const queued = await submitWithoutRedis(receipt.id);
			expect((await retryJob(failed.id)).status).toBe(409);
			expect(scope.enqueue).toHaveBeenCalledTimes(1);
			await expectHistoryProtected(queued.id);
			expect(
				await prisma.watchRule.findUnique({ where: { id } }),
			).toMatchObject({
				eventEnabled: true,
			});
			expect(
				await prisma.watchedObject.findUnique({ where: { id: receipt.id } }),
			).toMatchObject({ state: "SUBMITTED", encodingJobId: queued.id });
			expect(
				await prisma.encodingJob.findUnique({ where: { id: queued.id } }),
			).toMatchObject({ status: "QUEUED" });

			// A reset that also removes the job may delete the receipt first.
			await prisma.$transaction(async (tx) => {
				await tx.watchedObject.delete({ where: { id: receipt.id } });
				await tx.encodingJob.delete({ where: { id: queued.id } });
			});
			expect(
				await prisma.watchedObject.findUnique({ where: { id: receipt.id } }),
			).toBeNull();

			// With only the original failed receipt left, either operation can
			// win. Only one can commit an admission for this upload.
			const [armed, retried] = await Promise.all([
				request(),
				retryJob(failed.id),
			]);
			expect([
				[201, 409],
				[409, 200],
			]).toContainEqual([armed.status, retried.status]);
			expect(scope.enqueue).toHaveBeenCalledTimes(retried.ok ? 2 : 1);
			const started = retried.ok
				? failed
				: await submitWithoutRedis((await armed.json()).id);
			for (const status of ["RUNNING", "AWAITING_QC"] as const) {
				await prisma.encodingJob.update({
					where: { id: started.id },
					data: { status, watchHandoff: null },
				});
				await expectHistoryProtected(started.id);
			}
			await prisma.encodingJob.update({
				where: { id: started.id },
				data: { status: "FINISHED" },
			});
			expect((await removeRule()).status).toBe(200);
			expect(
				await prisma.encodingJob.findUnique({ where: { id: started.id } }),
			).toMatchObject({ status: "FINISHED" });
			await checkPollRetryOrder();
			await checkWatchQcAndDeletion();
			await checkFinishedMeasurementOwnership();
		});
		it("classifies managed uploads by time and revision, rolls back failed transitions and resumes only the reviewed receipt", async () => {
			assert(scope.app);
			const path = join(tmpdir(), "s3-" + randomUUID().slice(0, 8) + ".sock");
			const operations: string[] = [];
			let rejectBegin = false;
			const socket = createServer((client) => {
				let text = "";
				client.setEncoding("utf8");
				client.on("data", (data) => {
					text += data;
					if (!text.includes("\n")) return;
					const request = JSON.parse(text);
					operations.push(request.operation);
					if (request.operation === "stageToken") token = request.newToken;
					client.end(
						JSON.stringify({
							ok: !(rejectBegin && request.operation === "beginTransition"),
							retryAfter: 3,
						}) + "\n",
					);
				});
			});
			await new Promise<void>((resolve, reject) =>
				socket.on("error", reject).listen(path, resolve),
			);
			vi.stubEnv("BITOVP_AWS_WATCH_SYNC_SOCKET", path);
			try {
				const request = (body: unknown, method = "POST") =>
					new Request("http://test/watch", {
						method,
						body: JSON.stringify(body),
					});
				const params = () => ({ params: Promise.resolve({ id }) });
				// UUID case must not affect generation changes, windows, token or sync.
				const patch = (body: unknown) =>
					updateRule(request(body, "PATCH"), {
						params: Promise.resolve({ id: id.toUpperCase() }),
					});
				// Old registrations keep their manual delivery and token behavior even with a socket.
				const legacy = { ...mainRecord, eventTime: new Date().toISOString() };
				expect(await (await send({ Records: [legacy] })).json()).toEqual({
					accepted: 1,
				});
				expect(
					await prisma.watchedObject.findFirstOrThrow({
						where: { watchRuleId: id },
					}),
				).toMatchObject({
					acceptedConfigRevision: null,
					acceptedEventTime: null,
				});
				expect((await patch({ enabled: false })).status).toBe(200);
				expect((await send({ Records: [mainRecord] })).status).toBe(409);
				expect(operations).toEqual([]);
				const storage = { kind: "S3", credentialId, bucket: "source-bucket" };
				const body = {
					...samplePresetPlan("fixed-bitrate-hls-on-aws"),
					inputs: [{ ...storage, key: "main" }],
					outputs: [{ ...storage, key: "origin" }],
				};
				const preset = await prisma.preset.create({
					data: { kind: "FULL_PLAN", name: "Managed events", body },
				});
				const location = await prisma.storageLocationPreset.create({
					data: {
						credentialId,
						role: "OUTPUT",
						bucket: "delivery",
						prefix: "assets/",
						label: "Destination",
					},
				});
				const created = await createRule(
					request({
						name: randomUUID(),
						credentialId,
						bucket: "source-bucket",
						prefix: "in",
						triggerMode: "AWS_S3_EVENT",
						extensions: ["mp4"],
						presetId: preset.id,
						outputPrefixTemplate: "out/{uuid}",
						outputLocationPresetId: location.id,
					}),
				);
				const payload = await created.json();
				expect(payload).toMatchObject({
					awsManagedEventRouting: true,
					outputBucket: "delivery",
					outputBasePrefix: "assets/",
				});
				id = payload.id;
				expect(JSON.stringify(payload)).not.toContain(token);
				expect(operations).toEqual([
					"beginTransition",
					"stageToken",
					"promoteToken",
					"syncMeta",
				]);
				await prisma.storageLocationPreset.delete({
					where: { id: location.id },
				});
				const where = { watchRuleId: id };
				const first = await prisma.watchRuleEventWindow.findFirstOrThrow({
					where,
				});
				expect(first.configRevision).toBe(1);
				const other = createTenantPrismaClient(scope.app, otherOrgId);
				expect(await other.watchRuleEventWindow.count({ where })).toBe(0);
				expect(await other.watchRuleConfigRevision.count({ where })).toBe(0);
				expect((await send({ Records: [mainRecord] })).status).toBe(400);
				const record = (time: Date, key: string) => ({
					...mainRecord,
					eventTime: time.toISOString(),
					s3: { ...mainRecord.s3, object: { ...mainRecord.s3.object, key } },
				});
				const upload = record(first.enabledAt, "in/original.mp4");
				const deliver = (item: typeof upload) => send({ Records: [item] });
				expect(await (await deliver(upload)).json()).toEqual({ accepted: 1 });
				expect(await (await deliver(upload)).json()).toEqual({ accepted: 0 });
				const receipt = await prisma.watchedObject.findFirstOrThrow({ where });
				expect(receipt).toMatchObject({
					acceptedConfigRevision: 1,
					acceptedEventTime: first.enabledAt,
				});
				expect((await patch({ enabled: false })).status).toBe(200);
				const { disabledAt } =
					await prisma.watchRuleEventWindow.findFirstOrThrow({ where });
				assert(disabledAt);
				const paused = record(disabledAt, "in/paused.mp4");
				const outside = "http://test/revisions?eventTime=" + paused.eventTime;
				expect((await revisions(new Request(outside), params())).status).toBe(
					404,
				);
				const windowCheck = await revisions(
					new Request(outside + "&checkWindow=1"),
					params(),
				);
				expect(await windowCheck.json()).toMatchObject({
					watchRuleId: id,
					configRevision: 1,
					enabled: false,
					outsideWindow: true,
				});
				expect(await (await deliver(paused)).json()).toEqual({ accepted: 0 });
				const delayed = record(first.enabledAt, "in/delayed.mp4");
				expect((await deliver(delayed)).status).toBe(409);
				rejectBegin = true;
				const rejected = await patch({ enabled: true, extensions: ["mov"] });
				expect(rejected.status).toBe(503);
				expect(rejected.headers.get("retry-after")).toBe("3");
				expect(operations.at(-1)).toBe("abortTransition");
				expect(
					await prisma.watchRule.findUnique({ where: { id } }),
				).toMatchObject({
					eventEnabled: false,
					configRevision: 1,
					outputLocationPresetId: null,
					outputBucket: "delivery",
				});
				rejectBegin = false;
				expect(
					(await patch({ enabled: true, extensions: ["mov"] })).status,
				).toBe(200);
				expect(await (await deliver(paused)).json()).toEqual({ accepted: 0 });
				const ineligible = record(first.enabledAt, "in/ineligible.mov");
				expect(await (await deliver(ineligible)).json()).toEqual({
					accepted: 0,
				});
				expect(await (await deliver(delayed)).json()).toMatchObject({
					details: { code: "WATCH_CONFIG_REVISION_CHANGED" },
				});
				const diff = await revisions(
					new Request("http://test/revisions?eventTime=" + upload.eventTime),
					params(),
				);
				expect(await diff.json()).toMatchObject({
					from: { revision: 1, extensions: ["mp4"] },
					to: { revision: 2, extensions: ["mov"] },
					destinations: expect.arrayContaining([
						expect.objectContaining({
							bucket: "delivery",
							credentialId,
							prefixTemplate: "assets/out/{uuid}",
						}),
					]),
					enabled: true,
				});
				const decision = {
					expectedAcceptedRevision: 1,
					approvedConfigRevision: 2,
				};
				const rerun = (record: typeof upload) =>
					replay(request({ ...decision, record }), params());
				scope.role = "VIEWER";
				expect((await rerun(delayed)).status).toBe(403);
				scope.role = "OPERATOR";
				expect((await rerun(ineligible)).status).toBe(422);
				expect((await rerun(paused)).status).toBe(422);
				expect(await (await rerun(delayed)).json()).toEqual({ accepted: 1 });
				expect(await (await rerun(delayed)).json()).toEqual({ accepted: 0 });
				await prisma.watchedObject.update({
					where: { id: receipt.id },
					data: {
						state: "ERROR",
						holdReason: "WATCH_CONFIG_REVISION_CHANGED",
						error: "Review",
					},
				});
				// Newer activity cannot hide a held upload or make it impossible to approve.
				const later = Array.from({ length: 100 }, (_, index) => ({
					watchRuleId: id,
					objectKey: `in/history/${index}.mp4`,
					contentId: "s3-upload",
					acceptedConfigRevision: 1,
					acceptedEventTime: first.enabledAt,
					state: "ERROR" as const,
					holdReason: "WATCH_CONFIG_REVISION_CHANGED",
					error: "Review",
				}));
				await prisma.watchedObject.createMany({ data: later });
				const page = async (query: string) =>
					(
						await ruleDetails(
							new Request(`http://test/rule?${query}`),
							params(),
						)
					).json();
				const front = await page("held=1");
				expect(front.objects).toHaveLength(100);
				expect(front.nextHeldCursor).toBe(front.objects[99].id);
				const tail = await page(`held=1&after=${front.nextHeldCursor}`);
				expect(tail.objects).toHaveLength(1);
				expect(tail.nextHeldCursor).toBeUndefined();
				const ids = new Set(
					[...front.objects, ...tail.objects].map((row) => row.id),
				);
				expect(ids.size).toBe(101);
				expect(ids.has(receipt.id)).toBe(true);
				await prisma.watchedObject.deleteMany({
					where: { watchRuleId: id, objectKey: { startsWith: "in/history/" } },
				});
				const resume = (approvedConfigRevision: number) =>
					approve(request({ ...decision, approvedConfigRevision }), {
						params: Promise.resolve({ id, objectId: receipt.id }),
					});
				expect(
					await (
						await reArm(request({ objectId: receipt.id }), params())
					).json(),
				).toMatchObject({
					details: { code: "WATCH_REVISION_APPROVAL_REQUIRED" },
				});
				expect((await resume(2)).status).toBe(422);
				expect((await patch({ extensions: ["mp4", "mov"] })).status).toBe(200);
				scope.head.mockResolvedValue({
					size: 2048,
					versionId: "sample-version",
					etag: '"abcdef-2"',
				});
				expect((await resume(2)).status).toBe(409);
				const [approved, duplicate] = await Promise.all([
					resume(3),
					reArm(request({ objectId: receipt.id }), params()),
				]);
				expect(approved.status).toBe(202);
				expect(duplicate.status).toBe(409);
				expect((await resume(3)).status).toBe(409);
				expect(await prisma.watchedObject.count({ where })).toBe(2);
				expect(
					await prisma.watchedObject.findUnique({ where: { id: receipt.id } }),
				).toMatchObject({
					state: "STABLE",
					holdReason: null,
					error: null,
					acceptedConfigRevision: 3,
				});
				// A disabled downstream rule still participates in cycle validation.
				const sibling = await prisma.preset.create({
					data: {
						name: "Downstream",
						kind: "FULL_PLAN",
						body: {
							...body,
							outputs: [{ ...storage, key: "origin", bucket: "archive" }],
						},
					},
				});
				const downstream = await prisma.watchRule.create({
					data: {
						name: randomUUID(),
						credentialId,
						bucket: "delivery",
						prefix: "assets/",
						presetId: sibling.id,
						outputPrefixTemplate: "in/{uuid}",
						enabled: false,
					},
				});
				const edit = (bucket: string) =>
					editPreset(
						request(
							{
								expectedUpdatedAt: sibling.updatedAt.toISOString(),
								plan: {
									...body,
									outputs: [{ ...storage, key: "origin", bucket }],
								},
							},
							"PATCH",
						),
						{ params: Promise.resolve({ id: sibling.id }) },
					);
				const blocked = await edit("source-bucket");
				expect(await blocked.json()).toMatchObject({
					details: { code: "WATCH_RULE_CYCLE" },
				});
				expect((await edit("archive-next")).status).toBe(200);
				expect(
					await prisma.watchRuleConfigRevision.findFirstOrThrow({
						where: { watchRuleId: downstream.id },
					}),
				).toMatchObject({ revision: 2, presetRevision: 2 });
				const version = await prisma.watchRule.findUniqueOrThrow({
					where: { id },
				});
				const action = await prisma.$transaction((tx) =>
					disarmWatchFoldersForReset(tx),
				);
				expect(action.watchRoutes).toEqual([
					{
						operation: "revokeTokenAndSyncMeta",
						organizationId: orgId,
						ruleId: id,
						resetTokenVersion: version.tokenVersion + 1,
					},
				]);
				await completeWatchSync(prisma, action.watchRoutes);
				expect(operations.at(-1)).toBe("revokeTokenAndSyncMeta");
				expect(
					await prisma.watchRuleEventWindow.count({
						where: { watchRuleId: id, disabledAt: null },
					}),
				).toBe(0);
				expect(
					await prisma.watchRule.findUnique({ where: { id } }),
				).toMatchObject({
					tokenVersion: version.tokenVersion + 1,
					eventEnabled: false,
					s3EventTokenHash: null,
				});
				expect((await send({ Records: [upload] })).status).toBe(404);
				expect((await removeRule()).status).toBe(200);
				expect(operations.at(-1)).toBe("deleteRoute");
				expect(await prisma.watchRuleConfigRevision.count({ where })).toBe(0);
			} finally {
				vi.unstubAllEnvs();
				await new Promise<void>((resolve) => socket.close(() => resolve()));
			}
		});
	},
);
