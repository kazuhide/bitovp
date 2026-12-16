import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const remote = "https://github.com/kazuhide/bitovp.git";
// The setup can serve this one observed baseline while its successor adds
// build identity to HTTP health. Its port still has to be owned by the Web unit.
const bootstrapRevision = "bd9b4a6bd4c690238150046a2038eef6937391db";
const revisionPattern = /^[a-f0-9]{40}$/;
const slotPattern = /^[a-f0-9]{40}-[a-f0-9]{10}$/;
const prefix = "bitovp-dev-main-";
const owned = "# Managed by bitovp dev main installer";
const domain = "dev.bitovp.stream";
const ports = { web: 3185, upstream: 13185, pg: 15485, redis: 16385 };
const admin = "bitovp_dev_admin";
const runtimeRole = "bitovp_dev_runtime";
const pgBin = "/usr/lib/postgresql/17/bin";
const base = join(homedir(), ".local/share/bitovp-dev");
const pointer = join(base, "current");
const slots = join(base, "releases");
const journalPath = join(base, "cutover.json");
const ownerPath = join(base, "installation.json");
const secretPath = join(base, "secrets.json");
const lastFailure = join(base, "last-failure.json");
const smokeConfig = join(base, "authenticated-smoke.json");
const integrations = join(base, "integrations.env");
const integrationKeys = new Set([
	"FFMPEG_PATH",
	"FFPROBE_PATH",
	"BITOVP_AVC_ENCODER",
	"BITOVP_VAAPI_DEVICE",
	"BITOVP_LOCAL_SEMANTIC_ENABLED",
	"BITOVP_LOCAL_SEMANTIC_GATEWAY_URL",
	"BITOVP_LOCAL_SEMANTIC_GATEWAY_TOKEN",
	"BITOVP_LOCAL_SEMANTIC_CA_FILE",
	"BITOVP_LOCAL_SEMANTIC_PROFILE",
	"BITOVP_LOCAL_SEMANTIC_CONFIG_ID",
]);
const tool = join(base, "dev-main.mjs");
const node = process.execPath;
const systemd = (...args) => run("systemctl", ["--user", ...args]);
const service = (name) => `${prefix}${name}.service`;
const runEnv = () => ({
	HOME: homedir(),
	PATH: `${dirname(node)}:/usr/local/bin:/usr/bin:/bin`,
	LANG: process.env.LANG ?? "C.UTF-8",
	COREPACK_HOME: join(base, "corepack"),
	XDG_CACHE_HOME: join(base, "cache"),
	NPM_CONFIG_USERCONFIG: "/dev/null",
	...(process.env.XDG_RUNTIME_DIR
		? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
		: {}),
	...(process.env.DBUS_SESSION_BUS_ADDRESS
		? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }
		: {}),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	NEXT_TELEMETRY_DISABLED: "1",
	TURBO_TELEMETRY_DISABLED: "1",
});

