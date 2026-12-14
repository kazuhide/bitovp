import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { get as httpsGet } from "node:https";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import {
	QC_BROWSER_STAGES,
	selectGuiStates,
} from "../tests/browser/diagnostics.ts";
import {
	cleanupInstalledDrivers,
	installedDiagnosticCategories,
	installedDiagnosticSteps,
} from "./bombadil-installed.mjs";
import { proveDatabaseRestore } from "./database-restore-proof.mjs";
import { installedFileQcObject } from "./installed-gui-media.mjs";
import {
	assertPendingSubmissions,
	assertSubmissionIsolation,
	restoreFailureSummary,
} from "./nonpaid-submit-proof.mjs";
import { sourceRevision } from "./source-revision.mjs";

import { fixtureDockerfile } from "./test-only/overlay.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SOCKET = "unix:///var/run/docker.sock";
const LABEL = "io.bitovp.gui-smoke";
export const inside = (root, path) => {
	const child = relative(root, path);
	return (
		child === "" ||
		(!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child))
	);
};
export const CASES = [
	"first administrator setup",
	"sign in and reject unauthenticated access",
	"configure CMAF DASH Content Protection in Encoding resources",
	"keep VOD and Live wizard steps compact across viewport widths",
	"configure and submit VOD",
	"configure and submit Live and inspect heartbeat",
	"persist and reset heartbeat cadence",
	"keep independent installation sessions isolated",
	"persist VOD through the authenticated submission API",
	"persist Live through the authenticated submission API",
	"VOD account defaults, ladder defaults and manual overrides",
	"Live account defaults and manual overrides survive step navigation",
	"remove and restore Library registration through the authenticated API",
	"decode and seek QC comparison previews and inspect violin distributions",
	"explore installed VOD configuration with Bombadil and replay a fault",
	"cancel LOCAL QC and retain its result after reload",
	"read exported File QC evidence and retain an audited review",
	"keep clip and QC media isolated when switching organizations",
	"keep Japanese Live VOD and QC details usable across viewport widths",
	"keep late signed Push receipts and fenced Poll results on their own airing",
	"compare stored measured HDR reports with a separate SDR control",
];
export const JOURNEY_CASES = [
	"resume installed VOD after Worker death and play the late output",
	"start installed Live, play its published media and reconcile stop",
];
const QUEUES = [
	"usageStatistics",
	"orchestrator",
	"liveChannel",
	"vmafRunner",
	"feederManager",
	"storageInspect",
	"vodInputPreview",
	"notify",
	"verifiedWebhook",
	"startupProbe",
	"slateNormalize",
];

export function childEnvironment(env) {
	assert(
		!env.DOCKER_HOST || env.DOCKER_HOST === SOCKET,
		"Only the local Docker socket is supported",
	);
	assert(
		!env.DOCKER_CONTEXT,
		"Unset DOCKER_CONTEXT for the isolated smoke test",
	);
	const clean = {};
	for (const key of [
		"PATH",
		"TMPDIR",
		"TMP",
		"TEMP",
		"LANG",
		"LC_ALL",
		"COREPACK_HOME",
		"PNPM_HOME",
		"PLAYWRIGHT_BROWSERS_PATH",
		"GITHUB_ACTIONS",
		"RUNNER_ENVIRONMENT",
		"BITOVP_BOMBADIL_BINARY",
		"BITOVP_BOMBADIL_OUTPUT",
	])
		if (env[key]) clean[key] = env[key];
	return {
		...clean,
		CI: "1",
		NEXT_TELEMETRY_DISABLED: "1",
		TURBO_TELEMETRY_DISABLED: "1",
	};
}

// A directory that holds an FFmpeg which is already built from the
// Dockerfile's sources, as scripts/native-media-tools.sh leaves it. The Worker
// image's build takes it in place of the corresponding SDR or HDR native stage.
// The programs are not compared with the sources here. The installer that
// left the directory ran the image's VMAF proof with them; of a build that it
// had kept, it checked no more than that and the build's own list of
// checksums. A directory in the checkout would also be a part of what the
// image is built from.
export function verifyFfmpeg(path, hdr = false) {
	assert(
		typeof path === "string" && isAbsolute(path),
		"FFmpeg directory must be an absolute path",
	);
	assert(existsSync(path), "FFmpeg directory does not exist");
	const canonical = realpathSync(path);
	assert(
		lstatSync(canonical).isDirectory() &&
			!inside(realpathSync(ROOT), canonical),
		"FFmpeg directory must be a directory outside the checkout",
	);
	// Compose reads a dollar sign in the override as the start of a variable:
	// the image's build would get another directory than the one checked here.
	assert(!/[$\r\n]/.test(canonical), "Unsupported FFmpeg directory path");
	for (const program of hdr
		? ["ffmpeg-hdr", "ffprobe-hdr"]
		: ["ffmpeg", "ffprobe"]) {
		const file = join(canonical, "bin", program);
		assert(
			existsSync(file) && lstatSync(file).isFile(),
			`FFmpeg directory must hold the file bin/${program}`,
		);
	}
	return canonical;
}

// The ephemeral fixture Dockerfiles live outside the checkout. When the
// native export is available, build both images directly with BuildKit so
// Compose does not need to hand external Dockerfiles to Bake.
export function fixtureBuildCommands({
	id,
	directory,
	revision,
	ffmpeg,
	ffmpegHdr,
}) {
	assert(/^[0-9a-f]{32}$/.test(id));
	assert(isAbsolute(ffmpeg));
	const contexts = [
		[
			"worker",
			"Dockerfile",
			[`ffmpeg=${ffmpeg}`, ...(ffmpegHdr ? [`ffmpeg-hdr=${ffmpegHdr}`] : [])],
		],
		["web", "Dockerfile.web", [`worker-tools=${ffmpeg}`]],
	];
	return contexts.map(([role, file, inputs]) => [
		"build",
		"--pull",
		"--build-arg",
		`GIT_COMMIT=${revision}`,
		...inputs.flatMap((value) => ["--build-context", value]),
		"--label",
		`${LABEL}=${id}`,
		"--tag",
		`bitovp-gui-${role}:${id}`,
		"--file",
		join(directory, `${file}.fixtures`),
		".",
	]);
}

