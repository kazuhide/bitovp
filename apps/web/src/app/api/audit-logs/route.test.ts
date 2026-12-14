import { matchesWhere } from "@bitovp/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const findMany = vi.fn();
const findUnique = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: { organizationId: ORG },
		prisma: { auditLog: { findFirst, findMany, findUnique } },
	}),
}));

import { GET as detail } from "./[id]/route";
import { GET as list } from "./route";

const ORG = "f54901ba-80aa-4002-8b84-400000000001";
const ID = "3f1f0e8e-2c5b-4a4e-9a64-0f6f4d2c9b11";

beforeEach(() => {
	vi.resetAllMocks();
});

describe("GET /api/audit-logs", () => {
	it("returns retained writes past a removed GET cursor, preserving ties and AISA visibility", async () => {
		const at = new Date("2026-08-04T03:00:00.000Z");
		const get = { at, id: ID, method: "GET", path: "/encoding", error: null };
		const write = { ...get, id: `${ID.slice(0, -1)}0`, method: "POST" };
		const older = {
			...write,
			at: new Date(at.getTime() - 1),
			id: `${ID.slice(0, -1)}2`,
		};
		const hidden = {
			...older,
			id: `${ID.slice(0, -1)}3`,
			path: "/api/live/analyses/private",
		};
		const rows = [get, write, hidden, older];
		findMany.mockImplementation(async ({ where, take }) =>
			rows.filter((row) => matchesWhere(row, where)).slice(0, take),
		);
		findFirst.mockImplementation(
			async ({ where }) => rows.find((row) => matchesWhere(row, where)) ?? null,
		);
		const read = (cursor = "") =>
			list(
				new Request(
					`http://test/api/audit-logs?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
				),
			);
		const first = await (await read()).json();
		expect(first.items.map((item: { id: string }) => item.id)).toEqual([
			get.id,
		]);
		expect(first.nextCursor).toBe(`${at.toISOString()}|${get.id}|${ORG}`);
		expect(
			(await read(`${at.toISOString()}|${get.id}|${older.id}`)).status,
		).toBe(404);
		rows.shift();
		const second = await (await read(first.nextCursor)).json();
		expect(second.items.map((item: { id: string }) => item.id)).toEqual([
			write.id,
		]);
		const final = await (await read(second.nextCursor)).json();
		expect(final.items.map((item: { id: string }) => item.id)).toEqual([
			older.id,
		]);
		expect(final.nextCursor).toBeUndefined();
		expect(findFirst).not.toHaveBeenCalled();
		expect((await read(write.id)).status).toBe(200);
		expect((await read(get.id)).status).toBe(404);
		expect((await read(hidden.id)).status).toBe(404);
		expect((await read(`bad-time|${get.id}`)).status).toBe(400);
		expect(findMany).toHaveBeenCalledTimes(4);
	});
	it.each([
		"//fixture.invalid/media/file.json?token=PRIVATE_AUDIT_FIXTURE",
		"https://fixture.invalid/media?\nkey=PRIVATE_AUDIT_FIXTURE",
		"//fixture:PRIVATE_AUDIT_FIXTURE space@fixture.invalid/video",
		"https:/fixture:PRIVATE_AUDIT_FIXTURE'quote@fixture.invalid/picture",
	])("withholds historical native HDR paths in audit records and diagnostic-only summaries", async (privatePath) => {
		const path = "/encoding/encodings/encoder/input-streams/hdr10-plus",
			error = `Could not read ${privatePath}`;
		const row = {
			id: ID,
			path,
			actor: "worker",
			error,
			statusCode: 400,
			request: {
				metadataInputPath: privatePath,
				videoInputPath: "assets/safe.mxf",
			},
			response: { message: error },
		};
		findMany.mockResolvedValueOnce([
			{
				id: row.id,
				path: row.path,
				actor: row.actor,
				error: row.error,
				statusCode: row.statusCode,
			},
		]);
		const listResponse = await list(new Request("http://test/api/audit-logs"));
		expect(await listResponse.text()).not.toContain("PRIVATE_AUDIT_FIXTURE");
		findUnique.mockResolvedValueOnce(row);
		const detailResponse = await detail(new Request("http://test"), {
			params: Promise.resolve({ id: ID }),
		});
		expect(detailResponse.status).toBe(200);
		const publicRow = await detailResponse.json();
		expect(JSON.stringify(publicRow)).not.toContain("PRIVATE_AUDIT_FIXTURE");
		expect(publicRow.request.videoInputPath).toBe("assets/safe.mxf");
	});
	it("withholds unverified Dolby Vision locators from historical audit details", async () => {
		const videoInputPath =
			"\u0001//test:PRIVATE_AUDIT_SAMPLE@fixture.invalid/media";
		findUnique.mockResolvedValueOnce({
			id: ID,
			path: "/encoding/encodings/enc/input-streams/dolby-vision",
			actor: "worker",
			request: {
				videoInputPath,
				metadataInputPath: "///private-account@fixture.invalid/take",
			},
			response: { message: videoInputPath },
		});
		const response = await detail(new Request("http://test"), {
			params: Promise.resolve({ id: ID }),
		});
		expect(response.status).toBe(200);
		const safe = await response.json();
		expect(safe.request).toEqual({
			videoInputPath: "[REDACTED]",
			metadataInputPath: "[REDACTED]",
		});
		expect(JSON.stringify(safe)).not.toMatch(
			/PRIVATE_AUDIT_SAMPLE|private-account/,
		);
	});
	it("withholds signed start errors on historical list and detail reads", async () => {
		const row = {
			id: ID,
			actor: "worker",
			path: "/encoding/encodings/fixture/start",
			statusCode: 400,
			error:
				"Provider rejected https://fixture.invalid/foo?signature=START_LIST_FIXTURE",
			request: { encodingMode: "STANDARD" },
			response: {
				shortMessage: "https://fixture.invalid/foo?sig=STATUS_FIXTURE",
			},
		};
		findMany.mockResolvedValueOnce([row]);
		findUnique.mockResolvedValueOnce(row);
		const summary = await list(new Request("http://test/api/audit-logs"));
		const single = await detail(new Request("http://test"), {
			params: Promise.resolve({ id: ID }),
		});
		expect((await summary.json()).items[0].error).toBe("[withheld]");
		expect(await single.json()).toMatchObject({
			error: "[withheld]",
			request: { encodingMode: "STANDARD" },
			response: { shortMessage: "[withheld]" },
		});
	});
	it("withholds legacy webhook exception strings while retaining failure status and other actors", async () => {
		findMany.mockResolvedValueOnce([
			{
				id: ID,
				actor: "worker:webhook-registrar",
				statusCode: 409,
				error: "SYNTHETIC_AUDIT_SECRET_CANARY",
			},
			{
				id: "other",
				actor: "worker:other",
				statusCode: 500,
				error: "ordinary diagnostic",
			},
			{
				id: "success",
				actor: "worker:webhook-registrar",
				statusCode: 200,
				error: null,
			},
		]);
		const body = await (
			await list(new Request("http://t/api/audit-logs"))
		).json();
		expect(body.items[0]).toMatchObject({
			statusCode: 409,
			error: "Webhook provider operation failed",
		});
		expect(body.items[1].error).toBe("ordinary diagnostic");
		expect(body.items[2].error).toBeNull();
		expect(JSON.stringify(body)).not.toContain("SYNTHETIC_AUDIT_SECRET_CANARY");
	});
	/**
	 * Re-audit HIGH-7: the list answered WHAT happened and never WHO. A
	 * verification run records `token:<id>` in the same convention, so this is
	 * the column the two join on.
	 */
	it("selects the actor, and still omits the request/response payloads", async () => {
		findMany.mockResolvedValueOnce([]);
		await list(new Request("http://t/api/audit-logs"));
		const select = findMany.mock.calls[0]?.[0]?.select as Record<
			string,
			boolean
		>;
		expect(select.actor).toBe(true);
		expect(select.request).toBeUndefined();
		expect(select.response).toBeUndefined();
	});

	it("returns the actor to the caller", async () => {
		findMany.mockResolvedValueOnce([
			{ id: ID, actor: "token:tok-1", method: "POST", path: "/encoding" },
		]);
		const res = await list(new Request("http://t/api/audit-logs"));
		expect((await res.json()).items[0].actor).toBe("token:tok-1");
	});
});

describe("GET /api/audit-logs/[id]", () => {
	it.each([
		null,
		"SYNTHETIC_AUDIT_SECRET_CANARY",
		"",
	])("withholds legacy webhook payloads and retains error presence (case %#)", async (error) => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			actor: "worker:webhook-registrar",
			statusCode: error === null ? 200 : 409,
			error,
			request: { url: "https://example.invalid/SYNTHETIC_AUDIT_SECRET_CANARY" },
			response: { message: "SYNTHETIC_AUDIT_SECRET_CANARY" },
		});
		const body = await (
			await detail(new Request("http://t/x"), {
				params: Promise.resolve({ id: ID }),
			})
		).json();
		expect(body.error).toBe(
			error === null ? null : "Webhook provider operation failed",
		);
		expect(body.statusCode).toBe(error === null ? 200 : 409);
		expect(body.request).toBe("[withheld]");
		expect(body.response).toBe("[withheld]");
		expect(JSON.stringify(body)).not.toContain("SYNTHETIC_AUDIT_SECRET_CANARY");
	});
	/**
	 * Other actors retain their existing at-rest-redacted projection; legacy
	 * webhook registrar rows have the stricter read boundary tested above.
	 */
	it("returns the row with its redacted request and response", async () => {
		findUnique.mockResolvedValueOnce({
			id: ID,
			actor: "token:tok-1",
			method: "POST",
			path: "/encoding/encodings",
			request: { apiKey: "[REDACTED]", name: "run" },
			response: { id: "enc-1" },
		});
		const res = await detail(new Request("http://t/x"), {
			params: Promise.resolve({ id: ID }),
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.request).toEqual({ apiKey: "[REDACTED]", name: "run" });
		expect(body.response).toEqual({ id: "enc-1" });
	});

	it("404s an unknown id and 400s a non-uuid one, without touching the database", async () => {
		findUnique.mockResolvedValueOnce(null);
		expect(
			(
				await detail(new Request("http://t/x"), {
					params: Promise.resolve({ id: ID }),
				})
			).status,
		).toBe(404);
		findUnique.mockClear();
		expect(
			(
				await detail(new Request("http://t/x"), {
					params: Promise.resolve({ id: "nope" }),
				})
			).status,
		).toBe(400);
		expect(findUnique).not.toHaveBeenCalled();
	});
});
