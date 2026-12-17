import {
	computeWebhookSignature,
	deriveWebhookKey,
	hashWebhookToken,
	newWebhookToken,
} from "@bitovp/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { receiveSignedWebhook } from "./webhook-receiver";

const { resolveWebhookOrganization, contextForOrganization } = vi.hoisted(
	() => ({
		resolveWebhookOrganization: vi.fn(),
		contextForOrganization: vi.fn(),
	}),
);
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	resolveWebhookOrganization,
}));
vi.mock("./context", () => ({ contextForOrganization }));

const org = "00000000-0000-4000-8000-000000000001";
const master = "fixture-master";
const create = vi.fn();
const findFirst = vi.fn();
const updateMany = vi.fn();
const registered = new Set<string>();
const terminalToken = newWebhookToken();
const terminalHash = hashWebhookToken(terminalToken);
let clock = Date.UTC(2026, 0, 1);
beforeEach(() => {
	vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
	vi.stubEnv("BITMOVIN_WEBHOOK_SECRET", master);
	clock += 120_000;
	vi.spyOn(Date, "now").mockImplementation(() => clock);
	registered.clear();
	resolveWebhookOrganization.mockImplementation(async (hash) =>
		registered.has(hash) || hash === terminalHash ? org : null,
	);
	findFirst.mockImplementation(async ({ where }) => {
		if (where.scope === "j" && where.tokenHash === terminalHash)
			return { encodingJobId: "job", liveChannelRunId: null };
		return where.scope === "hb" &&
			where.kind === "liveEncodingHeartbeat" &&
			registered.has(where.tokenHash)
			? { id: "hook" }
			: null;
	});
	contextForOrganization.mockReturnValue({
		prisma: {
			webhookRegistration: { findFirst, updateMany },
			webhookEvent: { create, findFirst: vi.fn().mockResolvedValue(null) },
		},
		cipher: {},
	});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

async function deliver(
	scope: "hb" | "j",
	token: string,
	eventType = "LIVE_ENCODING_HEARTBEAT",
	record?: (org: string | undefined, kind: string) => void,
) {
	const body = JSON.stringify({ eventType, resourceId: "resource" });
	const req = new Request("http://test", {
		method: "POST",
		body,
		headers: {
			"bitmovin-signature": computeWebhookSignature(
				body,
				deriveWebhookKey(master, token),
			),
		},
	});
	const { status } = await receiveSignedWebhook(
		req,
		{ scope, token },
		{ record },
	);
	if (status === 404 || status === 429) expect(req.bodyUsed).toBe(false);
	return status;
}

it("admits three waves of 160 newly registered hooks without spending any terminal credit", async () => {
	const tokens = Array.from({ length: 160 }, () => newWebhookToken());
	for (const token of tokens) registered.add(hashWebhookToken(token));
	for (let wave = 0; wave < 3; wave++) {
		if (wave > 0) clock += 20_000;
		const statuses = await Promise.all(
			tokens.map((token) => deliver("hb", token)),
		);
		expect(statuses.every((status) => status === 200)).toBe(true);
	}
	for (let i = 0; i < 120; i++) {
		expect(
			await deliver(
				"j",
				terminalToken,
				i % 2 ? "ENCODING_ERROR" : "ENCODING_FINISHED",
			),
		).toBe(200);
	}
	expect(await deliver("j", terminalToken)).toBe(429);
	expect(findFirst).toHaveBeenCalledTimes(160 + 480 + 120);
	expect(resolveWebhookOrganization).toHaveBeenCalledTimes(480 + 120);
	expect(create).toHaveBeenCalledTimes(480 + 120);
});

it("separates a verified progress burst from terminal delivery and rechecks a revoked token", async () => {
	const token = newWebhookToken();
	const hash = hashWebhookToken(token);
	registered.add(hash);
	const prior = findFirst.getMockImplementation();
	findFirst.mockImplementation(async (args) =>
		args.where.scope === "j" && args.where.tokenHash === hash
			? { encodingJobId: "progress-job", liveChannelRunId: null }
			: prior?.(args),
	);
	updateMany.mockResolvedValueOnce({ count: 1 });
	for (let i = 0; i < 150; i++)
		expect(await deliver("j", token, "ENCODING_STATUS_CHANGED")).toBe(200);
	registered.delete(hash);
	expect(await deliver("j", token, "ENCODING_STATUS_CHANGED")).toBe(404);
	expect(await deliver("j", terminalToken, "ENCODING_FINISHED")).toBe(200);
	expect(create).toHaveBeenCalledTimes(151);
});
it("bounds pre-auth lookups even under a flood and never grants unregistered or wrong-scope hooks the large budget", async () => {
	expect(await deliver("hb", terminalToken)).toBe(404);
	for (let i = 1; i < 120; i++)
		expect(await deliver("hb", newWebhookToken())).toBe(404);
	for (let i = 0; i < 1201; i++)
		expect(await deliver("hb", newWebhookToken())).toBe(429);
	expect(resolveWebhookOrganization).toHaveBeenCalledTimes(1320);
	// An unknown token has no organization. Only admitted probes can reach
	// final resolution, plus the initial scope check on the terminal token.
	expect(findFirst.mock.calls.length).toBeLessThanOrEqual(121);
	expect(create).not.toHaveBeenCalled();
});

it("rejects excess registered heartbeats before further lookups without spending terminal credit", async () => {
	const token = newWebhookToken();
	registered.add(hashWebhookToken(token));
	for (let i = 0; i < 1200; i++) expect(await deliver("hb", token)).toBe(200);
	for (let i = 0; i < 121; i++) expect(await deliver("hb", token)).toBe(429);
	expect(resolveWebhookOrganization).toHaveBeenCalledTimes(1320);
	expect(await deliver("j", terminalToken, "ENCODING_FINISHED")).toBe(200);
	expect(create).toHaveBeenCalledTimes(1201);
});

it("does not let a cached confirmation authorize a revoked registration", async () => {
	const token = newWebhookToken();
	registered.add(hashWebhookToken(token));
	expect(await deliver("hb", token)).toBe(200);
	registered.clear();
	// The tenant mapping still exists but no longer names this kind of hook.
	resolveWebhookOrganization.mockResolvedValueOnce(org);
	expect(await deliver("hb", token)).toBe(404);
	expect(create).toHaveBeenCalledTimes(1);
});

it("counts outcomes once and never assigns a preflight refusal to a guessed owner", async () => {
	const observe = vi.fn();
	const send = () => deliver("j", terminalToken, "ENCODING_FINISHED", observe);
	expect(await send()).toBe(200);
	create.mockRejectedValueOnce({ code: "P2002" });
	expect(await send()).toBe(200);
	const bad = await receiveSignedWebhook(
		new Request("http://test", { method: "POST", body: "{}" }),
		{ scope: "j", token: terminalToken },
		{ record: observe },
	);
	expect(bad.status).toBe(401);
	expect(
		await deliver("j", newWebhookToken(), "ENCODING_FINISHED", observe),
	).toBe(404);
	expect(observe.mock.calls).toEqual([
		[org, "accepted"],
		[org, "duplicates"],
		[org, "signatureRejected"],
		[undefined, "invalid"],
	]);
	for (let i = 4; i < 120; i++) expect(await send()).toBe(200);
	expect(await send()).toBe(429);
	expect(observe).toHaveBeenLastCalledWith(undefined, "limited");
	expect(JSON.stringify(observe.mock.calls)).not.toContain(terminalToken);
});
