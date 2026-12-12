import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createBrowserForCredential,
	fileQcStorageNamespace,
} from "@bitovp/storage";
import { expect, it, vi } from "vitest";
import * as rangeBridge from "../vod-input-preview/range-bridge";
import { readFileQcRangePreflight } from "./range-preflight";

const executeProbe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => {
	const { promisify } = await import("node:util");
	return {
		...(await original<typeof import("node:child_process")>()),
		execFile: Object.assign(vi.fn(), {
			[promisify.custom]: (...args: unknown[]) => {
				const result = executeProbe(...args);
				const child = new EventEmitter();
				const close = () => child.emit("close");
				void result.then(close, close);
				return Object.assign(result, { child });
			},
		}),
	};
});

it.each([
	"stable",
	"strong tag with null version",
	"named version with unusable tag",
	"changed",
	"invalid range",
	"abandoned seek",
	"exact budget",
	"insufficient budget",
	"legacy launcher",
] as const)("uses version-bound S3 slices for both structure probes (%s)", async (scenario) => {
	const budget =
		scenario === "exact budget"
			? 8
			: scenario === "insufficient budget"
				? 6
				: null;
	const bytes = Buffer.from("0123456789abcdef");
	const tagOnly = scenario === "strong tag with null version";
	const versionOnly = scenario === "named version with unusable tag";
	const version = tagOnly ? "null" : "fixture-version";
	const requests: { range?: string; match?: string; version?: string }[] = [];
	let markStarted!: () => void;
	let markClosed!: () => void;
	const firstStarted = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const firstClosed = new Promise<void>((resolve) => {
		markClosed = resolve;
	});
	const server = createServer((request, response) => {
		const range = request.headers.range;
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		requests.push({
			range,
			match: request.headers["if-match"],
			version: url.searchParams.get("versionId") ?? undefined,
		});
		const slice =
			range === "bytes=0-3"
				? { from: 0, to: 3 }
				: range === "bytes=8-11"
					? { from: 8, to: 11 }
					: scenario === "insufficient budget" && range === "bytes=8-9"
						? { from: 8, to: 9 }
						: null;
		if (!slice || url.pathname !== "/media/source.mov") {
			response.writeHead(400).end();
			return;
		}
		if (scenario === "abandoned seek" && requests.length === 1) {
			response.once("close", markClosed);
			markStarted();
			return;
		}
		const offset = scenario === "invalid range" && slice.from > 0 ? 1 : 0;
		response
			.writeHead(206, {
				"Content-Range": `bytes ${slice.from + offset}-${slice.to + offset}/${bytes.length}`,
				"Content-Length": String(slice.to - slice.from + 1),
				ETag:
					scenario === "changed" && slice.from > 0
						? '"changed"'
						: '"fixture-etag"',
				"x-amz-version-id": version,
			})
			.end(bytes.subarray(slice.from + offset, slice.to + offset + 1));
	});
	const directory = await mkdtemp(join(tmpdir(), "file-qc-range-"));
	const createBridge = rangeBridge.createVodRangeBridge;
	const testBudget = budget
		? vi
				.spyOn(rangeBridge, "createVodRangeBridge")
				.mockImplementationOnce((input) =>
					createBridge({ ...input, maxBytes: budget, maxRequestBytes: 4 }),
				)
		: undefined;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing storage fixture address");
		const ffprobe = join(directory, "ffprobe");
		const mediaInfo = join(directory, "mediainfo");
		const launcher = `#!${process.execPath}\n`;
		executeProbe.mockReset();
		executeProbe.mockImplementationOnce(async (_binary, args: string[]) => {
			expect(args[args.indexOf("-format_whitelist") + 1]).toBe("mov");
			expect(args[args.indexOf("-enable_drefs") + 1]).toBe("0");
			const input = args.at(-1);
			if (!input) throw new Error("Missing range probe input");
			if (scenario === "abandoned seek") {
				const seek = new AbortController();
				const abandoned = fetch(input, {
					headers: { Range: "bytes=0-3" },
					signal: seek.signal,
				}).catch((error: unknown) => error);
				await firstStarted;
				seek.abort();
				expect(await abandoned).toMatchObject({ name: "AbortError" });
				// The SDK closes the upstream GET while the bridge remains live.
				await firstClosed;
			}
			const response = await fetch(input, {
				headers: { Range: budget ? "bytes=0-" : "bytes=0-3" },
			});
			expect(response.status).toBe(206);
			expect(await response.text()).toBe("0123");
			return {
				stdout: JSON.stringify({
					program_version: { version: "fixture-ffprobe" },
					format: {
						format_name: "mov,mp4",
						duration: "1.5",
						tags: { major_brand: "qt  ", compatible_brands: "qt  " },
					},
					streams: [
						{
							id: "0x1",
							index: 0,
							codec_type: "video",
							width: 160,
							height: 96,
						},
					],
				}),
			};
		});
		await writeFile(
			mediaInfo,
			launcher +
				`${scenario === "legacy launcher" ? "process.exit(1);" : ""}
					if (process.argv.at(-1) === "1") {
						process.stdout.write("R 0 1\\n");
						process.stdin.resume();
						return;
					}
					const assert = require("node:assert/strict");
					const received = [];
					const json = JSON.stringify({
						creatingLibrary: { version: "23.04" },
						media: { track: [{
							"@type": "General", Format: "MPEG-4", Format_Profile: "QuickTime",
							CodecID: "qt  ", CodecID_Compatible: "qt  "
						}] }
					});
					process.stdout.write("R 8 4\\n");
					process.stdin.once("end", () => {
						assert.equal(Buffer.concat(received).toString(), "D 4\\n89ab");
					});
					process.stdin.on("data", (chunk) => {
						received.push(chunk);
						if (received.reduce((sum, value) => sum + value.length, 0) === 8) {
							process.stdout.end("J " + Buffer.byteLength(json) + "\\n" + json);
						}
					});\n`,
			{ mode: 0o700 },
		);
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
		const createBrowser = vi.fn(createBrowserForCredential);
		const result = readFileQcRangePreflight(
			{
				credential,
				namespaceId: fileQcStorageNamespace(credential),
				bucket: "media",
				key: "source.mov",
				identity: {
					size: bytes.length,
					etag: versionOnly ? "*" : '"fixture-etag"',
					versionId: version,
				},
			},
			{
				endpointAllowlist: ["127.0.0.1"],
				ffprobePath: ffprobe,
				mediaInfoPath: mediaInfo,
				signal: new AbortController().signal,
				createBrowser,
			},
		);
		if (scenario === "legacy launcher") {
			await expect(result).rejects.toMatchObject({
				code: "FILE_QC_RANGE_TOOL_UNAVAILABLE",
			});
			expect(executeProbe).not.toHaveBeenCalled();
			expect(createBrowser).not.toHaveBeenCalled();
			expect(requests).toEqual([]);
			return;
		}
		if (scenario === "changed") {
			await expect(result).rejects.toMatchObject({
				code: "FILE_QC_OBJECT_VERSION_CHANGED",
			});
		} else if (scenario === "invalid range") {
			await expect(result).rejects.toMatchObject({
				code: "FILE_QC_STORAGE_READ_FAILED",
				retry: true,
			});
		} else if (scenario === "insufficient budget") {
			await expect(result).rejects.toMatchObject({
				code: "FILE_QC_RANGE_BUDGET_EXHAUSTED",
				retry: false,
			});
		} else {
			await expect(result).resolves.toMatchObject({
				scope: "STRUCTURAL",
				bytesTransferred: 8,
				requests: scenario === "abandoned seek" ? 3 : 2,
				structure: {
					container: { rangeFamily: "MOV" },
					tools: {
						ffprobeVersion: "fixture-ffprobe",
						mediaInfoVersion: "23.04",
					},
					video: [{ width: 160, height: 96 }],
				},
			});
		}
		expect(createBrowser).toHaveBeenCalledExactlyOnceWith(
			credential,
			expect.objectContaining({ disableS3ExpressSessionAuth: true }),
		);
		const requestedRanges = ["bytes=0-3"];
		if (scenario !== "insufficient budget") requestedRanges.push("bytes=8-11");
		if (scenario === "abandoned seek") requestedRanges.unshift("bytes=0-3");
		expect(requests).toEqual(
			requestedRanges.map((range) => ({
				range,
				match: versionOnly ? undefined : '"fixture-etag"',
				version: tagOnly ? undefined : version,
			})),
		);
	} finally {
		testBudget?.mockRestore();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(directory, { recursive: true, force: true });
	}
});
