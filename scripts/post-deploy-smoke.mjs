import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { GateFailure, isEntryPoint } from "./gate-report.mjs";
import { nativePayloads, observeSystemd } from "./post-deploy-native.mjs";
import {
	nativeProbeHeader,
	nativeProbeProof,
	nativeProofHeader,
} from "./post-deploy-native-identity.mjs";

const root = realpathSync(resolve(import.meta.dirname, ".."));
const sha = /^[a-f0-9]{40}$/;
const dockerId = /^[a-f0-9]{64}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const mediaSampleBytes = 1024;
const responseTimeoutMs = 8_000;
const allowedConfigKeys = new Set([
	"origin",
	"kind",
	"project",
	"revision",
	"images",
	"payloads",
	"organizationId",
	"jobId",
	"jobLabel",
	"artifactId",
	"cookie",
	"flags",
]);
const record = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const validate = (value, message) => {
	if (!value) throw new GateFailure(message);
};

export function parseSmokeConfig(input, { identityOnly = false } = {}) {
	validate(
		record(input) &&
			Object.keys(input).every((key) => allowedConfigKeys.has(key)),
		"Invalid post-deployment smoke configuration fields",
	);
	const {
		origin,
		kind = "compose",
		project,
		revision,
		images,
		payloads,
		organizationId,
		jobId,
		jobLabel,
		artifactId,
		cookie,
		flags,
	} = input;
	validate(kind === "compose" || kind === "systemd", "Invalid deployment kind");
	validate(
		typeof origin === "string" && URL.canParse(origin),
		"Use a valid Web origin",
	);
	const url = new URL(origin);
	if (kind === "compose") {
		validate(
			/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) &&
				url.origin === origin,
			"Use the observed loopback HTTP port of the target Compose Web service",
		);
		validate(
			typeof project === "string" &&
				/^[a-z\d][a-z\d_-]{0,62}$/.test(project) &&
				payloads === undefined,
			"Use the Compose project and image IDs for the Compose deployment",
		);
	} else {
		validate(
			url.protocol === "https:" &&
				url.origin === origin &&
				project === undefined &&
				images === undefined,
			"Use the native deployment's HTTPS origin and payload IDs",
		);
	}
	validate(
		typeof revision === "string" && sha.test(revision),
		"Invalid candidate revision",
	);
	const expected = kind === "compose" ? images : payloads;
	validate(
		record(expected) &&
			Object.keys(expected).length === 2 &&
			typeof expected.web === "string" &&
			imageId.test(expected.web) &&
			typeof expected.worker === "string" &&
			imageId.test(expected.worker),
		"Provide the candidate Web and Worker digests",
	);
	validate(
		typeof organizationId === "string" && uuid.test(organizationId),
		"Invalid organization",
	);
	validate(
		identityOnly
			? jobId === undefined &&
					artifactId === undefined &&
					jobLabel === undefined
			: typeof jobId === "string" &&
					uuid.test(jobId) &&
					typeof artifactId === "string" &&
					uuid.test(artifactId),
		"Provide jobId and artifactId for the full smoke only",
	);
	validate(
		jobLabel === undefined ||
			(typeof jobLabel === "string" &&
				jobLabel.trim() === jobLabel &&
				jobLabel.length > 0 &&
				jobLabel.length <= 128 &&
				!/\s/.test(jobLabel)),
		"Invalid VOD job label",
	);
	validate(
		typeof cookie === "string" &&
			cookie.length <= 8192 &&
			/^[\w.-]+=[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+(?:; [\w.-]+=[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+)*$/.test(
				cookie,
			),
		"Provide the authorized session cookie in the private configuration",
	);
	validate(
		record(flags) &&
			Object.keys(flags).length <= 32 &&
			Object.entries(flags).every(
				([key, value]) =>
					/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) &&
					key !== "constructor" &&
					typeof value === "boolean",
			),
		"Use named boolean feature settings in flags",
	);
	return {
		origin,
		kind,
		project,
		revision,
		images,
		payloads,
		organizationId,
		jobId,
		jobLabel,
		artifactId,
		cookie,
		flags,
		identityOnly,
	};
}

