import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { createSubmissionClient } from "./creation-submission";
import { canonicalCreateRequestJson } from "./creation-submission-contract";
import { sha256 } from "./creation-submission-digest";

const send = vi.fn();
const scope = ["org", "user", "vod", "wizard"];
const body = {
	plan: { name: "Job", accountId: "account-a", secret: "SECRET" },
};
const client = (identity = scope) =>
	createSubmissionClient(identity, { storage: sessionStorage, send });
const request = (index = 0) => send.mock.calls[index]?.[1] as RequestInit;
const key = (index = 0) =>
	new Headers(request(index).headers).get("Idempotency-Key");

beforeEach(() => {
	vi.stubGlobal("crypto", webcrypto);
	sessionStorage.clear();
	vi.clearAllMocks();
	send.mockRejectedValue(new Error("response lost"));
});

const studio = ["org", "user", "live", "wizard:studio"];
// Recreate the stored receipt schema before Live lookups were supported.
function downgradeReceipts() {
	const storageKey = sessionStorage.key(0);
	if (!storageKey) throw new Error("Missing receipt");
	const state = JSON.parse(sessionStorage.getItem(storageKey) || "");
	for (const item of state.pending) {
		delete item.currentLiveReceipt;
		delete item.reservedDigest;
	}
	sessionStorage.setItem(storageKey, JSON.stringify(state));
}
const studioSubmit = { reservedLive: true, currentLiveWizard: true } as const;
const channel = { id: "febaf8de-8eae-4e20-908b-dd31a405766b" };