export function composeOverride({
	id,
	directory,
	imageId = id,
	ffmpeg,
	ffmpegHdr,
	journeys = false,
}) {
	assert(/^[a-f0-9]{32}$/.test(id), "Invalid smoke test identity");
	assert(/^[a-f0-9]{32}$/.test(imageId), "Invalid smoke image identity");
	// Compose would look for any other path in the checkout, and would read a
	// dollar sign in it as the start of a variable.
	assert(
		ffmpeg === undefined || (isAbsolute(ffmpeg) && !/[$\r\n]/.test(ffmpeg)),
		"Invalid FFmpeg directory",
	);
	assert(
		ffmpegHdr === undefined ||
			(isAbsolute(ffmpegHdr) && !/[$\r\n]/.test(ffmpegHdr)),
		"Invalid HDR FFmpeg directory",
	);
	const env = (file) =>
		`env_file: !override\n      - path: ${JSON.stringify(join(directory, file))}\n        required: true\n        format: raw`;
	const owned = `labels:\n      ${LABEL}: ${id}`;
	// Each build of the Worker's Dockerfile takes the checked native directories
	// in place of their stages. Prefer the same export for Web so the two
	// builds can run independently even on Compose with Bake disabled.
	const webContext = ffmpeg ? JSON.stringify(ffmpeg) : "service:worker";
	const prebuilt =
		ffmpeg || ffmpegHdr
			? `\n      additional_contexts:${ffmpeg ? `\n        ffmpeg: ${JSON.stringify(ffmpeg)}` : ""}${ffmpegHdr ? `\n        ffmpeg-hdr: ${JSON.stringify(ffmpegHdr)}` : ""}`
			: "";
	const build = (dockerfile) =>
		`build:\n      context: ${JSON.stringify(ROOT)}\n      dockerfile: ${JSON.stringify(join(directory, `${dockerfile}.fixtures`))}${dockerfile === "Dockerfile" ? prebuilt : `\n      additional_contexts:\n        worker-tools: ${webContext}`}\n      labels:\n        ${LABEL}: ${id}`;
	// Only this fixed-target relay and PostgreSQL can use the host-access network.
	// Web and Worker stay on the internal network without an external route.
	const relay = `const net = require('node:net'); net.createServer(client => { const upstream = net.connect(3100, 'web'); client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy()); client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy()); client.pipe(upstream).pipe(client); }).listen(3100, '0.0.0.0');`;
	// The object fixture also runs on the internal network and publishes no port.
	const mount = (path, target) =>
		JSON.stringify(`${join(ROOT, path)}:${target}:ro`);
	const transport = journeys
		? `\n    environment:\n      NODE_OPTIONS: "--import=/app/scripts/installed-journey-fetch.mjs"`
		: "";
	const journeyServices = journeys
		? `  journey-provider:
    ${owned}
    image: bitovp-gui-web:${imageId}
    entrypoint: ["node", "/app/scripts/installed-journey-bridge.mjs", "provider"]
    command: []
    volumes:
      - ${mount("tests/browser/fixtures/safari-qc-frame-marker.mp4", "/fixture-media/alpha.mp4")}
      - ${mount("tests/browser/fixtures/safari-qc-frame-marker-b.mp4", "/fixture-media/beta.mp4")}
    networks:
      default:
        aliases: ["journey-provider.internal"]
    mem_limit: 256m
    memswap_limit: 256m
    read_only: true
    tmpfs: ["/tmp:size=64m"]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: "no"
  journey-media:
    ${owned}
    image: bitovp-gui-web:${imageId}
    entrypoint: ["node", "/app/scripts/installed-journey-bridge.mjs", "gateway"]
    command: []
    networks: [default, fixture-access]
    ports: ["127.0.0.1::3300"]
    mem_limit: 128m
    memswap_limit: 128m
    read_only: true
    tmpfs: ["/tmp:size=1m"]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: "no"
`
		: "";
	return `services:
  postgres:
    ${env(".env.migrate")}
    ${owned}
    ports: !override ["127.0.0.1::5432"]
    networks: [default, fixture-access]
    healthcheck:
      test: ["CMD-SHELL", 'pg_isready --host=127.0.0.1 --username "$\${POSTGRES_USER}" --dbname "$\${POSTGRES_DB}"']
      interval: 1s
      timeout: 3s
      retries: 60
    restart: "no"
  redis:
    ${owned}
    ports: !override []
    restart: "no"
  migrate:
    ${env(".env.migrate")}
    ${owned}
    ${build("Dockerfile")}
    image: bitovp-gui-worker:${imageId}
  worker:
    ${env(".env")}
    ${owned}
    ${build("Dockerfile")}
    image: bitovp-gui-worker:${imageId}
    volumes: !override []${transport}
    restart: "no"
  web:
    ${env(".env")}
    ${owned}
    ${build("Dockerfile.web")}
    image: bitovp-gui-web:${imageId}
    ports: !override []${transport}${
			journeys
				? ""
				: `
    environment:
      AWS_ENDPOINT_URL_S3: ${JSON.stringify(installedFileQcObject.endpoint)}`
		}
    restart: "no"
  gateway:
    ${owned}
    image: bitovp-gui-web:${imageId}
    entrypoint: ["node", "-e", ${JSON.stringify(relay)}]
    command: []
    networks: [default, fixture-access]
    ports: ["127.0.0.1::3100"]
    depends_on:
      web:
        condition: service_started
    mem_limit: 128m
    memswap_limit: 128m
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: "no"
  fixture-media:
    ${owned}
    image: bitovp-gui-web:${imageId}
    entrypoint: ["node", "/fixture-media.mjs"]
    command: []
    volumes:
      - ${mount("scripts/installed-gui-media.mjs", "/fixture-media.mjs")}
      - "input-previews:/vod-input-previews"
      - ${mount("tests/browser/fixtures/safari-qc-frame-marker.mp4", "/fixture-media/alpha.mp4")}
      - ${mount("tests/browser/fixtures/safari-qc-frame-marker-b.mp4", "/fixture-media/beta.mp4")}
    networks:
      default:
        aliases: ["media-fixture.internal", ${JSON.stringify(installedFileQcObject.hostname)}]
    mem_limit: 128m
    memswap_limit: 128m
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: "no"
${journeyServices}networks:
  default:
    ${owned}
    internal: true
  fixture-access:
    ${owned}
volumes:
  pgdata:
    ${owned}
  redisdata:
    ${owned}
`;
}

export function validateReport(report, expectedCases = CASES) {
	assert.equal(report.stats?.unexpected, 0, "Browser tests failed");
	assert.equal(report.stats?.skipped, 0, "Browser tests must not be skipped");
	assert.equal(
		report.stats?.flaky,
		0,
		"Browser tests must pass without retries",
	);
	assert.equal(
		report.stats?.expected,
		expectedCases.length,
		"Browser test discovery changed",
	);
	const cases = [];
	const visit = (suite) => {
		for (const spec of suite.specs ?? []) {
			assert.equal(spec.tests?.length, 1, "Unexpected browser project count");
			assert.equal(
				spec.tests[0].status,
				"expected",
				"Browser test did not pass",
			);
			assert.equal(
				spec.tests[0].results?.length,
				1,
				"Browser retries are not allowed",
			);
			assert.equal(
				spec.tests[0].results[0].status,
				"passed",
				"Browser test did not run",
			);
			cases.push(spec.title);
		}
		for (const child of suite.suites ?? []) visit(child);
	};
	for (const suite of report.suites ?? []) visit(suite);
	assert.deepEqual(
		cases,
		expectedCases,
		"Required browser cases were not discovered exactly once",
	);
}

