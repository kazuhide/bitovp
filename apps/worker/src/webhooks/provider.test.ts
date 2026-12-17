import BitmovinApi from "@bitmovin/api-sdk";
import { WEBHOOK_REGISTRATION_KINDS } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import {
	createRegistrarProvider,
	heartbeatApi,
	perEncodingApi,
	REQUIRED_HEARTBEAT_METHODS,
	REQUIRED_PER_ENCODING_METHODS,
	registrarFetch,
	WEBHOOK_REGISTRAR_ACTOR,
} from "./provider";
import { scanWebhookPages } from "./resource-notifications";

/**
 * Review-187 C1's lesson, applied to the per-encoding surface: the mock must
 * not manufacture what the SDK does not have. The structural probe walks the
 * REAL pinned SDK object; the behavioural arms use a fake `makeApi`.
 */
describe("per-encoding kinds × the real SDK surface", () => {
	const api = new BitmovinApi({ apiKey: "structural-probe-only" });
	for (const kind of WEBHOOK_REGISTRATION_KINDS) {
		it(`${kind} exposes ${REQUIRED_PER_ENCODING_METHODS.join("/")} on the pinned SDK`, () => {
			const target = perEncodingApi(api, kind) as unknown as Record<
				string,
				unknown
			>;
			expect(target, kind).toBeDefined();
			for (const method of REQUIRED_PER_ENCODING_METHODS) {
				expect(typeof target[method], `${kind}.${method}`).toBe("function");
			}
		});
	}

	it("heartbeat exposes account retirement and per-encoding SDK contracts", () => {
		const group = api.notifications.webhooks.encoding
			.encodings as unknown as Record<string, Record<string, unknown>>;
		for (const method of [
			"createByEncodingId",
			"listByEncodingId",
			"getByEncodingIdAndWebhookId",
			"deleteByEncodingIdAndWebhookId",
		]) {
			expect(typeof group.liveEncodingHeartbeat?.[method]).toBe("function");
		}
		expect(
			typeof (
				group.liveEncodingHeartbeat?.customdata as Record<string, unknown>
			)?.getCustomDataByEncodingIdAndWebhookId,
		).toBe("function");
		const target = heartbeatApi(api) as unknown as Record<string, unknown>;
		for (const method of REQUIRED_HEARTBEAT_METHODS) {
			expect(typeof target[method], `liveEncodingHeartbeat.${method}`).toBe(
				"function",
			);
		}
	});
});

describe("per-encoding heartbeat wire", () => {
	it("preserves a two-second interval through the real SDK with object customData, HMAC and explicit POST/TLS", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const meta = {
			bitOvp: {
				v: 1 as const,
				registrationId: "reg",
				channelId: "channel",
				runId: "run",
			},
		};
		const fetchStub = async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			const result = url.endsWith("/customData")
				? { customData: meta }
				: init.method === "GET"
					? { items: [] }
					: { id: "hook-1" };
			return new Response(
				JSON.stringify({ status: "SUCCESS", data: { result } }),
				{ status: 200 },
			);
		};
		const provider = await createRegistrarProvider({
			prisma: {
				auditLog: { create: vi.fn(async () => ({})) },
			} as unknown as AppPrismaClient,
			revealBitmovinAccount: async () => ({
				apiKey: "fake",
				tenantOrgId: null,
				resourceScopeVersion: "one",
			}),
			makeApi: () => new BitmovinApi({ apiKey: "fake", fetch: fetchStub }),
		})("account");
		await provider.createEncodingHeartbeat("enc", {
			name: "Bitmovin OVP reg",
			url: "https://receiver.invalid/hb/token",
			interval: 2,
			signature: { type: "HMAC", key: "secret" },
			customData: meta,
		});
		expect(JSON.parse(calls[0]?.init.body as string)).toMatchObject({
			interval: 2,
			customData: meta,
			method: "POST",
			insecureSsl: false,
			signature: { type: "HMAC", key: "secret" },
		});
		expect(calls[0]?.url).toMatch(/\/encodings\/enc\/live-encoding-heartbeat$/);
		expect(
			await provider.getEncodingHeartbeatCustomData("enc", "hook-1"),
		).toEqual(meta);
		await provider.listEncodingHeartbeats("enc");
		await provider.removeEncodingHeartbeat("enc", "hook-1");
		expect(calls[1]?.url).toMatch(
			/\/encodings\/enc\/live-encoding-heartbeat\/hook-1\/customData$/,
		);
		expect(calls[3]?.init.method).toBe("DELETE");
	});
	it("does not repeat the heartbeat POST on response loss", async () => {
		const lost = vi.fn(async () => {
			throw new Error("response lost");
		});
		await expect(
			registrarFetch(lost)(
				"https://api.bitmovin.com/v1/notifications/webhooks/encoding/encodings/enc/live-encoding-heartbeat",
				{ method: "POST" },
			),
		).rejects.toThrow("response lost");
		expect(lost).toHaveBeenCalledTimes(1);
	});
});

