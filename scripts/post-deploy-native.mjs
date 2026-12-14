import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { GateFailure, isEntryPoint } from "./gate-report.mjs";
import {
	nativeStartupArgument,
	parseNativeStartupArgument,
	prismaEngineFile,
} from "./post-deploy-native-identity.mjs";

const sourcePattern = /^[a-f0-9]{40}$/;
const entrypoints = new Map([
	["web", "apps/web/runtime/ingress.ts"],
	["worker", "apps/worker/src/index.ts"],
]);
const common = [
	"SOURCE_REVISION",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"tsconfig.base.json",
	"scripts/gate-report.mjs",
	"scripts/post-deploy-native-identity.mjs",
	"scripts/post-deploy-native.mjs",
	"scripts/qualify-local-avc.mjs",
	"scripts/start-native-service.sh",
	"packages/core/package.json",
	"packages/core/src",
	"packages/db/package.json",
	"packages/db/src",
	"packages/db/generated/client",
	"packages/storage/package.json",
	"packages/storage/src",
];
const payloadPaths = {
	web: [
		"apps/web/package.json",
		"apps/web/next.config.ts",
		"apps/web/tsconfig.json",
		"apps/web/config",
		"apps/web/runtime",
		"apps/web/src",
		"apps/web/.next/BUILD_ID",
		"apps/web/.next/app-path-routes-manifest.json",
		"apps/web/.next/build-manifest.json",
		"apps/web/.next/fallback-build-manifest.json",
		"apps/web/.next/images-manifest.json",
		"apps/web/.next/package.json",
		"apps/web/.next/prerender-manifest.json",
		"apps/web/.next/required-server-files.json",
		"apps/web/.next/required-server-files.js",
		"apps/web/.next/routes-manifest.json",
		"apps/web/.next/server",
		"apps/web/.next/static",
	],
	worker: [
		"apps/worker/package.json",
		"apps/worker/tsconfig.json",
		"apps/worker/src",
		"apps/worker/native",
		"apps/worker/scripts",
		"native",
	],
};
const externalWebSdks = [
	["@aws-sdk", "client-s3"],
	["@azure", "storage-blob"],
	["@bitmovin", "api-sdk"],
	["@google-cloud", "storage"],
];

function externalWebShims(root) {
	const store = join(root, "node_modules/.pnpm");
	return externalWebSdks.flatMap(([scope, name]) => {
		const versionPrefix = `${scope}+${name}@`;
		const directory = join(root, "apps/web/.next/node_modules", scope);
		let aliases;
		try {
			aliases = readdirSync(directory)
				.filter((entry) => entry.startsWith(`${name}-`))
				.sort();
		} catch {
			throw new GateFailure(
				`Native Web SDK shim is missing for ${scope}/${name}`,
			);
		}
		if (!aliases.length)
			throw new GateFailure(
				`Native Web SDK shim is missing for ${scope}/${name}`,
			);
		return aliases.map((alias) => {
			const link = join(directory, alias);
			let hint, target;
			try {
				hint = readlinkSync(link);
				target = realpathSync(link);
			} catch {
				throw new GateFailure(
					`Native Web SDK shim does not resolve for ${scope}/${name}`,
				);
			}
			const parts = relative(store, target).split(sep);
			if (
				isAbsolute(hint) ||
				parts.length !== 4 ||
				!parts[0].startsWith(versionPrefix) ||
				parts[1] !== "node_modules" ||
				parts[2] !== scope ||
				parts[3] !== name ||
				!lstatSync(join(target, "package.json"), {
					throwIfNoEntry: false,
				})?.isFile()
			)
				throw new GateFailure(
					`Native Web SDK shim does not target its installed package for ${scope}/${name}`,
				);
			return { link, hint, target };
		});
	});
}

function fileDescriptor(path) {
	if (realpathSync(path) !== path)
		throw new GateFailure("Native payload contains a symlink");
	return openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
}