export function failureSummary(raw, expectedCases = CASES) {
	if (raw === undefined) return ["Browser diagnostic: report unavailable"];
	let report;
	try {
		assert(typeof raw === "string" && raw.length <= 2_000_000);
		report = JSON.parse(raw);
		assert(report && Array.isArray(report.suites));
	} catch {
		return ["Browser diagnostic: invalid report"];
	}
	const statuses = new Map();
	const locations = new Map();
	const detailLocations = new Map();
	const wizardLocations = new Map();
	const qcLocations = new Map();
	const combinedLocations = new Map();
	const bombadilLocations = new Map();
	const bombadilStages = new Map();
	const bombadilCategories = new Map();
	const stages = new Map();
	const observations = new Map();
	const pending = [...report.suites];
	let visited = 0;
	try {
		while (pending.length) {
			assert(++visited <= 256 && pending.length <= 256);
			const suite = pending.pop();
			assert(suite && typeof suite === "object");
			assert(suite.specs === undefined || Array.isArray(suite.specs));
			assert(suite.suites === undefined || Array.isArray(suite.suites));
			for (const spec of suite.specs ?? []) {
				assert(
					expectedCases.includes(spec?.title) && !statuses.has(spec.title),
				);
				assert(spec.tests?.length === 1);
				const results = spec.tests[0].results;
				assert(Array.isArray(results));
				const status = results[0]?.status;
				if (status === "failed" || status === "timedOut") {
					const annotations = Array.isArray(spec.tests[0].annotations)
						? spec.tests[0].annotations.slice(0, 32)
						: [];
					const values = selectGuiStates(
						annotations.map((annotation) =>
							annotation?.type === "smoke-state"
								? annotation.description
								: undefined,
						),
					);
					if (values.length) observations.set(spec.title, values);
					for (const annotation of annotations) {
						if (
							annotation?.type === "bombadil-stage" &&
							typeof annotation.description === "string"
						) {
							const parts = annotation.description.split(":");
							if (
								parts.length === 2 &&
								["current", "negative", "replay"].includes(parts[0]) &&
								installedDiagnosticSteps.includes(parts[1])
							)
								bombadilStages.set(spec.title, annotation.description);
						}
						if (
							annotation?.type === "bombadil-category" &&
							installedDiagnosticCategories.includes(annotation.description)
						)
							bombadilCategories.set(spec.title, annotation.description);
						if (
							annotation?.type === "smoke-stage" &&
							[
								"submit-clicked",
								"post-received",
								"plan-validated",
								"post-fulfilled",
								"navigation-complete",
								...QC_BROWSER_STAGES,
							].includes(annotation.description)
						)
							stages.set(spec.title, annotation.description);
					}
					const lines = new Set();
					const detail = new Set();
					const wizardLines = new Set();
					const qcLines = new Set();
					const combinedLines = new Set();
					const bombadilLines = new Set();
					const add = (line, target = lines) => {
						if (
							Number.isInteger(line) &&
							line > 0 &&
							line <= 10_000 &&
							target.size < 3
						)
							target.add(line);
					};
					const addDetail = (file, line) => {
						if (
							[
								"installed-detail-layout.ts",
								"installed-list-return.ts",
								"file-qc-browser-fixture.ts",
							].includes(file) &&
							Number.isInteger(line) &&
							line > 0 &&
							line <= 10_000 &&
							detail.size < 3
						)
							detail.add(`${file}:${line}`);
					};
					const errors = [
						results[0].error,
						...(Array.isArray(results[0].errors)
							? results[0].errors.slice(0, 10)
							: []),
					];
					for (const error of errors) {
						const file = error?.location?.file;
						const filename =
							typeof file === "string" &&
							file.replaceAll("\\", "/").split("/").at(-1);
						addDetail(filename, error?.location?.line);
						if (filename === "installed-gui.test.ts") add(error.location.line);
						else if (
							expectedCases === JOURNEY_CASES &&
							[
								"installed-vod-journey.ts",
								"installed-live-journey.ts",
								"installed-journeys.test.ts",
								"installed-journey.ts",
							].includes(filename)
						)
							add(error.location.line);
						else if (filename === "wizard-layout.ts")
							add(error.location.line, wizardLines);
						else if (filename === "qc-comparison-fixture.ts")
							add(error.location.line, qcLines);
						else if (filename === "qc-combined-fixture.ts")
							add(error.location.line, combinedLines);
						else if (filename === "installed-bombadil.ts")
							add(error.location.line, bombadilLines);
						if (typeof error?.stack === "string") {
							const stack = error.stack.slice(0, 10_000);
							for (const match of stack.matchAll(
								/(?:^|[/\\])((?:installed-(?:detail-layout|list-return)|file-qc-browser-fixture)\.ts):([1-9]\d{0,3}):[1-9]\d{0,3}\b/g,
							))
								addDetail(match[1], Number(match[2]));
							for (const match of stack.matchAll(
								/(?:^|[/\\])(installed-gui\.test|wizard-layout|qc-comparison-fixture|qc-combined-fixture|installed-bombadil)\.ts:([1-9]\d{0,3}):[1-9]\d{0,3}\b/g,
							))
								add(
									Number(match[2]),
									match[1] === "installed-gui.test"
										? lines
										: match[1] === "wizard-layout"
											? wizardLines
											: match[1] === "qc-comparison-fixture"
												? qcLines
												: match[1] === "installed-bombadil"
													? bombadilLines
													: combinedLines,
								);
						}
					}
					if (lines.size) locations.set(spec.title, [...lines].join(","));
					if (detail.size)
						detailLocations.set(spec.title, [...detail].join(","));
					if (wizardLines.size)
						wizardLocations.set(spec.title, [...wizardLines].join(","));
					if (qcLines.size) qcLocations.set(spec.title, [...qcLines].join(","));
					if (combinedLines.size)
						combinedLocations.set(spec.title, [...combinedLines].join(","));
					if (bombadilLines.size)
						bombadilLocations.set(spec.title, [...bombadilLines].join(","));
				}
				statuses.set(
					spec.title,
					results.length > 1
						? "retried"
						: [
									"passed",
									"failed",
									"timedOut",
									"skipped",
									"interrupted",
								].includes(status)
							? status
							: "unknown",
				);
			}
			pending.push(...(suite.suites ?? []));
		}
	} catch {
		return ["Browser diagnostic: unrecognized report structure"];
	}
	const categories = new Set();
	for (const error of Array.isArray(report.errors)
		? report.errors.slice(0, 20)
		: []) {
		const message =
			typeof error?.message === "string" ? error.message.slice(0, 10_000) : "";
		const category =
			[
				[/Cannot find module|ERR_MODULE_NOT_FOUND/, "module resolution"],
				[/Playwright Test did not expect/, "test registration"],
				[/No tests found/, "test discovery"],
				[
					/browserType\.launch|Executable doesn't exist|Host system is missing dependencies/,
					"browser launch",
				],
				[
					/SyntaxError|Transform failed|Cannot use import statement|require is not defined/,
					"module loading",
				],
				[
					/Run browser verification on a GitHub-hosted Linux runner/,
					"hosted runner guard",
				],
				[
					/Only the dedicated loopback installation may be tested|Run the installed GUI fixture launcher first/,
					"fixture configuration",
				],
			].find(([pattern]) => pattern.test(message))?.[1] ??
			"unclassified preflight error";
		categories.add(`Browser diagnostic: ${category}`);
	}
	return [
		...categories,
		...expectedCases.map(
			(title) =>
				`Browser case: ${title}; status=${statuses.get(title) ?? "not-run"}${locations.has(title) ? `; lines=${locations.get(title)}` : ""}${detailLocations.has(title) ? `; detail=${detailLocations.get(title)}` : ""}${wizardLocations.has(title) ? `; wizard-lines=${wizardLocations.get(title)}` : ""}${qcLocations.has(title) ? `; qc-lines=${qcLocations.get(title)}` : ""}${combinedLocations.has(title) ? `; combined-lines=${combinedLocations.get(title)}` : ""}${bombadilLocations.has(title) ? `; bombadil-lines=${bombadilLocations.get(title)}` : ""}${bombadilStages.has(title) ? `; bombadil-stage=${bombadilStages.get(title)}` : ""}${bombadilCategories.has(title) ? `; bombadil-category=${bombadilCategories.get(title)}` : ""}${stages.has(title) ? `; stage=${stages.get(title)}` : ""}${observations.has(title) ? `; state=${observations.get(title).join(",")}` : ""}`,
		),
	];
}

export function workerReady(log) {
	return QUEUES.every((key) => log.includes(`[worker:${key}] listening on `));
}

