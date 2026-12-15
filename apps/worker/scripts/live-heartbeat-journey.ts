import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
	BITMOVIN_SIGNATURE_HEADER,
	cipherFromEnv,
	computeWebhookSignature,
	deriveWebhookKey,
	type HeartbeatRegistrationConfig,
	hashWebhookToken,
	heartbeatCustomData,
	newWebhookToken,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
	DEFAULT_ORGANIZATION_ID,
	resolveWebhookMasterSecret,
} from "@bitovp/db";
import fc from "fast-check";
import { z } from "zod";
import { createProviderLifecycleReconciler } from "../src/live/provider-lifecycle";
import { fakeSdk } from "../src/orchestrator/fake-sdk";
import { createLiveChannelActions } from "../src/orchestrator/live-processor";
import type { LiveHeartbeatSample } from "../src/orchestrator/sdk-ops";

const fixtureSchema = z.object({
	id: z.string().regex(/^[a-f0-9]{32}$/),
	directory: z.string(),
	baseURL: z.string().regex(/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d*$/),
	postgresContainer: z.string().regex(/^[a-f0-9]{64}$/),
	email: z.email().endsWith("@example.invalid"),
	password: z.string().min(16),
});
const STEPS = [
	"new-earlier",
	"new-latest",
	"new-latest-retry",
	"old-late",
	"old-retry",
	"wrong-airing",
	"release-old-poll",
] as const;
type Step = (typeof STEPS)[number];
const SEQUENCES = 6;

function privateFile(path: string): string {
	const metadata = lstatSync(path);
	assert(metadata.isFile() && (metadata.mode & 0o077) === 0);
	return readFileSync(path, "utf8");
}

function loadFixture(path: string) {
	const fixture = fixtureSchema.parse(JSON.parse(privateFile(path)));
	assert.equal(realpathSync(fixture.directory), fixture.directory);
	assert.equal(path, join(fixture.directory, "browser.json"));
	assert.equal(
		privateFile(join(fixture.directory, ".owner")).trim(),
		fixture.id,
	);
	const docker = (...args: string[]) =>
		execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
			encoding: "utf8",
			timeout: 10_000,
		}).trim();
	const labels = JSON.parse(
		docker(
			"inspect",
			"--format",
			"{{json .Config.Labels}}",
			fixture.postgresContainer,
		),
	);
	assert.equal(labels?.["io.bitovp.gui-smoke"], fixture.id);
	assert.equal(labels?.["com.docker.compose.service"], "postgres");
	const address = docker("port", fixture.postgresContainer, "5432");
	assert.match(
		address,
		/^127\.0\.0\.1:[1-9]\d*$/,
		"Use the fixture PostgreSQL",
	);
	const env = parseEnv(privateFile(join(fixture.directory, ".env")));
	const url = new URL(env.DATABASE_URL ?? "");
	assert.equal(url.protocol, "postgresql:");
	assert.equal(url.pathname, "/bitovp");
	assert(url.username && url.username !== "bitovp" && url.password);
	url.host = address;
	return { ...fixture, env, runtimeUrl: url.toString() };
}

async function installedApi(fixture: ReturnType<typeof loadFixture>) {
	const call = (path: string, init: RequestInit = {}) =>
		fetch(fixture.baseURL + path, {
			...init,
			redirect: "error",
			signal: AbortSignal.timeout(6_000),
		});
	const login = await call("/api/auth/login", {
		method: "POST",
		headers: { origin: fixture.baseURL, "content-type": "application/json" },
		body: JSON.stringify({ email: fixture.email, password: fixture.password }),
	});
	assert.equal(login.status, 200, "Sign in to the fixture installation");
	const cookie = login.headers.getSetCookie()[0]?.split(";")[0];
	assert(cookie, "Use the real Web session");
	const get = async <T>(path: string): Promise<T> => {
		const res = await call(path, { headers: { cookie } });
		assert.equal(res.status, 200, "Authenticated Live read failed");
		return (await res.json()) as T;
	};
	const session = await get<{ organizationId: string; role: string }>(
		"/api/auth/session",
	);
	assert.equal(session.organizationId, DEFAULT_ORGANIZATION_ID);
	assert.equal(session.role, "ADMIN");
	return { get, call };
}

type Source = Awaited<ReturnType<typeof makeAiring>>;