function digestPayload(root, files, shims) {
	const hash = createHash("sha256");
	const buffer = Buffer.alloc(64 * 1024);
	let total = 0;
	let count = 0;
	const add = (path) => {
		const stat = lstatSync(path);
		if (stat.isDirectory()) {
			for (const member of readdirSync(path).sort()) add(join(path, member));
			return;
		}
		total += stat.size;
		if (!stat.isFile() || total > 1024 ** 3 || ++count > 40_000)
			throw new GateFailure(
				"Native payload does not have a bounded regular file inventory",
			);
		const fd = fileDescriptor(path);
		try {
			const before = fstatSync(fd);
			const name = Buffer.from(relative(root, path));
			hash.update(`${name.length} ${before.size}\n`);
			hash.update(name);
			let bytes = 0;
			for (
				let read = readSync(fd, buffer);
				read > 0;
				read = readSync(fd, buffer)
			) {
				bytes += read;
				if (bytes > stat.size)
					throw new GateFailure("Native payload changed during observation");
				hash.update(buffer.subarray(0, read));
			}
			const after = fstatSync(fd);
			if (
				bytes !== stat.size ||
				stat.ino !== after.ino ||
				stat.mtimeMs !== after.mtimeMs ||
				stat.ctimeMs !== after.ctimeMs ||
				stat.size !== after.size
			)
				throw new GateFailure("Native payload changed during observation");
		} finally {
			closeSync(fd);
		}
	};
	for (const file of files) add(join(root, file));
	for (const { link, hint, target } of shims) {
		const name = Buffer.from(relative(root, link));
		const reference = Buffer.from(hint);
		hash.update(`link ${name.length} ${reference.length}\n`);
		hash.update(name);
		hash.update(reference);
		add(target);
		if (readlinkSync(link) !== hint || realpathSync(link) !== target)
			throw new GateFailure("Native Web SDK shim changed during observation");
	}
	return `sha256:${hash.digest("hex")}`;
}

function serviceDigest(root, service) {
	return digestPayload(
		root,
		[...common, ...payloadPaths[service]],
		service === "web" ? externalWebShims(root) : [],
	);
}

function readIdentifier(path, pattern) {
	const fd = fileDescriptor(path);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size < 1 || stat.size > 129)
			throw new GateFailure("Native package build identity is missing");
		const bytes = Buffer.alloc(130);
		const length = readSync(fd, bytes);
		const value = bytes.subarray(0, length).toString("utf8").trim();
		if (length !== stat.size || !pattern.test(value))
			throw new GateFailure("Native package build identity is missing");
		return value;
	} finally {
		closeSync(fd);
	}
}

const prismaClientDir = "packages/db/generated/client";

function packagedEngines(root) {
	const engines = readdirSync(join(root, prismaClientDir), {
		withFileTypes: true,
	})
		.filter((entry) => entry.isFile() && prismaEngineFile.test(entry.name))
		.map((entry) => entry.name);
	if (!engines.length)
		throw new GateFailure("Native package Prisma engine is missing");
	return engines;
}

function nativeRoot(directory) {
	if (!isAbsolute(directory))
		throw new GateFailure("Use an absolute native payload directory");
	return realpathSync(directory);
}

function selectNativeEngine(root, override) {
	const engines = packagedEngines(root);
	if (!override) {
		if (engines.length === 1) return engines[0];
		throw new GateFailure(
			"Select one packaged Prisma engine for this native host",
		);
	}
	let actual;
	try {
		if (isAbsolute(override)) actual = realpathSync(override);
	} catch {
		// Keep the configured path out of the gate output.
	}
	const chosen = engines.find(
		(name) => actual === join(root, prismaClientDir, name),
	);
	if (!chosen)
		throw new GateFailure(
			"Native Prisma engine override must resolve inside the selected package",
		);
	return chosen;
}

export function nativePayloads(directory) {
	const root = nativeRoot(directory);
	packagedEngines(root);
	return {
		revision: readIdentifier(join(root, "SOURCE_REVISION"), sourcePattern),
		webBuildId: readIdentifier(
			join(root, "apps/web/.next/BUILD_ID"),
			/^[a-zA-Z0-9_-]{1,128}$/,
		),
		payloads: {
			web: serviceDigest(root, "web"),
			worker: serviceDigest(root, "worker"),
		},
	};
}

export function nativeLaunchArgument(directory, service, override) {
	if (!entrypoints.has(service))
		throw new GateFailure("Invalid native service");
	const root = nativeRoot(directory);
	const revision = readIdentifier(join(root, "SOURCE_REVISION"), sourcePattern);
	return nativeStartupArgument(
		revision,
		serviceDigest(root, service),
		randomBytes(16).toString("hex"),
		selectNativeEngine(root, override),
	);
}

function readProcessCommand(pid) {
	const descriptor = openSync(`/proc/${pid}/cmdline`, constants.O_RDONLY);
	try {
		const buffer = Buffer.alloc(16_385);
		const length = readSync(descriptor, buffer);
		if (length < 1 || length === buffer.length)
			throw new GateFailure("Native process command is missing or too long");
		return buffer.subarray(0, length).toString("utf8");
	} finally {
		closeSync(descriptor);
	}
}