it.each([
	"wizard:new",
	"template:123:1",
])("recovers only the previous Live request when the key becomes busy (%s)", async (context) => {
	const reload = () => client(["org", "user", "live", context]);
	await expect(
		reload().submit(
			body,
			({ nonce }) => ({ plan: { ...body.plan, nonce } }),
			studioSubmit,
		),
	).rejects.toThrow("response lost");
	expect(reload().needsReservationLookup()).toBe(true);
	expect(client().needsReservationLookup()).toBe(false);
	expect(JSON.stringify(sessionStorage)).not.toContain("SECRET");
	await expect(
		reload().submit({ plan: { name: "different" } }),
	).rejects.toThrow("pendingReservation");
	expect(send).toHaveBeenCalledTimes(1);
	send.mockResolvedValueOnce(channel);
	expect(await reload().recoverReservedLive()).toEqual(channel);
	expect(key(1)).toBe(key(0));
	const wire = JSON.parse(request(1).body as string);
	expect(wire).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
	});
	expect(reload().needsReservationLookup()).toBe(false);
	expect(sessionStorage.length).toBe(0);
});
it("can recover an assigned key after a receipt miss raced the original commit", async () => {
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	send.mockRejectedValueOnce(
		new ApiError(404, "pending", { code: "CREATE_REQUEST_NOT_FOUND" }),
	);
	await expect(client(studio).recoverReservedLive()).rejects.toThrow(
		"pendingReservation",
	);
	expect(client(studio).hasReservationReceipt()).toBe(true);
	expect(client(studio).needsReservationLookup()).toBe(false);
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).recoverReservedLive()).toEqual(channel);
	expect(request(1).body).toEqual(request(2).body);
	expect(key(0)).toEqual(key(2));
	expect(
		send.mock.calls.filter(([, options]) => JSON.parse(options.body).plan),
	).toHaveLength(1);
	expect(client(studio).hasReservationReceipt()).toBe(false);
});
it("does not rotate an uncertain reservation after a missing receipt", async () => {
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	send.mockRejectedValueOnce(
		new ApiError(404, "pending", { code: "CREATE_REQUEST_NOT_FOUND" }),
	);
	await expect(client(studio).recoverReservedLive()).rejects.toThrow(
		"pendingReservation",
	);
	await expect(
		client(studio).submit({ plan: {} }, undefined, studioSubmit),
	).rejects.toThrow("pendingReservation");
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).submit(body, undefined, studioSubmit)).toEqual(
		channel,
	);
	expect(key(2)).toBe(key(0));
	expect(request(2).body).toBe(request(0).body);
});
it.each([
	"lookup",
	"retry",
] as const)("keeps a confirmed deleted %s spent but allows edited input", async (action) => {
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	const original = key();
	if (action === "retry") {
		send.mockRejectedValueOnce(
			new ApiError(404, "pending", { code: "CREATE_REQUEST_NOT_FOUND" }),
		);
		await expect(client(studio).recoverReservedLive()).rejects.toThrow(
			"pendingReservation",
		);
	}
	send.mockRejectedValueOnce(
		new ApiError(410, "deleted", { code: "CREATE_REQUEST_GONE" }),
	);
	await expect(
		action === "lookup"
			? client(studio).recoverReservedLive()
			: client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("removedReceipt");
	expect(client(studio).hasReservationReceipt()).toBe(false);
	expect(key(send.mock.calls.length - 1)).toBe(original);
	expect(JSON.stringify(sessionStorage)).toContain(original);
	expect(JSON.stringify(sessionStorage)).not.toContain("SECRET");
	const count = send.mock.calls.length;
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("removedReceipt");
	expect(send).toHaveBeenCalledTimes(count);
	send.mockResolvedValueOnce(channel);
	expect(
		await client(studio).submit(
			{ plan: { name: "Edited" } },
			undefined,
			studioSubmit,
		),
	).toEqual(channel);
	expect(key(count)).not.toBe(original);
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("removedReceipt");
});

it("retires the recovered base before a delayed POST settles, retaining the next request on reload", async () => {
	let complete!: (value: unknown) => void;
	send.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				complete = resolve;
			}),
	);
	const delayed = client(studio).submit(body, undefined, studioSubmit);
	await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).recoverReservedLive()).toEqual(channel);
	// Same persistent storage, fresh in-memory flight map after a reload.
	const reloaded = createSubmissionClient(studio, {
		storage: {
			getItem: (key) => sessionStorage.getItem(key),
			setItem: (key, value) => sessionStorage.setItem(key, value),
			removeItem: (key) => sessionStorage.removeItem(key),
		},
		send,
	});
	await expect(reloaded.submit(body, undefined, studioSubmit)).rejects.toThrow(
		"response lost",
	);
	complete(channel);
	await delayed;
	expect(key(1)).toEqual(key(0));
	expect(key(2)).not.toEqual(key(0));
	expect(reloaded.needsReservationLookup()).toBe(true);
	send.mockResolvedValueOnce({ id: crypto.randomUUID() });
	await reloaded.recoverReservedLive();
	expect(key(3)).toEqual(key(2));
});

it("retires a recovered creation base even if a spent receipt remains", async () => {
	const next = { plan: { name: "Other channel" } };
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	send.mockRejectedValueOnce(
		new ApiError(410, "deleted", { code: "CREATE_REQUEST_GONE" }),
	);
	await expect(client(studio).recoverReservedLive()).rejects.toThrow(
		"removedReceipt",
	);
	await expect(
		client(studio).submit(next, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).recoverReservedLive()).toEqual(channel);
	expect(key(3)).toBe(key(2));
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("removedReceipt");
	send.mockResolvedValueOnce({ id: crypto.randomUUID() });
	await client(studio).submit(next, undefined, studioSubmit);
	expect(request(4).body).toBe(request(2).body);
	expect(key(4)).not.toBe(key(2));
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("removedReceipt");
	expect(send).toHaveBeenCalledTimes(5);
});

it("keeps an ambiguous reservation if status and deletion evidence do not both match", async () => {
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	for (const error of [
		new ApiError(410, "other"),
		new ApiError(503, "retry", { code: "CREATE_REQUEST_GONE" }),
	]) {
		send.mockRejectedValueOnce(error);
		await expect(client(studio).recoverReservedLive()).rejects.toBe(error);
		expect(client(studio).needsReservationLookup()).toBe(true);
	}
});

