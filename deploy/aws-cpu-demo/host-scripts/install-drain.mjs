// Called by install.sh with both the deployment and safe-stop locks held.
// The incoming release owns recovery. Never boot the failed candidate to stop it.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cleanExit, runtime } from "./safe-stop.mjs";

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

async function requireIdle(io) {
	if ((await io.blockers()).length) throw new Error("DEPLOYMENT_ACTIVE_WORK");
}

export async function quiesceCandidate(io, record) {
	const services = await io.inventory();
	if (unchanged(record, services)) return;
	await io.ensureStores(record.before, services);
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
	await io.drain.write({
		ownerRunId: record.ownerRunId,
		state: "deploying",
		startedAt: new Date().toISOString(),
	});
	await save({ ...record, phase: "prepared" }, path);
}

export async function transition(io, operation, path = journal) {
	const drain = await io.drain.read();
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
			first: operation === "fresh",
		};
		await save(record, path);
		return claim(io, record, path);
	}
	const record = JSON.parse(await readFile(path, "utf8"));
	// A process may have died between journaling the successful shutdown
	// and publishing its gate. No release files have been replaced yet.
	if (operation === "retry" && record.phase === "claiming") {
		const services = await io.inventory();
		offline(services);
		const fresh = record.first && !drain && !Object.keys(services).length;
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
		await save({ ...record, phase: "starting", before }, path);
	} else if (operation === "activate" && record.phase === "starting") {
		await io.healthy();
		await io.drain.clear(record.ownerRunId, "deploying");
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
