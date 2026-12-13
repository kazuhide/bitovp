import { randomUUID } from "node:crypto";
import {
	type AppPrismaClient,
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
import { POST as reset } from "@/app/api/admin/reset/route";
import { POST as issue } from "@/app/api/watch-rules/[id]/event-token/route";
import { POST as reArm } from "@/app/api/watch-rules/[id]/re-arm/route";
import {
	DELETE as remove,
	GET as ruleDetails,
} from "@/app/api/watch-rules/[id]/route";
import { POST as receive } from "./[organizationId]/[id]/route";

const scope = vi.hoisted(() => ({
	app: undefined as AppPrismaClient | undefined,
	prisma: undefined as AppPrismaClient | undefined,
	role: "OPERATOR",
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

		function submitWithoutRedis(objectId: string) {
			return prisma.$transaction(async (tx) => {
				const job = await tx.encodingJob.create({
					data: { name: "S3 watch handoff", plan: {}, status: "QUEUED" },
				});
				await tx.watchedObject.update({
					where: { id: objectId },
					data: { state: "SUBMITTED", encodingJobId: job.id },
				});
				return job;
			});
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
			try {
				if (!admin) return;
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
			const generation = "123456789012345678";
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
					? { provider: "AZURE_BLOB", accountName: "sample", etag: "0x123" }
					: { provider: "GCS_SERVICE_ACCOUNT", generation },
			);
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

		it("admits only one concurrent re-arm and preserves its S3 object identity", async () => {
			expect((await send({ Records: [mainRecord] })).status).toBe(202);
			const source = await prisma.watchedObject.findFirstOrThrow({
				where: { watchRuleId: id },
			});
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

			const queued = await submitWithoutRedis(receipt.id);
			const deletedRule = await removeRule();
			expect(deletedRule.status).toBe(409);
			expect(await deletedRule.json()).toMatchObject({
				details: { code: "WATCH_S3_HANDOFF_PENDING" },
			});

			scope.role = "ADMIN";
			const historyReset = await reset(
				new Request("http://test/reset", {
					method: "POST",
					headers: { "x-bitovp-actor": "session" },
					body: JSON.stringify({
						confirm: "RESET",
						categories: ["watchFolderHistory"],
					}),
				}),
			);
			expect(historyReset.status).toBe(409);
			expect(await historyReset.json()).toMatchObject({
				details: { code: "WATCH_S3_HANDOFF_PENDING" },
			});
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

			const started = await submitWithoutRedis(source.id);
			await prisma.encodingJob.update({
				where: { id: started.id },
				data: { status: "RUNNING" },
			});
			expect((await removeRule()).status).toBe(200);
			expect(
				await prisma.encodingJob.findUnique({ where: { id: started.id } }),
			).toMatchObject({ status: "RUNNING" });
		});
	},
);