function readDocker(args) {
	return execFileSync(
		"docker",
		["--host", "unix:///var/run/docker.sock", ...args],
		{
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5_000,
			maxBuffer: 32_768,
		},
	).trim();
}

// Deliberately request fixed inspect fields. Container environments, full
// inspect output and Docker error text can contain credentials.
const containerFormat = `{"id":{{json .Id}},"image":{{json .Image}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"oneoff":{{json (index .Config.Labels "com.docker.compose.oneoff")}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"startedAt":{{json .State.StartedAt}},"health":{{with (index .State "Health")}}{{json (index . "Status")}}{{else}}null{{end}},"ports":{{json (index .NetworkSettings.Ports "3100/tcp")}}}`;

export function observeCompose(config, docker = readDocker) {
	const observeService = (service) => {
		const result = docker([
			"ps",
			"--quiet",
			"--no-trunc",
			"--filter",
			`label=com.docker.compose.project=${config.project}`,
			"--filter",
			`label=com.docker.compose.service=${service}`,
			"--filter",
			"label=com.docker.compose.oneoff=False",
		]);
		validate(
			dockerId.test(result),
			`Expected one running Compose ${service} service`,
		);
		const instance = JSON.parse(
			docker([
				"inspect",
				"--type",
				"container",
				"--format",
				containerFormat,
				result,
			]),
		);
		validate(
			instance.id === result &&
				instance.project === config.project &&
				instance.service === service &&
				instance.oneoff === "False" &&
				instance.running === true &&
				instance.restarting === false &&
				(instance.health === null || instance.health === "healthy") &&
				Number.isFinite(Date.parse(instance.startedAt)) &&
				imageId.test(instance.image),
			`Compose ${service} is not ready`,
		);
		if (service === "web") {
			validate(
				Array.isArray(instance.ports) &&
					instance.ports.some(
						(port) =>
							port.HostIp === "127.0.0.1" &&
							port.HostPort === new URL(config.origin).port,
					),
				"Web origin is not the inspected Compose container's loopback binding",
			);
		}
		const revision = JSON.parse(
			docker([
				"image",
				"inspect",
				"--format",
				'{{json (index .Config.Labels "org.opencontainers.image.revision")}}',
				instance.image,
			]),
		);
		validate(
			typeof revision === "string" && sha.test(revision),
			"Image source revision is missing",
		);
		return {
			id: instance.id,
			startedAt: instance.startedAt,
			revision,
			image: instance.image,
		};
	};
	return { web: observeService("web"), worker: observeService("worker") };
}

async function boundedBytes(response, maxBytes, step) {
	validate(response.body, `${step} response has no body`);
	const reader = response.body.getReader();
	const chunks = [];
	let bytes = 0;
	while (true) {
		const { value, done } = await reader.read();
		if (done) return Buffer.concat(chunks, bytes);
		bytes += value.byteLength;
		if (bytes > maxBytes) {
			void reader.cancel().catch(() => {});
			throw new GateFailure(`${step} exceeded the response limit`);
		}
		chunks.push(value);
	}
}

