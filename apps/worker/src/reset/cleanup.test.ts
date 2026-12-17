import { randomBytes } from "node:crypto";
import { AesGcmCipher } from "@bitovp/core";
import {
	type AppPrismaClient,
	mutateResetCleanupTask,
	type ResetCleanupPayload,
	readResetCleanupTask,
	recordResetCleanupWebhookResult,
} from "@bitovp/db";
import { expect, it, vi } from "vitest";
import {
	cleanResetPayload,
	createResetCleanupSweep,
	RESET_ENCODING_ABSENT,
	type ResetCleanupProvider,
} from "./cleanup";
import { resetCleanupProvider } from "./provider";

function fixture() {
	const payload: ResetCleanupPayload = {
		v: 1,
		accounts: [
			{ id: "account", encryptedApiKey: "encrypted", tenantOrgId: null },
		],
		encodings: [
			{
				entityKey: "liveChannel:selected",
				encodingId: "encoding",
				accountId: "account",
			},
		],
		webhooks: [],
		verificationIntents: [],
		pendingEntities: [],
	};
	const provider: ResetCleanupProvider = {
		status: vi.fn().mockResolvedValue("FINISHED"),
		stop: vi.fn(),
		releaseTemporaryKeys: vi.fn(),
		removeWebhook: vi.fn(),
	};
	return { payload, provider };
}
it("requires terminal readback after STOP and releases exact encoding keys", async () => {
	const { payload, provider } = fixture();
	vi.mocked(provider.status).mockResolvedValueOnce("RUNNING");
	const result = await cleanResetPayload(payload, async () => provider);
	expect(provider.stop).toHaveBeenCalledWith("encoding", undefined);
	expect(provider.releaseTemporaryKeys).toHaveBeenCalledWith(
		"encoding",
		undefined,
	);
	expect([...result.encodings]).toEqual(["account:encoding"]);
});
it("keeps failed provider cleanup and key release durable", async () => {
	const { payload, provider } = fixture();
	vi.mocked(provider.releaseTemporaryKeys).mockRejectedValue(
		new Error("offline"),
	);
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
});
it("does not clear CREATED while a late START can still return", async () => {
	const { payload, provider } = fixture();
	payload.pendingEntities.push({
		entityKey: "liveChannel:selected",
		accountId: "account",
		status: "PROVISIONING",
	});
	vi.mocked(provider.status).mockResolvedValue("CREATED");
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	expect(provider.releaseTemporaryKeys).not.toHaveBeenCalled();
});
it("keeps the displaced encoder across a CREATED read through either of its mirrored ownership records", async () => {
	const { payload, provider } = fixture();
	payload.encodings.push({
		entityKey: "liveChannelRun:historical",
		accountId: "account",
		encodingId: "encoding",
		requireTerminal: true,
	});
	vi.mocked(provider.status).mockResolvedValue("CREATED");
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	expect(provider.releaseTemporaryKeys).not.toHaveBeenCalled();
	vi.mocked(provider.status).mockResolvedValue("FINISHED");
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(1);
});
it("settles CREATED with positive never-started evidence and no owner in flight", async () => {
	const { payload, provider } = fixture();
	const [row] = payload.encodings;
	if (!row) throw new Error("Missing test encoder");
	row.allowCreated = true;
	vi.mocked(provider.status).mockResolvedValue("CREATED");
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(1);
});
it("settles a saved verification alias using the exact native proof without downgrading a second owner's terminal requirement", async () => {
	const { payload, provider } = fixture();
	const row = payload.encodings[0];
	if (!row) throw new Error("Missing encoder fixture");
	row.allowCreated = true;
	payload.encodings.unshift({
		...row,
		entityKey: "liveChannel:verification-intent:legacy",
		allowCreated: undefined,
		verificationOwnerCheck: true,
	});
	vi.mocked(provider.status).mockResolvedValue("CREATED");
	const independent = {
		...row,
		entityKey: "liveChannelRun:other",
		allowCreated: undefined,
	};
	payload.encodings.push(independent);
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	expect(provider.releaseTemporaryKeys).not.toHaveBeenCalled();
	payload.encodings.pop();
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(1);
	expect(provider.releaseTemporaryKeys).toHaveBeenCalledTimes(1);
});
it("retains a rotated or unbound account on verified absence and accepts an exact terminal result", async () => {
	const { payload, provider } = fixture();
	vi.mocked(provider.status).mockResolvedValue(RESET_ENCODING_ABSENT);
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	expect(provider.releaseTemporaryKeys).not.toHaveBeenCalled();
	const row = payload.encodings[0];
	if (!row) throw new Error("Missing encoder fixture");
	row.allowVerifiedMissing = true;
	payload.encodings.push({
		...row,
		entityKey: "liveChannelRun:old",
		allowVerifiedMissing: undefined,
	});
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	vi.mocked(provider.status).mockResolvedValue("FINISHED");
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(1);
});
it("accepts verified absence using the bound credential only after every mirrored writer closes", async () => {
	const { payload, provider } = fixture();
	const row = payload.encodings[0];
	if (!row) throw new Error("Missing encoder fixture");
	row.allowVerifiedMissing = true;
	payload.encodings.push({ ...row, entityKey: "liveChannelRun:other" });
	payload.pendingEntities.push({
		entityKey: "liveChannelRun:other",
		accountId: "account",
		status: "PROVISIONING",
	});
	vi.mocked(provider.status).mockResolvedValue(RESET_ENCODING_ABSENT);
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(0);
	payload.pendingEntities = [];
	expect(
		(await cleanResetPayload(payload, async () => provider)).encodings.size,
	).toBe(1);
	expect(provider.stop).not.toHaveBeenCalled();
});
it("never calls a provider without the saved selected account", async () => {
	const { payload, provider } = fixture();
	payload.accounts = [];
	const factory = vi.fn(async () => provider);
	expect((await cleanResetPayload(payload, factory)).encodings.size).toBe(0);
	expect(factory).not.toHaveBeenCalled();
});

