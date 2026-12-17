import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	queueBlocked,
	queueSnapshot,
} from "../deploy/aws-cpu-demo/host-scripts/queues.mjs";

const docker = (...args) =>
	execFileSync("docker", args, { encoding: "utf-8", timeout: 120000 }).trim();
const { Redis } = createRequire(
	new URL("../deploy/aws-cpu-demo/host-scripts/package.json", import.meta.url),
)("ioredis");
const { Queue } = createRequire(
	new URL("../apps/worker/package.json", import.meta.url),
)("bullmq");
const image = readFileSync(
	new URL("../docker-compose.yml", import.meta.url),
	"utf8",
).match(/image: (redis:[^\s]+@sha256:[a-f0-9]{64})/)[1];
const id = docker("run", "-d", "--rm", "--publish", "127.0.0.1::6379", image);
let redis, queue;
try {
	// Wait for the disposable server before connecting through Docker's proxy.
	docker(
		"exec",
		id,
		"sh",
		"-ec",
		'for i in $(seq 1 100); do if [ "$(redis-cli ping)" = PONG ]; then exit 0; fi; sleep 0.1; done; exit 1',
	);
	const address = docker("port", id, "6379/tcp");
	assert.match(address, /^127\.0\.0\.1:\d+$/);
	redis = new Redis(`redis://${address}`, { maxRetriesPerRequest: 3 });
	await redis.ping();
	const busy = async () => queueBlocked(await queueSnapshot(redis));
	assert.equal(await busy(), false);
	queue = new Queue("live-channel-lifecycle", { connection: redis });
	await queue.upsertJobScheduler(
		"live-heartbeat-sweep",
		{ every: 10000 },
		{ name: "heartbeat-sweep", data: { systemSweep: "heartbeat" } },
	);
	assert.equal(await busy(), false);
	const job = await queue.add("heartbeat-sweep", { systemSweep: "heartbeat" });
	assert.equal(await busy(), true);
	await job.remove();
	assert.equal(await busy(), false);
	for (const key of [
		"bull:unrecognized:meta",
		"bitovp:vmaf-resources:v1:{vmaf-resources}:active",
	]) {
		await redis.hset(key, "owned", "yes");
		assert.equal(await busy(), true);
		await redis.del(key);
	}
	await queue.pause();
	assert.equal(await busy(), true);
	await queue.resume();
	assert.equal(await busy(), false);
	console.log(
		"Redis and BullMQ: idle, genuine control schedule, tenant work, unknown queue, active lease, pause and resume passed",
	);
} finally {
	await queue?.close();
	redis?.disconnect();
	docker("rm", "-f", "-v", id);
}
