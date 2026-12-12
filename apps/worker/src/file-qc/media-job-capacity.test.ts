import type { createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { getSystemErrorName } from "node:util";
import { expect, it, vi } from "vitest";
import { type FileQcObjectSource, withSpooledFileQcObject } from "./media-job";

type WriteOptions = Extract<Parameters<typeof createWriteStream>[1], object>;

const faults = vi.hoisted(() => ({
	directory: "",
	open: undefined as NodeJS.ErrnoException | undefined,
	write: undefined as NodeJS.ErrnoException | undefined,
	mkdir: undefined as NodeJS.ErrnoException | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const fileOps: NonNullable<WriteOptions["fs"]> = {
		open(path, flags, mode, done) {
			if (faults.open) {
				queueMicrotask(() => done(faults.open));
				return;
			}
			actual.open(path, flags, mode, done);
		},
		write(fd, buffer, offset, length, position, done) {
			if (faults.write) {
				queueMicrotask(() => done(faults.write, 0, buffer));
				return;
			}
			actual.write(fd, buffer, offset, length, position, done);
		},
		writev: actual.writev,
		close: actual.close,
	};
	return {
		...actual,
		...fileOps,
		createWriteStream(
			path: Parameters<typeof actual.createWriteStream>[0],
			options: WriteOptions,
		) {
			return actual.createWriteStream(path, {
				...options,
				fs: options.fs ?? fileOps,
			});
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		mkdir(
			path: Parameters<typeof actual.mkdir>[0],
			options: Parameters<typeof actual.mkdir>[1],
		) {
			return path === faults.directory && faults.mkdir
				? Promise.reject(faults.mkdir)
				: actual.mkdir(path, options);
		},
	};
});

const ownership = {
	organizationId: "10000000-0000-4000-8000-000000000001",
	id: "10000000-0000-4000-8000-000000000002",
	leaseToken: "10000000-0000-4000-8000-000000000003",
};
const bytes = Buffer.from("synthetic fixture");
const source: FileQcObjectSource = {
	credential: { provider: "AWS_S3", config: {}, secret: {} },
	namespaceId: "s3:aws",
	bucket: "fixture",
	key: "input.mov",
	identity: { etag: '"fixture"', size: bytes.length },
};

const quotaErrno = constants.errno.EDQUOT;
const nativeQuotaError = quotaErrno === undefined ? null : -quotaErrno;

it.each([
	{ operation: "mkdir", code: "ENOSPC", expected: "FILE_QC_SCRATCH_FULL" },
	{
		operation: "open",
		code:
			nativeQuotaError === null
				? "EDQUOT"
				: getSystemErrorName(nativeQuotaError),
		expected: "FILE_QC_SCRATCH_FULL",
	},
	{ operation: "write", code: "ENOSPC", expected: "FILE_QC_SCRATCH_FULL" },
	{ operation: "write", code: "EIO", expected: "FILE_QC_STORAGE_READ_FAILED" },
	{
		operation: "source",
		code: "ENOSPC",
		expected: "FILE_QC_STORAGE_READ_FAILED",
	},
] as const)("classifies $operation $code without confusing local and provider errors", async ({
	operation,
	code,
	expected,
}) => {
	const scratchRoot = await mkdtemp(join(tmpdir(), "file-qc-capacity-"));
	const unrelated = "keep-me";
	const tenantRoot = `.bitovp-file-qc-spools-${ownership.organizationId}`;
	const error = Object.assign(new Error("Fixture I/O refusal"), {
		code,
		...(operation === "open" && nativeQuotaError !== null
			? { errno: nativeQuotaError }
			: {}),
	});
	faults.directory = join(
		scratchRoot,
		tenantRoot,
		`${ownership.id}.${ownership.leaseToken}`,
	);
	if (operation !== "source") faults[operation] = error;
	const dispose = vi.fn();
	const use = vi.fn();
	const getObject = vi.fn(async () =>
		operation === "source"
			? new Readable({
					read() {
						this.destroy(error);
					},
				})
			: Readable.from([bytes]),
	);
	try {
		await writeFile(join(scratchRoot, unrelated), "owned by someone else");
		await expect(
			withSpooledFileQcObject(
				source,
				{
					scratchRoot,
					lease: ownership,
					signal: new AbortController().signal,
					createBrowser: () => ({
						headObject: async () => source.identity,
						getObject,
						dispose,
						listBuckets: async () => [],
						listObjects: async () => ({ prefixes: [], objects: [] }),
					}),
				},
				use,
			),
		).rejects.toMatchObject({ code: expected, retry: true });
		expect(getObject).toHaveBeenCalledTimes(operation === "mkdir" ? 0 : 1);
		expect(dispose).toHaveBeenCalledTimes(operation === "mkdir" ? 0 : 1);
		expect(use).not.toHaveBeenCalled();
		expect(await readdir(join(scratchRoot, tenantRoot))).toEqual([]);
		expect((await readdir(scratchRoot)).sort()).toEqual([
			tenantRoot,
			unrelated,
		]);
	} finally {
		faults.directory = "";
		faults.open = faults.write = faults.mkdir = undefined;
		await rm(scratchRoot, { recursive: true, force: true });
	}
});
