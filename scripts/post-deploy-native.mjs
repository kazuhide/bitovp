import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { GateFailure, isEntryPoint } from "./gate-report.mjs";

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
	"scripts/post-deploy-native.mjs",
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

function fileDescriptor(path) {
	if (realpathSync(path) !== path)
		throw new GateFailure("Native payload contains a symlink");
	return openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
}

function digestPayload(root, files) {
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
	return `sha256:${hash.digest("hex")}`;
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

function nativeRoot(directory) {
	if (!isAbsolute(directory))
		throw new GateFailure("Use an absolute native payload directory");
	const root = realpathSync(directory);
	const generated = join(root, "packages/db/generated/client");
	if (
		!readdirSync(generated, { withFileTypes: true }).some(
			(entry) =>
				entry.isFile() &&
				/^(?:libquery_engine-.+\.(?:so|dylib)|query_engine-windows\.dll)\.node$/.test(
					entry.name,
				),
		)
	)
		throw new GateFailure("Native package Prisma engine is missing");
	return root;
}

export function nativePayloads(directory) {
	const root = nativeRoot(directory);
	return {
		revision: readIdentifier(join(root, "SOURCE_REVISION"), sourcePattern),
		webBuildId: readIdentifier(
			join(root, "apps/web/.next/BUILD_ID"),
			/^[a-zA-Z0-9_-]{1,128}$/,
		),
		payloads: {
			web: digestPayload(root, [...common, ...payloadPaths.web]),
			worker: digestPayload(root, [...common, ...payloadPaths.worker]),
		},
	};
}

function launchArgument(revision, payloadDigest) {
	return `--bitovp-native-payload=${revision}/${payloadDigest}`;
}

export function nativeLaunchArgument(directory, service) {
	if (!entrypoints.has(service))
		throw new GateFailure("Invalid native service");
	const root = nativeRoot(directory);
	const revision = readIdentifier(join(root, "SOURCE_REVISION"), sourcePattern);
	return launchArgument(
		revision,
		digestPayload(root, [...common, ...payloadPaths[service]]),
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
		if (
			argv.length !== 6 ||
			!["node", "nodejs"].includes(basename(argv[0])) ||
			argv[1] !== "--import" ||
			argv[2] !== "tsx" ||
			argv[3] !== join(instance.root, entrypoints.get(service)) ||
			argv[4] !== launchArgument(revision, payloads[service]) ||
			argv[5] !== ""
		)
			throw new GateFailure(
				`Native ${service} startup identity does not match the installed candidate`,
			);
	}
	return Object.fromEntries(
		[
			["web", web],
			["worker", worker],
		].map(([service, { id, startedAt }]) => [
			service,
			{
				id,
				startedAt,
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
		console.log(nativeLaunchArgument(directory, service));
	} catch (error) {
		console.error(
			error instanceof GateFailure
				? error.message
				: "Could not inspect the native startup package",
		);
		process.exitCode = 1;
	}
}