it("will not convert a stale relay inspection to a create, or a stale create to a second launch", async () => {
	const reload = () => client(["org", "user", "live", "template:relay:1"]);
	const previous = { name: "legacy", prefixTemplate: "earlier/{uuid}" };
	const render = () => body;
	const create = { dedicatedRelay: "launch" } as const;
	await expect(reload().submit(previous, render)).rejects.toThrow(
		"response lost",
	);
	downgradeReceipts();
	expect(reload().hasLegacyLiveReceipt()).toBe(true);
	await expect(
		reload().submit({ ...previous, prefixTemplate: "another" }, render, create),
	).rejects.toThrow("legacyRelay");
	await expect(reload().submit(previous, render, create)).rejects.toThrow(
		"legacyRelay",
	);
	expect(send).toHaveBeenCalledTimes(1);
	send.mockResolvedValueOnce(channel);
	expect(await reload().recoverReservedLive(previous, render)).toEqual(channel);
	expect(key(1)).toEqual(key(0));
	expect(JSON.parse(String(request(1).body))).toMatchObject({
		mode: "inspectLiveCreation",
	});
	await expect(reload().recoverReservedLive(previous, render)).rejects.toThrow(
		"legacyRelay",
	);
	expect(send).toHaveBeenCalledTimes(2);
	await expect(reload().submit(previous, render, create)).rejects.toThrow(
		"response lost",
	);
	expect(reload().hasLegacyLiveReceipt()).toBe(false);
});

it.each([
	409, 422, 503,
])("allows a separate relay only for a rejected retry and a distinct wire (%i)", async (status) => {
	const reload = () => client(["org", "user", "live", "template:relay:1"]);
	const old = { name: "original", prefixTemplate: "custom" };
	const root = () => ({ plan: { name: old.name, path: "/" } });
	const changed = () => ({ plan: { name: "edited", path: "/" } });
	const separate = { dedicatedRelay: "separate" } as const;
	await expect(reload().submit(old, () => body)).rejects.toThrow(
		"response lost",
	);
	downgradeReceipts();
	send.mockRejectedValueOnce(
		new ApiError(404, "pending", { code: "CREATE_REQUEST_NOT_FOUND" }),
	);
	await expect(reload().recoverReservedLive(old, () => body)).rejects.toThrow(
		"pendingReservation",
	);
	send.mockRejectedValueOnce(new ApiError(status, "rejected"));
	await expect(
		reload().submit(old, root, { dedicatedRelay: "retry" }),
	).rejects.toThrow("rejected");
	expect(reload().canStartSeparateRelay()).toBe(status === 422);
	await expect(
		reload().submit({ ...old, prefixTemplate: "default" }, root, separate),
	).rejects.toThrow("legacyRelay");
	expect(send).toHaveBeenCalledTimes(3);
	if (status === 422) {
		send.mockResolvedValueOnce(channel);
		expect(
			await reload().submit({ name: "edited" }, changed, separate),
		).toEqual(channel);
		expect(key(3)).not.toEqual(key(0));
	} else
		await expect(
			reload().submit({ name: "edited" }, changed, separate),
		).rejects.toThrow("legacyRelay");
	send.mockResolvedValueOnce(channel);
	expect(await reload().recoverReservedLive(old, () => body)).toEqual(channel);
	expect(key(send.mock.calls.length - 1)).toBe(key(0));
});

