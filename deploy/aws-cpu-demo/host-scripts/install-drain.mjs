// Called by install.sh with both the deployment and safe-stop locks held.
// The incoming release owns recovery. Never boot the failed candidate to stop it.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { cleanExit, runtime, safeStop } from "./safe-stop.mjs";

const exec = promisify(execFile);
const apps = ["web", "worker", "gateway"];
const inactive = (state) =>
	!state || ["created", "exited"].includes(state.status);
const journal = ".deploy-pending/journal.json";

async function inventory() {
	// Inspect by project label, independently of possibly broken Compose files.
	const { stdout } = await exec("docker", [
		"ps",
		"--all",
		"--no-trunc",
		"--filter",
		"label=com.docker.compose.project=bitovp",
		"--format",
		"{{.ID}}",
	]);
	const services = {};
	for (const id of stdout.trim().split("\n").filter(Boolean)) {
		if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("INVALID_CONTAINER_ID");
		const { stdout: record } = await exec("docker", [
			"inspect",
			"--format",
			'{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{.State.StartedAt}}',
			id,
		]);
		const [service, status, startedAt] = record.trim().split(" ");
		if (
			![...apps, "postgres", "redis", "migrate"].includes(service) ||
			services[service] ||
			!status ||
			!startedAt
		)
			throw new Error("UNEXPECTED_DEPLOYMENT_CONTAINER");
		services[service] = { id, status, startedAt };
	}
	if (!inactive(services.migrate)) throw new Error("MIGRATION_IN_PROGRESS");
	return services;
}

function offline(services) {
	if (!apps.every((service) => inactive(services[service])))
		throw new Error("DEPLOYMENT_STILL_ACTIVE");
}

// A failed pull, dependency check or first migration can precede creation
// of the database schema. Only reuse the last complete shutdown proof while
// no application process could have run since that proof.
function unchanged(record, services) {
	return apps.every((service) => {
		const state = services[service];
		// Only the preparation phase may replace containers without starting
		// them. After start, absence or an identity change requires a full scan.
		if (record.phase === "prepared" && (!state || state.status === "created"))
			return true;
		const previous = record.before[service];
		return (
			state &&
			inactive(state) &&
			previous?.id === state.id &&
			previous.status === state.status &&
			previous.startedAt === state.startedAt
		);
	});
}

// Docker may have stopped the data services after the failed activation.
// Only restart the two recorded containers. Creating an empty DB or queue
// here could make unresolved external work look idle.
export async function ensureStores(before, services, run) {
	const stores = ["postgres", "redis"];
	for (const name of stores) {
		const state = services[name];
		if (
			!state ||
			state.id !== before[name]?.id ||
			!["running", "exited"].includes(state.status)
		)
			throw new Error("DEPLOYMENT_STORE_CHANGED");
	}
	for (const name of stores) {
		const state = services[name];
		if (state.status === "exited") await run("docker", ["start", state.id]);
		for (let attempt = 0; ; attempt++) {
			const { stdout } = await run("docker", [
				"inspect",
				"--format",
				"{{.State.Health.Status}}",
				state.id,
			]);
			if (stdout.trim() === "healthy") break;
			if (attempt === 30) throw new Error("DEPLOYMENT_STORE_UNAVAILABLE");
			await sleep(1000);
		}
	}
}

// The old service may itself be the broken component. Keep systemd's
// listening socket open (Compose Requires it) and replace only its single
// server. The CLI deletes the incoming tree even on failure, so pin this
// repair under the private journal until a replacement has been installed.
export async function repairWatchServer({
	run = exec,
	source = fileURLToPath(new URL(".", import.meta.url)),
	pending = resolve(dirname(journal)),
	units = "/etc/systemd/system",
} = {}) {
	const service = "bitovp-watch-route-sync.service";
	const directory = await mkdtemp(join(pending, "watch-"));
	const server = "bitovp-watch-route-sync.mjs";
	await run("cp", [
		"-a",
		join(source, server),
		join(source, "route-sync.mjs"),
		join(source, "node_modules"),
		directory,
	]);
	const dropin = join(units, `${service}.d`);
	await mkdir(dropin, { recursive: true });
	const path = join(dropin, "bitovp-deploy.conf");
	const tmp = `${path}.tmp`;
	await writeFile(
		tmp,
		`[Service]\nExecStart=\nExecStart=/usr/bin/node ${join(directory, server)}\n`,
	);
	await rename(tmp, path);
	await run("systemctl", ["daemon-reload"]);
	await run("systemctl", ["reset-failed", service]);
	await run("systemctl", ["restart", service]);
}

