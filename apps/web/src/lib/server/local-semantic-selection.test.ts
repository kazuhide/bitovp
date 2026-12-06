import { beforeEach, expect, it, vi } from "vitest";

const organizationId = "10000000-0000-4000-8000-000000000001";
const actorId = "10000000-0000-4000-8000-000000000002";
const mocks = vi.hoisted(() => ({
	getContext: vi.fn(),
	diagnose: vi.fn(),
	audit: vi.fn(),
	setting: { findUnique: vi.fn(), upsert: vi.fn() },
	tx: vi.fn(),
}));
vi.mock("./context", () => ({ getServerContext: mocks.getContext }));
vi.mock("./local-semantic-readiness", () => ({
	diagnoseLocalSemanticReadiness: mocks.diagnose,
}));
vi.mock("./audit", () => ({ writeAuditLog: mocks.audit }));

import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { patchLocalSemanticModelSelection } from "./local-semantic-selection";

const target = {
	bindingDigest: "d".repeat(64),
	runtimeId: "nvidia-cuda",
	profile: "nvidia",
	backend: "CUDA",
	model: "qwen4-local:35b-a3b-q8_0",
	modelDigest: "a".repeat(64),
	runtimeVersion: "0.40.21",
};

const inventory = (available = true, observedAt = Date.now()) => ({
	observedAt,
	runtimes: [
		{
			runtimeId: target.runtimeId,
			bindingDigest: target.bindingDigest,
			profile: target.profile,
			backend: target.backend,
			devices: [{ id: "CUDA0" }],
			models: [
				{
					name: target.model,
					digest: target.modelDigest,
					runtimeVersion: target.runtimeVersion,
					available,
				},
			],
		},
	],
});
const tenant = {
	organizationId,
	role: "ADMIN",
	isImpersonating: false,
	actor: `user:${actorId}`,
	actorUserId: actorId,
	effectiveUserId: actorId,
	payload: { mode: "users" },
};
const context = (role = "ADMIN", isImpersonating = false) => ({
	tenant: { ...tenant, role, isImpersonating },
	prisma: { appSetting: mocks.setting, $transaction: mocks.tx },
});

function patch(
	form = { target, expectedVersion: null as string | null },
	session = [organizationId, actorId],
) {
	return patchLocalSemanticModelSelection(
		new Request("https://app.example.invalid/api/settings/clip-editing/model", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				[CREATE_SESSION_HEADER]: JSON.stringify(session),
			},
			body: JSON.stringify(form),
		}),
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getContext.mockResolvedValue(context());
	mocks.diagnose.mockResolvedValue({ inventory: inventory() });
	mocks.setting.findUnique.mockResolvedValue(null);
	mocks.tx.mockImplementation((run) => run({ appSetting: mocks.setting }));
});

it("saves the exact verified GPU model under the tenant setting", async () => {
	const response = await patch();
	expect(response.status).toBe(200);
	const saved = await response.json();
	expect(saved.target).toEqual(target);
	expect(mocks.diagnose).toHaveBeenCalledWith({ organizationId });
	expect(mocks.setting.upsert).toHaveBeenCalledWith({
		where: { key: "editing.localSemanticTarget" },
		create: { key: "editing.localSemanticTarget", value: saved },
		update: { value: saved },
	});
});

it.each([
	["unavailable model", () => inventory(false)],
	["stale observation", () => inventory(true, Date.now() - 301_000)],
])("rejects %s before a database write", async (_label, getInventory) => {
	mocks.diagnose.mockResolvedValue({ inventory: getInventory() });
	expect((await patch()).status).toBe(422);
	expect(mocks.tx).not.toHaveBeenCalled();
});

it("rejects a different model or runtime pin and a stale settings revision", async () => {
	expect(
		(
			await patch({
				target: { ...target, modelDigest: "b".repeat(64) },
				expectedVersion: null,
			})
		).status,
	).toBe(422);
	expect(
		(
			await patch({
				target: { ...target, bindingDigest: "e".repeat(64) },
				expectedVersion: null,
			})
		).status,
	).toBe(422);
	mocks.setting.findUnique.mockResolvedValue({
		value: { target, version: "10000000-0000-4000-8000-000000000003" },
	});
	expect((await patch()).status).toBe(409);
	expect(mocks.setting.upsert).not.toHaveBeenCalled();
});

it("rejects a tenant change, an operator and an impersonated administrator", async () => {
	expect(
		(await patch(undefined, ["10000000-0000-4000-8000-000000000004", actorId]))
			.status,
	).toBe(409);
	mocks.getContext.mockResolvedValue(context("OPERATOR"));
	expect((await patch()).status).toBe(403);
	mocks.getContext.mockResolvedValue(context("ADMIN", true));
	expect((await patch()).status).toBe(403);
	expect(mocks.diagnose).not.toHaveBeenCalled();
	expect(mocks.tx).not.toHaveBeenCalled();
});