it("can inspect a lost corrected relay retry without losing the pre-upgrade receipt", async () => {
	const reload = () => client(["org", "user", "live", "template:relay:1"]);
	const retry = { dedicatedRelay: "retry", reservedLive: true } as const;
	const previous = { name: "example", prefixTemplate: "old/{uuid}" };
	const original = () => ({ plan: { path: "old/" } });
	const corrected = () => ({ plan: { path: "/" } });
	await expect(reload().submit(previous, original)).rejects.toThrow(
		"response lost",
	);
	downgradeReceipts();
	await expect(reload().submit(previous, corrected, retry)).rejects.toThrow(
		"legacyRelay",
	);
	send.mockRejectedValueOnce(
		new ApiError(404, "missing", { code: "CREATE_REQUEST_NOT_FOUND" }),
	);
	await expect(
		reload().recoverReservedLive(previous, original),
	).rejects.toThrow("pendingReservation");
	expect(reload().canRetryLegacyRelay()).toBe(true);
	await expect(
		reload().submit({ ...previous, name: "edited" }, corrected, retry),
	).rejects.toThrow("legacyRelay");
	await expect(reload().submit(previous, corrected, retry)).rejects.toThrow(
		"response lost",
	);
	expect(reload().canRetryLegacyRelay()).toBe(false);
	expect(reload().hasLegacyLiveReceipt()).toBe(true);
	expect(JSON.parse(String(request(2).body))).toEqual(corrected());
	send
		.mockRejectedValueOnce(
			new ApiError(409, "conflict", { code: "CREATE_REQUEST_CONFLICT" }),
		)
		.mockResolvedValueOnce(channel);
	expect(await reload().recoverReservedLive(previous, original)).toEqual(
		channel,
	);
	expect(request(3).body).toEqual(request(1).body);
	expect(JSON.parse(String(request(4).body))).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: await sha256(canonicalCreateRequestJson(corrected())),
	});
	for (let i = 1; i < 5; i++) expect(key(i)).toBe(key(0));
	await expect(reload().submit(previous, corrected, retry)).rejects.toThrow(
		"legacyRelay",
	);
	expect(send).toHaveBeenCalledTimes(5);
});

it("recovers a single pre-upgrade wizard receipt without resending or restoring its draft", async () => {
	await expect(
		client(studio).submit(body, undefined, { currentLiveWizard: true }),
	).rejects.toThrow("response lost");
	downgradeReceipts();
	expect(client(studio).hasLegacyLiveReceipt()).toBe(true);
	expect(client(studio).hasReservationReceipt()).toBe(false);
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).recoverReservedLive()).toEqual(channel);
	expect(key(1)).toBe(key(0));
	expect(JSON.parse(String(request(1).body))).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: await sha256(canonicalCreateRequestJson(body)),
	});
	expect(client(studio).hasLegacyLiveReceipt()).toBe(false);
});

it("requires an exact legacy intent among multiple drafts, using the original wire digest even with numeric keys", async () => {
	const old = { plan: { name: "original", "10": 1, "2": 2 } };
	for (const request of [body, old])
		await expect(
			client(studio).submit(request, undefined, { currentLiveWizard: true }),
		).rejects.toThrow("response lost");
	downgradeReceipts();
	await expect(client(studio).recoverReservedLive()).rejects.toThrow(
		"pendingReservation",
	);
	await expect(
		client(studio).recoverReservedLive({ plan: { name: "other" } }),
	).rejects.toThrow("pendingReservation");
	expect(send).toHaveBeenCalledTimes(2);
	send.mockResolvedValueOnce(channel);
	expect(
		await client(studio).recoverReservedLive(
			{ plan: { name: "equivalent" } },
			undefined,
			old,
		),
	).toEqual({ ...channel, matchesLegacyWizard: true });
	expect(key(2)).toBe(key(1));
	expect(JSON.parse(String(request(2).body))).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: await sha256(canonicalCreateRequestJson(old)),
	});
	expect(client(studio).hasLegacyLiveReceipt()).toBe(true);
});