function fakeSdk() {
	const createByEncodingId = vi.fn(async () => ({ id: "wh-1" }));
	const deleteByEncodingIdAndWebhookId = vi.fn(async () => ({}));
	const heartbeatCreate = vi.fn(async () => ({ id: "hb-1" }));
	const heartbeatDelete = vi.fn(async () => ({}));
	const kind = () => ({ createByEncodingId, deleteByEncodingIdAndWebhookId });
	const api = {
		notifications: {
			webhooks: {
				encoding: {
					encodings: {
						...Object.fromEntries(
							WEBHOOK_REGISTRATION_KINDS.map((k) => [k, kind()]),
						),
						liveEncodingHeartbeat: {
							create: heartbeatCreate,
							createByEncodingId,
							deleteByWebhookId: heartbeatDelete,
						},
					},
				},
			},
		},
	} as unknown as BitmovinApi;
	return {
		api,
		createByEncodingId,
		deleteByEncodingIdAndWebhookId,
		heartbeatCreate,
		heartbeatDelete,
	};
}

describe("createRegistrarProvider", () => {
	const auditRows: Record<string, unknown>[] = [];
	const prisma = {
		auditLog: {
			create: async (args: { data: Record<string, unknown> }) => {
				auditRows.push(args.data);
				return args.data;
			},
		},
	} as unknown as AppPrismaClient;
	const reveal = vi.fn(async () => ({
		apiKey: "k",
		tenantOrgId: "org",
		resourceScopeVersion: "one",
	}));

	it("creates with url + HMAC signature, audits the call with the KEY redacted, under the registrar actor", async () => {
		auditRows.length = 0;
		const sdk = fakeSdk();
		const makeApi = vi.fn(() => sdk.api);
		const providerFor = createRegistrarProvider({
			prisma,
			revealBitmovinAccount: reveal,
			makeApi,
		});
		const provider = await providerFor("acct-1");
		expect(makeApi).toHaveBeenCalledWith({ apiKey: "k", tenantOrgId: "org" });
		const result = await provider.create("enc-1", "finished", {
			url: "https://x/api/webhooks/bitmovin/j/AAAAAAAAAAAAAAAAAAAAAA",
			signature: { type: "HMAC", key: "s3cret-key" },
		});
		expect(result).toEqual({ id: "wh-1" });
		expect(sdk.createByEncodingId).toHaveBeenCalledWith("enc-1", {
			method: "POST",
			insecureSsl: false,
			url: "https://x/api/webhooks/bitmovin/j/AAAAAAAAAAAAAAAAAAAAAA",
			signature: { type: "HMAC", key: "s3cret-key" },
		});
		expect(auditRows).toHaveLength(1);
		const row = auditRows[0] as Record<string, unknown>;
		expect(row.actor).toBe(WEBHOOK_REGISTRAR_ACTOR);
		expect(row.method).toBe("POST");
		expect(row.path).toBe(
			"/notifications/webhooks/encoding/encodings/enc-1/finished",
		);
		expect(JSON.stringify(row)).not.toContain("s3cret-key");
		expect(JSON.stringify(row)).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
	});

	it.each([
		"encoding",
		"heartbeat",
		"delete",
	] as const)("withholds nested exception text from the %s audit without changing propagation", async (operation) => {
		auditRows.length = 0;
		const sdk = fakeSdk();
		const canary = "SYNTHETIC_AUDIT_SECRET_CANARY";
		const failure = Object.assign(
			new Error(
				JSON.stringify({
					requestBody: JSON.stringify({
						signature: { key: canary },
						url: `https://example.invalid/${canary}`,
					}),
				}),
			),
			{ httpStatusCode: 409 },
		);
		sdk.createByEncodingId.mockRejectedValue(failure);
		sdk.heartbeatDelete.mockRejectedValue(failure);
		sdk.deleteByEncodingIdAndWebhookId.mockRejectedValue(failure);
		const provider = await createRegistrarProvider({
			prisma,
			revealBitmovinAccount: reveal,
			makeApi: () => sdk.api,
		})("acct-1");
		const payload = {
			url: `https://example.invalid/${canary}`,
			signature: { type: "HMAC" as const, key: canary },
		};
		const call =
			operation === "encoding"
				? provider.create("enc-1", "finished", payload)
				: operation === "heartbeat"
					? provider.removeHeartbeat("hb-old")
					: provider.remove("enc-1", "finished", "wh-1");
		await expect(call).rejects.toBe(failure);
		expect(auditRows).toHaveLength(1);
		expect(auditRows[0]).toMatchObject({
			statusCode: 409,
			error: "Webhook provider operation failed",
		});
		expect(JSON.stringify(auditRows)).not.toContain(canary);
	});

	it("remove treats a 404 as success and audits it; other errors propagate", async () => {
		auditRows.length = 0;
		const sdk = fakeSdk();
		sdk.deleteByEncodingIdAndWebhookId
			.mockRejectedValueOnce(
				Object.assign(new Error("not found"), { httpStatusCode: 404 }),
			)
			.mockRejectedValueOnce(
				Object.assign(new Error("boom"), { httpStatusCode: 500 }),
			);
		const provider = await createRegistrarProvider({
			prisma,
			revealBitmovinAccount: reveal,
			makeApi: () => sdk.api,
		})("acct-1");
		await expect(
			provider.remove("enc-1", "error", "wh-9"),
		).resolves.toBeUndefined();
		await expect(provider.remove("enc-1", "error", "wh-9")).rejects.toThrow(
			"boom",
		);
		expect(auditRows.map((r) => r.statusCode)).toEqual([404, 500]);
	});

	it("a create that returns no id is an error, not a silent ACTIVE row", async () => {
		const sdk = fakeSdk();
		sdk.createByEncodingId.mockResolvedValueOnce({} as { id: string });
		const provider = await createRegistrarProvider({
			prisma,
			revealBitmovinAccount: reveal,
			makeApi: () => sdk.api,
		})("acct-1");
		await expect(
			provider.create("enc-1", "finished", {
				url: "https://x/y",
				signature: { type: "HMAC", key: "k" },
			}),
		).rejects.toThrow(/no webhook id/);
	});

	it("has no account CREATE adapter and retains audited exact-ID retirement with 404 tolerance", async () => {
		auditRows.length = 0;
		const sdk = fakeSdk();
		const provider = await createRegistrarProvider({
			prisma,
			revealBitmovinAccount: reveal,
			makeApi: () => sdk.api,
		})("acct-1");
		expect("createHeartbeat" in provider).toBe(false);
		sdk.heartbeatDelete.mockRejectedValueOnce(
			Object.assign(new Error("gone"), { httpStatusCode: 404 }),
		);
		await expect(provider.removeHeartbeat("hb-old")).resolves.toBeUndefined();
		expect(sdk.heartbeatDelete).toHaveBeenCalledWith("hb-old");
		expect(sdk.heartbeatCreate).not.toHaveBeenCalled();
		expect(auditRows[0]).toMatchObject({ method: "DELETE", statusCode: 404 });
	});
});

