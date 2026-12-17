import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newWebhookToken, webhookReceiverPath } from "./keys";
import {
	hashWebhookToken,
	heartbeatRegistrationKey,
	heartbeatWebhookIdleMs,
	heartbeatWebhookIntervalS,
	isManagedWebhookKind,
	isManifestWebhookKind,
	isWebhookRegistrationKind,
	LIVE_WEBHOOK_KINDS,
	MANIFEST_WEBHOOK_KINDS,
	nextRegistrationAttemptAt,
	REGISTRATION_BACKOFF_MAX_MS,
	tokenFromReceiverUrl,
	VOD_WEBHOOK_KINDS,
	WEBHOOK_REGISTRATION_KINDS,
	webhookKeyId,
	webhookResourceAccount,
	webhookResourceIds,
	webhookUrlMatchesBase,
} from "./registration";

describe("webhook registration contract (WP-G G-2)", () => {
	it("retains only unambiguous credentials for the exact resource across retries, replacements and AISA resolution", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						status: fc.constantFrom("DONE", "DONE", "PENDING"),
						resourceId: fc.constantFrom("current", "replaced"),
						kind: fc.constantFrom(
							"RESOLVE_AISA_LIVE_ENCODING",
							"CREATE_ENCODING",
							"CREATE_MANIFEST_HLS",
							"CREATE_MANIFEST_DASH",
							"CREATE_MANIFEST_SMOOTH",
							"START_ENCODING",
						),
						resourceAccount: fc.option(
							fc.record({
								id: fc.constantFrom("a", "b"),
								version: fc.constantFrom("one", "two"),
							}),
						),
					}),
					{ maxLength: 30 },
				),
				(entries) => {
					const owners = entries
						.filter(
							(e) =>
								e.status === "DONE" &&
								e.resourceId === "current" &&
								e.kind !== "START_ENCODING" &&
								e.resourceAccount,
						)
						.map((e) => e.resourceAccount);
					const expected =
						new Set(owners.map((o) => JSON.stringify(o))).size > 1
							? "conflict"
							: owners[0];
					expect(webhookResourceAccount(entries, "current")).toEqual(expected);
					expect(
						webhookResourceAccount(
							[...entries, ...entries].reverse(),
							"current",
						),
					).toEqual(expected);
				},
			),
			{ numRuns: 500 },
		);
		expect(
			webhookResourceAccount(
				[
					{
						kind: "CREATE_ENCODING",
						resourceId: "current",
						status: "DONE",
						resourceAccount: { id: "a" },
					},
				],
				"current",
			),
		).toBe("conflict");
	});
	it("keeps account-level management limited to the four list/delete groups", () => {
		expect([...WEBHOOK_REGISTRATION_KINDS]).toEqual([
			"finished",
			"error",
			"transferError",
			"liveManifestReady",
		]);
		expect(isWebhookRegistrationKind("liveInputStreamChanged")).toBe(false);
		expect(isWebhookRegistrationKind("finished")).toBe(true);
	});

	it("hashWebhookToken is stable, hex, and never the token", () => {
		const token = newWebhookToken();
		const hash = hashWebhookToken(token);
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(hash).toBe(hashWebhookToken(token));
		expect(hash).not.toContain(token);
	});

	it("webhookKeyId fingerprints the master: same master same id, different master different id", () => {
		expect(webhookKeyId("a")).toBe(webhookKeyId("a"));
		expect(webhookKeyId("a")).toMatch(/^[0-9a-f]{16}$/);
		expect(webhookKeyId("a")).not.toBe(webhookKeyId("b"));
	});

	it("tokenFromReceiverUrl reads back the token of a j URL and nothing else", () => {
		const token = newWebhookToken();
		expect(
			tokenFromReceiverUrl(
				`https://ovp.example.com${webhookReceiverPath("j", token)}`,
			),
		).toBe(token);
		expect(
			tokenFromReceiverUrl(
				`https://ovp.example.com${webhookReceiverPath("acct", token)}`,
			),
		).toBeNull();
		expect(
			tokenFromReceiverUrl("https://ovp.example.com/api/webhooks/bitmovin"),
		).toBeNull();
	});

	it("webhookUrlMatchesBase compares origins only", () => {
		expect(
			webhookUrlMatchesBase(
				"https://a.trycloudflare.com/api/webhooks/bitmovin/j/x",
				"https://a.trycloudflare.com",
			),
		).toBe(true);
		expect(
			webhookUrlMatchesBase(
				"https://a.trycloudflare.com/api/webhooks/bitmovin/j/x",
				"https://b.trycloudflare.com",
			),
		).toBe(false);
		expect(webhookUrlMatchesBase("nope", "https://a.example")).toBe(false);
	});

	it("heartbeat settings: interval defaults to the provider's 20 s, floors at 1 s, 0/off switches the hook off, and blank/garbage fall back (WP-G G-3, C37)", () => {
		expect(heartbeatWebhookIntervalS(undefined)).toBe(20);
		expect(heartbeatWebhookIntervalS("")).toBe(20);
		expect(heartbeatWebhookIntervalS("abc")).toBe(20);
		// `0` / `off` is the OFF switch (rev414 O1); a fraction below 1 is garbage.
		expect(heartbeatWebhookIntervalS("0")).toBe(0);
		expect(heartbeatWebhookIntervalS("off")).toBe(0);
		expect(heartbeatWebhookIntervalS(" OFF ")).toBe(0);
		expect(heartbeatWebhookIntervalS("0.5")).toBe(20);
		expect(heartbeatWebhookIntervalS("1")).toBe(1);
		expect(heartbeatWebhookIntervalS("7.9")).toBe(7);
		expect(heartbeatWebhookIdleMs(undefined)).toBe(60 * 60_000);
		expect(heartbeatWebhookIdleMs("15")).toBe(15 * 60_000);
		expect(heartbeatWebhookIdleMs("-3")).toBe(60 * 60_000);
		expect(heartbeatRegistrationKey("acct-1")).toBe("account:acct-1");
	});

	it("backoff doubles from 30 s and caps at 10 min", () => {
		const now = new Date("2026-09-02T09:00:00.000Z");
		const delays = [0, 1, 2, 3, 10].map(
			(n) => nextRegistrationAttemptAt(n, now).getTime() - now.getTime(),
		);
		expect(delays).toEqual([
			30_000,
			60_000,
			120_000,
			240_000,
			REGISTRATION_BACKOFF_MAX_MS,
		]);
	});
});