export async function appRestartPolicy(services, policy, run = exec) {
	// Recovery can have only a subset of the three application containers.
	const ids = apps
		.filter((name) => policy !== "no" || services[name])
		.map((name) => services[name]?.id);
	if (!ids.length) return;
	if (!ids.every((id) => /^[a-f0-9]{64}$/.test(id)))
		throw new Error("INVALID_CONTAINER_ID");
	await run("docker", ["update", `--restart=${policy}`, ...ids]);
}

async function requireIdle(io) {
	if ((await io.blockers()).length) throw new Error("DEPLOYMENT_ACTIVE_WORK");
}

export async function quiesceCandidate(io, record) {
	const services = await io.inventory();
	if (record.phase !== "legacy" && unchanged(record, services)) return;
	await io.ensureStores(record.before, services);
	await io.repairWatch?.();
	await io.reconcile();
	const held = await io.fence();
	try {
		await requireIdle(io);
		for (const name of apps) {
			await held.verify();
			const state = (await io.inventory())[name];
			if (inactive(state)) continue; // A partial startup may have no gateway.
			if (
				!["running", "restarting"].includes(state.status) ||
				!cleanExit(name, await io.stop(name, held.verify, state.id))
			)
				throw new Error("DEPLOYMENT_STOP_FAILED");
			await held.verify();
		}
		offline(await io.inventory());
		await held.verify();
	} finally {
		await held.release();
	}
	await io.reconcile();
	await requireIdle(io);
	offline(await io.inventory());
}

async function save(entry, path) {
	const tmp = [path, randomUUID()].join(".");
	await writeFile(tmp, JSON.stringify(entry), { mode: 0o600, flag: "wx" });
	await rename(tmp, path);
}

async function claim(io, record, path) {
	const marker = {
		ownerRunId: record.ownerRunId,
		state: "deploying",
		startedAt: new Date().toISOString(),
	};
	await io.drain.write(marker);
	// Publish the tmpfiles source before marking this journal prepared.
	await save(marker, join(dirname(path), "draining"));
	await save({ ...record, phase: "prepared" }, path);
}

// The pre-journal host supplied no prior quiescence proof. A restart of
// this phase always repeats both scans, including for an offline inventory.
async function recoverLegacy(io, record, path) {
	const drain = await io.drain.read();
	const held = { ...record.original, state: "deploying" };
	if (
		!isDeepStrictEqual(record.original, drain) &&
		!isDeepStrictEqual(held, drain)
	)
		throw new Error("DRAIN_CHANGED");
	const sameStores = (services) => {
		for (const name of ["postgres", "redis"]) {
			if (services[name]?.id !== record.before[name].id)
				throw new Error("DEPLOYMENT_STORE_CHANGED");
		}
	};
	const services = await io.inventory();
	sameStores(services);
	// A boot must restore the same owner's gate and suppress automatic
	// activation before we restart even just a data store or sync server.
	// Until the journal exists a reboot enters through explicit approval.
	// Persist the marker that this entry point can validate first.
	const durable = join(dirname(path), "draining");
	await save(drain, durable);
	await save(record, path);
	await save(held, durable);
	await io.drain.write(held);
	await io.appRestartPolicy(services, "no");
	await quiesceCandidate(io, record);
	const before = await io.inventory();
	offline(before);
	sameStores(before);
	if (!isDeepStrictEqual(held, await io.drain.read()))
		throw new Error("DRAIN_CHANGED");
	await save(
		{ ownerRunId: record.ownerRunId, before, phase: "prepared" },
		path,
	);
}

