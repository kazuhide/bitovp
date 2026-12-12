import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileQcStorageNamespace } from "@bitovp/storage";
import { expect, it, vi } from "vitest";
import { readFileQcRangePreflight } from "./range-preflight";

const executeProbe = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => {
	const { promisify } = await import("node:util");
	return {
		...(await original<typeof import("node:child_process")>()),
		execFile: Object.assign(vi.fn(), { [promisify.custom]: executeProbe }),
	};
});

it.each([
	false,
	true,
])("uses version-bound S3 slices for both structure probes (version change: %s)", async (changing) => {
	const bytes = Buffer.from("0123456789abcdef");
	const requests: { range?: string; match?: string; version?: string }[] = [];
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
					: null;
		if (!slice || url.pathname !== "/media/source.mov") {
			response.writeHead(400).end();
			return;
		}
		response
			.writeHead(206, {
				"Content-Range": `bytes ${slice.from}-${slice.to}/${bytes.length}`,
				"Content-Length": String(slice.to - slice.from + 1),
				ETag: changing && slice.from > 0 ? '"changed"' : '"fixture-etag"',
				"x-amz-version-id": "fixture-version",
			})
			.end(bytes.subarray(slice.from, slice.to + 1));
	});
	const directory = await mkdtemp(join(tmpdir(), "file-qc-range-"));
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
			const response = await fetch(input, {
				headers: { Range: "bytes=0-3" },
			});
			expect(await response.text()).toBe("0123");
			return {
				stdout: JSON.stringify({
					program_version: { version: "fixture-ffprobe" },
					format: { format_name: "mov,mp4", duration: "1.5" },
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
				`const assert = require("node:assert/strict");
					const received = [];
					const json = JSON.stringify({
						creatingLibrary: { version: "23.04" },
						media: { track: [{ "@type": "General", Format: "MPEG-4" }] }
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
		const result = readFileQcRangePreflight(
			{
				credential,
				namespaceId: fileQcStorageNamespace(credential),
				bucket: "media",
				key: "source.mov",
				identity: {
					size: bytes.length,
					etag: '"fixture-etag"',
					versionId: "fixture-version",
				},
			},
			{
				endpointAllowlist: ["127.0.0.1"],
				ffprobePath: ffprobe,
				mediaInfoPath: mediaInfo,
				signal: new AbortController().signal,
			},
		);
		if (changing) {
			await expect(result).rejects.toMatchObject({
				code: "FILE_QC_OBJECT_VERSION_CHANGED",
			});
		} else {
			await expect(result).resolves.toMatchObject({
				scope: "STRUCTURAL",
				bytesTransferred: 8,
				requests: 2,
				structure: {
					tools: {
						ffprobeVersion: "fixture-ffprobe",
						mediaInfoVersion: "23.04",
					},
					video: [{ width: 160, height: 96 }],
				},
			});
		}
		expect(requests).toEqual(
			["bytes=0-3", "bytes=8-11"].map((range) => ({
				range,
				match: '"fixture-etag"',
				version: "fixture-version",
			})),
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(directory, { recursive: true, force: true });
	}
});