function assertDev(condition, message) {
	if (!condition) throw new Error(message);
}
function run(
	command,
	args,
	{ cwd = base, env = {}, timeout = 45_000, log, killSignal } = {},
) {
	const fd = log ? openSync(log, "a", 0o600) : null;
	try {
		return execFileSync(command, args, {
			cwd,
			env: { ...runEnv(), ...env },
			timeout,
			killSignal,
			maxBuffer: 512 * 1024,
			stdio: ["ignore", fd ?? "pipe", fd ?? "pipe"],
			encoding: "utf8",
		})?.trim();
	} catch {
		throw new Error(
			`${basename(command)} failed${log ? " (see the private build log)" : ""}`,
		);
	} finally {
		if (fd !== null) closeSync(fd);
	}
}
function syncPath(path) {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function atomic(path, content) {
	const temporary = `${path}.${randomBytes(5).toString("hex")}.next`;
	writeFileSync(temporary, content, { flag: "wx", mode: 0o600, flush: true });
	renameSync(temporary, path);
	syncPath(dirname(path));
}
const json = (path, value) =>
	atomic(path, `${JSON.stringify(value, null, 2)}\n`);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const slotPath = (slot) => {
	assertDev(slotPattern.test(slot ?? ""), "Invalid dev release slot");
	return join(slots, slot);
};
const database = (slot) => `dev_${slot.slice(0, 16)}_${slot.slice(-10)}`;
const commitOf = (slot) => slot.slice(0, 40);
function selected() {
	try {
		const slot = basename(readlinkSync(pointer));
		assertDev(
			realpathSync(pointer) === slotPath(slot),
			"Dev selector points outside its owned slot",
		);
		return slot;
	} catch (error) {
		if (error.code === "ENOENT" && !existsSync(pointer)) return null;
		throw error;
	}
}
function select(slot) {
	const next = `${pointer}.${randomBytes(5).toString("hex")}.next`;
	symlinkSync(slotPath(slot), next, "dir");
	renameSync(next, pointer);
	syncPath(base);
}

function cutoverPhase(journal, current) {
	const { previous, candidate } = journal;
	assertDev(
		slotPattern.test(candidate ?? "") &&
			(previous === null || slotPattern.test(previous)) &&
			candidate !== previous,
		"Invalid dev cutover journal",
	);
	assertDev(
		current === previous || current === candidate,
		"The dev selector has an unexpected revision",
	);
	// With the first controller, a selected candidate may already have
	// received writes even when its publication receipt is missing.
	const phase =
		journal.phase === undefined
			? current === candidate
				? "committed"
				: "preparing"
			: journal.phase;
	assertDev(
		phase === "committed" || (phase === "preparing" && current === previous),
		"Invalid dev cutover phase",
	);
	return phase;
}

export function stableLaunchSlot(current, journal) {
	if (journal) {
		cutoverPhase(journal, current);
		assertDev(
			journal.phase === "committed" && current === journal.candidate,
			"The stable dev services are fenced during cutover",
		);
	}
	return current;
}

async function finishCutover(ops, { previous, candidate }) {
	if (ops.current() !== candidate) ops.select(candidate);
	if (ops.published(candidate)) {
		await ops.restore(candidate);
	} else {
		const receipt = await ops.start(candidate);
		ops.publish(candidate, previous, receipt);
	}
	ops.clearJournal();
	return candidate;
}

export async function recoverCutover(ops, journal) {
	if (cutoverPhase(journal, ops.current()) === "committed") {
		// Reestablish durability before starting a writer after a crash or
		// uncertain rename. Recovery retains the candidate's database and queue.
		const committed = { ...journal, phase: "committed" };
		ops.writeJournal(committed);
		return finishCutover(ops, committed);
	}
	// Preparation never changes the selector. Redis may still be serving
	// the previous data if its snapshot failed. Resume that stack in place.
	ops.clearJournal();
	if (journal.previous) await ops.restore(journal.previous);
	return journal.previous;
}

export async function applyCutover(ops, { previous, candidate }) {
	const journal = { previous, candidate, phase: "preparing" };
	cutoverPhase(journal, ops.current());
	ops.writeJournal(journal);
	const committed = { ...journal, phase: "committed" };
	try {
		await ops.pause();
		await ops.prepare(candidate, previous);
		await ops.stage(candidate);
		await ops.syncCandidate(candidate);
		// This is the point after which a new boot must retain this database
		// and queue. A stable writer can start only after the write is durable.
		ops.writeJournal(committed);
	} catch (error) {
		const observed = ops.readJournal();
		if (observed?.phase === "preparing") await recoverCutover(ops, observed);
		throw error;
	}
	return finishCutover(ops, committed);
}

export async function restoreLocalStack(ops) {
	const pending = ops.readJournal();
	if (pending) return recoverCutover(ops, pending);
	const current = ops.current();
	if (current) await ops.restore(current);
	return current;
}

export async function restoreAndFetchMain(ops, fetchMain = mainSource) {
	const previous = await restoreLocalStack(ops);
	return { previous, revision: fetchMain() };
}

export function retirementPlan(records, owner, protectedSlots) {
	if (!/^[a-f0-9]{32}$/.test(owner ?? "")) return [];
	return records
		.filter(
			({ slot, marker }) =>
				slotPattern.test(slot) &&
				marker?.owner === owner &&
				marker.slot === slot &&
				!protectedSlots.includes(slot),
		)
		.map(({ slot }) => slot);
}

export function retryDeferred(failure, revision, now = Date.now()) {
	return (
		failure?.revision === revision &&
		Number.isFinite(failure.failedAt) &&
		failure.failedAt <= now &&
		now - failure.failedAt < 10 * 60_000
	);
}

export function inspectPublication(health, commit, buildId) {
	assertDev(
		health?.status === "ok" && health.service === "bitovp-web",
		"Dev Web health did not pass",
	);
	if (
		commit === bootstrapRevision &&
		!Object.hasOwn(health, "commit") &&
		!Object.hasOwn(health, "buildId")
	)
		return { observedIdentity: false };
	assertDev(
		health.commit === commit,
		"Serving Web revision did not match the deploy",
	);
	assertDev(
		health.buildId === buildId,
		"Serving Web build did not match the deploy",
	);
	return { observedIdentity: true };
}

function unitQuote(path) {
	return JSON.stringify(path.replaceAll("%", "%%"));
}
export function unitFiles(directory, executable) {
	const cli = `${unitQuote(executable)} ${unitQuote(join(directory, "dev-main.mjs"))}`;
	const unit = (
		description,
		command,
		extraService = "",
		depends = "",
	) => `${owned}
[Unit]
Description=${description}
${depends}
[Service]
UMask=0077
ExecStart=${command}
KillMode=control-group
TimeoutStopSec=15s
${extraService}
`;
	const depends = `Requires=${service("postgres")} ${service("redis")}
After=${service("postgres")} ${service("redis")}`;
	return {
		[service("postgres")]: unit(
			"bitovp dev PostgreSQL",
			`${cli} postgres`,
			"Restart=on-failure",
		),
		[service("redis")]: unit(
			"bitovp dev Redis",
			`${cli} redis`,
			"Restart=on-failure",
		),
		[service("web")]: unit(
			"bitovp dev Web",
			`${cli} web`,
			"Restart=on-failure",
			depends,
		),
		[service("worker")]: unit(
			"bitovp dev Worker",
			`${cli} worker`,
			"Restart=on-failure",
			depends,
		),
		[service("update")]: unit(
			"Build and activate merged bitovp main on dev",
			`/usr/bin/flock --exclusive --nonblock -E 75 ${unitQuote(join(directory, "deploy.lock"))} ${cli} deploy`,
			"Type=oneshot\nTimeoutStartSec=25min\nSuccessExitStatus=75",
			`Requires=${service("postgres")}\nAfter=${service("postgres")}`,
		),
		[`${prefix}update.timer`]: `${owned}
[Unit]
Description=Check merged bitovp main for the dev environment

[Timer]
OnStartupSec=20s
OnUnitInactiveSec=120s
AccuracySec=10s
Unit=${service("update")}

[Install]
WantedBy=timers.target
`,
	};
}

function psql(sql) {
	const secrets = read(secretPath);
	return run(
		join(pgBin, "psql"),
		[
			"--no-psqlrc",
			"--no-password",
			"--host",
			"127.0.0.1",
			"--port",
			String(ports.pg),
			"--username",
			admin,
			"--dbname",
			"postgres",
			"-tA",
			"-v",
			"ON_ERROR_STOP=1",
			"-c",
			sql,
		],
		{
			env: { PGPASSWORD: secrets.pg, PGCONNECT_TIMEOUT: "4" },
			timeout: 120_000,
		},
	);
}
function redis(args) {
	const secrets = read(secretPath);
	return run(
		"/usr/bin/redis-cli",
		["--raw", "-h", "127.0.0.1", "-p", String(ports.redis), ...args],
		{
			env: { REDISCLI_AUTH: secrets.redis },
		},
	);
}
async function attempt(check, timeoutMs, label) {
	const end = Date.now() + timeoutMs;
	let reason;
	while (Date.now() < end) {
		try {
			const answer = await check();
			if (answer) return answer;
		} catch (error) {
			reason = error.message;
		}
		await delay(400);
	}
	throw new Error(reason ? `${label}. Last check: ${reason}` : label);
}
function sameRedis(slot) {
	return (
		redis(["CONFIG", "GET", "dir"]) === `dir\n${join(slotPath(slot), "redis")}`
	);
}
function pnpm(args, cwd, options) {
	return run(join(dirname(node), "corepack"), ["pnpm", ...args], {
		cwd,
		...options,
	});
}

function install() {
	assertDev(
		process.platform === "linux" && process.getuid() !== 0,
		"Install under the unprivileged Linux dev user",
	);
	assertDev(
		Number(process.versions.node.split(".")[0]) >= 24,
		"Run the installer with the host's Node.js 24 or newer",
	);
	mkdirSync(base, { recursive: true, mode: 0o700 });
	assertDev(
		lstatSync(base).isDirectory() &&
			(lstatSync(base).mode & 0o077) === 0 &&
			realpathSync(base) === base,
		"Dev state must be a private directory",
	);
	mkdirSync(slots, { recursive: true, mode: 0o700 });
	mkdirSync(join(base, "socket"), { recursive: true, mode: 0o700 });
	if (!existsSync(ownerPath))
		json(ownerPath, { owner: randomBytes(16).toString("hex") });
	if (!existsSync(secretPath)) {
		writeFileSync(
			secretPath,
			JSON.stringify({
				pg: randomBytes(36).toString("base64url"),
				runtimePg: selectRuntimePassword(),
				redis: randomBytes(36).toString("base64url"),
				session: randomBytes(48).toString("base64url"),
				master: randomBytes(32).toString("base64"),
			}),
			{ flag: "wx", mode: 0o600, flush: true },
		);
		syncPath(base);
	}
	if (!existsSync(join(base, "postgres/PG_VERSION"))) {
		const pwfile = join(
			base,
			`postgres-init-${randomBytes(5).toString("hex")}`,
		);
		writeFileSync(pwfile, `${read(secretPath).pg}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		try {
			run(join(pgBin, "initdb"), [
				"-D",
				join(base, "postgres"),
				"-U",
				admin,
				"-A",
				"scram-sha-256",
				"--pwfile",
				pwfile,
				"--no-locale",
				"-E",
				"UTF8",
			]);
		} finally {
			unlinkSync(pwfile);
		}
	}
	const unitDir = join(homedir(), ".config/systemd/user");
	mkdirSync(unitDir, { recursive: true });
	const units = unitFiles(base, node);
	for (const filename of Object.keys(units)) {
		const path = join(unitDir, filename);
		assertDev(
			!existsSync(path) ||
				(lstatSync(path).isFile() &&
					readFileSync(path, "utf8").startsWith(owned)),
			"A dev-named user service already exists",
		);
	}
	atomic(tool, readFileSync(fileURLToPath(import.meta.url)));
	for (const [filename, content] of Object.entries(units))
		atomic(join(unitDir, filename), content);
	systemd("daemon-reload");
	systemd("enable", "--now", `${prefix}update.timer`);
	systemd("start", "--no-block", service("update"));
	console.log("bitovp dev updater scheduled");
}

function mainSource() {
	const mirror = join(base, "source.git");
	if (!existsSync(mirror)) run("git", ["init", "--bare", mirror]);
	const git = (...args) =>
		run("git", ["--git-dir", mirror, ...args], { timeout: 120_000 });
	git("fetch", "--depth=1", "--no-tags", remote, "refs/heads/main");
	const commit = git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
	assertDev(revisionPattern.test(commit), "Could not read merged main");
	return commit;
}
const owner = () => {
	const value = read(ownerPath).owner;
	assertDev(
		/^[a-f0-9]{32}$/.test(value ?? ""),
		"Dev ownership marker is invalid",
	);
	return value;
};
const markerPath = (slot) => join(slotPath(slot), "owned.json");
function build(slot) {
	const commit = commitOf(slot);
	const directory = slotPath(slot);
	mkdirSync(directory, { mode: 0o700 });
	json(markerPath(slot), { owner: owner(), slot });
	const cwd = join(directory, "source");
	mkdirSync(cwd, { mode: 0o700 });
	const archive = join(directory, "source.tar");
	run("git", [
		"--git-dir",
		join(base, "source.git"),
		"archive",
		"-o",
		archive,
		commit,
	]);
	run("tar", ["-xf", archive, "-C", cwd]);
	unlinkSync(archive);
	assertDev(
		readFileSync(join(cwd, "SOURCE_REVISION"), "utf8").trim() === commit,
		"Source archive identity differs from main",
	);
	const options = { timeout: 600_000, log: join(directory, "build.log") };
	pnpm(
		[
			"install",
			"--frozen-lockfile",
			"--store-dir",
			join(base, "pnpm-store"),
			// Keep dependency links in the release mounted by authenticated smoke.
			"--config.virtual-store-type=project",
			"--config.virtual-store-dir=node_modules/.pnpm",
		],
		cwd,
		options,
	);
	pnpm(["--filter", "@bitovp/db", "build"], cwd, options);
	pnpm(["--filter", "@bitovp/web", "build"], cwd, options);
	pnpm(
		[
			"--filter",
			"@bitovp/worker",
			"exec",
			"tsc",
			"--noEmit",
			"--incremental",
			"false",
		],
		cwd,
		options,
	);
}

export function selectRuntimePassword(persisted, slot, previousUrl) {
	const valid = (value) => /^[A-Za-z0-9_-]{16,128}$/.test(value ?? "");
	if (persisted !== undefined)
		assertDev(valid(persisted), "Invalid dev runtime database credential");
	if (!slot) return persisted ?? randomBytes(32).toString("base64url");
	const url = URL.parse(previousUrl ?? "");
	assertDev(
		url?.protocol === "postgresql:" &&
			url.hostname === "127.0.0.1" &&
			url.port === String(ports.pg) &&
			url.pathname === `/${database(slot)}` &&
			url.username === runtimeRole &&
			valid(url.password),
		"Invalid selected dev runtime database credential",
	);
	assertDev(
		persisted === undefined || persisted === url.password,
		"The selected dev runtime database credential does not match the installation",
	);
	return url.password;
}

function prepareSlotRole(slot) {
	const dir = slotPath(slot);
	const migrateEnv = join(dir, "migrate.env");
	const runtimeEnv = join(dir, "runtime.env");
	pnpm(
		[
			"--filter",
			"@bitovp/db",
			"exec",
			"tsx",
			"scripts/prepare-runtime-role.ts",
			"--admin-env",
			migrateEnv,
			"--app-env",
			runtimeEnv,
		],
		join(dir, "source"),
		{ log: join(dir, "database.log"), timeout: 120_000 },
	);
	syncPath(migrateEnv);
	syncPath(runtimeEnv);
	syncPath(dir);
}

function runtimePassword(slot) {
	const secrets = read(secretPath);
	const password = selectRuntimePassword(
		secrets.runtimePg,
		slot,
		slot ? runtimeConfig(slot).DATABASE_URL : undefined,
	);
	if (secrets.runtimePg === undefined) {
		// Adopt the selected slot from the original controller. Reapplying
		// that credential repairs a prior interrupted legacy role update.
		if (slot) prepareSlotRole(slot);
		json(secretPath, { ...secrets, runtimePg: password });
	}
	return password;
}

const nativeMediaDefaults = `FFMPEG_PATH=/opt/bitovp/ffmpeg/bin/ffmpeg
FFPROBE_PATH=/opt/bitovp/ffmpeg/bin/ffprobe`;

// Verify the resolved pair before provisioning the candidate database. A
// missing or mismatched native installation must leave the active slot alone.
export function verifyDevMedia(integrationEnv, invoke = run) {
	const { FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe } = parseEnv(
		`${nativeMediaDefaults}\n${integrationEnv}`,
	);
	const version = (tool, name) => {
		assertDev(tool?.startsWith("/"), "Expected absolute media tool paths");
		const banner = invoke(tool, ["-version"]);
		const [program, , revision] = banner.split(/\s+/u);
		assertDev(
			program === name &&
				/-fileqc\d+-lgpl\d+$/u.test(revision) &&
				invoke(tool, ["-L"]).includes("Lesser General Public License"),
			"Install the unified native FFmpeg build before upgrading",
		);
		return revision;
	};
	const revision = version(ffmpeg, "ffmpeg");
	assertDev(
		revision === version(ffprobe, "ffprobe"),
		"The native FFmpeg pair must match",
	);
	const filters = invoke(ffmpeg, ["-hide_banner", "-filters"]);
	const legacyArea = revision === "n8.1.3-34-ga35157abb9-fileqc14-lgpl1";
	const activeArea = legacyArea
		? /\bbitovp_active_area\b/u
		: /\bactiveareadetect\b/u;
	assertDev(
		activeArea.test(filters) && /\blibvmaf\b/u.test(filters),
		"Missing native FFmpeg measurement filters",
	);
	const shadow = Number(/-fileqc(\d+)-lgpl1$/u.exec(revision)?.[1]) >= 17;
	if (shadow) {
		assertDev(
			/\bvideoqc\b/u.test(filters) && /\baudioqc\b/u.test(filters),
			"Missing native FFmpeg shadow measurement filters",
		);
	}
	const legacyLogging =
		legacyArea || revision === "n9.1-0-g74e4393595-fileqc15-lgpl1";
	const instance = legacyLogging ? "log_qc" : "log_instance";
	for (const [filter, option] of [
		["ebur128", legacyLogging ? "framelog_qc" : "log_measurements"],
		["metadata", instance],
		["ametadata", instance],
		["astats", instance],
		["blackdetect", "log_pts"],
		["freezedetect", "log_pts"],
		...(shadow ? [["tpad", "quiet_missing_end"]] : []),
	]) {
		const help = invoke(ffmpeg, ["-hide_banner", "-h", `filter=${filter}`]);
		assertDev(
			new RegExp(`^\\s*${option}\\s+`, "mu").test(help),
			`Missing native FFmpeg option ${filter}.${option}`,
		);
	}
}

function prepare(slot, previous, integrationEnv) {
	const dir = slotPath(slot);
	const secrets = read(secretPath);
	const marker = read(markerPath(slot));
	assertDev(
		marker.owner === owner() && marker.slot === slot,
		"Dev candidate is not owned by this installation",
	);
	const password = runtimePassword(previous);
	assertDev(
		!psql(`SELECT 1 FROM pg_database WHERE datname='${database(slot)}'`),
		"Dev candidate database already exists",
	);
	json(markerPath(slot), { ...marker, databaseRequested: true });
	psql(
		`CREATE DATABASE "${database(slot)}"${previous ? ` TEMPLATE "${database(previous)}"` : ""}`,
	);
	const pg = `postgresql://${admin}:${secrets.pg}@127.0.0.1:${ports.pg}/${database(slot)}`;
	const migrateEnv = join(dir, "migrate.env");
	atomic(
		migrateEnv,
		`DATABASE_URL=${pg}\nRUNTIME_DATABASE_ROLE=${runtimeRole}\n`,
	);
	const redisDir = join(dir, "redis");
	mkdirSync(redisDir, { mode: 0o700 });
	if (previous) {
		const snapshot = join(redisDir, "dump.rdb");
		copyFileSync(join(slotPath(previous), "redis/dump.rdb"), snapshot);
		syncPath(snapshot);
		syncPath(redisDir);
	}
	atomic(
		join(dir, "redis.conf"),
		`bind 127.0.0.1
port ${ports.redis}
protected-mode yes
requirepass ${secrets.redis}
dir "${redisDir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"
dbfilename dump.rdb
appendonly no
save 60 1
`,
	);
	const runtime = join(dir, "runtime.env");
	atomic(
		runtime,
		`NODE_ENV=production
AUTH_MODE=users
AUTH_SESSION_SECRET=${secrets.session}
MASTER_KEY=${secrets.master}
PUBLIC_BASE_URL=https://${domain}
ALLOWED_ORIGIN_HOSTS=${domain},127.0.0.1,localhost
TRUSTED_PROXY_CIDRS=127.0.0.1/32
BITOVP_BIND_HOST=127.0.0.1
PORT=${ports.web}
BITOVP_INTERNAL_PORT=${ports.upstream}
BITOVP_COMMIT=${commitOf(slot)}
REDIS_URL=redis://:${secrets.redis}@127.0.0.1:${ports.redis}
${nativeMediaDefaults}
VOD_INPUT_PREVIEW_DIR=${join(base, "vod-previews")}
DATABASE_URL=postgresql://${runtimeRole}:${password}@127.0.0.1:${ports.pg}/${database(slot)}
${integrationEnv}
`,
	);
	const cwd = join(dir, "source");
	const log = join(dir, "database.log");
	prepareSlotRole(slot);
	pnpm(
		[
			"--filter",
			"@bitovp/db",
			"exec",
			"tsx",
			"scripts/migrate.ts",
			"deploy",
			"--admin-env",
			migrateEnv,
		],
		cwd,
		{ log, timeout: 240_000 },
	);
}

const workerReadyPath = (slot) => join(slotPath(slot), "worker-ready.json");
const invocationIdPattern = /^[a-f0-9]{32}$/;

export function observeWorkerStartup(invocationId, record) {
	assertDev(
		invocationIdPattern.test(invocationId ?? ""),
		"Missing dev Worker invocation",
	);
	const pending = new Set([
		"usageStatistics",
		"orchestrator",
		"liveChannel",
		"vmafRunner",
		"feederManager",
		"storageInspect",
		"notify",
		"startupProbe",
		"slateNormalize",
	]);
	let prefix = "";
	return (chunk) => {
		if (pending.size === 0) return;
		const lines = chunk.toString().split("\n");
		for (const [index, segment] of lines.entries()) {
			prefix += segment.slice(0, 64 - prefix.length);
			if (index === lines.length - 1) return;
			const key = /^\[worker:([A-Za-z]+)\] listening on "/.exec(prefix)?.[1];
			prefix = "";
			if (pending.delete(key) && pending.size === 0) {
				record({ invocationId });
				return;
			}
		}
	};
}

export function workerReadinessMatches(receipt, invocationId) {
	return (
		invocationIdPattern.test(invocationId ?? "") &&
		receipt?.invocationId === invocationId
	);
}

function workerObserved(slot) {
	const invocationId = systemd(
		"show",
		"--value",
		"--property",
		"InvocationID",
		service("worker"),
	);
	return workerReadinessMatches(
		readIfPresent(workerReadyPath(slot)),
		invocationId,
	);
}

export async function startWorkerWithReadiness({ start, restart, wait }) {
	start();
	try {
		await wait();
	} catch {
		restart();
		await wait();
	}
}
function runtimeConfig(slot) {
	return parseEnv(readFileSync(join(slotPath(slot), "runtime.env"), "utf8"));
}
function buildId(slot) {
	return readFileSync(
		join(slotPath(slot), "source/apps/web/.next/BUILD_ID"),
		"utf8",
	).trim();
}
function listenerPids(port) {
	const report = run("ss", ["-H", "-ltnp", `sport = :${port}`]);
	const lines = report.split("\n").filter((line) => line.trim());
	if (
		lines.length !== 1 ||
		!lines[0].split(/\s+/).includes(`127.0.0.1:${port}`)
	)
		return [];
	return [
		...new Set(
			[...lines[0].matchAll(/\bpid=(\d+)\b/g)].map((match) => match[1]),
		),
	];
}
function observeUnit(name, slot) {
	assertDev(isActive(name), `Dev ${name} unit is inactive`);
	const ctl = (key) =>
		systemd("show", "--value", "--property", key, service(name));
	const pid = ctl("MainPID");
	const group = ctl("ControlGroup");
	assertDev(
		/^[1-9][0-9]*$/.test(pid) && group.endsWith(`/${service(name)}`),
		"Dev process identity not observable",
	);
	assertDev(
		realpathSync(`/proc/${pid}/cwd`) === join(slotPath(slot), "source"),
		`Dev ${name} did not start in the selected release`,
	);
	return group;
}
function webReady(slot, name = "web", port = ports.web) {
	const group = observeUnit(name, slot);
	const processes = listenerPids(port);
	assertDev(
		processes.length &&
			processes.every((pid) =>
				readFileSync(`/proc/${pid}/cgroup`, "utf8")
					.split("\n")
					.some((entry) => entry === `0::${group}`),
			),
		"Dev Web port has a different owner",
	);
	return health(port, slot);
}
async function health(port, slot) {
	const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
		redirect: "error",
		signal: AbortSignal.timeout(2_000),
	});
	assertDev(response.status === 200, "Dev health HTTP response failed");
	return inspectPublication(
		await response.json(),
		commitOf(slot),
		buildId(slot),
	);
}
async function unusedPort() {
	const socket = createServer();
	await new Promise((accept, reject) => {
		socket.once("error", reject);
		socket.listen(0, "127.0.0.1", accept);
	});
	const { port } = socket.address();
	await new Promise((accept, reject) =>
		socket.close((err) => (err ? reject(err) : accept())),
	);
	return port;
}
async function stage(slot) {
	const [port, upstream] = await Promise.all([unusedPort(), unusedPort()]);
	assertDev(port !== upstream, "Could not reserve separate staging ports");
	const name = `stage-${slot}`;
	const unit = service(name);
	const log = join(slotPath(slot), "stage.log");
	closeSync(openSync(log, "a", 0o600));
	run("systemd-run", [
		"--user",
		"--collect",
		`--unit=${unit}`,
		"--property=UMask=0077",
		"--property=KillMode=control-group",
		"--property=TimeoutStopSec=8s",
		"--property=RuntimeMaxSec=60s",
		`--property=StandardOutput=append:${log}`,
		`--property=StandardError=append:${log}`,
		node,
		tool,
		"stage-web",
		slot,
		String(port),
		String(upstream),
	]);
	let failure;
	try {
		await attempt(
			() => webReady(slot, name, port),
			45_000,
			"Staged dev Web did not pass",
		);
	} catch (error) {
		failure = error;
	}
	try {
		systemd("stop", unit);
	} catch (error) {
		if (
			systemd("show", "--value", "--property", "LoadState", unit) !==
			"not-found"
		)
			throw new Error(
				failure
					? `${failure.message}. Staging cleanup failed`
					: "Staging cleanup failed",
				{ cause: error },
			);
	}
	if (failure) throw failure;
}
function isActive(name) {
	try {
		return systemd("is-active", service(name)) === "active";
	} catch {
		return false;
	}
}
function pause() {
	systemd("stop", service("web"), service("worker"));
	const slot = selected();
	if (slot) {
		assertDev(
			isActive("redis") && sameRedis(slot),
			"Dev Redis storage path does not match its release",
		);
		assertDev(redis(["SAVE"]) === "OK", "Dev Redis snapshot failed");
	}
	systemd("stop", service("redis"));
}
async function start(slot) {
	runtimePassword(slot);
	systemd("start", service("redis"));
	await attempt(
		() => sameRedis(slot),
		20_000,
		"Dev Redis did not open the selected data",
	);
	const result = await startWebAfterWorker({
		waitForWorker: () => waitForWorker(slot),
		startWeb: () => systemd("start", service("web")),
		webReady: () =>
			attempt(() => webReady(slot), 45_000, "Published dev Web did not pass"),
	});
	return {
		...result,
		webProcessAndPort: true,
		workerProcess: true,
		workerQueues: true,
		buildId: buildId(slot),
	};
}
export async function startWebAfterWorker({
	waitForWorker,
	startWeb,
	webReady,
}) {
	await waitForWorker();
	startWeb();
	const health = await webReady();
	await waitForWorker();
	return health;
}
function waitForWorker(slot) {
	return startWorkerWithReadiness({
		start: () => systemd("start", service("worker")),
		restart: () => systemd("restart", service("worker")),
		wait: () =>
			attempt(
				() => observeUnit("worker", slot) && workerObserved(slot),
				45_000,
				"Dev Worker queues did not become ready",
			),
	});
}

const stableServices = {
	isActive,
	start,
	runtimePassword,
	sameRedis,
	waitForWorker,
	webReady,
};
export async function restoreStableStack(slot, services = stableServices) {
	if (!["redis", "web", "worker"].every(services.isActive))
		return services.start(slot);
	services.runtimePassword(slot);
	assertDev(
		services.sameRedis(slot),
		"Dev Redis storage path does not match its release",
	);
	await services.webReady(slot);
	await services.waitForWorker(slot);
}

const ops = {
	readJournal: () => readIfPresent(journalPath),
	writeJournal: (value) => json(journalPath, value),
	clearJournal: () => {
		unlinkSync(journalPath);
		syncPath(base);
	},
	current: selected,
	published: (slot) => existsSync(join(slotPath(slot), "published.json")),
	pause,
	stage,
	syncCandidate: (slot) => {
		// A committed slot must survive a host restart, including its ancestry,
		// generated build files, and pnpm store on the installation filesystem.
		run("/usr/bin/sync", ["--file-system", slotPath(slot)]);
	},
	select,
	start,
	restore: restoreStableStack,
	publish: (slot, previous, receipt) => {
		json(join(slotPath(slot), "runtime-receipt.json"), receipt);
		json(join(slotPath(slot), "published.json"), {
			revision: commitOf(slot),
			origin: `https://${domain}`,
			at: new Date().toISOString(),
			previous,
			...receipt,
		});
	},
};
function readIfPresent(path) {
	return existsSync(path) ? read(path) : null;
}

const smokeReceipt = (slot) => join(slotPath(slot), "authenticated-smoke.json");

export function authenticatedSmokePending(receipt, { revision, buildId }) {
	return (
		receipt?.status !== "passed" ||
		receipt.revision !== revision ||
		receipt.buildId !== buildId
	);
}

function runAuthenticatedSmokeUnit(
	slot,
	argv,
	seconds,
	{ download = false } = {},
) {
	const cwd = join(slotPath(slot), "source");
	const unit = `${prefix}smoke-${randomBytes(8).toString("hex")}`;
	return run(
		"/usr/bin/systemd-run",
		[
			"--user",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
			`--unit=${unit}.service`,
			`--working-directory=${cwd}`,
			`--property=RuntimeMaxSec=${seconds}s`,
			"--property=TimeoutStopSec=3s",
			"--property=KillMode=control-group",
			`--setenv=PLAYWRIGHT_BROWSERS_PATH=${join(base, "smoke-browser")}`,
			...(download
				? [
						`--property=RuntimeDirectory=${unit}`,
						"--property=RuntimeDirectoryMode=0700",
						"/bin/sh",
						"-c",
						'TMPDIR="$RUNTIME_DIRECTORY" exec "$@"',
						"bitovp-dev-browser-download",
					]
				: []),
			...argv,
		],
		{ cwd, timeout: (seconds + 15) * 1_000, killSignal: "SIGKILL" },
	);
}

export function devSmokeSandboxArgs({ node, base, slot, profile, uid, gid }) {
	const release = join(base, "releases", slot);
	const source = join(release, "source");
	const browsers = join(base, "smoke-browser");
	const configuration = join(base, "authenticated-smoke.json");
	return [
		"/usr/bin/bwrap",
		"--unshare-user",
		"--uid",
		String(uid),
		"--gid",
		String(gid),
		"--unshare-pid",
		"--disable-userns",
		"--die-with-parent",
		"--ro-bind",
		"/usr",
		"/usr",
		"--ro-bind",
		"/etc",
		"/etc",
		"--ro-bind-try",
		"/lib",
		"/lib",
		"--ro-bind-try",
		"/lib64",
		"/lib64",
		"--ro-bind",
		node,
		node,
		"--ro-bind",
		source,
		source,
		"--ro-bind",
		browsers,
		browsers,
		"--ro-bind",
		configuration,
		configuration,
		"--symlink",
		release,
		join(base, "current"),
		"--bind",
		profile,
		profile,
		"--tmpfs",
		"/tmp",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--",
	];
}

export function devSmokeBrowserCache(root) {
	const path = join(root, "smoke-browser");
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	assertDev(
		stat.isDirectory() &&
			stat.uid === process.getuid() &&
			(stat.mode & 0o077) === 0 &&
			realpathSync(path) === path,
		"Dev smoke requires a private browser cache",
	);
	return path;
}

export function assertPrivateDevFile(path, purpose = "Dev smoke") {
	const stat = lstatSync(path);
	assertDev(
		stat.isFile() &&
			stat.uid === process.getuid() &&
			(stat.mode & 0o077) === 0 &&
			stat.size <= 32 * 1024 &&
			realpathSync(path) === path,
		`${purpose} requires a private regular file`,
	);
}

export function readDevIntegrationEnv(path) {
	try {
		assertPrivateDevFile(path, "Dev integrations");
	} catch (error) {
		if (error.code === "ENOENT") return "";
		throw error;
	}
	const contents = readFileSync(path, "utf8");
	assertDev(
		Object.keys(parseEnv(contents)).every((key) => integrationKeys.has(key)),
		"Dev integrations file contains an unsupported key",
	);
	return contents.trimEnd();
}

function prepareAuthenticatedSmokeBrowser(slot) {
	devSmokeBrowserCache(base);
	runAuthenticatedSmokeUnit(
		slot,
		[
			node,
			"node_modules/@playwright/test/cli.js",
			"install",
			"--only-shell",
			"chromium",
		],
		75,
		{ download: true },
	);
}

function authenticatedSmokeRunner(slot, mode) {
	assertDev(
		selected() === slot,
		"Dev slot changed before starting smoke verification",
	);
	// A bind mount would otherwise hide a symlink at the source path.
	if (mode === "check") assertPrivateDevFile(smokeConfig);
	const profile =
		mode === "check" ? mkdtempSync(join(base, "bitovp-dev-smoke-")) : undefined;
	try {
		const sandbox = profile
			? devSmokeSandboxArgs({
					node,
					base,
					slot,
					profile,
					uid: process.getuid(),
					gid: process.getgid(),
				})
			: [];
		const output = runAuthenticatedSmokeUnit(
			slot,
			[
				...sandbox,
				node,
				"scripts/dev-authenticated-smoke.mjs",
				mode,
				base,
				slot,
				buildId(slot),
				...(profile ? [profile] : []),
			],
			mode === "check" ? 75 : 30,
		);
		return JSON.parse(output);
	} finally {
		if (profile) rmSync(profile, { recursive: true, force: true });
	}
}

async function verifyAuthenticatedSmoke(slot, { force = false } = {}) {
	if (!existsSync(smokeConfig)) return;
	const expected = { revision: commitOf(slot), buildId: buildId(slot) };
	const path = smokeReceipt(slot);
	if (!force && !authenticatedSmokePending(readIfPresent(path), expected))
		return;
	let status = "failed";
	let phase = "web-readiness";
	try {
		await webReady(slot);
		phase = "browser-install";
		prepareAuthenticatedSmokeBrowser(slot);
		phase = "browser";
		const report = authenticatedSmokeRunner(slot, "check");
		if (report.status === "failed" && /^[a-z-]{1,32}$/.test(report.phase))
			phase = report.phase;
		assertDev(
			report.status === "passed" &&
				report.session === true &&
				report.vodList === true &&
				report.liveList === true &&
				report.preview === true,
			"Authenticated dev smoke did not complete every check",
		);
		phase = "build-identity";
		await webReady(slot);
		assertDev(selected() === slot, "Dev release changed during the smoke");
		status = "passed";
	} catch {
		console.error(
			`Authenticated dev smoke failed during ${phase} for ${expected.revision}`,
		);
	}
	json(path, {
		...expected,
		status,
		checkedAt: new Date().toISOString(),
		...(status === "failed" ? { phase } : {}),
	});
}

function retire() {
	assertDev(
		!existsSync(journalPath),
		"Recover the interrupted cutover before retiring releases",
	);
	const current = selected();
	const active =
		current && readIfPresent(join(slotPath(current), "published.json"));
	const protectedSlots = [
		current,
		active?.previous,
		readIfPresent(lastFailure)?.slot,
	];
	const records = readdirSync(slots, { withFileTypes: true }).flatMap(
		(entry) => {
			const slot = entry.name;
			if (
				!entry.isDirectory() ||
				!slotPattern.test(slot) ||
				realpathSync(slotPath(slot)) !== slotPath(slot)
			)
				return [];
			return [{ slot, marker: readIfPresent(markerPath(slot)) }];
		},
	);
	for (const slot of retirementPlan(records, owner(), protectedSlots)) {
		const marker = read(markerPath(slot));
		const account = psql(
			`SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='${database(slot)}'`,
		);
		if (account) {
			assertDev(
				marker.databaseRequested && account === admin,
				"Refusing to remove a database outside its owned dev slot",
			);
			psql(`DROP DATABASE "${database(slot)}"`);
		}
		rmSync(slotPath(slot), { recursive: true });
	}
}
async function deploy() {
	await attempt(
		() => psql("SHOW data_directory") === join(base, "postgres"),
		20_000,
		"Dev PostgreSQL did not reach its private data directory",
	);
	const { previous, revision } = await restoreAndFetchMain(ops);
	retire();
	if (previous && revision === commitOf(previous)) {
		await verifyAuthenticatedSmoke(previous);
		return;
	}
	if (retryDeferred(readIfPresent(lastFailure), revision)) return;
	const candidate = `${revision}-${randomBytes(5).toString("hex")}`;
	let phase = "build";
	try {
		build(candidate);
		const integrationEnv = readDevIntegrationEnv(integrations);
		verifyDevMedia(integrationEnv);
		phase = "cutover";
		await applyCutover(
			{ ...ops, prepare: (slot, old) => prepare(slot, old, integrationEnv) },
			{ previous, candidate },
		);
	} catch (error) {
		json(lastFailure, {
			revision,
			slot: candidate,
			failedAt: Date.now(),
			phase,
		});
		throw error;
	}
	retire();
	console.log(`Published dev revision ${revision}`);
	await verifyAuthenticatedSmoke(candidate);
}
async function launch(mode, stageSlot, stagePorts = {}) {
	const journal = stageSlot || mode === "postgres" ? null : ops.readJournal();
	const slot =
		stageSlot ??
		(mode === "postgres" ? null : stableLaunchSlot(selected(), journal));
	assertDev(mode === "postgres" || slot, "There is no selected dev build");
	if (journal) {
		syncPath(base);
		if (mode === "web") {
			observeUnit("worker", slot);
			assertDev(workerObserved(slot), "The committed dev Worker is not ready");
		}
	}
	let child;
	if (mode === "postgres") {
		child = spawn(
			join(pgBin, "postgres"),
			[
				"-D",
				join(base, "postgres"),
				"-h",
				"127.0.0.1",
				"-p",
				String(ports.pg),
				"-k",
				join(base, "socket"),
			],
			{ env: runEnv(), stdio: "inherit" },
		);
	} else if (mode === "redis") {
		child = spawn(
			"/usr/bin/redis-server",
			[join(slotPath(slot), "redis.conf")],
			{ env: runEnv(), stdio: "inherit" },
		);
	} else {
		mkdirSync(join(base, "vod-previews"), { recursive: true, mode: 0o700 });
		process.chdir(join(slotPath(slot), "source"));
		const observe =
			mode === "worker"
				? observeWorkerStartup(process.env.INVOCATION_ID, (receipt) =>
						json(workerReadyPath(slot), receipt),
					)
				: null;
		child = spawn(
			join(dirname(node), "corepack"),
			["pnpm", "--filter", `@bitovp/${mode}`, "start"],
			{
				env: { ...runEnv(), ...runtimeConfig(slot), ...stagePorts },
				stdio: observe ? ["inherit", "pipe", "inherit"] : "inherit",
			},
		);
		if (observe) {
			// Observe the Worker's own stdout before journald can rate-limit it.
			child.stdout.on("data", observe);
			child.stdout.pipe(process.stdout, { end: false });
		}
	}
	for (const signal of ["SIGTERM", "SIGINT"])
		process.on(signal, () => child.kill(signal));
	process.exitCode = await new Promise((accept, reject) => {
		child.once("error", reject);
		child.once("close", (code) => accept(code ?? 1));
	});
}
async function main(mode) {
	if (mode === "install") return install();
	assertDev(
		process.platform === "linux" && process.getuid() !== 0,
		"Run as the unprivileged Linux dev user",
	);
	if (mode === "deploy") {
		assertDev(
			process.env.INVOCATION_ID,
			"Start the user update service to hold its deployment lock",
		);
		return deploy();
	}
	if (mode === "configure-smoke") {
		run(
			"/usr/bin/flock",
			["--exclusive", join(base, "deploy.lock"), node, tool, "seed-smoke"],
			{ timeout: 225_000, killSignal: "SIGKILL" },
		);
		return;
	}
	if (mode === "seed-smoke") {
		const slot = selected();
		assertDev(
			slot && !ops.readJournal(),
			"Dev is not ready to seed smoke data",
		);
		await webReady(slot);
		const report = authenticatedSmokeRunner(slot, "configure");
		assertDev(
			report.status === "configured",
			"Could not configure the isolated dev smoke fixture",
		);
		await verifyAuthenticatedSmoke(slot, { force: true });
		assertDev(
			readIfPresent(smokeReceipt(slot))?.status === "passed",
			"Authenticated dev smoke did not pass",
		);
		return;
	}
	if (mode === "status") {
		const slot = selected();
		const proof = slot ? join(slotPath(slot), "published.json") : null;
		console.log(
			JSON.stringify(
				{
					published: proof && existsSync(proof) ? read(proof) : null,
					authenticatedSmoke:
						slot && existsSync(smokeConfig)
							? readIfPresent(smokeReceipt(slot))
							: null,
					services: Object.fromEntries(
						["postgres", "redis", "web", "worker"].map((name) => [
							name,
							isActive(name),
						]),
					),
					cutoverPending: existsSync(journalPath),
				},
				null,
				2,
			),
		);
		return;
	}
	if (mode === "stage-web") {
		const [, , , slot, port, upstream] = process.argv;
		const valid = (value) =>
			/^[1-9][0-9]{3,4}$/.test(value ?? "") &&
			Number(value) > 1024 &&
			Number(value) <= 65535 &&
			!Object.values(ports).includes(Number(value));
		assertDev(
			slotPattern.test(slot ?? "") &&
				port !== upstream &&
				valid(port) &&
				valid(upstream),
			"Invalid staging target",
		);
		return launch("web", slot, { PORT: port, BITOVP_INTERNAL_PORT: upstream });
	}
	if (["postgres", "redis", "web", "worker"].includes(mode))
		return launch(mode);
	throw new Error("Usage: dev-main.mjs install | configure-smoke | status");
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main(process.argv[2]).catch((error) => {
		console.error(`bitovp dev: ${error.message}`);
		process.exitCode = 1;
	});
}
