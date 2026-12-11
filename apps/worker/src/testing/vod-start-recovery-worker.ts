import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
	createPrismaClient,
	createTenantPrismaClient,
	TENANT_ORGANIZATION,
} from "@bitovp/db";
import { Worker } from "bullmq";
import { createHandlers } from "../handlers";
import { makeWorkerSdk } from "../orchestrator/make-sdk";
import {
	ATTEMPT_LEASE_MS,
	createOrchestratorProcessor,
} from "../orchestrator/processor";
import { createTenantConsumer } from "../tenant/consumer";
import { contextualTenantPrisma } from "../tenant/scope";

const redisUrl = process.env.VOD_START_RECOVERY_TEST_REDIS_URL;
const { organizationId, queueName, providerPort } = JSON.parse(
	process.env.VOD_START_RECOVERY_WORKER ?? "",
) as { organizationId: string; queueName: string; providerPort: number };
const { runtimeUrl } = JSON.parse(
	readFileSync(process.env.TENANT_TEST_DB_FILE ?? "", "utf8"),
) as { runtimeUrl: string };
const database = new URL(runtimeUrl);
if (
	redisUrl !== "redis://127.0.0.1:16385" ||
	database.protocol !== "postgresql:" ||
	database.hostname !== "127.0.0.1" ||
	!/^\/bitovp_integration_[a-f0-9]{32}$/.test(database.pathname) ||
	!Number.isInteger(providerPort) ||
	providerPort <= 0 ||
	providerPort > 65535
)
	throw new Error("Dedicated loopback fixtures are required");

// The actual SDK and retry layer make requests here. Only the test server's
// loopback origin is reachable, even if a delivery tries a different API.
const fetchProvider = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (url.origin !== "https://api.bitmovin.com")
		throw new Error("Unexpected provider origin in VOD start recovery");
	const target = new URL(`http://127.0.0.1:${providerPort}`);
	target.pathname = url.pathname;
	target.search = url.search;
	return fetchProvider(new Request(target, request), { redirect: "error" });
};

const app = createPrismaClient(runtimeUrl);
const tenant = createTenantPrismaClient(app, organizationId);
const prisma = contextualTenantPrisma((requestedId) => {
	if (requestedId !== organizationId) throw new Error("Unexpected test tenant");
	return tenant;
}, TENANT_ORGANIZATION);

let clockOffsetMs = 0;
process.on("message", (message) => {
	if (message !== "expire-lease") return;
	clockOffsetMs = ATTEMPT_LEASE_MS + 1000;
	process.send?.("lease-expired");
});
process.once("disconnect", () => process.exit(1));

const orchestrate = createOrchestratorProcessor({
	prisma,
	makeSdk: makeWorkerSdk(prisma),
	revealBitmovinAccount: async (id) => ({
		...(await prisma.bitmovinAccount.findUniqueOrThrow({
			where: { id },
			select: { resourceScopeVersion: true, tenantOrgId: true },
		})),
		apiKey: "fixture-only",
	}),
	resolveCredential: async (id) => {
		const { provider } = await prisma.credential.findUniqueOrThrow({
			where: { id },
			select: { provider: true },
		});
		return {
			provider,
			config: { region: "ap-northeast-1" },
			secret: { accessKeyId: "fixture-only", secretAccessKey: "fixture-only" },
		};
	},
	vmafModelAvailable: null,
	sleep,
	pollIntervalMs: 100,
	pollTimeoutMs: 60_000,
	now: () => new Date(Date.now() + clockOffsetMs).toISOString(),
});

const unexpectedHandler = async (): Promise<never> => {
	throw new Error("Unexpected queue handler in VOD start recovery");
};
const handler = createHandlers({
	orchestrate,
	usageStatistics: unexpectedHandler,
	liveChannel: unexpectedHandler,
	liveHeartbeatSweep: unexpectedHandler,
	feeder: unexpectedHandler,
	vmaf: unexpectedHandler,
	storageInspect: unexpectedHandler,
	vodInputPreview: unexpectedHandler,
	notify: unexpectedHandler,
	startupProbe: unexpectedHandler,
	slateNormalize: unexpectedHandler,
	verifiedWebhook: unexpectedHandler,
}).orchestrator;
const consume = createTenantConsumer({
	prisma,
	forEachOrganization: unexpectedHandler,
	isOrganizationActive: async (id) => id === organizationId,
});
const worker = new Worker(queueName, consume("orchestrator", handler), {
	connection: { url: redisUrl },
	stalledInterval: 250,
	lockDuration: 60_000,
});
worker.on("error", (error) => console.error(error.message));
worker.on("failed", (_job, error) => console.error(error.message));
// The parent owns the deliberate first crash and cleanup of both children.
await worker.waitUntilReady();
process.send?.("ready");
