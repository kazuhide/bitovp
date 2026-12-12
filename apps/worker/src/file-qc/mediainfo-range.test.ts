import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileQcMediaInfoRange } from "./mediainfo-range";

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const finish = String.raw`
	function finish(exitCode = 0, suffix = "") {
		const json = '{"media":{"track":[{"@type":"General"}]}}';
		process.stdout.write("J " + Buffer.byteLength(json) + "\n");
		process.stdout.end(json + suffix);
		process.exitCode = exitCode;
	}
`;
const oneReply = `
	const replies = [];
	let length = 0;
	process.stdin.on("data", (part) => {
		replies.push(part);
		length += part.length;
		if (length === 8) {
			const reply = Buffer.concat(replies);
			require("node:assert/strict").deepEqual(
				reply, Buffer.from([68, 32, 52, 10, 0, 10, 255, 0]),
			);
			finish();
		}
	});
`;

describe("confined MediaInfo range protocol", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "mediainfo-range-"));
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	});

	async function launcher(source: string) {
		const child = join(directory, "child.cjs");
		const wrapper = join(directory, "mediainfo");
		await writeFile(child, finish + source);
		await writeFile(
			wrapper,
			"#!/bin/sh\nexec " +
				shellQuote(process.execPath) +
				" " +
				shellQuote(child) +
				' "$@"\n',
			{ mode: 0o700 },
		);
		return wrapper;
	}

	it("streams framed binary data from another realm without forwarding environment secrets", async () => {
		vi.stubEnv("FILE_QC_TEST_PRIVATE_SENTINEL", "fixture-only-value");
		const mediaInfoPath = await launcher(
			String.raw`
			const assert = require("node:assert/strict");
			assert.deepEqual(process.argv.slice(2), ["--Output=JSON", "--Full", "--RangeBytes", "20"]);
			assert.equal(process.env.FILE_QC_TEST_PRIVATE_SENTINEL, undefined);
			process.stdout.write("R 5 ");
			setTimeout(() => process.stdout.write("4\n"), 10);
		` + oneReply,
		);
		const foreignBytes = runInNewContext(
			"Uint8Array.of(0, 10, 255, 0)",
		) as Uint8Array;
		expect(foreignBytes).not.toBeInstanceOf(Uint8Array);
		const readChunk = vi.fn(async () => foreignBytes);
		await expect(
			readFileQcMediaInfoRange({ mediaInfoPath, size: 20, readChunk }),
		).resolves.toEqual({
			mediaInfo: { media: { track: [{ "@type": "General" }] } },
			bytesRead: 4,
			requests: 1,
		});
		expect(readChunk).toHaveBeenCalledExactlyOnceWith(
			5,
			4,
			expect.any(AbortSignal),
		);
	});

	it.each([
		["R 9007199254740992 1\n", Number.MAX_SAFE_INTEGER],
		["R 1 20\n", 20],
		["R 0 65537\n", 100_000],
		["R 01 2\n", 20],
		["R 0 2\r\n", 20],
		[`R ${"9".repeat(40)} 1\n`, 20],
		["J 2\n{}", 20],
	])("rejects an invalid command before reading bytes (%j)", async (message, size) => {
		const mediaInfoPath = await launcher(
			`process.stdout.end(${JSON.stringify(message)});`,
		);
		const readChunk = vi.fn(async () => Buffer.alloc(1));
		await expect(
			readFileQcMediaInfoRange({ mediaInfoPath, size, readChunk }),
		).rejects.toMatchObject({ code: "PROTOCOL" });
		expect(readChunk).not.toHaveBeenCalled();
	});

	it("rejects an oversized JSON declaration before consuming its body", async () => {
		const mediaInfoPath = await launcher('process.stdout.end("J 4194305\\n");');
		await expect(
			readFileQcMediaInfoRange({
				mediaInfoPath,
				size: 20,
				readChunk: async () => Buffer.alloc(0),
			}),
		).rejects.toMatchObject({ code: "LIMIT" });
	});

	it.each([
		['process.stdout.end("J 5\\n{}");', "PROTOCOL"],
		['process.stdout.end("J 2\\n[]");', "PROTOCOL"],
		["process.stdout.end(Buffer.from([74,32,51,10,123,255,125]));", "PROTOCOL"],
		['finish(0, "\\n");', "PROTOCOL"],
		["finish(2);", "PROCESS"],
	])("requires the entire final JSON, exact EOF and a clean child exit (%s)", async (final, code) => {
		const mediaInfoPath = await launcher(
			String.raw`
			process.stdout.write("R 0 1\n");
			process.stdin.once("data", () => {
		` +
				final +
				"});",
		);
		await expect(
			readFileQcMediaInfoRange({
				mediaInfoPath,
				size: 20,
				readChunk: async () => Buffer.alloc(1),
			}),
		).rejects.toMatchObject({ code });
	});

	it("limits repeated valid-position requests", async () => {
		const mediaInfoPath = await launcher(String.raw`
			let bytes = 0;
			process.stdout.write("R 0 1\n");
			process.stdin.on("data", (chunk) => {
				bytes += chunk.length;
				if (bytes % 5 === 0) process.stdout.write("R 0 1\n");
			});
		`);
		const readChunk = vi.fn(async () => Buffer.alloc(1));
		await expect(
			readFileQcMediaInfoRange({ mediaInfoPath, size: 20, readChunk }),
		).rejects.toMatchObject({ code: "LIMIT" });
		expect(readChunk).toHaveBeenCalledTimes(512);
	});

	it("requires exact callback bytes and preserves a transport error", async () => {
		const mediaInfoPath = await launcher(String.raw`
			process.stdout.write("R 0 2\n");
			process.stdin.resume();
		`);
		const readChunk = vi.fn(async () => Buffer.alloc(1));
		await expect(
			readFileQcMediaInfoRange({ mediaInfoPath, size: 20, readChunk }),
		).rejects.toMatchObject({ code: "PROTOCOL" });
		const failure = new Error("Fixture object changed");
		readChunk.mockRejectedValueOnce(failure);
		await expect(
			readFileQcMediaInfoRange({ mediaInfoPath, size: 20, readChunk }),
		).rejects.toBe(failure);
	});

	it.each([
		"timeout",
		"cancel",
	])("closes the child even when a pending reader ignores %s", async (mode) => {
		const pidPath = join(directory, "child.pid");
		const mediaInfoPath = await launcher(
			'require("node:fs").writeFileSync(' +
				JSON.stringify(pidPath) +
				', String(process.pid)); process.stdout.write("R 0 1\\n"); process.stdin.resume();',
		);
		const controller = new AbortController();
		const reason = new Error("Fixture canceled");
		let readSignal: AbortSignal | undefined;
		const readChunk: Parameters<
			typeof readFileQcMediaInfoRange
		>[0]["readChunk"] = async (_offset, _length, signal) => {
			readSignal = signal;
			if (mode === "cancel") controller.abort(reason);
			return new Promise<Uint8Array>(() => {});
		};
		const result = readFileQcMediaInfoRange({
			mediaInfoPath,
			size: 20,
			readChunk,
			signal: controller.signal,
			timeoutMs: 1000,
		});
		if (mode === "cancel") await expect(result).rejects.toBe(reason);
		else await expect(result).rejects.toMatchObject({ code: "TIMEOUT" });
		expect(readSignal?.aborted).toBe(true);
		const pid = Number(await readFile(pidPath, "utf8"));
		expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	});
});