async function receiptFixture(
	payload: ResetCleanupPayload,
	cipher = new AesGcmCipher(randomBytes(32)),
) {
	const state = {
		id: "receipt",
		revision: 0,
		encryptedPayload: await cipher.encrypt(
			JSON.stringify(payload),
			"reset-cleanup:receipt",
		),
	};
	let exists = true;
	const delegate = {
		findMany: vi.fn(async () => (exists ? [{ id: state.id }] : [])),
		findFirst: vi.fn(async () => (exists ? { id: state.id } : null)),
		findUnique: vi.fn(async () => (exists ? { ...state } : null)),
		updateMany: vi.fn(
			async ({
				where,
				data,
			}: {
				where: { revision: number };
				data: { encryptedPayload?: string; revision?: { increment: number } };
			}) => {
				if (where.revision !== state.revision) return { count: 0 };
				if (data.encryptedPayload)
					state.encryptedPayload = data.encryptedPayload;
				if (data.revision) state.revision += data.revision.increment;
				return { count: 1 };
			},
		),
		deleteMany: vi.fn(async ({ where }: { where: { revision: number } }) => {
			if (where.revision !== state.revision) return { count: 0 };
			exists = false;
			return { count: 1 };
		}),
	};
	const prisma = { resetCleanupTask: delegate } as unknown as AppPrismaClient;
	return {
		prisma,
		cipher,
		state,
		delegate,
		exists: () => exists,
		read: () => readResetCleanupTask(prisma, cipher, state.id),
	};
}

it("does not erase a late encoding/ACK using a pre-append terminal readback", async () => {
	const { payload, provider } = fixture();
	const { prisma, cipher, state, delegate, exists } =
		await receiptFixture(payload);
	vi.mocked(provider.status).mockImplementationOnce(async () => {
		// The original owner returns from CREATE, journals its id, then ACKs.
		payload.encodings.push({
			entityKey: "liveChannel:selected",
			accountId: "account",
			encodingId: "late-created",
		});
		state.encryptedPayload = await cipher.encrypt(
			JSON.stringify(payload),
			"reset-cleanup:receipt",
		);
		state.revision += 1;
		return "FINISHED";
	});
	await createResetCleanupSweep({
		prisma,
		cipher,
		providerFor: async () => provider,
	})();
	expect(delegate.deleteMany).not.toHaveBeenCalled();
	expect(
		JSON.parse(
			await cipher.decrypt(state.encryptedPayload, "reset-cleanup:receipt"),
		).encodings,
	).toHaveLength(2);
	// A fresh worker retries both identities and then removes the credentials.
	await createResetCleanupSweep({
		prisma,
		cipher,
		providerFor: async () => provider,
	})();
	expect(provider.status).toHaveBeenCalledWith("late-created");
	expect(exists()).toBe(false);
});

