import { heartbeatCustomData, type SecretCipher } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import type { BitmovinApi } from "../bitmovin/sdk-ctor";
import { encodingHeartbeatName } from "../webhooks/per-encoding-heartbeat";
import { RESET_ENCODING_ABSENT } from "./cleanup";
import { resetCleanupProvider } from "./provider";

async function fixture() {
	const hooks = {
		listByEncodingId: vi
			.fn()
			.mockResolvedValue({ items: [], offset: 0, totalCount: 0 }),
		deleteByEncodingIdAndWebhookId: vi.fn(),
		customdata: { getCustomDataByEncodingIdAndWebhookId: vi.fn() },
		list: vi.fn(),
		deleteByWebhookId: vi.fn(),
	};
	const keys = {
		list: vi.fn().mockResolvedValue({ items: [] }),
		delete: vi.fn(),
	};
	const encodings = {
		get: vi.fn().mockResolvedValue({
			id: "encoding",
			type: undefined as string | undefined,
		}),
		list: vi.fn().mockResolvedValue({ items: [] }),
		status: vi.fn().mockResolvedValue({ status: "FINISHED" }),
		stop: vi.fn(),
		live: { stop: vi.fn() },
	};
	const notifications = { get: vi.fn(), delete: vi.fn() };
	const api = {
		encoding: { encodings, live: { streamKeys: keys } },
		notifications: {
			...notifications,
			webhooks: {
				encoding: {
					encodings: { finished: hooks, liveEncodingHeartbeat: hooks },
				},
			},
		},
	} as unknown as BitmovinApi;
	const cipher = {
		decrypt: vi.fn().mockResolvedValue("secret"),
	} as unknown as SecretCipher;
	const provider = await resetCleanupProvider(
		cipher,
		() => api,
	)({ id: "account", encryptedApiKey: "encrypted", tenantOrgId: null });
	const hook = {
		id: "hook",
		scope: "j",
		encodingId: "encoding",
		accountId: "account",
		kind: "finished",
		providerWebhookId: null,
		url: null,
		tokenHash: null,
		configuration: {},
		status: "FAILED",
		claimedUntil: null,
	};
	return { provider, encodings, hooks, keys, hook, notifications };
}
it("retains legacy registrations whose captured source account predates the reset credential", async () => {
	const f = await fixture();
	for (const resourceAccount of [
		{ id: "account", version: "before" },
		{ id: "other", version: "one" },
		"conflict" as const,
	]) {
		const hook = {
			...f.hook,
			providerWebhookId: "old",
			status: "ACTIVE",
			resourceAccount,
		};
		expect(await f.provider.removeWebhook(hook)).toBe(false);
	}
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
});
it("stops live and VOD resources through their distinct provider endpoints", async () => {
	const f = await fixture();
	f.encodings.get.mockResolvedValue({ id: "encoding", type: "LIVE" });
	await f.provider.stop("encoding");
	expect(f.encodings.live.stop).toHaveBeenCalledWith("encoding");
	expect(f.encodings.stop).not.toHaveBeenCalled();
	f.encodings.get.mockResolvedValue({ id: "encoding", type: "VOD" });
	await f.provider.stop("encoding");
	expect(f.encodings.stop).toHaveBeenCalledWith("encoding");
	f.encodings.get.mockResolvedValue({ id: "encoding" });
	await expect(f.provider.stop("encoding")).rejects.toThrow("type unavailable");
	expect(f.encodings.stop).toHaveBeenCalledTimes(1);
	expect(f.encodings.live.stop).toHaveBeenCalledTimes(1);
});
it("rechecks current ownership after resolving the encoder type and before each key removal", async () => {
	const f = await fixture();
	let retained = false;
	f.encodings.get.mockImplementation(async () => {
		retained = true;
		return { id: "encoding", type: "VOD" };
	});
	const authorized = async (send: () => Promise<unknown>) => {
		if (retained) return false;
		await send();
		return true;
	};
	await f.provider.stop("encoding", authorized);
	expect(f.encodings.stop).not.toHaveBeenCalled();
	expect(f.encodings.live.stop).not.toHaveBeenCalled();
	retained = false;
	f.keys.list.mockResolvedValue({
		items: [
			{ id: "first", assignedEncodingId: "encoding" },
			{ id: "second", assignedEncodingId: "encoding" },
		],
	});
	f.keys.delete.mockImplementation(async () => {
		retained = true;
	});
	await f.provider.releaseTemporaryKeys("encoding", authorized);
	expect(f.keys.delete.mock.calls).toEqual([["first"]]);
});
it("bounds the native mutation at transport entry and never follows or retries a failed send", async () => {
	const cipher = {
		decrypt: async () => "fixture-only",
	} as unknown as SecretCipher;
	const provider = await resetCleanupProvider(cipher)({
		id: "test",
		encryptedApiKey: "fixture",
		tenantOrgId: null,
	});
	const transport = vi.fn(async (_url: string, init: RequestInit) => {
		if (init.method === "GET")
			return Response.json({
				data: { result: { id: "encoding", type: "VOD" } },
			});
		throw new Error("Test transport closed");
	});
	vi.stubGlobal("fetch", transport);
	try {
		const signal = AbortSignal.timeout(5_000);
		for (const deadline of [performance.now() - 1, performance.now() + 4_000]) {
			await expect(
				provider.stop("encoding", async (send) => {
					await send({ deadline, signal });
					return true;
				}),
			).rejects.toBeDefined();
		}
		const writes = transport.mock.calls.filter(
			([, init]) => init.method === "POST",
		);
		expect(writes).toHaveLength(1);
		expect(writes[0]?.[1]).toMatchObject({ signal, redirect: "error" });
	} finally {
		vi.unstubAllGlobals();
	}
});
const heartbeatConfig = {
	v: 1,
	mode: "PER_ENCODING",
	requestedEncoderVersion: "BETA",
	resolvedEncoderVersion: "3.0.0",
	intervalS: 20,
	registrationId: "a65fc906-7704-4fdd-b6bf-e1a69c50790a",
	channelId: "85741999-6bfd-4783-9bf6-7ac5f0c62f1d",
	runId: "5123a1bc-7f67-4325-9624-2d1a4b334bcb",
	createAttempted: true,
} as const;
it("settles only a proven unsent per-encoding heartbeat locally after the parent and credentials change", async () => {
	const f = await fixture();
	const hook = {
		...f.hook,
		scope: "hb",
		kind: "liveEncodingHeartbeat",
		status: "SKIPPED",
		resourceAccount: "conflict" as const,
		configuration: { ...heartbeatConfig, createAttempted: false },
	};
	expect(await f.provider.removeWebhook(hook)).toBe(true);
	expect(await f.provider.removeWebhook({ ...hook, status: "FAILED" })).toBe(
		true,
	);
	for (const patch of [
		{ claimedUntil: new Date().toISOString() },
		{ configuration: heartbeatConfig },
		{ configuration: { createAttempted: false } },
		{ url: "https://receiver/heartbeat" },
		{ encodingId: "account:old" },
		{ providerWebhookId: "known" },
		{ providerWebhookIds: ["known"] },
		{ status: "ACTIVE" },
	]) {
		expect(await f.provider.removeWebhook({ ...hook, ...patch })).toBe(false);
	}
	expect(f.hooks.listByEncodingId).not.toHaveBeenCalled();
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
});
const heartbeatDestination = {
	id: "new",
	name: encodingHeartbeatName(heartbeatConfig),
	interval: heartbeatConfig.intervalS,
	url: "https://receiver/heartbeat",
};
it.each([
	"registrationId",
	"channelId",
	"runId",
	"name",
	"interval",
	"malformed",
	"scope",
	"missing",
])("keeps a same-URL heartbeat unresolved when the %s identity check fails", async (field) => {
	const f = await fixture();
	const hook = {
		...f.hook,
		scope: "hb",
		kind: "liveEncodingHeartbeat",
		url: heartbeatDestination.url,
		providerWebhookId: "old",
		configuration: field === "malformed" ? {} : heartbeatConfig,
		...(field === "scope"
			? { resourceAccount: { id: "account", version: "stale" } }
			: {}),
	};
	const get = f.hooks.customdata.getCustomDataByEncodingIdAndWebhookId;
	const data = heartbeatCustomData(heartbeatConfig);
	get.mockResolvedValue({
		customData: { bitOvp: { ...data.bitOvp, [field]: "other" } },
	});
	if (field === "missing")
		get.mockRejectedValueOnce({ httpStatusCode: 404, errorCode: 1001 });
	f.hooks.listByEncodingId.mockResolvedValue({
		offset: 0,
		totalCount: 1,
		items: [
			{
				...heartbeatDestination,
				...(field === "name" || field === "interval"
					? { [field]: "other" }
					: {}),
				customData: data,
			},
		],
	});
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
	if (field === "scope")
		expect(f.hooks.listByEncodingId).not.toHaveBeenCalled();
	if (["registrationId", "channelId", "runId", "missing"].includes(field))
		expect(get).toHaveBeenCalledExactlyOnceWith("encoding", "new");
	else expect(get).not.toHaveBeenCalled();
});
it("keeps account heartbeat discovery separate from per-encoding metadata", async () => {
	const f = await fixture();
	f.hooks.list.mockResolvedValue({
		offset: 0,
		totalCount: 1,
		items: [{ id: "other", url: heartbeatDestination.url }],
	});
	const hook = {
		...f.hook,
		scope: "hb",
		kind: "liveEncodingHeartbeat",
		encodingId: "account:account",
		url: heartbeatDestination.url,
	};
	expect(await f.provider.removeWebhook(hook)).toEqual({
		discoveredWebhookId: "other",
	});
	expect(
		f.hooks.customdata.getCustomDataByEncodingIdAndWebhookId,
	).not.toHaveBeenCalled();
	expect(f.hooks.listByEncodingId).not.toHaveBeenCalled();
});
it("checks for a replacement heartbeat at the saved URL before accepting an old ID's 404", async () => {
	const f = await fixture();
	const hook = {
		...f.hook,
		scope: "hb",
		kind: "liveEncodingHeartbeat",
		url: heartbeatDestination.url,
		configuration: heartbeatConfig,
		providerWebhookId: "old",
	};
	const get = f.hooks.customdata.getCustomDataByEncodingIdAndWebhookId;
	get.mockResolvedValue({ customData: heartbeatCustomData(heartbeatConfig) });
	const list = f.hooks.listByEncodingId;
	const remove = f.hooks.deleteByEncodingIdAndWebhookId;
	list.mockResolvedValue({
		offset: 0,
		totalCount: 2,
		items: [heartbeatDestination, { id: "foreign", url: "https://elsewhere" }],
	});
	remove.mockRejectedValueOnce({ httpStatusCode: 404, errorCode: 1001 });
	expect(await f.provider.removeWebhook(hook)).toEqual({
		discoveredWebhookId: "new",
	});
	expect(get).toHaveBeenCalledExactlyOnceWith("encoding", "new");
	expect(remove).not.toHaveBeenCalled();
	expect(
		await f.provider.removeWebhook({
			...hook,
			providerWebhookIds: ["old", "new"],
		}),
	).toBe(true);
	expect(remove.mock.calls).toEqual([
		["encoding", "old"],
		["encoding", "new"],
	]);
	remove.mockClear();
	list.mockResolvedValue({
		offset: 0,
		totalCount: 2,
		items: [heartbeatDestination],
	});
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	expect(remove).not.toHaveBeenCalled();
	list.mockResolvedValue({
		offset: 0,
		totalCount: 1,
		items: [{ id: "foreign", url: "https://elsewhere" }],
	});
	expect(await f.provider.removeWebhook(hook)).toBe(true);
	expect(remove.mock.calls).toEqual([["encoding", "old"]]);
});
it("clears historical unknown hooks only after an empty list and terminal parent", async () => {
	const f = await fixture();
	await expect(f.provider.removeWebhook(f.hook)).resolves.toBe(true);
	f.encodings.status.mockResolvedValue({ status: "RUNNING" });
	await expect(f.provider.removeWebhook(f.hook)).resolves.toBe(false);
});
it("keeps account-local absence separate from a terminal encoder observation", async () => {
	const f = await fixture();
	const missing = { httpStatusCode: 404, errorCode: 1001 };
	f.encodings.get.mockRejectedValue(missing);
	f.encodings.status.mockRejectedValue(missing);
	expect(await f.provider.status("wrong-account-or-purged")).toBe(
		RESET_ENCODING_ABSENT,
	);
});
it("retains an in-flight create despite an empty list", async () => {
	const f = await fixture();
	await expect(
		f.provider.removeWebhook({
			...f.hook,
			claimedUntil: new Date().toISOString(),
		}),
	).resolves.toBe(false);
});
it("discovers only the exact URL and requires a recorded ID before deletion", async () => {
	const f = await fixture();
	f.hooks.listByEncodingId.mockResolvedValue({
		offset: 0,
		totalCount: 2,
		items: [
			{ id: "ours", url: "https://receiver/ours" },
			{ id: "theirs", url: "https://receiver/theirs" },
		],
	});
	await expect(
		f.provider.removeWebhook({ ...f.hook, url: "https://receiver/ours" }),
	).resolves.toEqual({ discoveredWebhookId: "ours" });
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
	expect(
		await f.provider.removeWebhook({ ...f.hook, providerWebhookId: "ours" }),
	).toBe(true);
	expect(f.hooks.deleteByEncodingIdAndWebhookId.mock.calls).toEqual([
		["encoding", "ours"],
	]);
});
it("does not accept unauthenticated or nonspecific 404 as resource absence", async () => {
	const f = await fixture();
	f.encodings.status.mockRejectedValue({ httpStatusCode: 404 });
	await expect(f.provider.status("encoding")).rejects.toEqual({
		httpStatusCode: 404,
	});
	f.encodings.status.mockRejectedValue({
		httpStatusCode: 404,
		errorCode: 1001,
	});
	f.encodings.get.mockRejectedValue({ httpStatusCode: 404, errorCode: 1001 });
	f.encodings.list.mockRejectedValue({ httpStatusCode: 401 });
	await expect(f.provider.status("encoding")).rejects.toEqual({
		httpStatusCode: 401,
	});
});
it("releases only temporary keys assigned to the selected encoding", async () => {
	const f = await fixture();
	f.keys.list.mockResolvedValue({
		items: [
			{ id: "ours", assignedEncodingId: "encoding" },
			{ id: "theirs", assignedEncodingId: "other" },
		],
	});
	await f.provider.releaseTemporaryKeys("encoding");
	expect(f.keys.list).toHaveBeenCalledWith({
		type: "TEMPORARY",
		offset: 0,
		limit: 100,
	});
	expect(f.keys.delete.mock.calls).toEqual([["ours"]]);
});