describe("per-resource subscription wires with the real SDK", () => {
	const endpoint =
		"https://receiver.invalid/api/webhooks/bitmovin/j/AAAAAAAAAAAAAAAAAAAAAA";
	const payload = {
		url: endpoint,
		signature: { type: "HMAC" as const, key: "test-secret" },
	};
	function setup(fetchStub: typeof fetch) {
		const entries: unknown[] = [];
		const provider = createRegistrarProvider({
			prisma: {
				auditLog: {
					create: async ({ data }: { data: unknown }) => {
						entries.push(data);
					},
				},
			} as unknown as AppPrismaClient,
			revealBitmovinAccount: async () => ({
				apiKey: "fake",
				tenantOrgId: "unit-org",
				resourceScopeVersion: "one",
			}),
			makeApi: (options) =>
				new BitmovinApi({ ...options, fetch: options.fetch ?? fetchStub }),
		})("test-account");
		return { provider, entries };
	}
	const manifestHook = {
		id: "notification",
		type: "WEBHOOK",
		eventType: "MANIFEST_FINISHED",
		resourceId: "resource",
		resourceType: "NONE",
		customData: { secret: "test-secret", url: endpoint },
	};
	const missing = (code?: number, status = 404) =>
		Response.json(
			{ status: "ERROR", data: { code, message: "test-secret" } },
			{ status },
		);
	it.each([
		[
			"encodingStatusChanged",
			"/encodings/resource/encoding-status-changed",
			"/webhooks/encoding/encodings/encoding-status-changed/notification",
		],
		[
			"liveInputStreamChanged",
			"/encodings/resource/live-input-stream-changed",
			"/notification",
		],
		["manifestFinished", "/manifest/resource/finished", "/notification"],
		["manifestError", "/manifest/resource/error", "/notification"],
	] as const)("creates and deletes %s by the correct identifier without exposing the signing material", async (kind, creation, removal) => {
		const requests: { url: string; init: RequestInit }[] = [];
		const manifest = kind === "manifestFinished" || kind === "manifestError";
		const f = setup(async (url, init) => {
			requests.push({ url: new URL(String(url)).pathname, init: init ?? {} });
			const result =
				init?.method === "GET"
					? {
							...manifestHook,
							eventType:
								kind === "manifestFinished"
									? "MANIFEST_FINISHED"
									: "MANIFEST_ERROR",
						}
					: { id: "notification" };
			return Response.json({ status: "SUCCESS", data: { result } });
		});
		const api = await f.provider;
		const { id } = await api.create("resource", kind, payload);
		await api.remove("resource", kind, id);
		expect(requests.map(({ url, init }) => [url, init.method])).toEqual([
			[`/v1/notifications/webhooks/encoding${creation}`, "POST"],
			...(manifest ? [[`/v1/notifications${removal}`, "GET"]] : []),
			[`/v1/notifications${removal}`, "DELETE"],
		]);
		const body = JSON.parse(requests[0]?.init.body as string);
		expect(body).toMatchObject({
			...payload,
			method: "POST",
			insecureSsl: false,
		});
		if (kind === "liveInputStreamChanged") {
			expect(body.conditions).toStrictEqual({
				type: "CONDITION",
				attribute: "connection_status_just_changed",
				operator: "==",
				value: "true",
			});
		} else {
			expect(body).not.toHaveProperty("conditions");
		}
		expect(f.entries).toMatchObject(
			requests.map(({ url, init }) => ({
				method: init.method,
				path: url.slice(3),
				bitmovinAccountId: "test-account",
			})),
		);
		expect(JSON.stringify(f.entries)).not.toContain("test-secret");
		expect(JSON.stringify(f.entries)).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
	});
	it.each([
		{ id: "foreign" },
		{ type: "EMAIL" },
		{ resourceId: "foreign" },
		{ eventType: "MANIFEST_ERROR" },
		{ resourceId: undefined },
	])("refuses to delete a mismatched manifest notification %o", async (override) => {
		const fetch = vi.fn(async () =>
			Response.json({
				data: { result: { ...manifestHook, ...override } },
			}),
		);
		const f = setup(fetch);
		await expect(
			(await f.provider).remove("resource", "manifestFinished", "notification"),
		).rejects.toThrow("Manifest notification");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(f.entries).toMatchObject([{ method: "GET", statusCode: 200 }]);
		expect(JSON.stringify(f.entries)).not.toContain("test-secret");
	});
	it.each([
		[404, undefined],
		[404, 1002],
		[403, 1001],
		[503, 1001],
	])("retains the ID after ambiguous GET %i/%s", async (status, code) => {
		const fetch = vi.fn(async () => missing(code, status));
		const f = setup(fetch);
		await expect(
			(await f.provider).remove("resource", "manifestFinished", "notification"),
		).rejects.toThrow("Manifest notification");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(f.entries).toMatchObject([{ method: "GET", statusCode: status }]);
		expect(JSON.stringify(f.entries)).not.toContain("test-secret");
	});
	it.each([
		1, 2,
	])("stops after %i calls if the budget or claim runs out", async (limit) => {
		const f = setup(async (_url, init) =>
			init?.method === "DELETE"
				? missing(1001)
				: Response.json({ data: { result: manifestHook } }),
		);
		const api = await f.provider;
		let remaining = limit - 1;
		await expect(
			api.remove(
				"resource",
				"manifestFinished",
				"notification",
				() => remaining-- > 0,
			),
		).rejects.toThrow("Manifest notification");
		expect(f.entries).toEqual([
			expect.objectContaining({ method: "GET", statusCode: 200 }),
			...(limit === 2
				? [expect.objectContaining({ method: "DELETE", statusCode: 404 })]
				: []),
		]);
	});
	it.each([
		"GET",
		"DELETE",
	])("reconciles a lost manifest %s on the next pass instead of repeating it", async (lostMethod) => {
		const calls: string[] = [];
		const transport = registrarFetch(async (_url, init) => {
			const method = init?.method ?? "GET";
			calls.push(method);
			if (method === lostMethod) throw new Error("response lost");
			return Response.json({ data: { result: manifestHook } });
		});
		const f = setup(async (url, init) => transport(String(url), init));
		const api = await f.provider;
		await expect(
			api.remove("resource", "manifestFinished", "notification", () => true),
		).rejects.toThrow("Manifest notification");
		expect(calls).toEqual(lostMethod === "GET" ? ["GET"] : ["GET", "DELETE"]);
		expect(f.entries).toHaveLength(calls.length);
	});
	it("does not trust DELETE 404 until GET confirms absence, including on retry", async () => {
		let gone = false;
		const f = setup(async (_url, init) => {
			if (init?.method === "DELETE" || gone) return missing(1001);
			return Response.json({ data: { result: manifestHook } });
		});
		const api = await f.provider;
		const remove = () =>
			api.remove("resource", "manifestFinished", "notification");
		await expect(remove()).rejects.toThrow("Manifest notification");
		gone = true;
		await expect(remove()).resolves.toBeUndefined();
		expect(f.entries).toMatchObject([
			{ method: "GET", statusCode: 200 },
			{ method: "DELETE", statusCode: 404 },
			{ method: "GET", statusCode: 200 },
			{ method: "GET", statusCode: 404 },
		]);
		expect(JSON.stringify(f.entries)).not.toContain("test-secret");
	});
	it("rechecks ownership after an ambiguous DELETE response before retrying", async () => {
		let attempt = 0;
		const f = setup(async (_url, init) => {
			if (init?.method === "DELETE") {
				attempt++;
				return missing(1001, 503);
			}
			return Response.json({
				data: {
					result: {
						...manifestHook,
						resourceId: attempt ? "foreign" : "resource",
					},
				},
			});
		});
		const api = await f.provider;
		const remove = () =>
			api.remove("resource", "manifestFinished", "notification");
		await expect(remove()).rejects.toThrow("deletion unconfirmed");
		await expect(remove()).rejects.toThrow("ownership mismatch");
		expect(f.entries).toMatchObject([
			{ method: "GET", statusCode: 200 },
			{ method: "DELETE", statusCode: 503 },
			{ method: "GET", statusCode: 200 },
		]);
		expect(JSON.stringify(f.entries)).not.toContain("test-secret");
	});
	it.each([
		["finished", "finished"],
		["error", "error"],
		["transferError", "transfer-error"],
		["liveManifestReady", "live-manifest-ready"],
	] as const)("reconciles legacy %s by resource and URL and records the actual SDK paths", async (kind, suffix) => {
		const requests: string[] = [];
		const f = setup(async (url, init) => {
			requests.push(new URL(String(url)).pathname.slice(3));
			const result =
				init?.method === "GET"
					? {
							offset: 0,
							totalCount: 2,
							items: [
								{ id: "foreign", url: `${endpoint}other` },
								{ id: "owned", url: endpoint },
							],
						}
					: { id: "owned" };
			return Response.json({ status: "SUCCESS", data: { result } });
		});
		const api = await f.provider;
		await api.create("resource", kind, payload);
		expect(await api.findOwned("resource", kind, endpoint, () => true)).toEqual(
			["owned"],
		);
		await api.remove("resource", kind, "owned");
		const path = `/notifications/webhooks/encoding/encodings/resource/${suffix}`;
		expect(requests).toEqual([path, path, `${path}/owned`]);
		expect(f.entries.map((row) => (row as { path: string }).path)).toEqual(
			requests,
		);
		expect(JSON.stringify(f.entries)).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
	});
	it("never retries a lost creation blindly, even on the new manifest and input routes", async () => {
		for (const path of [
			"encodings/enc/live-input-stream-changed",
			"manifest/manifest-id/finished",
		]) {
			const lost = vi.fn(async () => {
				throw new Error("lost response");
			});
			await expect(
				registrarFetch(lost)(
					`https://api.bitmovin.com/v1/notifications/webhooks/encoding/${path}`,
					{ method: "POST" },
				),
			).rejects.toThrow("lost response");
			expect(lost).toHaveBeenCalledTimes(1);
		}
	});
	it("paginates legacy notifications only via the exact per-encoding route and rejects incomplete pages", async () => {
		const pages: number[] = [];
		let short = false;
		const f = setup(async (url) => {
			const route = new URL(String(url));
			expect(route.pathname).toBe(
				"/v1/notifications/webhooks/encoding/encodings/target/finished",
			);
			const offset = Number(route.searchParams.get("offset"));
			pages.push(offset);
			const totalCount = 10001;
			const items = Array.from(
				{ length: short ? 1 : Math.min(100, totalCount - offset) },
				(_, i) => ({
					id: `hook-${offset + i}`,
					url: offset + i === 10000 || short ? endpoint : "other",
				}),
			);
			return Response.json({ data: { result: { items, offset, totalCount } } });
		});
		const api = await f.provider;
		const partial = await api.findOwned(
			"target",
			"finished",
			endpoint,
			() => true,
		);
		expect(partial).toMatchObject({ resume: { offset: 10000 } });
		if (Array.isArray(partial)) throw new Error("Expected checkpoint");
		pages.length = 0;
		const checking = await api.findOwned(
			"target",
			"finished",
			endpoint,
			() => true,
			{ notificationCursor: partial.resume },
		);
		expect(checking).toMatchObject({ resume: { offset: 9800 } });
		if (Array.isArray(checking))
			throw new Error("Expected verification checkpoint");
		expect(pages).toHaveLength(100);
		expect(pages.slice(0, 3)).toEqual([9900, 10000, 0]);
		pages.length = 0;
		expect(
			await api.findOwned("target", "finished", endpoint, () => true, {
				notificationCursor: checking.resume,
			}),
		).toEqual(["hook-10000"]);
		expect(pages).toEqual([9700, 9800, 9900, 10000]);
		short = true;
		await expect(
			api.findOwned("target", "finished", endpoint, () => true),
		).rejects.toThrow("incomplete");
	});
	it("recovers a lost response by receiver, resource and event across pages including the SDK's unprojected URL", async () => {
		const ours = {
			id: "owned",
			type: "WEBHOOK",
			url: endpoint,
			resourceId: "target",
			eventType: "LIVE_INPUT_STREAM_CHANGED",
		};
		const transport = vi.fn(async (url: string, init: RequestInit) => {
			expect(init.method).toBe("GET");
			expect(new URL(url).pathname).toBe("/v1/notifications");
			const offset = Number(new URL(url).searchParams.get("offset"));
			const items =
				offset === 0
					? Array.from({ length: 100 }, (_, index) => ({
							...ours,
							id: `other-${index}`,
							url: `${endpoint}different`,
						}))
					: [
							{ ...ours, id: "other-encoding", resourceId: "other" },
							{ ...ours, id: "account", resourceId: null },
							{
								...ours,
								id: "other-kind",
								eventType: "ENCODING_STATUS_CHANGED",
							},
							{ ...ours, id: "email", type: "EMAIL" },
							ours,
						];
			return Response.json({
				status: "SUCCESS",
				data: { result: { totalCount: 105, offset, items } },
			});
		});
		vi.stubGlobal("fetch", transport);
		try {
			const f = setup(fetch);
			const api = await f.provider;
			const spend = vi.fn(() => true);
			expect(
				await api.findOwned(
					"target",
					"liveInputStreamChanged",
					endpoint,
					spend,
				),
			).toEqual(["owned"]);
			expect(spend).toHaveBeenCalledTimes(1);
			expect(transport).toHaveBeenCalledTimes(2);
			expect(f.entries).toHaveLength(1);
			expect(JSON.stringify(f.entries)).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
			await expect(
				api.findOwned(
					"target",
					"liveInputStreamChanged",
					endpoint,
					() => false,
				),
			).resolves.toMatchObject({ resume: { offset: 100 } });
			expect(transport).toHaveBeenCalledTimes(3);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it.each([
		"duplicate",
		"different-id",
		"stable",
	])("verifies every prior page of the 10,001-hook list before adoption (%s)", async (mode) => {
		let window = 0;
		const offsets: number[][] = [[], [], []];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				const offset = Number(new URL(url).searchParams.get("offset"));
				offsets[window]?.push(offset);
				const items = Array.from(
					{ length: Math.min(100, 10001 - offset) },
					(_, i) => {
						// The count, candidate page and previous boundary stay identical.
						const interior = window > 0 && offset + i === 1250;
						return {
							id:
								interior && mode === "different-id"
									? "replaced"
									: `hook-${offset + i}`,
							resourceId: "target",
							eventType: "MANIFEST_ERROR",
							type: "WEBHOOK",
							url:
								offset + i === 10000 || (interior && mode === "duplicate")
									? endpoint
									: "other",
						};
					},
				);
				return Response.json({
					data: { result: { totalCount: 10001, offset, items } },
				});
			}),
		);
		try {
			const api = await setup(fetch).provider;
			const scan = (notificationCursor?: unknown) =>
				api.findOwned("target", "manifestError", endpoint, () => true, {
					notificationCursor,
				});
			let result = await scan();
			expect(result).toMatchObject({ resume: { offset: 10000 } });
			while (!Array.isArray(result) && result.resume && window < 2) {
				expect(JSON.stringify(result)).not.toContain(endpoint);
				window++;
				result = await scan(result.resume);
			}
			expect(result).toEqual(
				mode === "stable" ? ["hook-10000"] : { resume: null },
			);
			expect(offsets.every((read) => read.length <= 100)).toBe(true);
			expect(offsets.slice(1).flat()).toContain(1200);
			if (mode === "stable") {
				expect(window).toBe(2);
				expect(new Set(offsets.slice(1).flat()).size).toBe(101);
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("resumes a 10,001-hook list at its verified boundary and restarts when that boundary changes", async () => {
		const seen: number[] = [];
		let changed = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				const offset = Number(new URL(url).searchParams.get("offset"));
				seen.push(offset);
				const items = Array.from(
					{ length: Math.min(100, 10001 - offset) },
					(_, i) => ({
						id:
							changed && offset === 9900 && i === 0
								? "changed"
								: `hook-${offset + i}`,
						resourceId: "target",
						eventType: "MANIFEST_ERROR",
						type: "WEBHOOK",
						url: offset + i === 10000 ? endpoint : "other",
					}),
				);
				return Response.json({
					data: { result: { totalCount: 10001, offset, items } },
				});
			}),
		);
		try {
			const f = setup(fetch);
			const api = await f.provider;
			const partial = await api.findOwned(
				"target",
				"manifestError",
				endpoint,
				() => true,
			);
			expect(partial).toMatchObject({ resume: { offset: 10000 } });
			if (Array.isArray(partial)) throw new Error("Expected checkpoint");
			expect(JSON.stringify(partial)).not.toContain(endpoint);
			const config = { notificationCursor: partial.resume };
			seen.length = 0;
			const checking = await api.findOwned(
				"target",
				"manifestError",
				endpoint,
				() => true,
				config,
			);
			expect(checking).toMatchObject({ resume: { offset: 9800 } });
			expect(seen.slice(0, 3)).toEqual([9900, 10000, 0]);
			changed = true;
			seen.length = 0;
			expect(
				await api.findOwned(
					"target",
					"manifestError",
					endpoint,
					() => true,
					config,
				),
			).toEqual({ resume: null });
			expect(seen).toEqual([9900]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it.each([
		"match",
		"moved",
		"count",
		"duplicate",
	])("resumes after the 40s sweep and revalidates the original candidate page (%s)", async (mode) => {
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		const seen: number[] = [];
		let resumed = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				const offset = Number(new URL(url).searchParams.get("offset"));
				seen.push(offset);
				if (!resumed) now += 21_000;
				const totalCount = resumed && mode === "count" ? 202 : 201;
				const items = Array.from(
					{ length: Math.min(100, totalCount - offset) },
					(_, i) => ({
						id: `hook-${offset + i}`,
						resourceId: "target",
						eventType: "MANIFEST_ERROR",
						type: "WEBHOOK",
						url:
							(offset + i === 1 && (!resumed || mode !== "moved")) ||
							(offset + i === 200 && mode === "duplicate")
								? endpoint
								: "other",
					}),
				);
				return Response.json({
					data: { result: { totalCount, offset, items } },
				});
			}),
		);
		try {
			const api = await setup(fetch).provider;
			const partial = await api.findOwned(
				"target",
				"manifestError",
				endpoint,
				() => true,
			);
			expect(partial).toMatchObject({ resume: { offset: 200, candidate: 0 } });
			if (Array.isArray(partial)) throw new Error("Expected checkpoint");
			expect(seen).toEqual([0, 100]);
			seen.length = 0;
			resumed = true;
			const result = await api.findOwned(
				"target",
				"manifestError",
				endpoint,
				() => true,
				{ notificationCursor: partial.resume },
			);
			if (mode === "match") {
				expect(result).toEqual(["hook-1"]);
				expect(seen).toEqual([100, 200, 0, 100, 200, 0]);
			} else expect(result).toEqual({ resume: null });
		} finally {
			clock.mockRestore();
			vi.unstubAllGlobals();
		}
	});
	it("preserves the second pass across repeated 40s sweep cutoffs", async () => {
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		const pages: number[] = [];
		const load = async (offset: number) => {
			pages.push(offset);
			now += 21_000;
			const items = Array.from(
				{ length: Math.min(100, 201 - offset) },
				(_, i) => ({
					id: `hook-${offset + i}`,
					url: i + offset === 1 ? endpoint : "other",
				}),
			);
			return { offset, totalCount: 201, items };
		};
		try {
			const scan = (notificationCursor?: unknown) =>
				scanWebhookPages(
					"resource",
					load,
					"target",
					"finished",
					endpoint,
					() => true,
					{ notificationCursor },
				);
			let result = await scan();
			for (let i = 0; i < 6 && !Array.isArray(result) && result.resume; i++)
				result = await scan(result.resume);
			expect(result).toEqual(["hook-1"]);
			expect(pages).toEqual([0, 100, 100, 200, 0, 100, 100, 200, 200, 0]);
		} finally {
			clock.mockRestore();
		}
	});
	it("distinguishes a complete heartbeat absence from ambiguous or changing pages", async () => {
		const scan = (urls: string[], countChanged = false) =>
			scanWebhookPages(
				"heartbeat",
				async (offset) => ({
					offset,
					totalCount: urls.length + (countChanged && offset > 0 ? 1 : 0),
					items: urls
						.slice(offset, offset + 100)
						.map((url, i) => ({ id: `hook-${offset + i}`, url })),
				}),
				"target",
				"liveEncodingHeartbeat",
				endpoint,
				() => true,
			);
		expect(await scan(["other"])).toEqual([]);
		expect(await scan(["other", endpoint])).toEqual(["hook-1"]);
		expect(await scan([endpoint, endpoint])).toEqual({ resume: null });
		expect(await scan(Array(101).fill("other"), true)).toEqual({
			resume: null,
		});
	});
	it("stops on a full final page when the provider reports the total count, even past page 40", async () => {
		const transport = vi.fn(async (url: string) => {
			const offset = Number(new URL(url).searchParams.get("offset"));
			const items = Array.from({ length: 100 }, (_, i) => ({
				id: `hook-${offset + i}`,
				resourceId: "target",
				eventType: "MANIFEST_ERROR",
				type: "WEBHOOK",
				url: offset + i === 4099 ? endpoint : "other",
			}));
			return Response.json({
				data: { result: { totalCount: 4100, offset, items } },
			});
		});
		vi.stubGlobal("fetch", transport);
		try {
			const f = setup(fetch);
			const api = await f.provider;
			const spend = vi.fn(() => true);
			expect(
				await api.findOwned("target", "manifestError", endpoint, spend),
			).toEqual(["hook-4099"]);
			expect(spend).toHaveBeenCalledTimes(40);
			expect(transport).toHaveBeenCalledTimes(41);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("treats missing destination evidence for the same event as ambiguous", async () => {
		const rows = [
			{
				id: "unknown",
				type: "WEBHOOK",
				eventType: "MANIFEST_ERROR",
				resourceId: "manifest",
			},
		];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ data: { result: { items: rows } } })),
		);
		try {
			const f = setup(fetch);
			const api = await f.provider;
			await expect(
				api.findOwned("manifest", "manifestError", endpoint, () => true),
			).rejects.toBeDefined();
			expect(JSON.stringify(f.entries)).not.toContain("AAAAAAAAAAAAAAAAAAAAAA");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
