// Run in the pinned Node image, offline, with the checkout mounted read-only.
// stdout is private input for the two launchers, never a diagnostic stream.
import {
	createHash,
	createPrivateKey,
	randomBytes,
	X509Certificate,
} from "node:crypto";
import {
	chownSync,
	existsSync,
	lstatSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

class Invalid extends Error {}
function requireValue(ok, message) {
	if (!ok) throw new Invalid(message);
}
function hostId(root) {
	return createHash("sha256").update(root).digest("hex");
}
const privateRanges = [
	[0x0a000000, 8],
	[0xac100000, 12],
	[0xc0a80000, 16],
	[0x64400000, 10],
];
function ipv4(value) {
	requireValue(isIPv4(value), "Expected a private IPv4 address.");
	return value.split(".").reduce((n, x) => n * 256 + Number(x), 0);
}
function lanNumber(value, bits = 32) {
	const n = ipv4(value);
	requireValue(
		privateRanges.some(
			([base, length]) =>
				bits >= length && n >>> (32 - length) === base >>> (32 - length),
		),
		"Only private LAN IPv4 networks are supported.",
	);
	return n;
}
function port(value) {
	requireValue(
		/^[1-9]\d{0,4}$/.test(value) && +value <= 65535,
		"Invalid port.",
	);
	return value;
}
function gateway(env, info, host) {
	const addr = env.LAN_BIND_IP;
	lanNumber(addr);
	const hostName = env.LAN_HOST;
	requireValue(
		typeof hostName === "string" &&
			hostName.length <= 253 &&
			(isIPv4(hostName)
				? hostName === addr
				: !/^[\d.]+$/.test(hostName) &&
					hostName.includes(".") &&
					hostName
						.split(".")
						.every((label) =>
							/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
						)) &&
			!/(^|\.)(localhost|trycloudflare\.com)$/.test(hostName),
		"Specify a LAN DNS name or the bind IP for --lan-host.",
	);
	const cidrs = (env.LAN_ALLOWED_CIDRS ?? "").split(",");
	requireValue(cidrs.length <= 32, "Specify up to 32 LAN CIDRs.");
	for (const cidr of cidrs) {
		const match = /^([.\d]+)\/(\d|[12]\d|3[0-2])$/.exec(cidr);
		requireValue(
			match,
			"Specify --lan-cidrs as private IPv4 CIDRs separated by commas.",
		);
		const bits = +match[2];
		requireValue(
			lanNumber(match[1], bits) % 2 ** (32 - bits) === 0,
			"LAN CIDR must start at its network address.",
		);
	}
	const nat =
		host !== "linux" ||
		!info.OperatingSystem ||
		/desktop|orbstack|colima|wsl/i.test(info.OperatingSystem) ||
		!Array.isArray(info.SecurityOptions) ||
		info.SecurityOptions.some((s) => /rootless/i.test(s));
	if (nat)
		requireValue(
			env.LOCAL_CPU_HOST_FW === "yes",
			"This Docker route may hide the client IP. Restrict the port to your LAN CIDRs in the host firewall before init --host-fw-confirmed.",
		);
	const subnet = env.LAN_DOCKER_SUBNET;
	requireValue(
		/^\d+\.\d+\.\d+\.0\/24$/.test(subnet),
		"Expected a private /24 Docker network.",
	);
	const base = subnet.slice(0, -5);
	const network = lanNumber(`${base}.0`, 24);
	requireValue(
		Math.floor(ipv4(addr) / 256) !== network / 256,
		"Docker subnet overlaps the LAN address. Select --lan-subnet.",
	);
	const httpsPort = port(env.LAN_HTTPS_PORT);
	return {
		PUBLIC_BASE_URL: `https://${hostName}${httpsPort === "443" ? "" : `:${httpsPort}`}`,
		LAN_GATEWAY_CIDR_FILTER: nat ? "host-fw" : "enforce",
		LAN_ACL_DIRECTIVES: nat
			? "allow all;"
			: `${cidrs.map((c) => `allow ${c};`).join(" ")} deny all;`,
		LAN_GATEWAY_IP: `${base}.10`,
		LAN_INGRESS_IP: `${base}.11`,
		LAN_TRUSTED_PROXY_CIDRS:
			base +
			".10/32" +
			(env.LOCAL_CPU_WEBHOOK === "quick-tunnel" ? `,${base}.11/32` : ""),
	};
}
const url = (user, pw) => `postgresql://${user}:${pw}@postgres:5432/bitovp`;
function migration(admin, runtime) {
	return {
		POSTGRES_USER: "bitovp",
		POSTGRES_DB: "bitovp",
		POSTGRES_PASSWORD: admin,
		MIGRATION_DATABASE_URL: url("bitovp", admin),
		COMPOSE_MIGRATION_DATABASE_URL: url("bitovp", admin),
		RUNTIME_DATABASE_ROLE: "bitovp_runtime",
		RUNTIME_DATABASE_PASSWORD: runtime,
	};
}
function encoded(settings) {
	return Object.entries(settings)
		.map(([k, v]) => `${k}=${v}\n`)
		.join("");
}
function file(name) {
	requireValue(
		existsSync(name) &&
			lstatSync(name).isFile() &&
			lstatSync(name).size <= 32768,
		`Missing or invalid ${name}. Use init in a fresh checkout.`,
	);
	return readFileSync(name, "utf8");
}
function readSettings(name) {
	const data = file(name);
	requireValue(
		!data.includes("\r") && !data.startsWith("\uFEFF"),
		`${name} must use UTF-8 without BOM and LF line endings.`,
	);
	const result = Object.create(null);
	for (const line of data.split("\n")) {
		if (!line || line.startsWith("#")) continue;
		const match = /^([A-Z][A-Z0-9_]*)=([a-zA-Z0-9._+/:;,@= -]*)$/.exec(line);
		requireValue(
			match && !Object.hasOwn(result, match[1]),
			`Invalid or duplicate entry in ${name}. Use unquoted KEY=value.`,
		);
		result[match[1]] = match[2];
	}
	return result;
}
function derive(env, info, host) {
	return {
		INGRESS_MODE: env.LOCAL_CPU_WEBHOOK,
		...(env.LOCAL_CPU_PROFILE === "lan-tls"
			? gateway(env, info, host)
			: { PUBLIC_BASE_URL: `http://localhost:${port(env.WEB_PORT)}` }),
	};
}
export function generate(root, host, info, args) {
	let options;
	try {
		options = parseArgs({
			args,
			options: Object.fromEntries([
				...[
					"profile",
					"port",
					"lan-bind-ip",
					"lan-host",
					"lan-port",
					"lan-cidrs",
					"lan-subnet",
				].map((k) => [k, { type: "string" }]),
				["webhook", { type: "boolean" }],
				["host-fw-confirmed", { type: "boolean" }],
			]),
		}).values;
	} catch {
		throw new Invalid("Invalid init options. See local-cpu help.");
	}
	const profile = options.profile ?? "local";
	requireValue(
		["local", "quick-tunnel", "lan-tls"].includes(profile),
		"Expected --profile local, quick-tunnel or lan-tls.",
	);
	const lan = profile === "lan-tls";
	requireValue(
		lan
			? !options.port
			: !Object.keys(options).some(
					(k) => k.startsWith("lan-") || k === "host-fw-confirmed",
				),
		"Use --port for localhost or --profile lan-tls and LAN options for HTTPS.",
	);
	const admin = randomBytes(32).toString("hex"),
		runtime = randomBytes(32).toString("hex");
	const db = url("bitovp_runtime", runtime);
	const env = {
		COMPOSE_PROJECT_NAME: `bitovp-local-${randomBytes(4).toString("hex")}`,
		LOCAL_CPU_DIRECTORY: hostId(root),
		LOCAL_CPU_PROFILE: lan ? "lan-tls" : "local",
		LOCAL_CPU_WEBHOOK:
			profile === "quick-tunnel" || options.webhook ? "quick-tunnel" : "none",
		LOCAL_CPU_IMAGES: "build",
		WEB_PORT: port(options.port ?? "3100"),
		MASTER_KEY: randomBytes(32).toString("base64"),
		AUTH_SESSION_SECRET: randomBytes(48).toString("base64"),
		AUTH_MODE: "users",
		BITOVP_LOCAL_GPU_ENABLED: "false",
		DATABASE_URL: db,
		COMPOSE_DATABASE_URL: db,
	};
	if (lan)
		Object.assign(env, {
			LAN_BIND_IP: options["lan-bind-ip"] ?? "",
			LAN_HOST: (options["lan-host"] ?? "").toLowerCase(),
			LAN_ALLOWED_CIDRS: options["lan-cidrs"] ?? "",
			LAN_HTTPS_PORT: options["lan-port"] ?? "8443",
			LAN_DOCKER_SUBNET: options["lan-subnet"] ?? "172.31.0.0/24",
			LOCAL_CPU_HOST_FW: options["host-fw-confirmed"] ? "yes" : "no",
		});
	Object.assign(env, derive(env, info, host));
	return `${encoded(env)}---\n${encoded(migration(admin, runtime))}`;
}
// A prebuilt overlay must be the exact output format of verified-images.mjs.
// The publisher/operator verifies the GH attestations before distributing it.
export function validateImages(name, info) {
	if (name === "build") return;
	requireValue(
		/^output\/[\w.-]+\.ya?ml$/.test(name) &&
			!lstatSync("output").isSymbolicLink(),
		"Use the verified overlay under output/.",
	);
	const version = JSON.parse(readFileSync("package.json", "utf8")).version;
	const [major, minor, patch] = version.split(".").map(Number);
	requireValue(
		/^\d+\.\d+\.\d+$/.test(version) &&
			(major > 1 ||
				(major === 1 && (minor > 4 || (minor === 4 && patch >= 3)))),
		"This source release predates the local CPU images. Use --build.",
	);
	const platform = /^(aarch64|arm64)$/.test(info.Architecture)
		? "linux/arm64"
		: "linux/amd64";
	const text = file(name);
	const hashes = text.match(/sha256:[a-f0-9]{64}/g);
	requireValue(
		hashes?.length === 3 &&
			hashes[0] !== hashes[1] &&
			hashes[1] === hashes[2] &&
			text ===
				"services:\n" +
					["web", "worker", "migrate"]
						.map(
							(name, i) =>
								`  ${name}:\n    build: !reset null\n    platform: ${platform}\n    image: ghcr.io/kazuhide/bitovp-${i ? "worker" : "web"}@${hashes[i]}\n`,
						)
						.join(""),
		"Invalid verified image overlay or wrong architecture.",
	);
}
const permitted = new Set(
	"COMPOSE_PROJECT_NAME LOCAL_CPU_DIRECTORY LOCAL_CPU_PROFILE LOCAL_CPU_IMAGES LOCAL_CPU_WEBHOOK WEB_PORT MASTER_KEY AUTH_SESSION_SECRET AUTH_MODE BITOVP_LOCAL_GPU_ENABLED DATABASE_URL COMPOSE_DATABASE_URL PUBLIC_BASE_URL INGRESS_MODE COMPOSE_PROFILES VMAF_QUEUE_OWNER VMAF_DECODE_BACKEND VMAF_SCORING_BACKEND VMAF_NATIVE_PATH BITOVP_AVC_ENCODER BITOVP_VAAPI_DEVICE BITOVP_LOCAL_SEMANTIC_ENABLED NVIDIA_VISIBLE_DEVICES WORKER_MEMORY_LIMIT".split(
		" ",
	),
);
const lanKeys = new Set(
	"LAN_BIND_IP LAN_HOST LAN_ALLOWED_CIDRS LAN_HTTPS_PORT LAN_DOCKER_SUBNET LOCAL_CPU_HOST_FW LAN_GATEWAY_CIDR_FILTER LAN_ACL_DIRECTIVES LAN_GATEWAY_IP LAN_INGRESS_IP LAN_TRUSTED_PROXY_CIDRS".split(
		" ",
	),
);
function requireMatch(env, expected) {
	for (const [k, v] of Object.entries(expected))
		requireValue(env[k] === v, `Inconsistent configuration for ${k}.`);
}
export function validate(root, host, info) {
	const env = readSettings(".env"),
		m = readSettings(".env.migrate");
	requireValue(
		!env.COMPOSE_PROFILES,
		"Remove COMPOSE_PROFILES from .env. Use the webhook command.",
	);
	requireValue(
		/^bitovp-local-[0-9a-f]{8}$/.test(env.COMPOSE_PROJECT_NAME) &&
			env.LOCAL_CPU_DIRECTORY === hostId(root),
		"This environment belongs to another directory or installation.",
	);
	requireValue(
		["lan-tls", "local"].includes(env.LOCAL_CPU_PROFILE) &&
			["quick-tunnel", "none"].includes(env.LOCAL_CPU_WEBHOOK),
		"Invalid local profile.",
	);
	for (const name of Object.keys(env))
		requireValue(
			permitted.has(name) ||
				(env.LOCAL_CPU_PROFILE === "lan-tls" && lanKeys.has(name)),
			"Unexpected setting in local .env.",
		);
	requireValue(
		!env.WORKER_MEMORY_LIMIT || /^[1-9]\d*[mg]$/.test(env.WORKER_MEMORY_LIMIT),
		"Invalid WORKER_MEMORY_LIMIT.",
	);
	requireValue(
		/^[a-zA-Z0-9+/]{43}=$/.test(env.MASTER_KEY) &&
			/^[a-zA-Z0-9+/]{64}$/.test(env.AUTH_SESSION_SECRET),
		"Invalid local secrets.",
	);
	requireValue(
		Object.keys(m).length === 7 &&
			/^[a-f0-9]{64}$/.test(m.POSTGRES_PASSWORD) &&
			/^[a-f0-9]{64}$/.test(m.RUNTIME_DATABASE_PASSWORD) &&
			m.POSTGRES_PASSWORD !== m.RUNTIME_DATABASE_PASSWORD,
		"Check all seven migration settings.",
	);
	requireMatch(m, migration(m.POSTGRES_PASSWORD, m.RUNTIME_DATABASE_PASSWORD));
	const db = url("bitovp_runtime", m.RUNTIME_DATABASE_PASSWORD);
	requireMatch(env, {
		DATABASE_URL: db,
		COMPOSE_DATABASE_URL: db,
		...derive(env, info, host),
	});
	validateImages(env.LOCAL_CPU_IMAGES, info);
	return env;
}
function installCertificate(env) {
	requireValue(
		env.LOCAL_CPU_PROFILE === "lan-tls",
		"Use lan-cert only with --profile lan-tls.",
	);
	const chain = readFileSync("/cert"),
		key = readFileSync("/key");
	const cert = new X509Certificate(chain);
	requireValue(
		chain.toString().startsWith("-----BEGIN CERTIFICATE-----") &&
			!chain.includes("PRIVATE KEY") &&
			key.includes("PRIVATE KEY-----") &&
			cert.checkPrivateKey(createPrivateKey(key)),
		"Expected a matching PEM certificate chain and key.",
	);
	requireValue(
		Date.now() >= Date.parse(cert.validFrom) &&
			Date.now() < Date.parse(cert.validTo) &&
			(isIPv4(env.LAN_HOST)
				? cert.checkIP(env.LAN_HOST)
				: cert.checkHost(env.LAN_HOST)),
		"Certificate expired, not yet valid or LAN hostname mismatch.",
	);
	for (const [name, value, mode] of [
		["privkey.pem", key, 0o600],
		["fullchain.pem", chain, 0o644],
	]) {
		const tmp = `/tls/.${randomBytes(8).toString("hex")}`;
		writeFileSync(tmp, value, { mode, flag: "wx" });
		chownSync(tmp, 101, 101);
		renameSync(tmp, `/tls/${name}`);
	}
}
export function run([action, root, host, raw, compose, ...args]) {
	const info = JSON.parse(raw);
	const version = /^v?(\d+)\.(\d+)/.exec(compose);
	requireValue(
		version && (+version[1] > 2 || (+version[1] === 2 && +version[2] >= 30)),
		"Docker Compose 2.30+ required.",
	);
	requireValue(
		info.OSType === "linux" &&
			/^(amd64|arm64|aarch64|x86_64)$/.test(info.Architecture),
		"Use Docker Linux containers on arm64 or amd64.",
	);
	if (parseInt(info.ServerVersion, 10) < 28)
		console.error(
			"Warning: Docker Engine < 28 may expose localhost ports to the local network. Upgrade recommended.",
		);
	if (info.MemTotal < 7.5 * 1024 ** 3)
		console.error("Warning: allocate at least 8 GiB to Docker.");
	if (action === "init") return generate(root, host, info, args);
	const env = validate(root, host, info);
	if (action === "validate") return "";
	if (action === "recover") {
		// Never import arbitrary values or credentials from a saved file. Only
		// the two derived ingress settings can differ from the validated env.
		const saved = readSettings(".env.local-cpu.recovery");
		requireValue(
			["none", "quick-tunnel"].includes(saved.LOCAL_CPU_WEBHOOK) &&
				Object.keys(saved).length === Object.keys(env).length &&
				(args.length === 0 || (args.length === 1 && args[0] === "--disable")),
			"Invalid recovery snapshot or option.",
		);
		env.LOCAL_CPU_WEBHOOK = saved.LOCAL_CPU_WEBHOOK;
		Object.assign(env, derive(env, info, host));
		requireMatch(saved, env);
		if (args.length) {
			env.LOCAL_CPU_WEBHOOK = "none";
			Object.assign(env, derive(env, info, host));
		}
		return encoded(env);
	}
	if (action === "cert") {
		installCertificate(env);
		return "";
	}
	if (action === "image" || action === "images") {
		validateImages(args[0], info);
		if (action === "image") return "";
		env.LOCAL_CPU_IMAGES = args[0];
	} else if (action === "switch") {
		requireValue(
			["enable", "disable"].includes(args[0]),
			"Expected enable or disable.",
		);
		env.LOCAL_CPU_WEBHOOK = args[0] === "enable" ? "quick-tunnel" : "none";
		Object.assign(env, derive(env, info, host));
	} else throw new Invalid("Unknown configuration action.");
	return encoded(env);
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	try {
		process.stdout.write(run(process.argv.slice(2)));
	} catch (error) {
		console.error(
			error instanceof Invalid
				? error.message
				: "Unable to read or prepare local configuration. Check the files and permissions.",
		);
		process.exitCode = 2;
	}
}
