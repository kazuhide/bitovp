import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	fileQcStorageNamespace,
	VersionExpectationUnsupportedError,
} from "@bitovp/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FileQcObjectSource, withSpooledFileQcObject } from "./media-job";
import { createFileQcSpool, reclaimFileQcSpools } from "./scratch";

const bytes = Buffer.from("synthetic media");
const location: FileQcObjectSource = {
	credential: {
		provider: "AWS_S3",
		config: { region: "eu-central-1" },
		secret: {},
	},
	namespaceId: "s3:aws",
	bucket: "source",
	key: "asset.mov",
	identity: {
		size: bytes.length,
		etag: '"literal-etag"',
		versionId: "fixture-version",
	},
};

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

describe("File QC version-bound spooling", () => {
	let scratch: string;
	beforeEach(async () => {
		scratch = await mkdtemp(join(tmpdir(), "bitovp-file-qc-download-"));
	});
	afterEach(async () => {
		await rm(scratch, { recursive: true, force: true });
	});

	function fixture(body = bytes, head = location.identity) {
		const getObject = vi.fn(async () => Readable.from([body]));
		const headObject = vi.fn(async () => head);
		const dispose = vi.fn();
		const createBrowser = vi.fn(() => ({
			getObject,
			headObject,
			listBuckets: async () => [],
			listObjects: async () => ({
				objects: [],
				prefixes: [],
				nextCursor: undefined,
			}),
			dispose,
		}));
		return {
			getObject,
			headObject,
			dispose,
			options: {
				scratchRoot: scratch,
				createBrowser,
				signal: new AbortController().signal,
			},
		};
	}
	it("hashes the pinned stream while writing and removes only owned scratch", async () => {
		const { options, getObject, headObject, dispose } = fixture();
		const seen = await withSpooledFileQcObject(
			location,
			options,
			async ({ path, sha256 }) => {
				expect(await readFile(path)).toEqual(bytes);
				expect(path.endsWith("input.mov")).toBe(true);
				return sha256;
			},
		);
		expect(seen).toBe(createHash("sha256").update(bytes).digest("hex"));
		expect(options.createBrowser).toHaveBeenCalledWith(
			location.credential,
			expect.objectContaining({ disableS3ExpressSessionAuth: true }),
		);
		expect(headObject).toHaveBeenCalledWith({
			bucket: "source",
			key: "asset.mov",
			signal: options.signal,
		});
		expect(getObject).toHaveBeenCalledWith({
			bucket: "source",
			key: "asset.mov",
			expect: { etag: '"literal-etag"', versionId: "fixture-version" },
			expectSize: bytes.length,
			signal: options.signal,
		});
		expect(dispose).toHaveBeenCalledOnce();
		expect(await readdir(scratch)).toEqual([]);
	});
	it("refuses a version change without starting a download", async () => {
		const { options, getObject } = fixture(bytes, {
			...location.identity,
			etag: '"changed"',
		});
		const analyze = vi.fn();
		await expect(
			withSpooledFileQcObject(location, options, analyze),
		).rejects.toThrow("FILE_QC_OBJECT_VERSION_CHANGED");
		expect(getObject).not.toHaveBeenCalled();
		expect(analyze).not.toHaveBeenCalled();
		expect(await readdir(scratch)).toEqual([]);
	});

	it.each([
		"HEAD",
		"GET",
	])("drains an active %s when the File QC worker stops", async (method) => {
		const started = deferred();
		const closed = deferred();
		const received: Array<string | undefined> = [];
		const server = createServer((request, response) => {
			received.push(request.method);
			if (request.method === method) {
				response.once("close", () => closed.resolve());
				started.resolve();
				return;
			}
			response
				.writeHead(200, {
					"content-length": bytes.length,
					etag: location.identity.etag as string,
					"x-amz-version-id": location.identity.versionId as string,
				})
				.end();
		});
		const controller = new AbortController();
		const reason = new Error("File QC worker stopped");
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject).listen(0, "127.0.0.1", resolve);
			});
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing fixture address");
			const credential = {
				provider: "GENERIC_S3" as const,
				config: {
					host: "127.0.0.1",
					port: address.port,
					ssl: false,
					accessStyle: "PATH",
				},
				secret: { accessKeyId: "fixture", secretAccessKey: "fixture" },
			};
			const analyze = vi.fn();
			const result = withSpooledFileQcObject(
				{
					...location,
					credential,
					namespaceId: fileQcStorageNamespace(credential),
				},
				{
					scratchRoot: scratch,
					endpointAllowlist: ["127.0.0.1"],
					signal: controller.signal,
				},
				analyze,
			);
			const rejection = expect(result).rejects.toBe(reason);
			await started.promise;
			controller.abort(reason);
			await rejection;
			await closed.promise;
			expect(analyze).not.toHaveBeenCalled();
			expect(received).toEqual(method === "HEAD" ? ["HEAD"] : ["HEAD", "GET"]);
			expect(await readdir(scratch)).toEqual([]);
		} finally {
			controller.abort(reason);
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		}
	});

	it("cleans up a late stream even when its storage driver cannot abort the GET", async () => {
		const { options, getObject, dispose } = fixture();
		const controller = new AbortController();
		const started = deferred();
		const body = deferred<Readable>();
		getObject.mockImplementationOnce(() => {
			started.resolve();
			return body.promise;
		});
		const analyze = vi.fn();
		const result = withSpooledFileQcObject(
			location,
			{ ...options, signal: controller.signal },
			analyze,
		);
		const reason = new Error("File QC worker stopped");
		const rejection = expect(result).rejects.toBe(reason);
		await started.promise;
		controller.abort(reason);
		try {
			await rejection;
			expect(dispose).toHaveBeenCalledOnce();
			expect(await readdir(scratch)).toEqual([]);
		} finally {
			const late = Readable.from([bytes]);
			body.resolve(late);
			await body.promise;
			expect(late.destroyed).toBe(true);
		}
		expect(analyze).not.toHaveBeenCalled();
	});

	it.each([
		{ etag: '"replacement"' },
		{ "x-amz-version-id": "replacement" },
		{ "content-length": bytes.length - 1 },
	])("refuses an unbound S3 response after a matching HEAD (%j)", async (changed) => {
		const expected = {
			"content-length": bytes.length,
			etag: location.identity.etag as string,
			"x-amz-version-id": location.identity.versionId as string,
		};
		const replacement = Buffer.alloc(bytes.length, 0x61);
		const submitted: Array<{
			method: string | undefined;
			url: string | undefined;
			ifMatch: string | undefined;
		}> = [];
		const server = createServer((request, response) => {
			submitted.push({
				method: request.method,
				url: request.url,
				ifMatch: request.headers["if-match"],
			});
			if (request.method === "HEAD") {
				response.writeHead(200, expected).end();
			} else {
				response
					.writeHead(200, { ...expected, ...changed })
					.end(
						replacement.subarray(
							0,
							changed["content-length"] ?? replacement.length,
						),
					);
			}
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject).listen(0, "127.0.0.1", resolve);
			});
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing fixture address");
			const credential = {
				provider: "GENERIC_S3" as const,
				config: {
					host: "127.0.0.1",
					port: address.port,
					ssl: false,
					accessStyle: "PATH",
				},
				secret: { accessKeyId: "fixture", secretAccessKey: "fixture" },
			};
			const analyze = vi.fn();
			await expect(
				withSpooledFileQcObject(
					{
						...location,
						credential,
						namespaceId: fileQcStorageNamespace(credential),
					},
					{
						scratchRoot: scratch,
						signal: new AbortController().signal,
						endpointAllowlist: ["127.0.0.1"],
					},
					analyze,
				),
			).rejects.toThrow("FILE_QC_OBJECT_VERSION_CHANGED");
			expect(analyze).not.toHaveBeenCalled();
			expect(submitted).toEqual([
				expect.objectContaining({ method: "HEAD" }),
				expect.objectContaining({
					method: "GET",
					url: expect.stringContaining("versionId=fixture-version"),
					ifMatch: expected.etag,
				}),
			]);
			expect(await readdir(scratch)).toEqual([]);
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		}
	});
	it.each([
		[Buffer.from("short"), "FILE_QC_TRANSFER_INCOMPLETE"],
		[Buffer.concat([bytes, bytes]), "FILE_QC_SIZE_CHANGED"],
	] as const)("cannot analyze the bytes of a different size", async (body, code) => {
		const { options } = fixture(body);
		const analyze = vi.fn();
		await expect(
			withSpooledFileQcObject(location, options, analyze),
		).rejects.toThrow(code);
		expect(analyze).not.toHaveBeenCalled();
		expect(await readdir(scratch)).toEqual([]);
	});
	it("requires an exact read and never falls back after a provider limitation", async () => {
		const { options, getObject } = fixture();
		getObject.mockRejectedValueOnce(
			new VersionExpectationUnsupportedError(
				location.bucket,
				location.key,
				location.identity,
				"fixture cannot pin a revision",
			),
		);
		await expect(
			withSpooledFileQcObject(location, options, vi.fn()),
		).rejects.toThrow("FILE_QC_VERSIONED_READ_UNAVAILABLE");
		expect(getObject).toHaveBeenCalledOnce();
	});
	it.each([
		undefined,
		"remediation",
	] as const)("reclaims the %s spool of a killed worker while keeping live paths", async (kind) => {
		const owner = {
			organizationId: randomUUID(),
			id: randomUUID(),
			leaseToken: randomUUID(),
			kind,
		};
		const alive = { ...owner, leaseToken: randomUUID() };
		const activeDirectory = await createFileQcSpool(scratch, alive);
		await writeFile(join(activeDirectory, "input.mov"), bytes);
		const tenantRoot = join(activeDirectory, "..");
		const deadDirectory = join(tenantRoot, `${owner.id}.${owner.leaseToken}`);
		const unfinished = join(
			deadDirectory,
			kind ? "remediation-render/partial.mov" : "input.mov",
		);
		const other = await createFileQcSpool(scratch, {
			...owner,
			organizationId: randomUUID(),
		});
		const symlinkLease = randomUUID();
		const link = join(tenantRoot, `${owner.id}.${symlinkLease}`);
		await symlink(other, link);
		const unrelated = join(scratch, "file-qc-unattributed");
		await writeFile(unrelated, bytes);
		const otherKind = await createFileQcSpool(scratch, {
			...owner,
			kind: kind ? "file-qc" : "remediation",
		});
		await writeFile(join(otherKind, "input.mov"), bytes);

		const child = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				`
					import { Readable } from "node:stream";
					import { mkdir, writeFile } from "node:fs/promises";
					import { join } from "node:path";
					import { withSpooledFileQcObject } from "./src/file-qc/media-job.ts";
					const [lease, input, scratchRoot] = JSON.parse(process.argv[1]);
					const wait = setInterval(() => {}, 1000);
					try {
						await withSpooledFileQcObject(input, {
							scratchRoot, lease, signal: new AbortController().signal,
							createBrowser: () => ({
								headObject: async () => input.identity,
								getObject: async () => lease.kind ? Readable.from([Buffer.alloc(input.identity.size)]) : Readable.from((async function* () {
									yield Buffer.from("partial");
									await new Promise(() => {});
								})()),
							}),
						}, async ({directory}) => {
							if (!lease.kind) throw new Error("Unexpected end of the fixture stream");
							const render = join(directory, "remediation-render");
							await mkdir(render);
							await writeFile(join(render, "partial.mov"), "partial");
							await new Promise(() => {});
						});
					} finally {
						clearInterval(wait);
					}
				`,
				JSON.stringify([owner, location, scratch]),
			],
			{ stdio: "ignore" },
		);
		const exited = new Promise<NodeJS.Signals | null>((resolve) => {
			child.once("error", () => resolve(null));
			child.once("exit", (_, signal) => resolve(signal));
		});
		try {
			await vi.waitFor(
				async () => expect((await stat(unfinished)).size).toBeGreaterThan(0),
				{ timeout: 7000 },
			);
			child.kill("SIGKILL");
			expect(await exited).toBe("SIGKILL");
			expect(await readFile(unfinished, "utf8")).toBe("partial");
		} finally {
			child.kill("SIGKILL");
			await exited;
		}

		const canReclaim = vi.fn(
			async ({ leaseToken }: { leaseToken: string }) =>
				leaseToken === owner.leaseToken,
		);
		await reclaimFileQcSpools(
			scratch,
			owner.organizationId,
			canReclaim,
			new AbortController().signal,
			kind,
		);
		expect(
			canReclaim.mock.calls.map(([lease]) => lease.leaseToken).sort(),
		).toEqual([owner.leaseToken, alive.leaseToken].sort());
		await expect(stat(unfinished)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(activeDirectory, "input.mov"))).toEqual(bytes);
		expect(await readFile(unrelated)).toEqual(bytes);
		expect(await readFile(join(otherKind, "input.mov"))).toEqual(bytes);
		expect((await stat(link)).isDirectory()).toBe(true);
		const { options } = fixture();
		const next = { ...owner, leaseToken: randomUUID() };
		await expect(
			withSpooledFileQcObject(
				location,
				{ ...options, lease: next },
				({ path }) => readFile(path),
			),
		).resolves.toEqual(bytes);
	}, 10000);
	it("identifies the addressed storage namespace independently of credentials", () => {
		expect(fileQcStorageNamespace(location.credential)).toBe("s3:aws");
		expect(
			fileQcStorageNamespace({
				...location.credential,
				config: { region: "us-east-2" },
			}),
		).toBe("s3:aws");
		expect(fileQcStorageNamespace({ provider: "GCS_HMAC", config: {} })).toBe(
			fileQcStorageNamespace({ provider: "GCS_SERVICE_ACCOUNT", config: {} }),
		);
		expect(
			fileQcStorageNamespace({
				provider: "GENERIC_S3",
				config: { host: "objects.example.test", port: 8443 },
			}),
		).toBe("https://objects.example.test:8443");
	});
});