async function makeAiring(
	db: AppPrismaClient,
	shared: { channelId: string; accountId: string },
	seq: number,
	createdAt: Date,
) {
	const id = randomUUID();
	const encodingId = randomUUID();
	const webhookId = randomUUID();
	const token = newWebhookToken();
	const configuration: HeartbeatRegistrationConfig = {
		v: 1,
		mode: "PER_ENCODING",
		requestedEncoderVersion: "2.294.0",
		resolvedEncoderVersion: "2.294.0",
		intervalS: 2,
		registrationId: randomUUID(),
		channelId: shared.channelId,
		runId: id,
		createAttempted: true,
	};
	await db.liveChannelRun.create({
		data: {
			id,
			seq,
			liveChannelId: shared.channelId,
			status: "RUNNING",
			bitmovinEncodingId: encodingId,
			outputPrefix: "",
			createdAt,
		},
	});
	await db.webhookRegistration.create({
		data: {
			id: configuration.registrationId,
			liveChannelRunId: id,
			bitmovinAccountId: shared.accountId,
			encodingId,
			scope: "hb",
			kind: "liveEncodingHeartbeat",
			providerWebhookId: webhookId,
			status: "ACTIVE",
			tokenHash: hashWebhookToken(token),
			configuration,
		},
	});
	return { id, encodingId, webhookId, token, configuration };
}

function pollSample(timestamp: string, bitrate: number): LiveHeartbeatSample {
	return {
		timestamp,
		ingest: {
			status: "CONNECTED",
			// Both Poll and signed Push must select video even with audio first.
			streams: [
				{ mediaType: "AUDIO", bitrate: 128 },
				{ mediaType: "VIDEO", bitrate },
			],
			droppedPacketsVideo: 0,
		},
	};
}

type Detail = {
	status: string;
	currentRun: {
		id: string;
		status: string;
		bitmovinEncodingId: string;
		lastHeartbeat: { at: string; raw: LiveHeartbeatSample };
	};
	heartbeatReception: {
		runId: string;
		latest: { sampledAt: string; raw: LiveHeartbeatSample } | null;
		previous: { sampledAt: string } | null;
	};
};

type Trend = {
	source: "push" | "poll";
	points: { at: string; bitrate?: number }[];
};

