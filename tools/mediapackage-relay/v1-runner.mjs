import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createHlsPublisher } from "./v1-publish.mjs";
import { createV1Source } from "./v1-source.mjs";
import { createV1Upload } from "./v1-upload.mjs";

export async function loadRelayConfig(path) {
	const file = await open(path, "r");
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.mode & 0o077 || stat.size > 32768)
			throw new Error("Expected a private configuration file");
		return JSON.parse(await file.readFile("utf8"));
	} finally {
		await file.close();
	}
}

function measure(operation, handler) {
	return async (...args) => {
		try {
			return await handler(...args);
		} catch (error) {
			const status = error?.status;
			throw Object.assign(new Error(operation), {
				operation,
				...(Number.isInteger(status) && status >= 100 && status <= 599
					? { status }
					: {}),
			});
		}
	};
}

export function createRelay(config, stateDir) {
	const { url, read } = createV1Source(config.source);
	const put = createV1Upload(config.destination);
	const identity = JSON.stringify([
		url,
		// Keep the original checkpoint identity for both AWS URL spellings.
		config.destination.upstream.replace(/\/channel$/, "/channel.m3u8"),
	]);
	const id = createHash("sha256").update(identity).digest("hex");
	const publisher = createHlsPublisher({
		identity,
		stateFile: resolve(stateDir, `${id}.json`),
		read: measure("source", read),
		put: measure("destination", put),
	});
	return { id, sync: publisher.sync };
}

// A poll starts only after the previous window has completed. Back off on
// failure, keeping the same checkpoint. Never log paths or upstream messages.
export async function runRelay({ sync, signal, log, wait = delay }) {
	let failures = 0;
	let ticks = 0;
	while (!signal.aborted) {
		try {
			const result = await sync({ signal });
			if (result.ended) {
				log({ event: "ended", ...result });
				return;
			}
			if (!ticks || failures || result.playlists || ticks % 30 === 0)
				log({ event: result.playlists ? "published" : "unchanged", ...result });
			failures = 0;
		} catch (error) {
			if (signal.aborted) break;
			failures++;
			const operation = ["source", "destination"].includes(error?.operation)
				? error.operation
				: "playlist-or-state";
			const status = error?.status;
			log({
				event: "retry",
				operation,
				failures,
				...(Number.isInteger(status) && status >= 100 && status <= 599
					? { status }
					: {}),
			});
		}
		ticks++;
		if (!signal.aborted)
			await wait(
				Math.min(15000, 1000 * 2 ** Math.min(4, failures)),
				undefined,
				{ signal },
			).catch((err) => {
				if (!signal.aborted) throw err;
			});
	}
}

async function main([mode, path, stateDir, ...extra]) {
	if (
		!["--check", "--run"].includes(mode) ||
		!path ||
		!stateDir ||
		extra.length
	)
		throw new Error("invalid arguments");
	const { sync, id } = createRelay(await loadRelayConfig(path), stateDir);
	const log = (value) =>
		console.log(JSON.stringify({ relay: id.slice(0, 12), ...value }));
	if (mode === "--check") return log({ event: "configuration-valid" });
	const controller = new AbortController();
	for (const name of ["SIGTERM", "SIGINT"])
		process.once(name, () => controller.abort());
	await runRelay({ sync, log, signal: controller.signal });
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	main(process.argv.slice(2)).catch(() => {
		console.error(
			"Cannot initialize v1 relay. Expected --check or --run, a private JSON file and a state directory.",
		);
		process.exitCode = 1;
	});
}
