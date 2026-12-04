import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	nativeProbeHeader,
	nativeProbeProof,
	nativeProofHeader,
} from "../../../../../scripts/post-deploy-native-identity.mjs";
import { forwardHttpRequest } from "../../../runtime/http-forwarding";

const servers: Server[] = [];
async function listen(server: Server) {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}
afterEach(async () => {
	for (const server of servers.splice(0).reverse()) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

async function fixture(earlyResponse = false) {
	const received = { requests: 0, bytes: 0, bodies: [] as Buffer[] };
	let firstData: () => void = () => {};
	const forwarded = new Promise<void>((resolve) => {
		firstData = resolve;
	});
	const upstreamPort = await listen(
		createServer((incoming, outgoing) => {
			received.requests += 1;
			incoming.on("error", () => {});
			if (earlyResponse) {
				outgoing.writeHead(404);
				outgoing.end("Not found");
				return;
			}
			const chunks: Buffer[] = [];
			incoming.on("data", (chunk: Buffer) => {
				received.bytes += chunk.byteLength;
				chunks.push(chunk);
				firstData();
			});
			incoming.on("end", () => {
				const body = Buffer.concat(chunks);
				received.bodies.push(body);
				outgoing.end(body);
			});
		}),
	);
	const port = await listen(
		createServer((incoming, outgoing) =>
			forwardHttpRequest(incoming, outgoing, {
				hostname: "127.0.0.1",
				port: upstreamPort,
				method: incoming.method,
				path: incoming.url,
				headers: incoming.headers,
			}),
		),
	);
	return { port, received, forwarded };
}

function client(
	port: number,
	path: string,
	headers: Record<string, string> = {},
	method = "POST",
) {
	const connection = request({
		hostname: "127.0.0.1",
		port,
		path,
		method,
		headers,
	});
	const result = new Promise<{ status: number; body: Buffer }>(
		(resolve, reject) => {
			connection.on("response", (response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () =>
					resolve({
						status: response.statusCode ?? 0,
						body: Buffer.concat(chunks),
					}),
				);
				response.on("error", reject);
			});
			connection.on("error", reject);
			connection.setTimeout(5000, () =>
				connection.destroy(
					new Error("Timed out waiting for an early HTTP response"),
				),
			);
		},
	);
	return { connection, result };
}

describe("HTTP ingress body limits with a loopback upstream", () => {
	it.each([
		"public, max-age=3600",
		null,
		"private, no-store",
	])("answers a native probe and preserves the artifact cache policy %s", async (cacheControl) => {
		const instance = "a".repeat(32);
		const challenge = "b".repeat(32);
		const artifact = Buffer.alloc(1024);
		artifact.write("ftyp", 4);
		const upstreamPort = await listen(
			createServer((_incoming, outgoing) => {
				outgoing.writeHead(206, {
					[nativeProofHeader]: "upstream-claimed-identity",
					...(cacheControl ? { "cache-control": cacheControl } : {}),
					"content-type": "video/mp4",
					"content-range": "bytes 0-1023/2048",
				});
				outgoing.end(artifact);
			}),
		);
		const ingressPort = await listen(
			createServer((incoming, outgoing) => {
				forwardHttpRequest(
					incoming,
					outgoing,
					{
						hostname: "127.0.0.1",
						port: upstreamPort,
						path: incoming.url,
						method: incoming.method,
					},
					request,
					nativeProbeProof(instance, incoming.headers[nativeProbeHeader]),
				);
			}),
		);
		const url = `http://127.0.0.1:${ingressPort}/api/library/artifacts/fixture/media`;
		const normal = await fetch(url, {
			headers: { [nativeProbeHeader]: "malformed" },
		});
		expect(normal.headers.get(nativeProofHeader)).toBeNull();
		expect(normal.headers.get("cache-control")).toBe(cacheControl);
		expect(Buffer.from(await normal.arrayBuffer())).toEqual(artifact);
		const qualified = await fetch(url, {
			headers: { [nativeProbeHeader]: challenge },
		});
		expect(qualified.status).toBe(206);
		expect(qualified.headers.get(nativeProofHeader)).toBe(
			`${instance}:${challenge}`,
		);
		expect(qualified.headers.get("cache-control")).toBe(cacheControl);
		expect(Buffer.from(await qualified.arrayBuffer())).toEqual(artifact);
	});
	const observationPath =
		"/api/live-channels/00000000-0000-4000-8000-000000000001/runs/00000000-0000-4000-8000-000000000002/moq-observations/00000000-0000-4000-8000-000000000003";
	const archivePath = `${observationPath}/archive`;
	const observationLimit = 256 * 1024;
	it.each([
		{ label: "canonical", path: observationPath },
		{
			label: "decoded",
			path: observationPath.replace("moq-observations", "moq%2Dobservations"),
		},
		{
			label: "indexed",
			path: `/_next/data/current-build/index${observationPath}.json`,
		},
	])("rejects a declared oversized $label observation before contacting Next", async ({
		path,
	}) => {
		const { port, received } = await fixture();
		const body = Buffer.alloc(observationLimit + 1, 32);
		const upload = client(
			port,
			path,
			{ "content-length": String(body.length) },
			"PUT",
		);
		try {
			upload.connection.end(body);
			expect((await upload.result).status).toBe(413);
			expect(received.requests).toBe(0);
		} finally {
			upload.connection.destroy();
		}
	});
	it("bounds chunked observations while retaining the larger archive allowance", async () => {
		const { port, received } = await fixture();
		const headers = { "transfer-encoding": "chunked" };
		const upload = client(port, observationPath, headers, "PUT");
		const archive = client(port, archivePath, headers, "PUT");
		const observation = Buffer.alloc(observationLimit, 32);
		try {
			upload.connection.end(observation);
			expect(await upload.result).toEqual({ status: 200, body: observation });
			const extra = client(port, observationPath, headers, "PUT");
			try {
				extra.connection.end(Buffer.alloc(observationLimit + 1, 32));
				expect((await extra.result).status).toBe(413);
				expect(received.bodies).toHaveLength(1);
				expect(received.bytes).toBeLessThanOrEqual(2 * observationLimit);
			} finally {
				extra.connection.destroy();
			}
			const media = Buffer.alloc(observationLimit + 1, 32);
			archive.connection.end(media);
			expect(await archive.result).toEqual({ status: 200, body: media });
		} finally {
			upload.connection.destroy();
			archive.connection.destroy();
		}
	});
	it("refuses an oversized archive before buffering or contacting Next", async () => {
		const { port, received } = await fixture();
		const upload = client(
			port,
			archivePath,
			{
				"content-length": String(16 * 1024 * 1024 + 1),
			},
			"PUT",
		);
		try {
			upload.connection.flushHeaders();
			expect((await upload.result).status).toBe(413);
			expect(received.requests).toBe(0);
		} finally {
			upload.connection.destroy();
		}
	}, 7000);
	it("limits concurrent archive bodies before contacting Next and frees aborted uploads", async () => {
		const { port, received, forwarded } = await fixture();
		const open = () => {
			const upload = client(
				port,
				archivePath,
				{ "transfer-encoding": "chunked" },
				"PUT",
			);
			void upload.result.catch(() => {});
			return upload;
		};
		const first = open(),
			second = open(),
			third = open();
		try {
			first.connection.write("first");
			second.connection.write("second");
			await forwarded;
			await vi.waitFor(() => expect(received.requests).toBe(2));
			third.connection.end("third");
			expect((await third.result).status).toBe(429);
			const observation = client(
				port,
				observationPath,
				{ "content-type": "application/json" },
				"PUT",
			);
			observation.connection.end("{}");
			expect((await observation.result).status).toBe(200);
			first.connection.destroy();
			second.connection.end();
			expect((await second.result).status).toBe(200);
			const fourth = open();
			fourth.connection.end("fourth");
			expect((await fourth.result).status).toBe(200);
			expect(received.requests).toBe(4);
		} finally {
			for (const upload of [first, second, third]) upload.connection.destroy();
		}
	});
	it.each([
		{ path: archivePath, kind: "archive" },
		{ path: observationPath, kind: "observation" },
	])("enforces a whole-body deadline while Next is still waiting for a MoQ $kind", async ({
		path,
	}) => {
		const { port, received, forwarded } = await fixture();
		const upload = client(
			port,
			path,
			{ "transfer-encoding": "chunked" },
			"PUT",
		);
		void upload.result.catch(() => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			upload.connection.write("partial");
			await forwarded;
			await vi.advanceTimersByTimeAsync(10_001);
			vi.useRealTimers();
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				expect(
					await Promise.race([
						upload.result.then((response) => response.status),
						new Promise<number>((resolve) => {
							timer = setTimeout(() => resolve(0), 500);
						}),
					]),
				).toBe(408);
			} finally {
				clearTimeout(timer);
			}
			expect(received.bodies).toEqual([]);
		} finally {
			upload.connection.destroy();
			vi.useRealTimers();
		}
	});
	it.each([
		"(.)",
		"(..)",
		"(...)",
		"(..)(..)",
	])("rejects indexed %s interception aliases before the client ends", async (marker) => {
		for (const tail of ["token", ""]) {
			const { port, received, forwarded } = await fixture();
			const { connection, result } = client(
				port,
				`/_next/data/current-build/index/api/webhooks/bitmovin/[x]/${marker}${tail}.json`,
				{ "transfer-encoding": "chunked" },
			);
			try {
				connection.write(Buffer.alloc(1_000_000));
				await forwarded;
				connection.write(Buffer.from("!"));
				expect((await result).status).toBe(413);
				expect(received.bytes).toBeLessThanOrEqual(1_000_000);
				expect(received.bodies).toEqual([]);
			} finally {
				connection.destroy();
			}
		}
	});
	const limitedRoutes = [
		["/api/auth/login", 4096],
		["/api/auth/setup", 8192],
		["/api/webhooks/bitmovin/j/token", 1_000_000],
	] as const;
	it.each(
		limitedRoutes,
	)("rejects declared oversize on %s before creating an upstream request", async (path, limit) => {
		const { port, received } = await fixture();
		const { connection, result } = client(port, path, {
			"content-length": String(limit + 1),
		});
		try {
			connection.flushHeaders();
			const response = await result;
			expect(response.status).toBe(413);
			expect(JSON.parse(response.body.toString())).toEqual({
				error: path.includes("webhooks")
					? "Payload too large"
					: "Request body is too large",
			});
			expect(received.requests).toBe(0);
		} finally {
			connection.destroy();
		}
	});
	it.each(
		limitedRoutes,
	)("returns chunked 413 on %s before the client ends and bounds forwarding", async (path, limit) => {
		const { port, received, forwarded } = await fixture();
		const { connection, result } = client(port, path, {
			"transfer-encoding": "chunked",
		});
		try {
			connection.write(Buffer.alloc(limit, 32));
			await forwarded;
			connection.write(Buffer.from("!"));
			const response = await result;
			expect(response.status).toBe(413);
			expect(response.body.toString()).not.toContain("unavailable");
			expect(received.bytes).toBeGreaterThan(0);
			expect(received.bytes).toBeLessThanOrEqual(limit);
			expect(received.bodies).toEqual([]);
		} finally {
			connection.destroy();
		}
	});
	it("rejects declared oversize before the client sends or ends its body", async () => {
		const { port, received } = await fixture();
		const { connection, result } = client(port, "/api/auth/login", {
			"content-length": "4097",
		});
		try {
			connection.flushHeaders();
			expect((await result).status).toBe(413);
			expect(received.requests).toBe(0);
		} finally {
			connection.destroy();
		}
	});
	it.each([
		"/api/%61uth/login",
		"/api%2fauth%2flogin",
		"/api/auth/login/?q=1",
		"/api/other/../auth/login",
		"//api//auth/login",
		"/api\\auth\\login",
		"/_next/data/current-build/api/auth/login.json",
		"/_next/data/current-build/index/api/auth/login.json",
		"/_next/data/current-build/api/%61uth/login.json",
	])("applies the limit to normalized route %s", async (path) => {
		const { port, received } = await fixture();
		const { connection, result } = client(port, path);
		connection.end(Buffer.alloc(4097, 32));
		expect((await result).status).toBe(413);
		expect(received.bytes).toBeLessThanOrEqual(4096);
	});
	it.each([
		["/_next/data/current-build/api/auth/login.json", 4096],
		["/_next/data/current-build/api/auth/setup.json", 8192],
		["/_next/data/current-build/api/webhooks/bitmovin/j/token.json", 1_000_000],
	] as const)("limits a streamed data alias %s before the client ends", async (path, limit) => {
		const { port, received, forwarded } = await fixture();
		const { connection, result } = client(port, path, {
			"transfer-encoding": "chunked",
		});
		try {
			connection.write(Buffer.alloc(limit));
			await forwarded;
			connection.write(Buffer.from("!"));
			expect((await result).status).toBe(413);
			expect(received.bytes).toBeLessThanOrEqual(limit);
			expect(received.bodies).toEqual([]);
		} finally {
			connection.destroy();
		}
	});
	it.each([
		["/api/auth/login", 4096],
		["/api/auth/setup", 8192],
		["/api/webhooks/bitmovin/j/token", 1_000_000],
		["/api/encoding-jobs", 20_000],
		["/api/live-channels", 20_000],
		["/_next/data/current-build/api/auth/login.json", 4096],
		["/_next/data/current-build/api/auth/setup.json", 8192],
		["/_next/data/current-build/api/webhooks/bitmovin/j/token.json", 1_000_000],
		["/_next/data/current-build/api/encoding-jobs.json", 20_000],
		["/_next/data/current-build/api/live-channels.json", 20_000],
		["/_next/data/current-build/index/api/encoding-jobs.json", 20_000],
		["/_next/data/current-build/index/api/live-channels.json", 20_000],
	] as const)("preserves every byte on %s", async (path, length) => {
		const { port, received } = await fixture();
		const body = Buffer.alloc(length, 0xc3);
		const { connection, result } = client(port, path, {
			"content-length": String(body.length),
		});
		connection.end(body);
		const response = await result;
		expect(response.status).toBe(200);
		expect(response.body).toEqual(body);
		expect(received.bodies).toEqual([body]);
	});
	it("preserves a route response that arrives before the size limit is reached", async () => {
		const { port } = await fixture(true);
		const { connection, result } = client(
			port,
			"/api/webhooks/bitmovin/acct/unknown",
		);
		try {
			connection.write("small prefix");
			const response = await result;
			expect(response.status).toBe(404);
			expect(response.body.toString()).toBe("Not found");
		} finally {
			connection.destroy();
		}
	});
});
