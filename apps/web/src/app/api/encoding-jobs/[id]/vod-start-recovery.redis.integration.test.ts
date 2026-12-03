import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import {
	type StepLogEntry,
	submitEncodingJob,
	tenantQueueEnvelope,
} from "@bitovp/core";
import {
	createPrismaClient,
	createTenantPrismaClient,
	type Prisma,
} from "@bitovp/db";
import { Queue, QueueEvents } from "bullmq";
import { expect, it, vi } from "vitest";
import { getServerContext } from "@/lib/server/context";
import { GET } from "./route";

vi.mock("@/lib/server/context", () => ({ getServerContext: vi.fn() }));
vi.mock("@/lib/server/bitmovin", () => ({
	// Terminal detail may enrich encoder timestamps with a provider query.
	bitmovinClientForAccount: async () => null,
}));

const redisUrl = process.env.VOD_START_RECOVERY_TEST_REDIS_URL;
const databaseFile = process.env.TENANT_TEST_DB_FILE;
const waitOptions = { timeout: 12_000, interval: 50 };
const workerFixture = resolve(
	import.meta.dirname,
	"../../../../../../worker/src/testing/vod-start-recovery-worker.ts",
);

function fixturePlan(id: string, accountId: string, credentialId: string) {
	return {
		planVersion: 1,
		name: `VOD start recovery ${id}`,
		bitmovin: { accountId },
		generation: { timing: "POST_ENCODING" },
		inputs: [
			{ key: "source", kind: "S3", credentialId, bucket: "fixture-input" },
		],
		outputs: [
			{ key: "origin", kind: "S3", credentialId, bucket: "fixture-output" },
		],
		ingest: [
			{
				key: "video",
				inputKey: "source",
				inputPath: "fixture.mp4",
				position: 0,
				selectionMode: "VIDEO_RELATIVE",
			},
		],
		renditions: [
			{
				key: "v360",
				codec: "H264",
				ingestKey: "video",
				height: 360,
				bitrate: 500_000,
				mode: "STANDARD",
			},
		],
		muxings: [
			{
				key: "mp4",
				kind: "MP4",
				streamKey: "v360",
				filename: "fixture.mp4",
				destination: { outputKey: "origin", path: id, acl: "PRIVATE" },
			},
		],
	};
}