async function unresolvedWebhook(kind: string) {
	const { payload, provider } = fixture();
	const cipher = new AesGcmCipher(randomBytes(32));
	payload.encodings = [];
	payload.accounts = [
		{
			id: "account",
			tenantOrgId: null,
			resourceScopeVersion: "same",
			encryptedApiKey: await cipher.encrypt("fake", "bitmovin-account:account"),
		},
	];
	const hook = {
		id: "registration",
		scope: "j",
		kind,
		encodingId: "encoding",
		accountId: "account",
		providerWebhookId: null,
		url: "https://receiver.invalid/owned",
		tokenHash: "hash",
		configuration: { createAttempted: true, resourceScopeVersion: "same" },
		status: "FAILED",
		claimedUntil: null,
	};
	payload.webhooks = [hook];
	return { ...(await receiptFixture(payload, cipher)), hook, provider };
}

it.each([
	[
		"finished",
		"/v1/notifications/webhooks/encoding/encodings/encoding/finished/remote",
	],
	["liveInputStreamChanged", "/v1/notifications/remote"],
])("journals %s ownership before DELETE and settles a lost DELETE response using the durable ID", async (kind, deletePath) => {
	const f = await unresolvedWebhook(kind);
	if (kind === "finished") {
		await mutateResetCleanupTask(f.prisma, f.cipher, f.state.id, (payload) => {
			for (const row of payload.webhooks) {
				row.providerWebhookId = "retired";
				row.configuration = { createAttempted: true };
			}
		});
	}
	const transport = vi.fn(async (_url: string, init: RequestInit) => {
		if (init.method === "GET")
			return Response.json({
				data: {
					result: {
						offset: 0,
						totalCount: 1,
						items: [
							{
								type: "WEBHOOK",
								eventType:
									kind === "finished"
										? "ENCODING_FINISHED"
										: "LIVE_INPUT_STREAM_CHANGED",
								resourceId: "encoding",
								id: "remote",
								url: f.hook.url,
							},
						],
					},
				},
			});
		if (transport.mock.calls.length === 2)
			throw new Error("DELETE committed but the response was lost");
		return Response.json(
			{ status: "ERROR", data: { code: 1001, message: "gone" } },
			{ status: 404 },
		);
	});
	vi.stubGlobal("fetch", transport);
	// Construct a new sweep on every pass. Only the encrypted row survives.
	const tick = () =>
		createResetCleanupSweep({
			prisma: f.prisma,
			cipher: f.cipher,
			providerFor: resetCleanupProvider(f.cipher),
		})();
	try {
		await tick();
		expect(transport.mock.calls.map(([, init]) => init.method)).toEqual([
			"GET",
		]);
		expect((await f.read())?.payload.webhooks[0]).toMatchObject({
			providerWebhookId: "remote",
			providerWebhookIds: ["remote"],
		});
		expect(f.state.encryptedPayload).not.toContain("remote");
		await tick();
		expect((await f.read())?.payload.webhooks[0]?.providerWebhookId).toBe(
			"remote",
		);
		await tick();
		expect(transport.mock.calls.map(([, init]) => init.method)).toEqual([
			"GET",
			"DELETE",
			"DELETE",
		]);
		expect(
			transport.mock.calls.slice(1).map(([url]) => new URL(url).pathname),
		).toEqual([deletePath, deletePath]);
		expect(f.exists()).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("resumes a partial account list from the encrypted receipt without acknowledging the hook", async () => {
	const f = await unresolvedWebhook("manifestError");
	const tick = () =>
		createResetCleanupSweep({
			prisma: f.prisma,
			cipher: f.cipher,
			providerFor: async () => f.provider,
		})();
	const cursor = {
		binding: "bound",
		offset: 10000,
		total: 10001,
		boundary: "digest",
		candidate: null,
		candidateHash: null,
	};
	const remove = vi
		.mocked(f.provider.removeWebhook)
		.mockResolvedValueOnce({ resume: cursor })
		.mockResolvedValueOnce({ discoveredWebhookId: "confirmed" })
		.mockResolvedValueOnce(true);
	await tick();
	const pending = (await f.read())?.payload.webhooks[0];
	expect(pending).toMatchObject({
		configuration: { ...f.hook.configuration, notificationCursor: cursor },
		providerWebhookId: null,
	});
	await tick();
	expect(remove).toHaveBeenLastCalledWith(pending);
	expect((await f.read())?.payload.webhooks[0]).toMatchObject({
		providerWebhookId: "confirmed",
	});
	await tick();
	expect(f.exists()).toBe(false);
});
it("retains both recorded IDs when a registrar append races a successful DELETE", async () => {
	const f = await unresolvedWebhook("manifestError");
	const calls: string[] = [];
	let removed = false;
	const transport = async (url: string, init: RequestInit) => {
		const id = new URL(url).pathname.split("/").at(-1);
		calls.push(`${init.method} ${id}`);
		if (init.method === "GET" && id !== "notifications") {
			if (id === "remote" && removed)
				return Response.json({ data: { code: 1001 } }, { status: 404 });
			return Response.json({
				data: {
					result: {
						id,
						type: "WEBHOOK",
						eventType: "MANIFEST_ERROR",
						resourceId: "encoding",
					},
				},
			});
		}
		if (init.method === "GET")
			return Response.json({
				data: {
					result: {
						offset: 0,
						totalCount: 1,
						items: [
							{
								type: "WEBHOOK",
								eventType: "MANIFEST_ERROR",
								resourceId: "encoding",
								id: "remote",
								url: f.hook.url,
							},
						],
					},
				},
			});
		if (id === "remote") {
			removed = true;
			await recordResetCleanupWebhookResult(
				f.prisma,
				f.cipher,
				f.hook.id,
				"late",
				"owner",
			);
		}
		return Response.json({ data: { result: { id } } });
	};
	vi.stubGlobal("fetch", transport);
	const tick = () =>
		createResetCleanupSweep({
			prisma: f.prisma,
			cipher: f.cipher,
			providerFor: resetCleanupProvider(f.cipher),
		})();
	try {
		await tick();
		await tick();
		expect((await f.read())?.payload.webhooks[0]?.providerWebhookIds).toEqual([
			"remote",
			"late",
		]);
		await tick();
		expect(calls).toEqual([
			"GET notifications",
			"GET remote",
			"DELETE remote",
			"GET remote",
			"GET late",
			"DELETE late",
		]);
		expect(f.exists()).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("merges discovery with a simultaneous registrar result without acknowledging its pending owner", async () => {
	const f = await unresolvedWebhook("manifestFinished");
	const key = "webhookRegistration:registration";
	await mutateResetCleanupTask(f.prisma, f.cipher, f.state.id, (payload) => {
		payload.pendingEntities.push({
			entityKey: key,
			accountId: "account",
			status: "SKIPPED",
			ownerToken: "pending",
		});
	});
	vi.mocked(f.provider.removeWebhook).mockImplementationOnce(async () => {
		await recordResetCleanupWebhookResult(
			f.prisma,
			f.cipher,
			"registration",
			"late",
			"different",
		);
		return { discoveredWebhookId: "discovered" };
	});
	const tick = () =>
		createResetCleanupSweep({
			prisma: f.prisma,
			cipher: f.cipher,
			providerFor: async () => f.provider,
		})();
	await tick();
	const afterRace = await f.read();
	expect(afterRace?.payload.webhooks[0]).toMatchObject({
		providerWebhookId: "late",
		providerWebhookIds: ["late", "discovered"],
	});
	expect(afterRace?.payload.pendingEntities).toHaveLength(1);
	vi.mocked(f.provider.removeWebhook).mockResolvedValue(true);
	await tick();
	expect((await f.read())?.payload.webhooks).toHaveLength(1);
	await recordResetCleanupWebhookResult(
		f.prisma,
		f.cipher,
		"registration",
		"newer",
		"pending",
	);
	await tick();
	expect(f.provider.removeWebhook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			providerWebhookIds: ["late", "discovered", "newer"],
		}),
	);
	expect(f.exists()).toBe(false);
});

it("will not attach recovery evidence to a different receiver after the receipt revision changed", async () => {
	const f = await unresolvedWebhook("manifestError");
	vi.mocked(f.provider.removeWebhook).mockImplementationOnce(async () => {
		await mutateResetCleanupTask(f.prisma, f.cipher, f.state.id, (payload) => {
			payload.webhooks = [
				{
					...f.hook,
					url: "https://receiver.invalid/other",
					tokenHash: "another",
				},
			];
		});
		return { discoveredWebhookId: "foreign" };
	});
	await createResetCleanupSweep({
		prisma: f.prisma,
		cipher: f.cipher,
		providerFor: async () => f.provider,
	})();
	expect((await f.read())?.payload.webhooks[0]).toEqual({
		...f.hook,
		url: "https://receiver.invalid/other",
		tokenHash: "another",
	});
});