it.each([
	["liveInputStreamChanged", "/notifications/ours"],
	[
		"encodingStatusChanged",
		"/notifications/webhooks/encoding/encodings/encoding-status-changed/ours",
	],
	["manifestFinished", "/notifications/ours"],
	["manifestError", "/notifications/ours"],
] as const)("cleans up %s only for the stored account and with the captured notification ID", async (kind, expected) => {
	const f = await fixture();
	const transport = vi.fn(async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe(`/v1${expected}`);
		if (init.method === "GET") {
			return Response.json({
				data: {
					result: {
						id: "ours",
						type: "WEBHOOK",
						resourceId: "encoding",
						eventType:
							kind === "manifestFinished"
								? "MANIFEST_FINISHED"
								: "MANIFEST_ERROR",
						resourceType: "NONE",
					},
				},
			});
		}
		return Response.json({ data: { result: { id: "ours" } } });
	});
	const cipher = { decrypt: async () => "fake" } as unknown as SecretCipher;
	const provider = await resetCleanupProvider(cipher)({
		id: "account",
		tenantOrgId: null,
		encryptedApiKey: "fixture",
	});
	vi.stubGlobal("fetch", transport);
	try {
		const hook = { ...f.hook, kind, providerWebhookId: "ours" };
		expect(
			await provider.removeWebhook({ ...hook, accountId: "another-account" }),
		).toBe(false);
		expect(await provider.removeWebhook({ ...hook, scope: "hb" })).toBe(false);
		expect(transport).not.toHaveBeenCalled();
		expect(await provider.removeWebhook(hook)).toBe(true);
		expect(transport.mock.calls.map(([, init]) => init.method)).toEqual(
			kind === "manifestFinished" || kind === "manifestError"
				? ["GET", "DELETE"]
				: ["DELETE"],
		);
	} finally {
		vi.unstubAllGlobals();
	}
});
it("retains manifest reset evidence when lookup or DELETE is ambiguous and retries by ID", async () => {
	const f = await fixture();
	const hook = { ...f.hook, kind: "manifestError", providerWebhookId: "ours" };
	const remote = {
		id: "ours",
		type: "WEBHOOK",
		resourceId: "encoding",
		eventType: "MANIFEST_ERROR",
	};
	const missing = { httpStatusCode: 404, errorCode: 1001 };
	const remove = () => f.provider.removeWebhook(hook);
	const { get, delete: removeNotification } = f.notifications;
	for (const mismatch of [
		{ id: "another" },
		{ type: "EMAIL" },
		{ resourceId: "another" },
		{ eventType: "MANIFEST_FINISHED" },
	]) {
		get.mockResolvedValueOnce({ ...remote, ...mismatch });
		await expect(remove()).rejects.toThrow("Manifest notification");
	}
	for (const error of [
		{ httpStatusCode: 404 },
		{ httpStatusCode: 503, errorCode: 1001 },
	]) {
		get.mockRejectedValueOnce(error);
		await expect(remove()).rejects.toThrow("Manifest notification");
	}
	expect(removeNotification).not.toHaveBeenCalled();
	get.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote);
	removeNotification.mockRejectedValueOnce(missing);
	await expect(remove()).rejects.toThrow("Manifest notification");
	get.mockResolvedValueOnce(remote).mockRejectedValueOnce(missing);
	removeNotification.mockRejectedValueOnce(missing);
	await expect(remove()).resolves.toBe(true);
	get.mockRejectedValueOnce(missing);
	await expect(remove()).resolves.toBe(true);
	expect(removeNotification.mock.calls).toEqual([["ours"], ["ours"]]);
});
it.each([
	"DELETED",
	"SKIPPED",
])("does not delete a retired ID when a legacy %s rotation crashed during CREATE", async (status) => {
	const f = await fixture();
	const hook = {
		...f.hook,
		status,
		providerWebhookId: "retired",
		url: "https://receiver/new",
		configuration: { createAttempted: true },
		claimedUntil: new Date(0).toISOString(),
	};
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	f.hooks.listByEncodingId.mockResolvedValue({
		offset: 0,
		totalCount: 1,
		items: [{ id: "replacement", url: hook.url }],
	});
	expect(await f.provider.removeWebhook(hook)).toEqual({
		discoveredWebhookId: "replacement",
	});
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
	expect(
		await f.provider.removeWebhook({
			...hook,
			providerWebhookId: "replacement",
			providerWebhookIds: ["replacement"],
		}),
	).toBe(true);
	expect(f.hooks.deleteByEncodingIdAndWebhookId.mock.calls).toEqual([
		["encoding", "replacement"],
	]);
});
it("keeps a possible lost legacy POST unresolved after a negative lookup, even if its encoder finished", async () => {
	const f = await fixture();
	const hook = {
		...f.hook,
		url: "https://receiver/ours",
		configuration: { createAttempted: true },
	};
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	expect(f.encodings.status).not.toHaveBeenCalled();
	f.hooks.listByEncodingId.mockResolvedValue({
		offset: 0,
		totalCount: 2,
		items: [
			{ id: "one", url: hook.url },
			{ id: "two", url: hook.url },
		],
	});
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
	f.hooks.listByEncodingId.mockResolvedValue({
		offset: 0,
		totalCount: 1,
		items: [{ id: "one", url: hook.url }],
	});
	expect(await f.provider.removeWebhook(hook)).toEqual({
		discoveredWebhookId: "one",
	});
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
	expect(
		await f.provider.removeWebhook({
			...hook,
			providerWebhookId: "one",
			providerWebhookIds: ["one"],
		}),
	).toBe(true);
	expect(f.hooks.deleteByEncodingIdAndWebhookId.mock.calls).toEqual([
		["encoding", "one"],
	]);
});
it("never deletes with different credential scope and skips a proven unsent registration locally", async () => {
	const f = await fixture();
	const hook = {
		...f.hook,
		kind: "manifestFinished",
		configuration: { createAttempted: true, resourceScopeVersion: "prior" },
		providerWebhookId: "owned",
	};
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	expect(
		await f.provider.removeWebhook({
			...hook,
			providerWebhookId: null,
			url: "https://receiver/ours",
			configuration: { createAttempted: false },
			resourceAccount: { id: "account", version: "prior" },
		}),
	).toBe(true);
	expect(
		await f.provider.removeWebhook({
			...f.hook,
			status: "SKIPPED",
			resourceAccount: { id: "account", version: "prior" },
		}),
	).toBe(true);
	expect(f.hooks.listByEncodingId).not.toHaveBeenCalled();
});
it("checks all notification identity fields before removing ambiguous live input registrations", async () => {
	const f = await fixture();
	const ourUrl = "https://example.invalid/api/webhooks/bitmovin/j/test";
	let count = 0;
	const transport = vi.fn(async (url: string, init: RequestInit) => {
		if (init.method === "GET") {
			const ours = {
				id: "ours",
				resourceId: "encoding",
				eventType: "LIVE_INPUT_STREAM_CHANGED",
				type: "WEBHOOK",
				url: ourUrl,
			};
			const items = [
				{ ...ours, id: "remote", url: "https://example.invalid/other" },
				{ ...ours, id: "other-type", eventType: "ENCODING_STATUS_CHANGED" },
				{ ...ours, id: "neighbour", resourceId: "other" },
				...(count > 0 ? [ours] : []),
				...(count > 1 ? [{ ...ours, id: "duplicate" }] : []),
			];
			return Response.json({
				data: { result: { items, totalCount: items.length, offset: 0 } },
			});
		}
		expect(new URL(url).pathname).toBe("/v1/notifications/ours");
		return Response.json({ data: { result: { id: "ours" } } });
	});
	const cipher = { decrypt: async () => "fake" } as unknown as SecretCipher;
	const provider = await resetCleanupProvider(cipher)({
		id: "account",
		tenantOrgId: null,
		encryptedApiKey: "fixture",
	});
	vi.stubGlobal("fetch", transport);
	try {
		const hook = { ...f.hook, kind: "liveInputStreamChanged", url: ourUrl };
		expect(
			await provider.removeWebhook({
				...hook,
				claimedUntil: new Date().toISOString(),
			}),
		).toBe(false);
		expect(transport).toHaveBeenCalledTimes(1);
		expect(await provider.removeWebhook(hook)).toBe(false);
		count = 2;
		expect(await provider.removeWebhook(hook)).toBe(false);
		expect(
			transport.mock.calls.every(([, init]) => init.method === "GET"),
		).toBe(true);
		count = 1;
		expect(await provider.removeWebhook(hook)).toEqual({
			discoveredWebhookId: "ours",
		});
		expect(
			transport.mock.calls.every(([, init]) => init.method === "GET"),
		).toBe(true);
		expect(
			await provider.removeWebhook({ ...hook, providerWebhookId: "ours" }),
		).toBe(true);
		expect(transport).toHaveBeenCalledTimes(5);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("requires complete, consistent legacy pagination and fully identified results", async () => {
	const f = await fixture();
	const url = "https://receiver/ours";
	const item = { id: "one", url };
	const hook = { ...f.hook, url, configuration: { createAttempted: true } };
	for (const page of [
		{ offset: 1, totalCount: 1, items: [item] },
		{ offset: 0, totalCount: 2, items: [item] },
		{ offset: 0, totalCount: 0, items: [item] },
		{ offset: 0, totalCount: 2, items: [item, { id: "other" }] },
		{ offset: 0, totalCount: 2, items: [item, { url }] },
		{ offset: 0, totalCount: 2, items: [item, { id: "other", url: "  " }] },
		{ offset: 0, items: [item] },
		{ totalCount: 1, items: [item] },
	]) {
		f.hooks.listByEncodingId.mockResolvedValueOnce(page);
		expect(await f.provider.removeWebhook(hook)).toBe(false);
	}
	const items = Array.from({ length: 100 }, (_, i) =>
		i ? { id: `other-${i}`, url: `other-${i}` } : item,
	);
	f.hooks.listByEncodingId
		.mockResolvedValueOnce({ offset: 0, totalCount: 102, items })
		.mockResolvedValueOnce({
			offset: 100,
			totalCount: 101,
			items: [{ id: "last", url: "other" }],
		});
	expect(await f.provider.removeWebhook(hook)).toBe(false);
	f.hooks.listByEncodingId.mockResolvedValueOnce({
		offset: 0,
		totalCount: 100,
		items,
	});
	expect(await f.provider.removeWebhook(hook)).toEqual({
		discoveredWebhookId: "one",
	});
	expect(f.hooks.deleteByEncodingIdAndWebhookId).not.toHaveBeenCalled();
});