describe("resource webhook bindings", () => {
	it("separates live, VOD and manifest notifications", () => {
		expect(VOD_WEBHOOK_KINDS).toEqual([
			"finished",
			"error",
			"transferError",
			"encodingStatusChanged",
		]);
		expect(LIVE_WEBHOOK_KINDS).toEqual([
			...WEBHOOK_REGISTRATION_KINDS,
			"liveInputStreamChanged",
		]);
		expect(MANIFEST_WEBHOOK_KINDS).toEqual([
			"manifestFinished",
			"manifestError",
		]);
		for (const kind of [
			...VOD_WEBHOOK_KINDS,
			...LIVE_WEBHOOK_KINDS,
			...MANIFEST_WEBHOOK_KINDS,
		]) {
			expect(isManagedWebhookKind(kind)).toBe(true);
			expect(isManifestWebhookKind(kind)).toBe(kind.startsWith("manifest"));
		}
		expect(isManagedWebhookKind("liveEncodingHeartbeat")).toBe(false);
		expect(isManagedWebhookKind("toString")).toBe(false);
	});
	it("accepts only completed creates from the bound account and version, independent of duplicates and journal order", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						resourceId: fc.uuid(),
						kind: fc.constantFrom(
							"CREATE_ENCODING",
							"CREATE_MANIFEST_HLS",
							"CREATE_MANIFEST_DASH",
							"CREATE_MANIFEST_SMOOTH",
							"START_MANIFEST_HLS",
							"CREATE_HLS_STREAM_INFO",
							"AWAIT_ENCODING",
						),
						status: fc.constantFrom("DONE", "PENDING", "FAILED", "RUNNING"),
						resourceAccount: fc.record({
							id: fc.constantFrom("own", "unrelated"),
							version: fc.constantFrom("current", "previous"),
						}),
					}),
					{ maxLength: 45 },
				),
				(entries) => {
					const result = webhookResourceIds(
						[...entries, ...entries].reverse(),
						"own",
						"current",
					);
					const owners = entries.filter(
						(e) =>
							e.status === "DONE" &&
							e.resourceAccount.id === "own" &&
							e.resourceAccount.version === "current",
					);
					expect(new Set(result.encodingIds)).toEqual(
						new Set(
							owners
								.filter((e) => e.kind === "CREATE_ENCODING")
								.map((e) => e.resourceId),
						),
					);
					expect(new Set(result.manifestIds)).toEqual(
						new Set(
							owners
								.filter((e) => e.kind.startsWith("CREATE_MANIFEST_"))
								.map((e) => e.resourceId),
						),
					);
					expect(result.encodingIds.length).toBe(
						new Set(result.encodingIds).size,
					);
					expect(result.manifestIds.length).toBe(
						new Set(result.manifestIds).size,
					);
				},
			),
			{ numRuns: 200 },
		);
	});
	it("does not take a manifest ID from user input, an invalid path or an unaffiliated historical entry", () => {
		const id = "11111111-1111-4111-8111-111111111111";
		const e = {
			status: "DONE",
			kind: "CREATE_MANIFEST_HLS",
			payload: { id },
			refs: { id },
			response: { id },
		};
		expect(
			webhookResourceIds(
				[
					null,
					{},
					e,
					{ ...e, resourceId: `../${id}` },
					{ ...e, resourceId: id },
				],
				"account",
			),
		).toEqual({ encodingIds: [], manifestIds: [] });
	});
});