const properties = [
	"Id",
	"ActiveState",
	"SubState",
	"MainPID",
	"ExecMainStartTimestampMonotonic",
	"WorkingDirectory",
	"NeedDaemonReload",
];
function readSystemd(unit) {
	return execFileSync(
		"systemctl",
		[
			"show",
			"--no-pager",
			unit,
			...properties.flatMap((property) => ["--property", property]),
		],
		{
			encoding: "utf8",
			timeout: 5_000,
			maxBuffer: 8192,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
}

export function observeSystemd(
	read = readSystemd,
	processDirectory = (pid) => realpathSync(`/proc/${pid}/cwd`),
	processCommand = readProcessCommand,
) {
	const observeService = (service) => {
		const unit = `bitovp-${service}.service`;
		const pairs = read(unit)
			.trim()
			.split("\n")
			.map((line) => {
				const separator = line.indexOf("=");
				return [line.slice(0, separator), line.slice(separator + 1)];
			});
		const status = Object.fromEntries(pairs);
		if (
			pairs.length !== properties.length ||
			Object.keys(status).length !== properties.length ||
			status.Id !== unit ||
			status.ActiveState !== "active" ||
			status.SubState !== "running" ||
			status.NeedDaemonReload !== "no" ||
			!/^[1-9][0-9]*$/.test(status.MainPID) ||
			!/^[1-9][0-9]*$/.test(status.ExecMainStartTimestampMonotonic) ||
			!isAbsolute(status.WorkingDirectory ?? "")
		)
			throw new GateFailure(`Native ${service} unit is not ready`);
		let cwd;
		try {
			cwd = processDirectory(status.MainPID);
		} catch {
			throw new GateFailure(
				`Native ${service} process directory requires inspection permission`,
			);
		}
		const workingDirectory = realpathSync(status.WorkingDirectory);
		const root = dirname(dirname(workingDirectory));
		if (
			cwd !== workingDirectory ||
			join(root, "apps", service) !== workingDirectory
		)
			throw new GateFailure(
				`Native ${service} live process directory does not match its unit`,
			);
		return {
			id: status.MainPID,
			startedAt: status.ExecMainStartTimestampMonotonic,
			root,
		};
	};
	const web = observeService("web");
	const worker = observeService("worker");
	if (web.root !== worker.root)
		throw new GateFailure(
			"The native Web and Worker run from different releases",
		);
	const { revision, payloads, webBuildId } = nativePayloads(web.root);
	const engines = packagedEngines(web.root);
	for (const [service, instance] of [
		["web", web],
		["worker", worker],
	]) {
		let argv;
		try {
			argv = processCommand(instance.id).split("\0");
		} catch {
			throw new GateFailure(
				`Native ${service} startup identity requires inspection permission`,
			);
		}
		const started = parseNativeStartupArgument(argv[4]);
		if (
			argv.length !== 6 ||
			!["node", "nodejs"].includes(basename(argv[0])) ||
			argv[1] !== "--import" ||
			argv[2] !== "tsx" ||
			argv[3] !== join(instance.root, entrypoints.get(service)) ||
			started?.revision !== revision ||
			started.payloadDigest !== payloads[service] ||
			!engines.includes(started.engine) ||
			argv[5] !== ""
		)
			throw new GateFailure(
				`Native ${service} startup identity does not match the installed candidate`,
			);
		instance.instanceId = started.instanceId;
	}
	return Object.fromEntries(
		[
			["web", web],
			["worker", worker],
		].map(([service, { id, startedAt, instanceId }]) => [
			service,
			{
				id,
				startedAt,
				instanceId,
				revision,
				payloadDigest: payloads[service],
				...(service === "web" ? { buildId: webBuildId } : {}),
			},
		]),
	);
}

if (isEntryPoint(import.meta.url)) {
	try {
		const [flag, service, directory, ...extra] = process.argv.slice(2);
		if (flag !== "--launch-argument" || !directory || extra.length)
			throw new GateFailure(
				"Use --launch-argument with a service and native package directory",
			);
		const envFile = join(directory, ".env");
		if (existsSync(envFile)) process.loadEnvFile(envFile);
		console.log(
			nativeLaunchArgument(
				directory,
				service,
				process.env.PRISMA_QUERY_ENGINE_LIBRARY,
			),
		);
	} catch (error) {
		console.error(
			error instanceof GateFailure
				? error.message
				: "Could not inspect the native startup package",
		);
		process.exitCode = 1;
	}
}
