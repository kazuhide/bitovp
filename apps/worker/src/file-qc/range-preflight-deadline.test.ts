import { expect, it, vi } from "vitest";
import type { FileQcObjectSource } from "./media-job";
import {
	hasFileQcMediaInfoRangeProtocol,
	MediaInfoRangeError,
	readFileQcMediaInfoRange,
} from "./mediainfo-range";
import { readFileQcRangePreflight } from "./range-preflight";
import { inspectFileQcRangeStructure } from "./structure";

vi.mock("./structure", () => ({ inspectFileQcRangeStructure: vi.fn() }));
vi.mock("./mediainfo-range", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mediainfo-range")>()),
	hasFileQcMediaInfoRangeProtocol: vi.fn(async () => true),
	readFileQcMediaInfoRange: vi.fn(),
}));

const source: FileQcObjectSource = {
	credential: { provider: "AWS_S3", config: {}, secret: {} },
	namespaceId: "s3:aws",
	bucket: "fixture",
	key: "source.mov",
	identity: { size: 16, etag: '"fixture"', versionId: "fixture-version" },
};

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

it("keeps the MediaInfo probe's shorter timeout retryable", async () => {
	vi.mocked(inspectFileQcRangeStructure).mockImplementationOnce(
		async (_url, _options, readMediaInfo) => {
			await readMediaInfo();
			throw new Error("The fixture expected MediaInfo to time out");
		},
	);
	vi.mocked(readFileQcMediaInfoRange).mockRejectedValueOnce(
		new MediaInfoRangeError("TIMEOUT"),
	);

	await expect(
		readFileQcRangePreflight(source, { signal: new AbortController().signal }),
	).rejects.toMatchObject({ code: "FILE_QC_RANGE_TIMED_OUT", retry: true });
});

it.each([
	{ etag: "*" },
	{ etag: 'W/"fixture"' },
	{ etag: '"a", "b"' },
	{ etag: '"fixture"\n' },
	{ etag: "*", versionId: "null" },
	{ versionId: "retained\nbut-invalid" },
	{ versionId: "\ud800" },
	{ etag: '"fixture"', size: 0 },
])("refuses an unpinned range source before checking the launcher (%j)", async (identity) => {
	const supported = vi.mocked(hasFileQcMediaInfoRangeProtocol);
	supported.mockClear();
	await expect(
		readFileQcRangePreflight(
			{ ...source, identity: { size: 16, ...identity } },
			{ signal: new AbortController().signal },
		),
	).rejects.toMatchObject({ code: "FILE_QC_OBJECT_VERSION_UNAVAILABLE" });
	expect(supported).not.toHaveBeenCalled();
});

it.each([
	"deadline",
	"caller",
] as const)("aborts the second structure probe and its in-flight Range GET on %s", async (cause) => {
	vi.useFakeTimers();
	const firstProbe = deferred<AbortSignal | undefined>();
	const mediaInfoProbe = deferred<AbortSignal | undefined>();
	const range = deferred<AbortSignal | undefined>();
	const stopped = vi.fn();
	const dispose = vi.fn();
	const caller = new AbortController();
	const cancellation = new Error("The job no longer owns the lease");
	vi.mocked(inspectFileQcRangeStructure).mockImplementationOnce(
		async (_url, options, readMediaInfo) => {
			firstProbe.resolve(options.signal);
			await new Promise<void>((resolve) => setTimeout(resolve, 45_000));
			await readMediaInfo();
			throw new Error("The fixture expected the second probe to stop");
		},
	);
	vi.mocked(readFileQcMediaInfoRange).mockImplementationOnce(
		async (options) => {
			mediaInfoProbe.resolve(options.signal);
			await options.readChunk(0, 4, options.signal ?? caller.signal);
			throw new Error("The fixture expected the range read to stop");
		},
	);
	const result = readFileQcRangePreflight(source, {
		signal: caller.signal,
		createBrowser: () => ({
			listBuckets: async () => [],
			listObjects: async () => ({ prefixes: [], objects: [] }),
			getObject({ signal }) {
				range.resolve(signal);
				if (!signal) throw new Error("The SDK request had no abort signal");
				return new Promise((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							stopped();
							reject(signal.reason);
						},
						{ once: true },
					);
				});
			},
			dispose,
		}),
	}).then(
		() => null,
		(error: unknown) => error,
	);
	try {
		const ffprobeSignal = await firstProbe.promise;
		await vi.advanceTimersByTimeAsync(45_000);
		expect(await mediaInfoProbe.promise).toBe(ffprobeSignal);
		const requestSignal = await range.promise;

		await vi.advanceTimersByTimeAsync(14_999);
		expect(requestSignal?.aborted).toBe(false);
		if (cause === "deadline") await vi.advanceTimersByTimeAsync(1);
		else caller.abort(cancellation);

		expect(requestSignal?.aborted).toBe(true);
		expect(ffprobeSignal?.aborted).toBe(true);
		if (cause === "deadline") {
			expect(await result).toMatchObject({
				code: "FILE_QC_RANGE_TIMED_OUT",
				retry: true,
			});
			expect(caller.signal.aborted).toBe(false);
		} else {
			expect(await result).toBe(cancellation);
		}
		expect(stopped).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		caller.abort();
		await result;
		vi.useRealTimers();
	}
});
