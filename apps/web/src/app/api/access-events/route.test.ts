import { matchesWhere } from "@bitovp/core/testing";
import { expect, it, vi } from "vitest";

const { findMany, findUnique, getTenantPrisma, requireOrganizationAdmin } =
	vi.hoisted(() => ({
		findMany: vi.fn(),
		findUnique: vi.fn(),
		getTenantPrisma: vi.fn(),
		requireOrganizationAdmin: vi.fn(),
	}));
vi.mock("@bitovp/db", () => ({ getTenantPrisma }));
vi.mock("@/lib/auth/tenancy", () => ({ requireOrganizationAdmin }));
vi.mock("@/lib/auth/route-context", () => ({
	authError: () => new Response(null, { status: 403 }),
}));

import { GET } from "./route";

const org = "bf4a810c-6a34-4266-a716-189191c935dd";
const foreign = "bf4a810c-6a34-4266-a716-189191c935ee";
const read = (cursor = "") =>
	GET(
		new Request(
			`http://test/api/access-events?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
		),
	);

it("continues after retention removes the boundary and checks the authenticated organization for every cursor", async () => {
	const createdAt = new Date("2026-01-01T10:00:00.000Z");
	const first = { id: "63520000-0000-4000-8000-000000000002", createdAt };
	const tied = { id: "63520000-0000-4000-8000-000000000001", createdAt };
	const old = {
		id: "63520000-0000-4000-8000-000000000003",
		createdAt: new Date(createdAt.getTime() - 1),
	};
	const rows = [first, tied, old];
	requireOrganizationAdmin.mockResolvedValue({ organizationId: org });
	getTenantPrisma.mockReturnValue({ accessEvent: { findMany, findUnique } });
	findMany.mockImplementation(async ({ where, take }) =>
		rows.filter((row) => matchesWhere(row, where)).slice(0, take),
	);
	findUnique.mockImplementation(
		async ({ where }) => rows.find((row) => matchesWhere(row, where)) ?? null,
	);
	const page = await (await read()).json();
	expect(page.events[0].id).toBe(first.id);
	expect(page.nextCursor).toBe(`${createdAt.toISOString()}|${first.id}|${org}`);
	rows.shift();
	const next = await (await read(page.nextCursor)).json();
	expect(next.events[0].id).toBe(tied.id);
	const last = await (await read(next.nextCursor)).json();
	expect(last.events[0].id).toBe(old.id);
	expect(last.nextCursor).toBeNull();
	expect(findUnique).not.toHaveBeenCalled();
	expect((await read(page.nextCursor.replace(org, foreign))).status).toBe(404);
	expect((await read(`missing|${first.id}|${org}`)).status).toBe(400);
	expect((await read(first.id)).status).toBe(404);
	expect((await read(foreign)).status).toBe(404);
	expect((await (await read(tied.id)).json()).events[0].id).toBe(old.id);
	expect(findMany).toHaveBeenCalledTimes(4);
	expect(getTenantPrisma.mock.calls.every(([tenant]) => tenant === org)).toBe(
		true,
	);
	requireOrganizationAdmin.mockRejectedValueOnce(new Error("forbidden"));
	expect((await read(page.nextCursor)).status).toBe(403);
	expect(findMany).toHaveBeenCalledTimes(4);
});