const children = new Set();
async function command(
	executable,
	args,
	{ env, cwd = ROOT, timeout = 180_000, log } = {},
) {
	return new Promise((accept, reject) => {
		const child = spawn(executable, args, {
			cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.add(child);
		let output = "";
		let diagnostics = "";
		let expired = false;
		const kill = () => {
			expired = true;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer = setTimeout(kill, timeout);
		child.stdout.on("data", (chunk) => {
			output += chunk;
			if (output.length > 8_000_000) kill();
		});
		child.stderr.on("data", (chunk) => {
			diagnostics = (diagnostics + chunk).slice(-2_000_000);
		});
		child.on("error", () => {
			clearTimeout(timer);
			children.delete(child);
			reject(new Error("Smoke test command could not start"));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			children.delete(child);
			if (log) writeFileSync(log, output + diagnostics, { mode: 0o600 });
			if (code === 0 && !expired) accept(output.trim());
			else
				reject(
					new Error(
						"Smoke test command failed; diagnostics remain private until cleanup",
					),
				);
		});
	});
}

const ownedName = (id) => `bitovp-gui-${id}`;
const docker = (args, env, execute = command, options = {}) =>
	execute("docker", ["--host", SOCKET, ...args], {
		env: childEnvironment(env),
		timeout: 60_000,
		...options,
	});

async function ownedPrimaryWeb(state, env, execute) {
	assert(/^[a-f0-9]{32}$/.test(state.id));
	const listed = await docker(
		[
			"ps",
			"--all",
			"--quiet",
			"--no-trunc",
			"--filter",
			`label=${LABEL}=${state.id}`,
			"--filter",
			`label=com.docker.compose.project=${ownedName(state.id)}`,
			"--filter",
			"label=com.docker.compose.service=web",
		],
		env,
		execute,
	);
	assert(typeof listed === "string" && listed.length <= 256);
	const ids = listed.split(/\s+/).filter(Boolean);
	assert(ids.length === 1 && /^[a-f0-9]{64}$/.test(ids[0]));
	const raw = await docker(
		[
			"container",
			"inspect",
			"--format",
			`{"fixture":{{json (index .Config.Labels "${LABEL}")}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}}}`,
			ids[0],
		],
		env,
		execute,
	);
	assert(typeof raw === "string" && raw.length <= 4096);
	const labels = JSON.parse(raw);
	assert(
		labels?.fixture === state.id &&
			labels.project === ownedName(state.id) &&
			labels.service === "web",
	);
	return ids[0];
}

async function verifySubmissionIsolation(state, compose, env, execute) {
	const webId = await ownedPrimaryWeb(state, env, execute);
	const workerId = await compose(["ps", "--all", "--quiet", "worker"]);
	assert(/^[a-f0-9]{64}$/.test(workerId), "Owned Worker was not found");
	const [web, worker] = JSON.parse(
		await docker(
			[
				"inspect",
				"--format",
				'{"labels":{{json .Config.Labels}},"networks":{{json .NetworkSettings.Networks}},"running":{{json .State.Running}},"status":{{json .State.Status}},"restart":{{json .HostConfig.RestartPolicy.Name}}}',
				webId,
				workerId,
			],
			env,
			execute,
		).then((raw) => `[${raw.split("\n").join(",")}]`),
	);
	assert.equal(worker.labels?.[LABEL], state.id);
	assert.equal(
		worker.labels?.["com.docker.compose.project"],
		ownedName(state.id),
	);
	assert.equal(worker.labels?.["com.docker.compose.service"], "worker");
	const network = `${ownedName(state.id)}_default`;
	const [details] = JSON.parse(
		await docker(["network", "inspect", network], env, execute),
	);
	assert.equal(details.Labels?.[LABEL], state.id);
	assert.equal(
		details.Labels?.["com.docker.compose.project"],
		ownedName(state.id),
	);
	assertSubmissionIsolation({
		internal: details.Internal,
		network,
		networks: Object.keys(web.networks),
		worker: {
			running: worker.running,
			status: worker.status,
			restart: worker.restart,
		},
	});
}

async function verifyJourneyIsolation(state, installation, env, execute) {
	const expectServices = [
		"postgres",
		"redis",
		"worker",
		"journey-provider",
		"web",
	];
	const containers = {};
	const network = `${ownedName(state.id)}_default`;
	const [details] = JSON.parse(
		await docker(["network", "inspect", network], env, execute),
	);
	assert.equal(details.Internal, true, "Journey network must be internal");
	assert.equal(details.Labels?.[LABEL], state.id);
	assert.equal(
		details.Labels?.["com.docker.compose.project"],
		ownedName(state.id),
	);
	for (const service of expectServices) {
		const id = await installation.compose(["ps", "--quiet", service]);
		assert.match(id, /^[a-f0-9]{64}$/);
		const [container] = JSON.parse(await docker(["inspect", id], env, execute));
		assert.equal(container.Config.Labels?.[LABEL], state.id);
		assert.equal(
			container.Config.Labels?.["com.docker.compose.project"],
			ownedName(state.id),
		);
		assert.equal(
			container.Config.Labels?.["com.docker.compose.service"],
			service,
		);
		assert.equal(container.State.Running, true);
		if (service !== "postgres") {
			assert.deepEqual(Object.keys(container.NetworkSettings.Networks), [
				network,
			]);
			assert(
				Object.values(container.NetworkSettings.Ports ?? {}).every(
					(bindings) => !bindings?.length,
				),
				"Only the fixed journey gateways may expose application endpoints",
			);
		}
		containers[service] = id;
	}
	return containers;
}

async function verifyPendingSubmissions(state, primary, env, execute, notify) {
	const submissions = JSON.parse(
		readFileSync(join(state.directory, "nonpaid-submissions.json"), "utf8"),
	);
	const database = JSON.parse(
		await primary.compose([
			"exec",
			"--no-TTY",
			"postgres",
			"psql",
			"--username",
			"bitovp",
			"--dbname",
			"bitovp",
			"--tuples-only",
			"--no-align",
			"--command",
			`SELECT json_build_object(
			'counts', json_build_object(
				'accounts', (SELECT count(*) FROM "BitmovinAccount"),
				'credentials', (SELECT count(*) FROM "Credential"),
				'vod', (SELECT count(*) FROM "EncodingJob"),
				'live', (SELECT count(*) FROM "LiveChannel")),
			'vod', (SELECT coalesce(json_agg(json_build_object('id', id, 'plan', plan,
				'stepLog', "stepLog", 'status', status, 'bitmovinEncodingId', "bitmovinEncodingId")), '[]') FROM "EncodingJob"),
			'live', (SELECT coalesce(json_agg(json_build_object('id', id, 'plan', plan,
				'stepLog', "stepLog", 'status', status, 'bitmovinEncodingId', "bitmovinEncodingId")), '[]') FROM "LiveChannel"))`,
		]),
	);
	assertPendingSubmissions(database, submissions);
	for (const [kind, queue] of [
		["vod", "encoding-orchestrator"],
		["live", "live-channel-lifecycle"],
	]) {
		const redis = (args) =>
			primary.compose([
				"exec",
				"--no-TTY",
				"redis",
				"redis-cli",
				"--raw",
				...args,
			]);
		assert.equal(
			await redis(["LRANGE", `bull:${queue}:wait`, "0", "-1"]),
			submissions[kind].id,
			"The saved job must be the only waiting delivery",
		);
		assert.equal(
			await redis(["LLEN", `bull:${queue}:active`]),
			"0",
			"No delivery may be active",
		);
	}
	await verifySubmissionIsolation(state, primary.compose, env, execute);
	const proof = join(state.directory, "nonpaid-proof.json");
	writeFileSync(proof, JSON.stringify({ ...submissions, database }), {
		mode: 0o600,
		flag: "wx",
	});
	const sdk = await primary.compose(
		[
			"run",
			"--rm",
			"--no-deps",
			"--user",
			"0:0",
			"--entrypoint",
			"pnpm",
			"--volume",
			`${proof}:/proof/nonpaid-proof.json:ro`,
			"worker",
			"--filter",
			"@bitovp/worker",
			"exec",
			"tsx",
			"scripts/nonpaid-sdk-contract.ts",
			"/proof/nonpaid-proof.json",
		],
		{ timeout: 60_000 },
	);
	// The contract script emits only a bounded, credential-free summary.
	const summary = JSON.parse(sdk);
	assert.equal(summary.status, "passed", "SDK serialization did not pass");
	assert.equal(summary.providerRequests, 0);
	assert.equal(summary.startRequests, 0);
	notify(
		"Real VOD and Live submissions: persisted plans, pending queues and offline SDK serialization passed; provider requests 0",
	);
}

/** Inspect only the owned primary Web's labels and lifecycle fields after failure. */
export async function reportPrimaryWebFailure(
	state,
	{ env = process.env, execute = command, notify = console.log } = {},
) {
	let line = "Primary Web diagnostic: unavailable";
	try {
		const id = await ownedPrimaryWeb(state, env, execute);
		const raw = await docker(
			[
				"container",
				"inspect",
				"--format",
				'{"running":{{json .State.Running}},"oom":{{json .State.OOMKilled}},"exit":{{json .State.ExitCode}},"restarts":{{json .RestartCount}}}',
				id,
			],
			env,
			execute,
		);
		assert(typeof raw === "string" && raw.length <= 4096);
		const data = JSON.parse(raw);
		assert(
			typeof data?.running === "boolean" &&
				typeof data.oom === "boolean" &&
				Number.isInteger(data.exit) &&
				data.exit >= 0 &&
				data.exit <= 255 &&
				Number.isSafeInteger(data.restarts) &&
				data.restarts >= 0,
		);
		line = `Primary Web diagnostic: running=${data.running}; oom=${data.oom}; exit=${data.exit === 0 ? "zero" : data.exit === 137 ? "137" : "other"}; restarts=${data.restarts === 0 ? "none" : "some"}`;
	} catch {
		// Diagnostic failures must not replace the original browser failure.
	}
	try {
		await notify(line);
	} catch {}
}

export function parseWebMemory(raw) {
	assert(typeof raw === "string" && raw.length <= 4096);
	const [current, peak, limit, ...events] = raw.trim().split("\n");
	const unsigned = (value, maximum) => {
		assert(typeof value === "string" && /^\d{1,16}$/.test(value));
		const number = Number(value);
		assert(Number.isSafeInteger(number) && number <= maximum);
		return number;
	};
	const event = (key) => {
		const matches = events.filter((line) => line.startsWith(`${key} `));
		assert(matches.length === 1);
		return unsigned(matches[0].slice(key.length + 1), 1_000_000_000);
	};
	const maximum = 64 * 1024 ** 3;
	const sample = {
		current: unsigned(current, maximum),
		peak: unsigned(peak, maximum),
		limit: unsigned(limit, maximum),
		oom: event("oom"),
		oomKill: event("oom_kill"),
	};
	assert(sample.limit > 0 && sample.peak >= sample.current);
	return sample;
}

export async function withWebMemoryProof(state, run, options) {
	const before = await reportPrimaryWebMemory(state, "before", options);
	let after;
	try {
		await run();
	} finally {
		after = await reportPrimaryWebMemory(state, "after", options);
	}
	validateWebMemory(before);
	validateWebMemory(after);
	assert(
		before.containerId === after.containerId,
		"Hosted Web memory proof must use one primary container",
	);
}

export function validateWebMemory(sample) {
	assert(
		sample &&
			sample.limit === 1024 ** 3 &&
			sample.oom === 0 &&
			sample.oomKill === 0,
		"Hosted Web memory proof requires a 1 GiB limit and no OOM events or kills",
	);
}

/** Read the lifetime kernel peak at two checkpoints without a polling process. */
export async function reportPrimaryWebMemory(
	state,
	checkpoint,
	{ env = process.env, execute = command, notify = console.log } = {},
) {
	const phase = ["before", "after"].includes(checkpoint)
		? checkpoint
		: "unknown";
	let line = `Primary Web memory: checkpoint=${phase}; unavailable`,
		sample = null;
	try {
		assert(phase !== "unknown");
		const id = await ownedPrimaryWeb(state, env, execute);
		sample = {
			...parseWebMemory(
				await docker(
					[
						"exec",
						id,
						"cat",
						"/sys/fs/cgroup/memory.current",
						"/sys/fs/cgroup/memory.peak",
						"/sys/fs/cgroup/memory.max",
						"/sys/fs/cgroup/memory.events",
					],
					env,
					execute,
				),
			),
			containerId: id,
		};
		const mib = (value) => Math.ceil(value / 1024 ** 2);
		line = `Primary Web memory: checkpoint=${phase}; currentMiB=${mib(sample.current)}; peakMiB=${mib(sample.peak)}; limitMiB=${mib(sample.limit)}; oom=${sample.oom === 0 ? "0" : "some"}; oom_kill=${sample.oomKill === 0 ? "0" : "some"}`;
	} catch {
		// Unavailable counters must not hide the original browser failure or become zeros.
	}
	try {
		await notify(line);
	} catch {}
	return sample;
}

const privateDirectory = (state) => {
	assert(/^[a-f0-9]{32}$/.test(state.id), "Invalid smoke test identity");
	assert(
		isAbsolute(state.directory) &&
			basename(state.directory).startsWith("bitovp-gui-"),
		"Invalid private smoke directory",
	);
	if (!existsSync(state.directory)) return;
	assert(
		lstatSync(state.directory).isDirectory() &&
			realpathSync(state.directory) === state.directory &&
			!(lstatSync(state.directory).mode & 0o077),
		"Smoke directory is not private and canonical",
	);
	assert.equal(
		readFileSync(join(state.directory, ".owner"), "utf8"),
		state.id,
		"Smoke directory ownership differs",
	);
};

const UI_SCREENSHOT_NAMES = new Set([
	"wizard-file-ja-320.png",
	"wizard-vod-ja-per-title-1490.png",
	"wizard-vod-ja-standard-1490.png",
	...["vod", "live"].flatMap((kind) =>
		["list", "detail", "edit"].map(
			(stage) => `layout-${kind}-${stage}-ja-1440.png`,
		),
	),
	...["en-1440", "ja-320"].flatMap((view) =>
		[
			"controls",
			"pq",
			"hlg-hfr",
			"compare-sdr-pq",
			"compare-pq-hlg",
			"compare-pq-pq",
		].map((scene) => `hdr-${scene}-${view}.png`),
	),
]);
/** Export only the named synthetic UI PNGs from the owned browser output. */
export function exportInstalledScreenshots(state, statePath) {
	if (!statePath) return [];
	privateDirectory(state);
	assert(
		isAbsolute(statePath) &&
			!inside(ROOT, statePath) &&
			realpathSync(dirname(statePath)) === dirname(state.directory),
		"UI screenshot output must be a sibling of the owned smoke directory",
	);
	const root = join(state.directory, "browser-output");
	if (!existsSync(root)) return [];
	const canonicalDirectory = (path) =>
		assert(
			lstatSync(path).isDirectory() && realpathSync(path) === path,
			"UI screenshot directory must be canonical (no symlinks)",
		);
	canonicalDirectory(root);
	const pngs = new Map();
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		assert(!entry.isSymbolicLink(), "UI screenshot case must not be a symlink");
		if (!entry.isDirectory()) continue;
		const directory = join(root, entry.name);
		canonicalDirectory(directory);
		for (const file of readdirSync(directory, { withFileTypes: true })) {
			if (!UI_SCREENSHOT_NAMES.has(file.name)) continue;
			const path = join(directory, file.name);
			const stat = lstatSync(path);
			assert(
				stat.isFile() && realpathSync(path) === path,
				"UI screenshot must be a regular canonical PNG",
			);
			assert(
				stat.size >= 8 && stat.size <= 5_000_000,
				"UI screenshot size is invalid",
			);
			assert(!pngs.has(file.name), "UI screenshot name is duplicate");
			const bytes = readFileSync(path);
			assert(
				bytes
					.subarray(0, 8)
					.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
				"UI screenshot is not a PNG",
			);
			pngs.set(file.name, bytes);
		}
	}
	if (!pngs.size) return [];
	const output = join(
		realpathSync(dirname(statePath)),
		`${basename(statePath)}.ui-screenshots`,
	);
	// A new directory and exclusive files never overwrite an earlier run's output.
	mkdirSync(output, { mode: 0o700 });
	const names = [...pngs.keys()].sort();
	for (const name of names)
		writeFileSync(join(output, name), pngs.get(name), {
			mode: 0o600,
			flag: "wx",
		});
	return names;
}

export async function cleanupFixture(
	state,
	execute = command,
	env = process.env,
) {
	privateDirectory(state);
	if (existsSync(state.directory)) {
		try {
			await cleanupInstalledDrivers(state);
		} catch (error) {
			console.error(
				"Installed Bombadil cleanup could not be confirmed; private fixture retained",
			);
			throw error;
		}
	}
	if (state.secondary) await cleanupFixture(state.secondary, execute, env);
	if (state.journeys) await cleanupFixture(state.journeys, execute, env);
	for (const [kind, list, remove] of [
		["container", ["ps", "--all", "--quiet"], ["rm", "--force", "--volumes"]],
		["volume", ["volume", "ls", "--quiet"], ["volume", "rm"]],
		["network", ["network", "ls", "--quiet"], ["network", "rm"]],
	]) {
		const resources = (
			await docker(
				[
					...list,
					"--filter",
					`label=${LABEL}=${state.id}`,
					"--filter",
					`label=com.docker.compose.project=${ownedName(state.id)}`,
				],
				env,
				execute,
			)
		)
			.split(/\s+/)
			.filter(Boolean);
		for (const resource of resources) {
			assert(/^[a-zA-Z0-9_.-]+$/.test(resource), "Invalid owned resource name");
			const inspected = JSON.parse(
				await docker([kind, "inspect", resource], env, execute),
			)[0];
			const labels =
				kind === "container" ? inspected.Config.Labels : inspected.Labels;
			assert(
				labels?.[LABEL] === state.id &&
					labels?.["com.docker.compose.project"] === ownedName(state.id),
				"Docker resource ownership differs",
			);
			await docker([...remove, resource], env, execute);
		}
		assert.equal(
			await docker(
				[
					...list,
					"--filter",
					`label=${LABEL}=${state.id}`,
					"--filter",
					`label=com.docker.compose.project=${ownedName(state.id)}`,
				],
				env,
				execute,
			),
			"",
			"Owned Docker resources remain after cleanup",
		);
	}
	for (const image of [
		`bitovp-gui-web:${state.id}`,
		`bitovp-gui-worker:${state.id}`,
	]) {
		const present = await docker(
			["image", "ls", "--quiet", image],
			env,
			execute,
		);
		if (!present) continue;
		const [inspected] = JSON.parse(
			await docker(["image", "inspect", image], env, execute),
		);
		assert.equal(
			inspected.Config.Labels?.[LABEL],
			state.id,
			"Image ownership differs",
		);
		await docker(["image", "rm", image], env, execute);
	}
	if (existsSync(state.directory)) rmSync(state.directory, { recursive: true });
}

export function browserExecutionAllowed(env, platform = process.platform) {
	return (
		platform === "linux" &&
		env.GITHUB_ACTIONS === "true" &&
		env.RUNNER_ENVIRONMENT === "github-hosted"
	);
}

// At most two single-worker browser phases can share the runner. The
// stopped-Worker submission environment and the playback environment have
// separate private database, Redis, container and browser state.
export function canOverlapInstalledBrowserPhases(
	env,
	{
		platform = process.platform,
		cpus = availableParallelism(),
		memoryBytes = totalmem(),
	} = {},
) {
	return (
		browserExecutionAllowed(env, platform) &&
		cpus >= 4 &&
		memoryBytes >= 14 * 1024 ** 3
	);
}

export async function runInstalledBrowserPhases(
	submission,
	playback,
	{ concurrent, onFailure = () => {} },
) {
	const fail = (phase, error) => {
		onFailure(phase.stage);
		throw error;
	};
	const run = async (phase) => phase.run();
	if (concurrent) {
		// Join both before reporting failures so the caller can safely tear
		// down all owned fixtures, including after an interrupt.
		const [submitted, played] = await Promise.allSettled([
			run(submission),
			run(playback),
		]);
		if (submitted.status === "rejected") fail(submission, submitted.reason);
		if (played.status === "rejected") fail(playback, played.reason);
		return;
	}
	for (const phase of [submission, playback]) {
		try {
			await run(phase);
		} catch (error) {
			fail(phase, error);
		}
	}
}

const elapsedMs = (start) => Math.round(performance.now() - start);

export function validateExecutionMode(
	env,
	runtimeOnly,
	platform = process.platform,
) {
	if (runtimeOnly)
		assert(
			!env.CI && env.GITHUB_ACTIONS !== "true",
			"CI must run the complete browser suite",
		);
	else
		assert(
			browserExecutionAllowed(env, platform),
			"Browser execution requires a GitHub-hosted Linux runner; use --runtime-only for local Docker checks",
		);
}

async function waitUntil(probe, signal) {
	for (let attempt = 0; attempt < 120; attempt++) {
		assert(!signal?.aborted, "Smoke test was cancelled");
		try {
			if (await probe()) return;
		} catch {}
		await new Promise((accept) => setTimeout(accept, 500));
	}
	throw new Error("Application readiness timed out");
}

async function install(
	state,
	{
		env,
		execute,
		imageId,
		revision,
		worker,
		journeys = false,
		ffmpeg,
		ffmpegHdr,
		signal,
		stage,
		notify,
		hostname,
	},
) {
	const { id, directory } = state;
	const temporary = join(directory, "tmp");
	mkdirSync(temporary, { mode: 0o700 });
	const clean = {
		...childEnvironment(env),
		TMPDIR: temporary,
		TMP: temporary,
		TEMP: temporary,
	};
	const run = (executable, args, options = {}) =>
		execute(executable, args, {
			env: clean,
			...options,
			log: join(directory, "command.log"),
		});
	const app = join(directory, ".env"),
		admin = join(directory, ".env.migrate"),
		override = join(directory, "compose.yml");
	writeFileSync(
		app,
		`MASTER_KEY=${randomBytes(32).toString("base64")}\nAUTH_SESSION_SECRET=${randomBytes(48).toString("base64")}\nAUTH_MODE=users\nAUTH_ALLOW_INSECURE_HTTP=true\nPUBLIC_BASE_URL=http://${hostname}\nINGRESS_MODE=none\nCOMPOSE_PROFILES=\nSTORAGE_ENDPOINT_ALLOWED_HOSTS=${journeys ? "journey-provider.internal" : "media-fixture.internal"}\n`,
		{ mode: 0o600, flag: "wx" },
	);
	fixtureDockerfile(directory);
	fixtureDockerfile(directory, "Dockerfile.web", Boolean(ffmpeg));
	writeFileSync(
		override,
		composeOverride({ ...state, imageId, ffmpeg, ffmpegHdr, journeys }),
		{
			mode: 0o600,
			flag: "wx",
		},
	);
	const composeArgs = [
		"compose",
		"--project-name",
		ownedName(id),
		"--env-file",
		app,
		"-f",
		join(ROOT, "docker-compose.yml"),
		"-f",
		override,
	];
	const compose = (args, options = {}) =>
		docker([...composeArgs, ...args], clean, run, options);
	const db = (args) =>
		run("pnpm", [
			"--filter",
			"@bitovp/db",
			...args,
			"--admin-env",
			admin,
			"--app-env",
			app,
		]);
	stage("database initialization");
	await db(["db:runtime:init"]);
	await compose(["config", "--quiet"]);
	await compose(["up", "--detach", "--wait", "postgres", "redis"]);
	const postgres = await compose(["port", "postgres", "5432"]);
	assert(
		/^127\.0\.0\.1:[1-9]\d*$/.test(postgres),
		"PostgreSQL must use a random IPv4 loopback port",
	);
	const migration = parseEnv(readFileSync(admin, "utf8"));
	const url = new URL(migration.DATABASE_URL);
	url.host = postgres;
	migration.DATABASE_URL = url.toString();
	writeFileSync(
		admin,
		Object.entries(migration)
			.map(([key, value]) => `${key}=${value}\n`)
			.join(""),
		{ mode: 0o600 },
	);
	stage("restricted database role preparation");
	await db(["db:runtime:prepare"]);
	if (worker && !journeys) {
		stage("fresh Web and Worker Docker builds");
		notify("Building the current source into separate Web and Worker images");
		if (ffmpeg)
			notify("The Worker image takes the FFmpeg that is already built");
		if (ffmpegHdr)
			notify("The Worker image takes the HDR FFmpeg verified in this run");
		const buildStarted = performance.now();
		if (ffmpeg) {
			const commands = fixtureBuildCommands({
				id,
				directory,
				revision,
				ffmpeg,
				ffmpegHdr,
			});
			for (const [index, args] of commands.entries()) {
				stage(
					index === 0
						? "building the Worker fixture"
						: "building the Web fixture",
				);
				await docker(args, clean, run, { timeout: 1_800_000 });
			}
		} else
			await compose(
				[
					"build",
					"--pull",
					"--build-arg",
					`GIT_COMMIT=${revision}`,
					"worker",
					"web",
				],
				{ timeout: 1_800_000 },
			);
		notify("Web and Worker Docker builds passed");
		notify(
			`Installed GUI image build: elapsedMs=${Math.round(performance.now() - buildStarted)}`,
		);
	}
	stage("migration and application startup");
	await compose([
		"up",
		"--detach",
		"--no-build",
		...(journeys
			? ["worker", "web", "gateway", "journey-provider", "journey-media"]
			: worker
				? ["worker", "web", "gateway", "fixture-media"]
				: ["web", "gateway"]),
	]);
	const binding = await compose(["port", "gateway", "3100"]);
	assert(
		/^127\.0\.0\.1:[1-9]\d*$/.test(binding),
		"Web must use a random IPv4 loopback port",
	);
	const baseURL = `http://${hostname}:${binding.split(":")[1]}`;
	await waitUntil(async () => {
		const response = await fetch(`http://${binding}/api/health`, {
			signal: AbortSignal.timeout(3_000),
		});
		return response.status === 200 && (await response.json()).status === "ok";
	}, signal);
	if (worker)
		await waitUntil(
			async () => workerReady(await compose(["logs", "--no-color", "worker"])),
			signal,
		);
	const migrationId = await compose(["ps", "--all", "--quiet", "migrate"]);
	const [migrationContainer] = JSON.parse(
		await docker(["inspect", migrationId], clean, run),
	);
	assert(
		migrationContainer.State.Status === "exited" &&
			migrationContainer.State.ExitCode === 0,
		"The migration service must exit successfully",
	);
	const blocked = await fetch(`${baseURL}/api/encoding-jobs`, {
		signal: AbortSignal.timeout(10_000),
	});
	assert.equal(
		blocked.status,
		503,
		"A fresh installation must require administrator setup",
	);
	await fetch(`${baseURL}/setup`, { signal: AbortSignal.timeout(10_000) });
	const code = /\[auth\] setup-code: ([a-z0-9-]+) /.exec(
		await compose(["logs", "--no-color", "web"]),
	)?.[1];
	assert(code, "The first-boot setup code was not issued");
	notify(
		`${journeys ? "Independent journey" : worker ? "Primary" : "Independent secondary"} installation: migration passed, web health 200${worker ? `, all ${QUEUES.length} worker queue registrations observed` : ""}, bootstrap API 503`,
	);
	return {
		compose,
		clean,
		login: {
			baseURL,
			code,
			email: `admin-${id}@example.invalid`,
			password: randomBytes(24).toString("base64url"),
		},
	};
}

function failureDiagnostics(state) {
	let diagnostics = "";
	const values = [];
	const visit = (instance) => {
		for (const file of ["command.log", "browser-results.json"])
			if (existsSync(join(instance.directory, file)))
				diagnostics += readFileSync(join(instance.directory, file), "utf8");
		for (const file of [".env", ".env.migrate"])
			if (existsSync(join(instance.directory, file))) {
				for (const value of Object.values(
					parseEnv(readFileSync(join(instance.directory, file), "utf8")),
				)) {
					if (value.length >= 12) values.push(value);
					try {
						if (new URL(value).password) values.push(new URL(value).password);
					} catch {}
				}
			}
		if (instance.secondary) visit(instance.secondary);
		if (instance.journeys) visit(instance.journeys);
	};
	visit(state);
	for (const directory of [state.directory, state.journeys?.directory]) {
		if (!directory || !existsSync(join(directory, "browser.json"))) continue;
		const browser = JSON.parse(
			readFileSync(join(directory, "browser.json"), "utf8"),
		);
		values.push(
			browser.code,
			browser.password,
			browser.secondary?.code,
			browser.secondary?.password,
		);
	}
	for (const value of values.filter(Boolean))
		diagnostics = diagnostics.replaceAll(value, "[private fixture value]");
	return diagnostics
		.replace(
			/((?:set-cookie|cookie|authorization):)[^\r\n]*/gi,
			"$1 [private fixture value]",
		)
		.slice(-50_000);
}

async function runInstalledJourneys(state, installation, env, execute, signal) {
	const containers = await verifyJourneyIsolation(
		state,
		installation,
		env,
		execute,
	);
	const binding = await installation.compose(["port", "journey-media", "3300"]);
	assert.match(binding, /^127\.0\.0\.1:[1-9]\d*$/);
	const mediaURL = `https://localhost:${binding.split(":")[1]}`;
	await waitUntil(async () => {
		const state = await installation.compose([
			"exec",
			"--no-TTY",
			"journey-provider",
			"node",
			"/app/scripts/installed-journey-bridge.mjs",
			"control",
			"vod",
			"state",
		]);
		return JSON.parse(state).starts === 0;
	}, signal);
	let ca;
	await waitUntil(async () => {
		ca = await installation.compose([
			"exec",
			"--no-TTY",
			"journey-media",
			"cat",
			"/tmp/bitovp-journey-ca.pem",
		]);
		return ca.startsWith("-----BEGIN CERTIFICATE-----");
	}, signal);
	const mediaStatus = await new Promise((resolve, reject) => {
		httpsGet(
			`${mediaURL}/v1/encoding/encodings`,
			{ ca, signal: AbortSignal.timeout(10_000) },
			(response) => {
				response.resume();
				resolve(response.statusCode);
			},
		).once("error", reject);
	});
	assert.equal(
		mediaStatus,
		404,
		"The media gateway must not serve provider routes",
	);
	const fixture = join(state.directory, "browser.json");
	writeFileSync(
		fixture,
		JSON.stringify({
			id: state.id,
			directory: state.directory,
			...installation.login,
			mediaURL,
			postgresContainer: containers.postgres,
			providerContainer: containers["journey-provider"],
			workerContainer: containers.worker,
			redisContainer: containers.redis,
		}),
		{ mode: 0o600, flag: "wx" },
	);
	await execute(
		"pnpm",
		[
			"exec",
			"playwright",
			"test",
			"--config",
			"tests/browser/playwright-journeys.config.ts",
		],
		{
			env: { ...installation.clean, BITOVP_GUI_JOURNEY_FIXTURE: fixture },
			timeout: 360_000,
			log: join(state.directory, "command.log"),
		},
	);
	validateReport(
		JSON.parse(
			readFileSync(join(state.directory, "browser-results.json"), "utf8"),
		),
		JOURNEY_CASES,
	);
}

export async function runFixture({
	statePath,
	ffmpeg,
	ffmpegHdr,
	env = process.env,
	signal,
	runtimeOnly = false,
	notify = console.log,
} = {}) {
	validateExecutionMode(env, runtimeOnly);
	childEnvironment(env);
	if (statePath)
		assert(
			isAbsolute(statePath) &&
				!inside(ROOT, statePath) &&
				!existsSync(statePath),
			"State file must be new and outside the checkout",
		);
	// Before anything is created: a refused directory leaves nothing to remove.
	const prebuilt = ffmpeg === undefined ? undefined : verifyFfmpeg(ffmpeg);
	const prebuiltHdr =
		ffmpegHdr === undefined ? undefined : verifyFfmpeg(ffmpegHdr, true);
	const parent = realpathSync(statePath ? dirname(statePath) : tmpdir());
	assert(
		!inside(realpathSync(ROOT), parent),
		"Private smoke configuration must be outside the checkout",
	);
	const create = () => {
		const directory = realpathSync(mkdtempSync(join(parent, "bitovp-gui-")));
		const id = randomBytes(16).toString("hex");
		writeFileSync(join(directory, ".owner"), id, { mode: 0o600, flag: "wx" });
		return { id, directory };
	};
	const state = create();
	const stateFile = statePath ?? join(state.directory, "state.json");
	let stateWritten = false,
		stage = "configuration";
	const execute = (executable, args, options) => {
		assert(!signal?.aborted, "Smoke test was cancelled");
		return command(executable, args, options);
	};
	try {
		writeFileSync(stateFile, JSON.stringify(state), {
			mode: 0o600,
			flag: "wx",
		});
		stateWritten = true;
		const revision = sourceRevision(ROOT);
		const primary = await install(state, {
			env,
			execute,
			imageId: state.id,
			revision,
			worker: true,
			ffmpeg: prebuilt,
			ffmpegHdr: prebuiltHdr,
			signal,
			notify,
			hostname: "localhost",
			stage: (value) => {
				stage = `primary ${value}`;
			},
		});
		const installations = [primary];
		if (!runtimeOnly) {
			state.secondary = create();
			writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
			const secondary = await install(state.secondary, {
				env,
				execute,
				imageId: state.id,
				revision,
				worker: false,
				ffmpeg: prebuilt,
				ffmpegHdr: prebuiltHdr,
				signal,
				notify,
				hostname: "127.0.0.1",
				stage: (value) => {
					stage = `secondary ${value}`;
				},
			});
			installations.push(secondary);
			stage = "stopping the primary Worker before real submissions";
			await primary.compose(["stop", "--timeout", "30", "worker"]);
			await verifySubmissionIsolation(state, primary.compose, env, execute);
			notify(
				"Worker stopped; the dedicated submission network has no external routing",
			);
			const fixture = join(state.directory, "browser.json");
			writeFileSync(
				fixture,
				JSON.stringify({
					id: state.id,
					directory: state.directory,
					...primary.login,
					secondary: secondary.login,
					postgresContainer: await primary.compose([
						"ps",
						"--quiet",
						"postgres",
					]),
					mediaContainer: await primary.compose([
						"ps",
						"--quiet",
						"fixture-media",
					]),
				}),
				{ mode: 0o600, flag: "wx" },
			);
			const submission = {
				stage: "installed GUI browser tests",
				async run() {
					const started = performance.now();
					notify(
						"Checking real setup, sign-in, VOD and Live forms, heartbeat settings and independent installation sessions in hosted Chromium",
					);
					await withWebMemoryProof(
						state,
						async () => {
							await execute(
								"pnpm",
								[
									"exec",
									"playwright",
									"test",
									"--config",
									"tests/browser/playwright.config.ts",
								],
								{
									env: { ...primary.clean, BITOVP_GUI_SMOKE_FIXTURE: fixture },
									timeout: 600_000,
									log: join(state.directory, "command.log"),
								},
							);
							validateReport(
								JSON.parse(
									readFileSync(
										join(state.directory, "browser-results.json"),
										"utf8",
									),
								),
							);
						},
						{ env, execute, notify },
					);
					notify(
						`${CASES.length} installed GUI browser tests passed without skips or retries`,
					);
					notify(
						`Installed GUI phase: name=browser; elapsedMs=${elapsedMs(started)}`,
					);
					const readbackStarted = performance.now();
					this.stage = "persisted submission and offline SDK verification";
					await verifyPendingSubmissions(state, primary, env, execute, notify);
					this.stage = "database backup and isolated restore verification";
					const restored = await proveDatabaseRestore({
						id: state.id,
						directory: state.directory,
						primary: primary.compose,
						secondary: secondary.compose,
					});
					notify(
						`Database backup and isolated restore passed: ${restored.tables} tables; data, schema and access policies preserved`,
					);
					notify(
						`Installed GUI phase: name=submission-and-restore; elapsedMs=${elapsedMs(readbackStarted)}`,
					);
				},
			};
			const playback = {
				stage: "journey configuration",
				async run() {
					const started = performance.now();
					state.journeys = create();
					writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
					const journeys = await install(state.journeys, {
						env,
						execute,
						imageId: state.id,
						revision,
						worker: true,
						journeys: true,
						signal,
						notify,
						hostname: "localhost",
						stage: (value) => {
							this.stage = `journey ${value}`;
						},
					});
					this.stage = "installed VOD and Live journeys";
					await runInstalledJourneys(
						state.journeys,
						journeys,
						env,
						execute,
						signal,
					);
					notify(
						`${JOURNEY_CASES.length} installed browser-to-Worker playback journeys passed using isolated fixtures`,
					);
					notify(
						`Installed GUI phase: name=playback; elapsedMs=${elapsedMs(started)}`,
					);
				},
			};
			const concurrent = canOverlapInstalledBrowserPhases(env);
			const started = performance.now();
			notify(
				`Installed GUI verification: mode=${concurrent ? "overlap" : "serial"}`,
			);
			await runInstalledBrowserPhases(submission, playback, {
				concurrent,
				onFailure(value) {
					stage = value;
				},
			});
			notify(`Installed GUI verification: elapsedMs=${elapsedMs(started)}`);
		} else
			notify("Local Docker runtime checks passed; browser tests were not run");
		for (const instance of installations) {
			if (runtimeOnly || instance !== primary) {
				const resources = await instance.compose([
					"exec",
					"--no-TTY",
					"postgres",
					"psql",
					"--username",
					"bitovp",
					"--dbname",
					"bitovp",
					"--tuples-only",
					"--no-align",
					"--command",
					'SELECT (SELECT count(*) FROM "BitmovinAccount") + (SELECT count(*) FROM "Credential") + (SELECT count(*) FROM "EncodingJob") + (SELECT count(*) FROM "LiveChannel")',
				]);
				assert.equal(resources, "0", "Unexpected provider fixture resources");
			}
			const running = (
				await instance.compose(["ps", "--status", "running", "--services"])
			).split(/\s+/);
			assert(
				running.includes("web"),
				"A Web service stopped during the smoke test",
			);
			if (instance === primary && runtimeOnly)
				assert(
					running.includes("worker"),
					"The Worker stopped during the smoke test",
				);
		}
		notify(
			runtimeOnly
				? "Provider accounts, storage credentials, encoding jobs and Live channels remained absent"
				: "Pending-submission proof stayed isolated from the separate synthetic provider journeys",
		);
	} catch (error) {
		notify(`Installed GUI smoke failed during ${stage}`);
		const restoreDiagnostic = restoreFailureSummary(error);
		if (restoreDiagnostic) notify(restoreDiagnostic);
		if (stage === "installed GUI browser tests") {
			await reportPrimaryWebFailure(state, { env, notify });
			let report;
			try {
				report = readFileSync(
					join(state.directory, "browser-results.json"),
					"utf8",
				);
			} catch {}
			for (const line of failureSummary(report)) notify(line);
		}
		if (stage === "installed VOD and Live journeys") {
			let report;
			try {
				report = readFileSync(
					join(state.journeys.directory, "browser-results.json"),
					"utf8",
				);
			} catch {}
			for (const line of failureSummary(report, JOURNEY_CASES)) notify(line);
		}
		if (statePath)
			writeFileSync(`${statePath}.failure.log`, failureDiagnostics(state), {
				mode: 0o600,
			});
		throw error;
	} finally {
		try {
			const screenshots = exportInstalledScreenshots(state, statePath);
			if (screenshots.length)
				notify(`Saved ${screenshots.length} synthetic UI screenshots`);
		} finally {
			await cleanupFixture(state, command, env);
			if (stateWritten) rmSync(stateFile, { force: true });
			notify(
				"Owned smoke containers, volumes, images and private files removed",
			);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	const args = process.argv.slice(2);
	const runtimeOnly = args[0] === "--runtime-only";
	if (runtimeOnly) args.shift();
	const cleanup = args[0] === "--cleanup";
	if (cleanup) args.shift();
	assert(
		!(runtimeOnly && cleanup),
		"Cleanup and runtime-only options cannot be combined",
	);
	// Each option at most once, with its value.
	const options = {};
	for (let index = 0; index < args.length; index += 2) {
		assert(
			["--ffmpeg", "--ffmpeg-hdr", "--state-file"].includes(args[index]) &&
				args[index + 1] !== undefined &&
				!Object.hasOwn(options, args[index]),
			"Unknown installed GUI smoke option",
		);
		options[args[index]] = args[index + 1];
	}
	const statePath = options["--state-file"];
	assert(
		!(
			cleanup &&
			(Object.hasOwn(options, "--ffmpeg") ||
				Object.hasOwn(options, "--ffmpeg-hdr"))
		),
		"Cleanup builds no image and takes no FFmpeg directory",
	);
	// Checked here, where a refusal prints its reason: a run that fails later
	// reports no more than the step it failed in.
	const ffmpeg = Object.hasOwn(options, "--ffmpeg")
		? verifyFfmpeg(options["--ffmpeg"])
		: undefined;
	const ffmpegHdr = Object.hasOwn(options, "--ffmpeg-hdr")
		? verifyFfmpeg(options["--ffmpeg-hdr"], true)
		: undefined;
	const controller = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"])
		process.on(signal, () => {
			controller.abort();
			for (const child of children) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}
			process.exitCode = 1;
		});
	(async () => {
		if (!cleanup)
			return runFixture({
				statePath,
				ffmpeg,
				ffmpegHdr,
				runtimeOnly,
				signal: controller.signal,
			});
		assert(
			statePath && isAbsolute(statePath) && !inside(ROOT, statePath),
			"Cleanup requires an external private state file",
		);
		if (!existsSync(statePath)) return;
		assert(
			lstatSync(statePath).isFile() && !(lstatSync(statePath).mode & 0o077),
			"State must be a private regular file",
		);
		await cleanupFixture(JSON.parse(readFileSync(statePath, "utf8")));
		rmSync(statePath, { force: true });
	})().catch(() => {
		console.error("Installed GUI smoke did not complete successfully");
		process.exitCode = 1;
	});
}