export async function checkDeployment(
	config,
	{
		fetch: fetchImpl = fetch,
		now = () => new Date(),
		observe = config.kind === "systemd"
			? observeSystemd
			: () => observeCompose(config),
	} = {},
) {
	const beganAt = now().toISOString();
	const native = config.kind === "systemd";
	const digest = native ? "payloadDigest" : "image";
	const expected = native ? config.payloads : config.images;
	const snapshot = () => {
		let result;
		try {
			result = observe();
		} catch (error) {
			if (error instanceof GateFailure) throw error;
			throw new GateFailure(
				native
					? "Could not inspect the running native services"
					: "Could not inspect the running Compose project",
			);
		}
		for (const [service, label] of [
			["web", "Web"],
			["worker", "Worker"],
		]) {
			validate(
				result[service].revision === config.revision &&
					result[service][digest] === expected[service],
				`${label} candidate does not match the running service`,
			);
		}
		return result;
	};
	const before = snapshot();
	const request = async (
		path,
		step,
		{ auth = true, range, status = 200 } = {},
	) => {
		let response;
		const challenge = native ? randomBytes(16).toString("hex") : undefined;
		try {
			response = await fetchImpl(new URL(path, config.origin), {
				method: "GET",
				redirect: "error",
				cache: "no-store",
				headers: {
					...(auth ? { cookie: config.cookie } : {}),
					...(range ? { range } : {}),
					...(challenge && { [nativeProbeHeader]: challenge }),
				},
				signal: AbortSignal.timeout(responseTimeoutMs),
			});
		} catch {
			throw new GateFailure(
				`${step} did not respond on the inspected Web origin`,
			);
		}
		if (response.status !== status) {
			void response.body?.cancel().catch(() => {});
			throw new GateFailure(`${step} returned HTTP ${response.status}`);
		}
		if (native) {
			const proof = nativeProbeProof(before.web.instanceId, challenge);
			if (!proof || response.headers.get(nativeProofHeader) !== proof) {
				void response.body?.cancel().catch(() => {});
				throw new GateFailure(
					`${step} did not return proof from the running native Web instance`,
				);
			}
		}
		return response;
	};
	const json = async (path, step, options) => {
		const response = await request(path, step, options);
		try {
			return JSON.parse(await boundedBytes(response, 1_048_576, step));
		} catch {
			throw new GateFailure(`${step} did not return bounded JSON`);
		}
	};
	const health = await json("/api/health", "Web health", { auth: native });
	validate(
		health?.status === "ok" && health.service === "bitovp-web",
		"Web health did not pass",
	);
	validate(
		health.commit === before.web.revision,
		"The serving Web revision did not match the running deployment",
	);
	validate(
		!native ||
			(typeof health.buildId === "string" &&
				health.buildId === before.web.buildId),
		"The serving Web build ID did not match the native payload",
	);

	const session = async () => {
		const current = await json("/api/auth/session", "Authenticated session");
		validate(
			current?.mode === "users" &&
				current.configured === true &&
				current.authenticated === true &&
				current.organizationId === config.organizationId &&
				current.isImpersonating === false &&
				current.mustChangePassword === false,
			"Authenticated session must belong to the requested organization",
		);
		return current.organizationId;
	};
	const settings = async () => {
		const actual = await json("/api/settings/features", "Feature settings");
		validate(
			record(actual) &&
				Object.entries(config.flags).every(
					([key, value]) => Object.hasOwn(actual, key) && actual[key] === value,
				),
			"Observed feature settings do not match the candidate",
		);
		return Object.fromEntries(
			Object.keys(config.flags).map((key) => [key, actual[key]]),
		);
	};
	const organizationId = await session();
	const flags = await settings();
	let artifactSample;
	if (!config.identityOnly) {
		// The list is a pure scoped read. The detail API can add provider
		// timing observations to historical rows when they are missing.
		const query = new URLSearchParams({ limit: "100", status: "FINISHED" });
		if (config.jobLabel) query.set("label", config.jobLabel);
		const jobs = await json(`/api/encoding-jobs?${query}`, "Stored VOD list");
		validate(
			Array.isArray(jobs?.items) &&
				jobs.items.some(
					(row) => row?.id === config.jobId && row.status === "FINISHED",
				),
			"The finished VOD job was not present in the scoped list",
		);
		const step = "The saved Library artifact";
		const path = `/api/library/artifacts/${config.artifactId}/media?expectedOrganizationId=${config.organizationId}`;
		const response = await request(path, step, {
			status: 206,
			range: `bytes=0-${mediaSampleBytes - 1}`,
		});
		const size = Number(
			response.headers
				.get("content-range")
				?.match(/^bytes 0-1023\/([1-9][0-9]{0,14})$/)?.[1],
		);
		if (
			response.headers.get("content-type") !== "video/mp4" ||
			!response.headers
				.get("cache-control")
				?.split(",")
				.map((value) => value.trim())
				.includes("no-store") ||
			!(size >= mediaSampleBytes)
		) {
			void response.body?.cancel().catch(() => {});
			throw new GateFailure(`${step} did not return a private MP4 byte range`);
		}
		let sample;
		try {
			sample = await boundedBytes(response, mediaSampleBytes, step);
		} catch {
			throw new GateFailure(`${step} did not return a bounded media sample`);
		}
		validate(
			sample.length === mediaSampleBytes &&
				sample.subarray(4, 8).toString("ascii") === "ftyp",
			`${step} did not return the MP4 header bytes`,
		);
		artifactSample = {
			bytesRead: sample.length,
			size,
			sha256: createHash("sha256").update(sample).digest("hex"),
		};
	}
	await session();
	await settings();
	const after = snapshot();
	validate(
		["web", "worker"].every(
			(service) =>
				before[service].id === after[service].id &&
				before[service].startedAt === after[service].startedAt &&
				(!native || before[service].instanceId === after[service].instanceId),
		),
		"The running installation changed during the smoke",
	);
	const identity = (service) => ({
		revision: service.revision,
		[digest]: service[digest],
	});
	return {
		version: 1,
		...(native ? { kind: "systemd" } : {}),
		scope: config.identityOnly ? "identity" : "post-deploy",
		beganAt,
		observedAt: now().toISOString(),
		origin: config.origin,
		organizationId,
		web: identity(after.web),
		worker: identity(after.worker),
		flags,
		checks: {
			health: true,
			session: true,
			job: !!artifactSample,
			artifact: !!artifactSample,
		},
		...(artifactSample ? { artifactSample } : {}),
	};
}