it("binds an old wire digest to an equivalent wizard request only after the server confirms it", async () => {
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("response lost");
	const slot = sessionStorage.key(0);
	if (!slot) throw new Error("Missing receipt");
	const saved = JSON.parse(sessionStorage.getItem(slot) || "");
	delete saved.pending[0].currentLiveReceipt;
	sessionStorage.setItem(slot, JSON.stringify(saved));
	send.mockResolvedValueOnce(channel);
	const result = await client(studio).recoverReservedLive(
		{ plan: { name: "equivalent" } },
		undefined,
		body,
	);
	expect(result).toEqual({ ...channel, matchesLegacyWizard: true });
	expect(key(1)).toBe(key(0));
	expect(JSON.parse(String(request(1).body))).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: saved.pending[0].reservedDigest,
	});
});

it("preserves only the submitted parent and draft digest through a missed lookup and a retry", async () => {
	const metadata = {
		generatedParent: `live/${channel.id}`,
		draftDigest: "a".repeat(64),
	};
	await expect(
		client(studio).submit(body, undefined, { ...studioSubmit, ...metadata }),
	).rejects.toThrow("response lost");
	send.mockRejectedValueOnce(
		new ApiError(404, "pending", { code: "CREATE_REQUEST_NOT_FOUND" }),
	);
	await expect(client(studio).recoverReservedLive()).rejects.toThrow(
		"pendingReservation",
	);
	await expect(
		client(studio).submit(body, undefined, {
			...studioSubmit,
			generatedParent: `live/${crypto.randomUUID()}`,
			draftDigest: "b".repeat(64),
		}),
	).rejects.toThrow("response lost");
	expect(key(2)).toBe(key(0));
	expect(JSON.stringify(sessionStorage)).not.toContain("SECRET");
	send.mockResolvedValueOnce(channel);
	expect(await client(studio).recoverReservedLive()).toEqual({
		...channel,
		...metadata,
	});
	expect(sessionStorage.length).toBe(0);
});
it.each([
	{ generatedParent: "live/SECRET" },
	{ generatedParent: `live/${channel.id}/SECRET` },
	{ draftDigest: "SECRET" },
])("never stores arbitrary Live draft metadata %p", async (invalid) => {
	await expect(
		client(studio).submit(body, undefined, { ...studioSubmit, ...invalid }),
	).rejects.toThrow("storage");
	expect(send).not.toHaveBeenCalled();
	expect(JSON.stringify(sessionStorage)).not.toContain("SECRET");
});

it("permits another key after an explicit rejection of the first create", async () => {
	send.mockRejectedValueOnce(new ApiError(409, "key busy"));
	await expect(
		client(studio).submit(body, undefined, studioSubmit),
	).rejects.toThrow("key busy");
	send.mockResolvedValueOnce(channel);
	expect(
		await client(studio).submit({ plan: {} }, undefined, studioSubmit),
	).toEqual(channel);
	expect(key(1)).not.toBe(key(0));
});

it("keeps the same request after a lost response, manual retry and reload", async () => {
	await expect(client().submit(body)).rejects.toThrow("response lost");
	await expect(client().submit(body)).rejects.toThrow("response lost");
	expect(key()).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
	expect(key(1)).toBe(key());
	expect(request(1).body).toBe(request().body);
	expect(JSON.stringify(sessionStorage)).not.toContain("SECRET");
	expect(JSON.stringify(sessionStorage)).not.toContain("Job");
});

it("claims a durable base synchronously before hashing or sending", async () => {
	const pending = client().submit(body);
	expect(sessionStorage.length).toBe(1);
	expect(send).not.toHaveBeenCalled();
	await expect(pending).rejects.toThrow("response lost");
});