type Receipts = {
	run: { id: string; status: string };
	rows: { sampledAt: string }[];
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

async function exercise(
	db: AppPrismaClient,
	api: Awaited<ReturnType<typeof installedApi>>,
	master: string,
	order: Step[],
) {
	const accountId = randomUUID();
	const channelId = randomUUID();
	const otherChannelId = randomUUID();
	const t = Date.now() - 120_000;
	const at = (seconds: number) => new Date(t + seconds * 1_000).toISOString();
	const trendPoint = (seconds: number, bitrate: number) => ({
		at: at(seconds),
		ingestStatus: "CONNECTED",
		bitrate,
		droppedPacketsVideo: 0,
		droppedPacketsAudio: 0,
		corruptPacketsVideo: 0,
		corruptPacketsAudio: 0,
	});
	const oldStarted = deferred<string>();
	const oldAnswer = deferred<LiveHeartbeatSample>();
	let oldPoll:
		| ReturnType<ReturnType<typeof createLiveChannelActions>["pollHeartbeat"]>
		| undefined;
	let old: Source | undefined;
	let current: Source | undefined;
	const unavailable = () => {
		throw new Error("Unconfigured fixture dependency reached");
	};
	let pollTime = at(5);
	const actions = createLiveChannelActions({
		prisma: db,
		revealBitmovinAccount: unavailable,
		resolveCredential: unavailable,
		makeSdk: unavailable,
		sleep: unavailable,
		enqueueFeederJob: unavailable,
		now: () => pollTime,
		pollIntervalMs: 1,
		pollTimeoutMs: 100,
	});
	const lifecycle = createProviderLifecycleReconciler({
		prisma: db,
		emitChannel: unavailable,
		enqueueFeederJob: unavailable,
		now: () => pollTime,
	});
	const channelPath = `/api/live-channels/${channelId}`;
	const trend = (id: string, runId: string) =>
		api.get<Trend>(`/api/live-channels/${id}/heartbeats?runId=${runId}`);
	const receipts = (id: string) =>
		api.get<Receipts>(`${channelPath}/runs/${id}/heartbeat-receipts`);
	const delivery = async (
		hook: Source,
		payload: Source,
		sampleAt: string,
		bitrate: number,
		valid = true,
	) => {
		const raw = JSON.stringify({
			eventType: "LIVE_ENCODING_HEARTBEAT",
			webhookId: payload.webhookId,
			encoding: { id: payload.encodingId },
			customData: heartbeatCustomData(payload.configuration),
			value: pollSample(sampleAt, bitrate),
		});
		const signature = computeWebhookSignature(
			raw,
			deriveWebhookKey(master, hook.token),
		);
		const response = await api.call(`/api/webhooks/bitmovin/hb/${hook.token}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[BITMOVIN_SIGNATURE_HEADER]: valid ? signature : "invalid-signature",
			},
			body: raw,
		});
		assert.equal(
			response.status,
			valid ? 200 : 401,
			"Signed receiver admission",
		);
		if (valid) {
			const result = z
				.object({ accepted: z.literal(true) })
				.parse(await response.json());
			assert(result.accepted);
		}
	};
	try {
		await db.bitmovinAccount.create({
			data: {
				id: accountId,
				label: "Live ordering fixture",
				encryptedApiKey: "synthetic-unused",
			},
		});
		await db.liveChannel.create({
			data: {
				id: channelId,
				name: "Live ordering fixture",
				plan: {},
				status: "RUNNING",
				bitmovinAccountId: accountId,
			},
		});
		await db.liveChannel.create({
			data: { id: otherChannelId, name: "Unrelated channel fixture", plan: {} },
		});
		old = await makeAiring(db, { channelId, accountId }, 1, new Date(at(0)));
		await db.liveChannel.update({
			where: { id: channelId },
			data: { bitmovinEncodingId: old.encodingId },
		});
		const oldRun = await lifecycle.loadCurrentRun(channelId);
		assert(oldRun);
		const oldFence = await lifecycle.claimHeartbeatPoll(oldRun);
		assert(oldFence);
		oldPoll = actions.pollHeartbeat(channelId, {
			token: oldFence,
			sdk: fakeSdk({
				getLiveHeartbeat: async (id) => {
					oldStarted.resolve(id);
					return oldAnswer.promise;
				},
			}),
		});
		assert.equal(
			await Promise.race([oldStarted.promise, oldPoll.then(() => null)]),
			old.encodingId,
			"Hold the provider's result while its airing is still current",
		);
		await db.liveChannelRun.update({
			where: { id: old.id },
			data: {
				status: "STOPPED",
				endedAt: new Date(at(8)),
				providerStatus: "FINISHED",
			},
		});
		await db.webhookRegistration.update({
			where: { id: old.configuration.registrationId },
			data: { status: "DELETED", deletedAt: new Date(at(8)) },
		});
		current = await makeAiring(
			db,
			{ channelId, accountId },
			2,
			new Date(at(10)),
		);
		await db.liveChannel.update({
			where: { id: channelId },
			data: { bitmovinEncodingId: current.encodingId },
		});
		pollTime = at(15);
		const activeRun = await lifecycle.loadCurrentRun(channelId);
		assert.equal(activeRun?.id, current.id);
		assert(activeRun);
		const activeFence = await lifecycle.claimHeartbeatPoll(activeRun);
		assert(activeFence);
		const sample = await actions.pollHeartbeat(channelId, {
			token: activeFence,
			sdk: fakeSdk({
				getLiveHeartbeat: async (id) => {
					assert.equal(id, activeFence.encodingId);
					return pollSample(at(14), 1100);
				},
			}),
		});
		assert.equal(sample.discarded, undefined);
		assert.equal((await api.call(channelPath)).status, 401);
		await delivery(current, current, at(99), 9999, false);
		const initial = await trend(channelId, current.id);
		assert.equal(
			initial.source,
			"poll",
			"The active airing starts with its own Poll",
		);
		const pollTrend = [trendPoint(15, 1100)];
		assert.deepEqual(initial.points, pollTrend);
		const arrivalSamples: number[] = [];
		let oldReceipts = 0;
		let currentReceipts = 0;
		for (const step of order) {
			switch (step) {
				case "release-old-poll":
					oldAnswer.resolve(pollSample(at(4), 9800));
					assert.equal(
						(await oldPoll).discarded,
						true,
						"Discard the retired airing's delayed Poll",
					);
					break;
				case "old-late":
				case "old-retry":
					await delivery(old, old, at(6), 9000);
					oldReceipts++;
					break;
				case "wrong-airing":
					// Authentic delivery, but its hook belongs to the other airing.
					await delivery(old, current, at(100), 9100);
					break;
				case "new-earlier":
					await delivery(current, current, at(20), 2200);
					arrivalSamples.push(20);
					currentReceipts++;
					break;
				case "new-latest":
				case "new-latest-retry":
					await delivery(current, current, at(30), 3300);
					arrivalSamples.push(30);
					currentReceipts++;
					break;
			}
			const detail = await api.get<Detail>(channelPath);
			assert.equal(detail.status, "RUNNING");
			assert.equal(detail.currentRun.status, "RUNNING");
			assert.equal(detail.currentRun.id, current.id);
			assert.equal(detail.currentRun.bitmovinEncodingId, current.encodingId);
			assert.equal(detail.currentRun.lastHeartbeat.at, pollTime);
			assert.deepEqual(detail.currentRun.lastHeartbeat.raw.ingest?.streams, [
				{ mediaType: "AUDIO", bitrate: 128 },
				{ mediaType: "VIDEO", bitrate: 1100 },
			]);
			assert.equal(detail.heartbeatReception.runId, current.id);
			const latest = arrivalSamples.includes(30)
				? 30
				: arrivalSamples.includes(20)
					? 20
					: null;
			assert.equal(
				detail.heartbeatReception.latest?.sampledAt ?? null,
				latest === null ? null : at(latest),
			);
			assert.equal(
				detail.heartbeatReception.previous?.sampledAt ?? null,
				arrivalSamples.includes(20) && arrivalSamples.includes(30)
					? at(20)
					: null,
			);
			const currentTrend = await trend(channelId, current.id);
			const hasPush = arrivalSamples.length > 0;
			assert.equal(
				currentTrend.source,
				hasPush ? "push" : "poll",
				`Trend source after ${step}`,
			);
			const orderedPush = [...arrivalSamples]
				.sort((left, right) => left - right)
				.map((seconds) => trendPoint(seconds, seconds === 30 ? 3300 : 2200));
			assert.deepEqual(
				currentTrend.points,
				hasPush ? orderedPush : pollTrend,
				`Full ordered trend after ${step}`,
			);
		}
		const oldPage = await receipts(old.id);
		const currentPage = await receipts(current.id);
		assert.deepEqual(oldPage.run, { id: old.id, status: "STOPPED" });
		assert.deepEqual(
			oldPage.rows.map(({ sampledAt }) => sampledAt),
			Array(oldReceipts).fill(at(6)),
		);
		assert.equal(currentPage.rows.length, currentReceipts);
		assert(
			currentPage.rows.every(
				({ sampledAt }) => sampledAt === at(20) || sampledAt === at(30),
			),
		);
		const archivedTrend = await trend(channelId, old.id);
		assert.equal(archivedTrend.source, "push");
		assert.deepEqual(
			[...new Set(archivedTrend.points.map(({ bitrate }) => bitrate))],
			[9000],
		);
		assert.deepEqual(
			(await trend(otherChannelId, current.id)).points,
			[],
			"A channel must not display another channel's Push trend",
		);
		const pollHistory = await db.liveHeartbeat.findMany({
			where: { liveChannelId: channelId },
			select: { liveChannelRunId: true, at: true },
		});
		assert.deepEqual(pollHistory, [
			{ liveChannelRunId: current.id, at: new Date(pollTime) },
		]);
		assert.equal(
			await db.webhookEvent.count({
				where: {
					receiverTokenHash: {
						in: [hashWebhookToken(old.token), hashWebhookToken(current.token)],
					},
				},
			}),
			6,
			"Keep raw retries and the unbound receipt, without storing a failed signature",
		);
		return {
			acceptedDeliveries: oldReceipts + currentReceipts + 1,
			discardedPolls: 1,
		};
	} finally {
		oldAnswer.resolve(pollSample(at(4), 9800));
		await oldPoll?.catch(() => undefined);
		await db.$transaction(async (tx) => {
			const hashes = [old, current].flatMap((run) =>
				run ? [hashWebhookToken(run.token)] : [],
			);
			await tx.webhookEvent.deleteMany({
				where: { receiverTokenHash: { in: hashes } },
			});
			await tx.webhookRegistration.deleteMany({
				where: { bitmovinAccountId: accountId },
			});
			await tx.liveChannel.deleteMany({
				where: { id: { in: [channelId, otherChannelId] } },
			});
			await tx.bitmovinAccount.deleteMany({ where: { id: accountId } });
		});
	}
}

async function main() {
	const path = process.argv[2];
	assert(path, "Supply the private installed-GUI fixture path");
	const fixture = loadFixture(path);
	const db = createPrismaClient(fixture.runtimeUrl);
	try {
		const tenant = createTenantPrismaClient(db, DEFAULT_ORGANIZATION_ID);
		const api = await installedApi(fixture);
		const master = await resolveWebhookMasterSecret({
			prisma: tenant,
			cipher: cipherFromEnv(fixture.env),
			envSecret: fixture.env.BITMOVIN_WEBHOOK_SECRET,
		});
		const orders = new Set<string>();
		let sequences = 0;
		let acceptedDeliveries = 0;
		let discardedPolls = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.shuffledSubarray([...STEPS], {
					minLength: STEPS.length,
					maxLength: STEPS.length,
				}),
				async (order) => {
					const result = await exercise(tenant, api, master.secret, order);
					sequences++;
					acceptedDeliveries += result.acceptedDeliveries;
					discardedPolls += result.discardedPolls;
					orders.add(order.join(","));
				},
			),
			{ numRuns: SEQUENCES, seed: 20261203, endOnFailure: true },
		);
		assert(orders.size >= 4, "Explore distinct receipt/Poll schedules");
		console.log(
			`Live heartbeat journey passed: ${sequences} sequences, ${acceptedDeliveries} accepted deliveries, ${discardedPolls} discarded polls`,
		);
	} finally {
		await db.$disconnect();
	}
}

main().catch((error: unknown) => {
	console.error(
		error instanceof Error ? error.message : "Live heartbeat fixture failed",
	);
	process.exitCode = 1;
});