export async function transition(io, operation, path = journal) {
	const drain = await io.drain.read();
	if (operation === "upgrade") {
		if (drain) throw new Error("DRAIN_CHANGED");
		// Pre-journal sync servers do not support reconcileForStop. Swap
		// their service once, after draining and before the first check.
		let repair = io.repairWatch;
		const result = await safeStop({
			...io,
			async reconcile() {
				await repair?.();
				repair = undefined;
				await io.reconcile();
			},
		});
		if (!result.ok) throw new Error(result.code);
		return;
	}
	// A pre-journal installer can leave a failed release behind a drain.
	// Its stop command would try to boot that release. An operator must
	// independently identify both existing stores and the specific gate.
	if (operation === "legacy") {
		const approval = JSON.parse(
			await readFile(join(dirname(path), "legacy.json"), "utf8"),
		);
		if (
			!["draining", "recovery_pending"].includes(drain?.state) ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
				drain.ownerRunId,
			) ||
			drain.ownerRunId !== approval.ownerRunId
		)
			throw new Error("DRAIN_CHANGED");
		const before = await io.inventory();
		for (const name of ["postgres", "redis"]) {
			if (
				!/^[a-f0-9]{64}$/.test(approval[name]) ||
				before[name]?.id !== approval[name]
			)
				throw new Error("DEPLOYMENT_STORE_CHANGED");
		}
		return recoverLegacy(
			io,
			{
				ownerRunId: drain.ownerRunId,
				original: drain,
				before,
				phase: "legacy",
			},
			path,
		);
	}
	if (operation === "fresh" || operation === "stopped") {
		const before = await io.inventory();
		offline(before);
		if (
			operation === "fresh"
				? drain || Object.keys(before).length
				: !drain?.ownerRunId || drain.state !== "draining"
		)
			throw new Error("DRAIN_CHANGED");
		const ownerRunId = drain?.ownerRunId ?? randomUUID();
		const record = {
			ownerRunId,
			before,
			phase: "claiming",
		};
		await save(record, path);
		return claim(io, record, path);
	}
	const record = JSON.parse(await readFile(path, "utf8"));
	if (operation === "retry" && record.phase === "legacy")
		return recoverLegacy(io, record, path);
	// A process may have died between journaling the successful shutdown
	// and publishing its gate. No release files have been replaced yet.
	if (operation === "retry" && record.phase === "claiming") {
		const services = await io.inventory();
		offline(services);
		// A reboot before the durable marker was created can lose /run.
		// Resume only a claiming journal with the exact prior inventory.
		const fresh = !drain && isDeepStrictEqual(record.before, services);
		if (
			!record.ownerRunId ||
			(!fresh &&
				(drain?.ownerRunId !== record.ownerRunId ||
					!["draining", "deploying"].includes(drain.state))) ||
			!unchanged({ ...record, phase: "prepared" }, services)
		)
			throw new Error("DRAIN_CHANGED");
		return claim(io, record, path);
	}
	if (
		!record.ownerRunId ||
		drain?.ownerRunId !== record.ownerRunId ||
		drain.state !== "deploying"
	)
		throw new Error("DRAIN_CHANGED");
	if (operation === "retry") {
		if (!["prepared", "starting"].includes(record.phase))
			throw new Error("INVALID_DEPLOYMENT_PHASE");
		await quiesceCandidate(io, record);
		const before = await io.inventory();
		offline(before);
		await save({ ...record, phase: "prepared", before }, path);
	} else if (operation === "start" && record.phase === "prepared") {
		const before = await io.inventory();
		offline(before);
		if (
			![...apps, "postgres", "redis"].every((name) => before[name]) ||
			!unchanged(record, before)
		)
			throw new Error("DEPLOYMENT_CHANGED");
		await io.appRestartPolicy(before, "no");
		await save({ ...record, phase: "starting", before }, path);
	} else if (operation === "activate" && record.phase === "starting") {
		await io.healthy();
		const services = await io.inventory();
		if (!apps.every((name) => services[name]?.id === record.before[name]?.id))
			throw new Error("DEPLOYMENT_CHANGED");
		await io.drain.clear(record.ownerRunId, "deploying");
		await io.appRestartPolicy(services, "unless-stopped");
	} else throw new Error("INVALID_DEPLOYMENT_PHASE");
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	let io;
	try {
		io = await runtime();
		io.inventory = inventory;
		io.appRestartPolicy = appRestartPolicy;
		if (process.env.BITOVP_AWS_WATCH_SYNC_SOCKET)
			io.repairWatch = repairWatchServer;
		io.ensureStores = (before, services) =>
			ensureStores(before, services, exec);
		await transition(io, process.argv[2]);
	} catch (error) {
		console.error(
			"Deployment blocked",
			/^[A-Z_]+$/.test(error.message) ? error.message : "CHECK_FAILED",
		);
		process.exitCode = 1;
	} finally {
		await io?.close();
	}
}