function privatePath(path) {
	validate(
		isAbsolute(path),
		"Provide absolute configuration and receipt paths",
	);
	const parent = realpathSync(dirname(path));
	const target = join(parent, basename(path));
	const name = relative(root, target);
	validate(
		name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name),
		"Keep secrets and receipts outside the checkout",
	);
	const fd = openSync(parent, constants.O_RDONLY);
	try {
		const info = fstatSync(fd);
		validate(
			info.isDirectory() &&
				info.uid === process.getuid() &&
				(info.mode & 0o077) === 0,
			"Use an owner-only directory for the configuration and receipt",
		);
	} finally {
		closeSync(fd);
	}
	return target;
}

function readPrivateConfig(path) {
	const fd = openSync(
		privatePath(path),
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const info = fstatSync(fd);
		validate(
			info.isFile() &&
				info.uid === process.getuid() &&
				(info.mode & 0o077) === 0 &&
				info.size > 0 &&
				info.size <= 16_384,
			"Configuration must be an owner-only JSON file within the size limit",
		);
		const buffer = Buffer.alloc(16_385);
		const length = readSync(fd, buffer);
		const after = fstatSync(fd);
		validate(
			length === info.size &&
				length === after.size &&
				info.mtimeMs === after.mtimeMs,
			"Configuration changed during read",
		);
		return JSON.parse(buffer.subarray(0, length));
	} finally {
		closeSync(fd);
	}
}

async function main(args) {
	if (args.length === 2 && args[0] === "--native-payload-dir") {
		console.log(JSON.stringify(nativePayloads(args[1]), null, 2));
		return;
	}
	const [configFlag, configPath = "", outputFlag, outputPath = "", mode] = args;
	validate(
		configFlag === "--config" &&
			outputFlag === "--output" &&
			(args.length === 4 || (args.length === 5 && mode === "--identity-only")),
		"Usage: node scripts/post-deploy-smoke.mjs --config /private/config.json --output /private/receipt.json [--identity-only]",
	);
	const config = parseSmokeConfig(readPrivateConfig(configPath), {
		identityOnly: mode === "--identity-only",
	});
	validate(
		config.kind !== "systemd" ||
			process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
		"Native HTTPS smoke requires certificate verification",
	);
	const target = privatePath(outputPath);
	const report = await checkDeployment(config);
	writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, {
		flag: "wx",
		mode: 0o600,
	});
	console.log(`bitovp ${report.scope} smoke passed`);
}

if (isEntryPoint(import.meta.url)) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(
			error instanceof GateFailure
				? error.message
				: "Post-deployment smoke did not complete",
		);
		process.exitCode = 1;
	});
}