// The fake provider runs in the test process, survives SIGKILL of either
// Worker, and withholds the first START response after it records acceptance.
function createProvider(encodingId: string) {
	type State = "CREATED" | "RUNNING" | "FINISHED" | "UNAVAILABLE";
	let status: State = "CREATED";
	const requestedStarts: string[] = [];
	const reportedStatuses: State[] = [];
	const unexpected: string[] = [];
	const encodingPath = `/v1/encoding/encodings/${encodingId}`;
	const createPaths = new Set([
		"/v1/encoding/inputs/s3",
		"/v1/encoding/outputs/s3",
		"/v1/encoding/configurations/video/h264",
		`${encodingPath}/input-streams/ingest`,
		`${encodingPath}/streams`,
		`${encodingPath}/muxings/mp4`,
	]);
	const creations: string[] = [];
	const server = createServer((request, response) => {
		request.resume();
		request.once("end", () => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const path = url.pathname;
			const reply = (result: object, code = 200) => {
				response.writeHead(code, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ status: "SUCCESS", data: { result } }));
			};
			if (request.method === "POST") {
				if (path === `${encodingPath}/start`) {
					requestedStarts.push(path);
					if (requestedStarts.length !== 1) return reply({}, 409);
					status = "RUNNING";
					return;
				}
				if (path === "/v1/encoding/encodings" || createPaths.has(path)) {
					creations.push(path);
					return reply({
						id: path === "/v1/encoding/encodings" ? encodingId : randomUUID(),
					});
				}
			}
			if (request.method === "GET" && path === `${encodingPath}/status`) {
				reportedStatuses.push(status);
				return reply(status === "UNAVAILABLE" ? {} : { status });
			}
			unexpected.push(`${request.method} ${path}`);
			return reply({}, 404);
		});
	});
	return {
		async listen() {
			const listening = once(server, "listening");
			server.listen(0, "127.0.0.1");
			await listening;
			const address = server.address();
			if (!address || typeof address === "string")
				throw Error("Missing fixture address");
			return address.port;
		},
		requestedStarts,
		reportedStatuses,
		unexpected,
		creations,
		setStatus: (next: State) => {
			status = next;
		},
		async close() {
			if (!server.listening) return;
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}

function startWorker(args: {
	organizationId: string;
	queueName: string;
	providerPort: number;
}) {
	const child = fork(workerFixture, [], {
		execArgv: ["--import", "tsx"],
		stdio: ["ignore", "ignore", "pipe", "ipc"],
		env: {
			NODE_ENV: "test",
			PATH: process.env.PATH,
			TENANT_TEST_DB_FILE: databaseFile,
			VOD_START_RECOVERY_TEST_REDIS_URL: redisUrl,
			VOD_START_RECOVERY_WORKER: JSON.stringify(args),
		},
	});
	let stderr = "";
	child.stderr?.setEncoding("utf8").on("data", (data) => {
		stderr = (stderr + data).slice(-4_000);
	});
	const exited = new Promise<string | null>((settle) => {
		child.once("close", (_code, signal) => settle(signal));
		child.once("error", (error) => {
			stderr = error.message;
			settle(null);
		});
	});
	return {
		child,
		exited,
		diagnostics: () => stderr,
		async close() {
			child.kill("SIGKILL");
			await exited;
		},
		async waitUntilReady() {
			const [message] = await Promise.race([
				once(child, "message", { signal: AbortSignal.timeout(65_000) }),
				exited.then(() => {
					throw Error(`Recovery worker exited before it was ready: ${stderr}`);
				}),
			]);
			expect(message).toBe("ready");
		},
	};
}

async function sendToWorker(
	child: ChildProcess,
	message: string,
	reply: string,
) {
	const [[received]] = await Promise.all([
		once(child, "message", {
			signal: AbortSignal.timeout(waitOptions.timeout),
		}),
		new Promise<void>((resolveSend, rejectSend) =>
			child.send(message, (error) =>
				error ? rejectSend(error) : resolveSend(),
			),
		),
	]);
	expect(received).toBe(reply);
}

type Detail = {
	id: string;
	bitmovinEncodingId: string;
	error: string | null;
	status: string;
	stepLog: StepLogEntry[];
};

it.skipIf(!redisUrl || !databaseFile).each(["RUNNING", "UNAVAILABLE"] as const)(
	"rehydrates the VOD after SIGKILL with provider readback %s",
	async (readback) => {
		expect(redisUrl).toBe("redis://127.0.0.1:16385");
		const config = JSON.parse(await readFile(databaseFile ?? "", "utf8")) as {
			adminUrl: string;
			runtimeUrl: string;
		};
		const adminAddress = new URL(config.adminUrl);
		const runtimeAddress = new URL(config.runtimeUrl);
		expect(adminAddress.host).toBe(runtimeAddress.host);
		expect(adminAddress.pathname).toBe(runtimeAddress.pathname);
		expect(adminAddress.username).not.toBe(runtimeAddress.username);
		for (const address of [adminAddress, runtimeAddress]) {
			expect(address.protocol).toBe("postgresql:");
			expect(address.hostname).toBe("127.0.0.1");
			expect(address.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
		}
		const organizationId = randomUUID();
		const encodingId = randomUUID();
		const queueName = `vod-start-recovery-${organizationId}`;
		const cleanup: [description: string, release: () => unknown][] = [];
		const failures: unknown[] = [];
		try {
			const admin = createPrismaClient(config.adminUrl);
			cleanup.push([
				"disconnect fixture administrator",
				() => admin.$disconnect(),
			]);
			const app = createPrismaClient(config.runtimeUrl);
			cleanup.push(["disconnect fixture runtime", () => app.$disconnect()]);
			const tenant = createTenantPrismaClient(app, organizationId);
			const where = { organizationId };
			// Register before creating rows. Teardown runs in reverse so
			// references are removed before the account and organization.
			cleanup.push(
				[
					"delete fixture organization",
					() =>
						admin.organization.deleteMany({ where: { id: organizationId } }),
				],
				[
					"delete fixture account",
					() => admin.bitmovinAccount.deleteMany({ where }),
				],
				[
					"delete fixture credential",
					() => admin.credential.deleteMany({ where }),
				],
				["delete fixture job", () => admin.encodingJob.deleteMany({ where })],
				[
					"delete fixture audit logs",
					() => admin.auditLog.deleteMany({ where }),
				],
			);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "VOD start recovery",
					slug: organizationId,
				},
			});
			const account = await tenant.bitmovinAccount.create({
				data: { label: "Fixture account", encryptedApiKey: "unused" },
			});
			const credential = await tenant.credential.create({
				data: {
					label: "Fixture storage",
					provider: "AWS_S3",
					encryptedSecret: "unused",
				},
			});
			const connection = { url: redisUrl ?? "" };
			const queue = new Queue(queueName, { connection });
			cleanup.push(
				["close fixture queue", () => queue.close()],
				["remove fixture queue data", () => queue.obliterate({ force: true })],
			);
			const events = new QueueEvents(queueName, { connection });
			cleanup.push(["close fixture queue events", () => events.close()]);
			const provider = createProvider(encodingId);
			cleanup.push(["close fixture provider", provider.close]);
			const providerPort = await provider.listen();
			cleanup.push([
				"reset fixture context",
				() => vi.mocked(getServerContext).mockReset(),
			]);
			vi.mocked(getServerContext).mockResolvedValue({
				prisma: tenant,
			} as Awaited<ReturnType<typeof getServerContext>>);
			await events.waitUntilReady();
			const args = { organizationId, queueName, providerPort };
			const first = startWorker(args);
			cleanup.push(["close initial worker", first.close]);
			await first.waitUntilReady();
			const submitted = await submitEncodingJob(
				fixturePlan(organizationId, account.id, credential.id),
				{
					validationOptions: {},
					recordEgress: async () => {},
					loadAccountDefaults: (id) =>
						tenant.bitmovinAccount.findUnique({
							where: { id },
							select: { defaults: true },
						}),
					createJob: (data) =>
						tenant.encodingJob.create({
							data: {
								...data,
								plan: data.plan as unknown as Prisma.InputJsonValue,
								stepLog: data.stepLog as unknown as Prisma.InputJsonValue,
							},
							select: { id: true },
						}),
					enqueue: async (id) => {
						await queue.add(
							"orchestrate",
							tenantQueueEnvelope(organizationId, { encodingJobId: id }),
							{ jobId: id },
						);
					},
					markEnqueueFailed: async (id) => {
						await tenant.encodingJob.update({
							where: { id },
							data: { status: "ERROR" },
						});
					},
				},
			);
			if (!submitted.ok) throw Error(JSON.stringify(submitted));
			const id = submitted.id;
			const detail = async (): Promise<Detail> => {
				const res = await GET(
					new Request(`http://localhost/api/encoding-jobs/${id}`),
					{
						params: Promise.resolve({ id }),
					},
				);
				expect(res.status).toBe(200);
				const snapshot = (await res.json()) as Detail;
				expect(snapshot.id).toBe(id);
				expect(snapshot.bitmovinEncodingId).toBe(encodingId);
				return snapshot;
			};
			const step = (snapshot: Detail, kind: StepLogEntry["kind"]) =>
				snapshot.stepLog.find((entry) => entry.kind === kind);
			const queued = await queue.getJob(id);
			if (!queued) throw Error("Missing the submitted BullMQ job");
			await vi.waitFor(async () => {
				expect(first.child.exitCode, first.diagnostics()).toBeNull();
				expect(provider.unexpected).toEqual([]);
				expect(await queued.getState(), first.diagnostics()).not.toBe("failed");
				expect(provider.requestedStarts, first.diagnostics()).toHaveLength(1);
			}, waitOptions);
			const accepted = await detail();
			expect(accepted.status).toBe("RUNNING");
			expect(step(accepted, "CREATE_ENCODING")).toMatchObject({
				status: "DONE",
				resourceId: encodingId,
			});
			expect(step(accepted, "START_ENCODING")).toMatchObject({
				status: "RUNNING",
			});
			expect(step(accepted, "START_ENCODING")?.response).toBeUndefined();
			expect(await queued.getState()).toBe("active");
			const creations = [...provider.creations];
			const statusReads = provider.reportedStatuses.length;
			expect(first.child.kill("SIGKILL")).toBe(true);
			expect(await first.exited).toBe("SIGKILL");
			// Shorten the dead Worker's Redis lock, without moving the job.
			// The normal stalled-job check must perform the redelivery.
			const redis = await queue.client;
			redis.defineCommand("expireRecoveryFixtureLock", {
				numberOfKeys: 1,
				lua: "return redis.call('PEXPIRE', KEYS[1], 1)",
			});
			expect(
				await redis.runCommand("expireRecoveryFixtureLock", [
					queue.toKey(`${id}:lock`),
				]),
			).toBe(1);

			const second = startWorker(args);
			cleanup.push(["close replacement worker", second.close]);
			await second.waitUntilReady();
			await vi.waitFor(async () => {
				expect(second.child.exitCode, second.diagnostics()).toBeNull();
				expect(await queued.getState()).toBe("delayed");
			}, waitOptions);
			const delayed = await queue.getJob(id);
			expect(delayed?.stalledCounter).toBe(1);
			expect(delayed?.attemptsMade).toBe(0);
			expect(provider.reportedStatuses).toHaveLength(statusReads);
			expect(provider.requestedStarts).toHaveLength(1);
			expect((await detail()).status).toBe("RUNNING");

			provider.setStatus(readback);
			// Simulate elapsed time only after a real stalled delivery was delayed
			// by the real DB lease; the original Redis job is the one promoted.
			await sendToWorker(second.child, "expire-lease", "lease-expired");
			await queued.promote();
			if (readback === "RUNNING") {
				await vi.waitFor(async () => {
					expect(provider.requestedStarts).toHaveLength(1);
					const resumed = await detail();
					expect(resumed.status).toBe("RUNNING");
					expect(step(resumed, "START_ENCODING")).toMatchObject({
						status: "DONE",
						response: { started: true, resumed: true, status: "RUNNING" },
					});
					expect(step(resumed, "AWAIT_ENCODING")?.status).not.toBe("DONE");
				}, waitOptions);
				provider.setStatus("FINISHED");
				await expect(
					queued.waitUntilFinished(events, waitOptions.timeout),
				).resolves.toEqual({
					acknowledged: true,
					queue: "orchestrator",
				});
				const finished = await detail();
				expect(finished.status).toBe("FINISHED");
				expect(step(finished, "AWAIT_ENCODING")).toMatchObject({
					status: "DONE",
					response: { status: "FINISHED" },
				});
			} else {
				await vi.waitFor(async () => {
					expect(provider.requestedStarts).toHaveLength(1);
					expect(await queued.getState()).toBe("failed");
				}, waitOptions);
				const failed = await detail();
				expect(failed.status).toBe("ERROR");
				expect(failed.error).toBeTruthy();
				expect(step(failed, "START_ENCODING")?.status).toBe("FAILED");
				expect(step(failed, "START_ENCODING")?.response).toBeUndefined();
				expect(step(failed, "AWAIT_ENCODING")?.status).toBe("PENDING");
			}
			expect(provider.reportedStatuses.slice(statusReads)).toContain(readback);
			expect(provider.requestedStarts).toHaveLength(1);
			expect(provider.creations).toEqual(creations);
			expect(provider.unexpected).toEqual([]);
		} catch (error) {
			failures.push(error);
		} finally {
			for (const [description, release] of cleanup.reverse()) {
				try {
					await release();
				} catch (cause) {
					failures.push(new Error(`Could not ${description}`, { cause }));
				}
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1)
			throw new AggregateError(failures, "VOD recovery fixture failed");
	},
	165_000,
);
