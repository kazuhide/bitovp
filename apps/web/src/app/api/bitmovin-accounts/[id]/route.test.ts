import { beforeEach, expect, it, vi } from "vitest";

const { update, remove, deleteMany } = vi.hoisted(() => ({
	update: vi.fn(),
	remove: vi.fn(),
	deleteMany: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		bitmovinAccounts: { update, remove },
		prisma: { appSetting: { deleteMany } },
	}),
}));

import { DELETE, PATCH } from "./route";

beforeEach(() => {
	vi.clearAllMocks();
	remove.mockResolvedValue(undefined);
});
it("cleans only the removed account's statistics import ownership", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const response = await DELETE(new Request("http://test"), {
		params: Promise.resolve({ id }),
	});
	expect(response.status).toBe(204);
	expect(deleteMany).toHaveBeenCalledWith({
		where: { key: `usage.backfill.${id}` },
	});
});
it("does not cancel an import if account deletion was refused", async () => {
	remove.mockRejectedValueOnce(new Error("in use"));
	await DELETE(new Request("http://test"), {
		params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }),
	});
	expect(deleteMany).not.toHaveBeenCalled();
});

it("returns a recoverable conflict when an unresolved CMAF operation protects the original account", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const args = { params: Promise.resolve({ id }) };
	const conflict = {
		code: "P2003",
		meta: { constraint: null },
	};
	update.mockRejectedValueOnce(conflict);
	remove.mockRejectedValueOnce(conflict);
	const patch = await PATCH(
		new Request("http://test", {
			method: "PATCH",
			body: JSON.stringify({ tenantOrgId: null }),
		}),
		args,
	);
	const removed = await DELETE(
		new Request("http://test", { method: "DELETE" }),
		args,
	);
	for (const response of [patch, removed]) {
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "BITMOVIN_ACCOUNT_IN_USE" },
		});
	}
	expect(deleteMany).not.toHaveBeenCalled();
});