it("shares an in-flight same-intent submission across helper instances", async () => {
	let resolve!: (value: { id: string }) => void;
	send.mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	const first = client().submit(body);
	const second = client().submit(body);
	await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	resolve({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	expect(await first).toEqual({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	expect(await second).toEqual({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
});

it("changes the key for changed payloads while preserving older unresolved intent", async () => {
	await expect(client().submit(body)).rejects.toThrow();
	const changed = { plan: { ...body.plan, name: "Edited" } };
	send.mockResolvedValueOnce({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2" });
	await client().submit(changed);
	await expect(client().submit(body)).rejects.toThrow();
	expect(key(1)).not.toBe(key());
	expect(key(2)).toBe(key());
});

it("starts a fresh intent after confirmed success", async () => {
	send.mockResolvedValue({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await client().submit(body);
	await client().submit(body);
	expect(key(1)).not.toBe(key());
});

it.each([
	"wizard",
	"preset:other:2",
])("returns a committed VOD receipt on HTTP 202 without retrying %s", async (form) => {
	const receipt = {
		id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
		enqueueConfirmed: false,
	};
	const transport = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(JSON.stringify(receipt), { status: 202 }));
	try {
		const submission = createSubmissionClient(["org", "user", "vod", form], {
			storage: sessionStorage,
		});
		await expect(submission.submit(body)).resolves.toEqual(receipt);
		expect(transport).toHaveBeenCalledTimes(1);
		expect(transport).toHaveBeenCalledWith(
			"/api/encoding-jobs",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					"Idempotency-Key": expect.any(String),
				}),
			}),
		);
		expect(sessionStorage.length).toBe(0);
	} finally {
		transport.mockRestore();
	}
});

it.each([
	["other-org", "user", "vod", "wizard"],
	["org", "other-user", "vod", "wizard"],
	["org", "user", "live", "wizard"],
	["org", "user", "vod", "preset:other:2"],
])("separates identity and form scope %j", async (...otherScope) => {
	await expect(client().submit(body)).rejects.toThrow();
	await expect(client(otherScope).submit(body)).rejects.toThrow();
	expect(key(1)).not.toBe(key());
});

it("separates accounts and includes schedule and template provenance in intent", async () => {
	for (const changed of [
		body,
		{ plan: { ...body.plan, accountId: "account-b" } },
		{ ...body, schedule: { streamUpAt: "2030-01-01T00:00:00Z" } },
		{ ...body, presetId: "preset", presetRevision: 2 },
	])
		await expect(client().submit(changed)).rejects.toThrow();
	expect(new Set(send.mock.calls.map((_, index) => key(index))).size).toBe(4);
});

it("keeps template time and output nonce stable on retry and distinct after editing", async () => {
	const build = (seed: { createdAt: number; nonce: string }) => ({
		plan: { output: `${seed.createdAt}/${seed.nonce}` },
	});
	await expect(client().submit(body, build)).rejects.toThrow();
	await expect(client().submit(body, build)).rejects.toThrow();
	await expect(
		client().submit({ ...body, name: "edited" }, build),
	).rejects.toThrow();
	expect(request(1).body).toBe(request().body);
	expect(request(2).body).not.toBe(request().body);
});

it("canonicalizes object order without changing ordered arrays", async () => {
	await expect(client().submit({ a: 1, b: [1, 2] })).rejects.toThrow();
	await expect(client().submit({ b: [1, 2], a: 1 })).rejects.toThrow();
	await expect(client().submit({ a: 1, b: [2, 1] })).rejects.toThrow();
	expect(key(1)).toBe(key());
	expect(key(2)).not.toBe(key());
});

it("keeps punctuation and non-ASCII keys stable with JSON omission and null semantics", async () => {
	await expect(
		client().submit({
			é: 1,
			Z: 2,
			"!": 3,
			missing: undefined,
			array: [undefined, Number.NaN],
		}),
	).rejects.toThrow();
	await expect(
		client().submit({ array: [null, null], "!": 3, Z: 2, é: 1 }),
	).rejects.toThrow();
	expect(key(1)).toBe(key());
	expect(request(1).body).toBe(request().body);
});

it("refuses to send when durable storage fails", async () => {
	const broken = {
		getItem: () => null,
		setItem: () => {
			throw new Error("quota");
		},
		removeItem: vi.fn(),
	};
	await expect(
		createSubmissionClient(scope, { storage: broken, send }).submit(body),
	).rejects.toThrow();
	expect(send).not.toHaveBeenCalled();
});

it("returns confirmed success even when receipt cleanup fails", async () => {
	const storage = {
		getItem: sessionStorage.getItem.bind(sessionStorage),
		setItem: sessionStorage.setItem.bind(sessionStorage),
		removeItem: () => {
			throw new Error("storage blocked");
		},
	};
	send.mockResolvedValue({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await expect(
		createSubmissionClient(scope, { storage, send }).submit(body),
	).resolves.toEqual({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await createSubmissionClient(scope, { storage, send }).submit(body);
	expect(key(1)).toBe(key());
});

it.each([
	null,
	undefined,
	{},
	{ id: "" },
	{ id: "not-uuid" },
	{ id: " " },
])("retains the retry key for an incomplete successful response %j", async (response) => {
	send.mockResolvedValueOnce(response);
	await expect(client().submit(body)).rejects.toThrow("response");
	send.mockResolvedValueOnce({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3" });
	await expect(client().submit(body)).resolves.toEqual({
		id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3",
	});
	expect(key(1)).toBe(key());
});

it("never sends before the pending receipt is durably written", async () => {
	let writes = 0;
	const storage = {
		getItem: sessionStorage.getItem.bind(sessionStorage),
		setItem: (name: string, value: string) => {
			if (++writes === 2) throw new Error("quota");
			sessionStorage.setItem(name, value);
		},
		removeItem: sessionStorage.removeItem.bind(sessionStorage),
	};
	await expect(
		createSubmissionClient(scope, { storage, send }).submit(body),
	).rejects.toThrow("storage");
	expect(send).not.toHaveBeenCalled();
});

it("snapshots nested request values before an asynchronous digest can observe edits", async () => {
	let release!: () => void;
	let first = true;
	vi.stubGlobal("crypto", {
		randomUUID: () => webcrypto.randomUUID(),
		subtle: {
			digest: async (algorithm: string, data: Uint8Array) => {
				if (first) {
					first = false;
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				}
				return webcrypto.subtle.digest(algorithm, data);
			},
		},
	});
	const edited = { plan: { name: "Before" } };
	const pending = client().submit(edited, (_seed, snapshot) => snapshot);
	edited.plan.name = "After";
	release();
	await expect(pending).rejects.toThrow();
	expect(JSON.parse(request().body as string)).toEqual({
		plan: { name: "Before" },
	});
});

it("does not let an older completion erase a newer pending generation", async () => {
	let completeOld!: (value: unknown) => void;
	send.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				completeOld = resolve;
			}),
	);
	const old = client().submit(body);
	await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	send.mockResolvedValueOnce({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2" });
	await client().submit({ ...body, name: "edited" });
	const newer = { ...body, name: "newer" };
	await expect(client().submit(newer)).rejects.toThrow();
	const newerKey = key(2);
	completeOld({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4" });
	await old;
	await expect(client().submit(newer)).rejects.toThrow();
	expect(key(3)).toBe(newerKey);
});

it("retains the visible form seed while an older request is unresolved, then renews it after all confirmations", async () => {
	const originalSeed = client().getSeed();
	await expect(client().submit(body)).rejects.toThrow("response lost");
	const originalKey = key();
	send.mockResolvedValueOnce({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2" });
	await client().submit({ ...body, name: "edited" });
	expect(client().getSeed()).toEqual(originalSeed);
	await expect(client().submit(body)).rejects.toThrow("response lost");
	expect(key(2)).toBe(originalKey);
	send.mockResolvedValueOnce({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await client().submit(body);
	expect(client().getSeed().nonce).not.toBe(originalSeed.nonce);
});

it("retains the form seed when another intent is hashing during a successful completion", async () => {
	const originalSeed = client().getSeed();
	let releaseHash!: () => void;
	vi.stubGlobal("crypto", {
		randomUUID: () => webcrypto.randomUUID(),
		subtle: {
			digest: async (algorithm: string, data: Uint8Array) => {
				if (new TextDecoder().decode(data).includes('"name":"B"'))
					await new Promise<void>((resolve) => {
						releaseHash = resolve;
					});
				return webcrypto.subtle.digest(algorithm, data);
			},
		},
	});
	let completeA!: (value: unknown) => void;
	send.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				completeA = resolve;
			}),
	);
	const first = client().submit({ name: "A" });
	await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	const second = client().submit({ name: "B" });
	expect(releaseHash).toBeTypeOf("function");
	completeA({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await first;
	expect(client().getSeed()).toEqual(originalSeed);
	releaseHash();
	await expect(second).rejects.toThrow("response lost");
	expect(client().getSeed()).toEqual(originalSeed);
});

it("renews the form seed once concurrent different intents are both confirmed", async () => {
	const originalSeed = client().getSeed();
	send.mockResolvedValue({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await Promise.all([
		client().submit({ name: "A" }),
		client().submit({ name: "B" }),
	]);
	expect(client().getSeed().nonce).not.toBe(originalSeed.nonce);
	await client().submit({ name: "A" });
	expect(key(2)).not.toBe(key());
});

it("renews an orphan operation while keeping a mounted form's seed through retry and reload", async () => {
	const originalSeed = client().getSeed();
	let rejectHash!: (error: Error) => void;
	vi.stubGlobal("crypto", {
		randomUUID: () => webcrypto.randomUUID(),
		subtle: {
			digest: async (algorithm: string, data: Uint8Array) => {
				if (new TextDecoder().decode(data).includes('"name":"B"'))
					await new Promise<void>((_resolve, reject) => {
						rejectHash = reject;
					});
				return webcrypto.subtle.digest(algorithm, data);
			},
		},
	});
	let completeA!: (value: unknown) => void;
	send.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				completeA = resolve;
			}),
	);
	const first = client().submit({ name: "A" });
	await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	const second = client().submit({ name: "B" });
	const failed = expect(second).rejects.toThrow("digest unavailable");
	completeA({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" });
	await first;
	rejectHash(new Error("digest unavailable"));
	await failed;
	expect(send).toHaveBeenCalledTimes(1);
	vi.stubGlobal("crypto", webcrypto);
	const intent = (seed: typeof originalSeed) => ({
		name: seed.nonce,
		renderedAt: seed.createdAt,
	});
	// The mounted form still displays its original generated name and date.
	await expect(client().submit(intent(originalSeed))).rejects.toThrow(
		"response lost",
	);
	const reloadedSeed = client().getSeed();
	expect(reloadedSeed).toEqual(originalSeed);
	await expect(client().submit(intent(reloadedSeed))).rejects.toThrow(
		"response lost",
	);
	expect(key(1)).not.toBe(key());
	expect(key(2)).toBe(key(1));
	expect(request(2).body).toBe(request(1).body);
});

it("refuses new intent at the pending limit while keeping existing retries usable", async () => {
	for (let index = 0; index < 100; index += 1)
		await expect(client().submit({ name: index })).rejects.toThrow(
			"response lost",
		);
	await expect(client().submit({ name: 100 })).rejects.toThrow("pendingLimit");
	expect(send).toHaveBeenCalledTimes(100);
	await expect(client().submit({ name: 0 })).rejects.toThrow("response lost");
	expect(key(100)).toBe(key());
});

it("preserves special own-property names in the exact wire snapshot", async () => {
	const input = JSON.parse(
		'{"__proto__":{"name":"safe"},"constructor":"also safe","toString":"value"}',
	);
	await expect(client().submit(input)).rejects.toThrow();
	expect(JSON.parse(request().body as string)).toEqual(input);
	expect(Object.prototype).not.toHaveProperty("name");
});
