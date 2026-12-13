import { beforeEach, describe, expect, it, vi } from "vitest";
import { watchHeadFixture, watchSourceFixture } from "@/test/watch-source";

/**
 *  (review-87b I-5): the route that SPENDS MONEY had zero tests
 * while carrying two Critical holes. These pin the refusal ladder in
 * order — disabled rule (N-7), allowlist (C-2), pending dedup (C-1), the
 * same-millisecond P2002 collision (N-10) — and the 201 body (N-11).
 */

const lockRule = vi.fn();
const objectFindFirst = vi.fn();
const objectCreate = vi.fn();
const inspectReceipt = vi.fn();
const headObject = vi.fn();
vi.mock("@/lib/server/storage", () => ({
	browserForCredentialId: async () => ({ headObject }),
}));

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			watchedObject: { findFirst: inspectReceipt },
			$transaction: (run: (tx: unknown) => Promise<Response>) =>
				run({
					$queryRaw: lockRule,
					watchedObject: { findFirst: objectFindFirst, create: objectCreate },
				}),
		},
	}),
}));

import { POST } from "./route";

const RULE_ID = "00000000-0000-4000-8000-0000000000d1";
const OBJECT_ID = "00000000-0000-4000-8000-0000000000d2";

const SOURCE = {
	...watchSourceFixture(),
	id: OBJECT_ID,
	watchRuleId: RULE_ID,
	objectKey: "in/show.mp4",
	contentId: "s3-upload",
	state: "SUBMITTED",
	size: 1000n,
	mtimeMs: 1_723_600_000_000,
	stableCount: 2,
};

const post = (objectId: string = OBJECT_ID) =>
	POST(
		new Request(`http://test/api/watch-rules/${RULE_ID}/re-arm`, {
			method: "POST",
			body: JSON.stringify({ objectId }),
		}),
		{ params: Promise.resolve({ id: RULE_ID }) },
	);

beforeEach(() => {
	vi.clearAllMocks();
	inspectReceipt.mockResolvedValue(SOURCE);
	headObject.mockResolvedValue(watchHeadFixture());
	lockRule.mockResolvedValue([{ enabled: true, extensions: ["mp4"] }]);
	// First findFirst call resolves the source row; the second is the
	// pending-dedup probe. mockResolvedValueOnce chains model that order.
	objectFindFirst.mockResolvedValueOnce({ ...SOURCE }).mockResolvedValue(null);
	objectCreate.mockImplementation(async (args: { data: object }) => ({
		id: "00000000-0000-4000-8000-0000000000d9",
		...(args.data as Record<string, unknown>),
	}));
});

describe("POST /api/watch-rules/[id]/re-arm", () => {
	it("201: creates a STABLE bump row and returns ITS identity", async () => {
		const res = await post();
		expect(res.status).toBe(201);
		const body = await res.json();
		const [sql, id] = lockRule.mock.calls[0] as [TemplateStringsArray, string];
		expect(sql.join("")).toContain("FOR UPDATE");
		expect(id).toBe(RULE_ID);
		// N-11: the body is asserted AGAINST THE CREATE, not a hardcoded
		// lookalike — the response projection is what the UI keys off.
		expect(objectCreate).toHaveBeenCalledTimes(1);
		const data = objectCreate.mock.calls[0]?.[0]?.data as Record<
			string,
			unknown
		>;
		expect(data.state).toBe("STABLE");
		expect(data.objectKey).toBe("in/show.mp4");
		expect(String(data.contentId)).toMatch(/^s3-upload#rearm-\d+$/);
		expect(body).toEqual({
			id: "00000000-0000-4000-8000-0000000000d9",
			objectKey: "in/show.mp4",
			state: "STABLE",
		});
	});

	it("409 when the rule is DISABLED — the sweep would never pick the row up (N-7)", async () => {
		lockRule.mockResolvedValue([{ enabled: false, extensions: [] }]);
		const res = await post();
		expect(res.status).toBe(409);
		expect(objectCreate).not.toHaveBeenCalled();
	});

	it("422 when the object's extension is outside the allowlist — no laundering SKIPPED files into paid encodings (C-2)", async () => {
		objectFindFirst.mockReset();
		objectFindFirst.mockResolvedValueOnce({
			...SOURCE,
			objectKey: "in/notes.txt",
			state: "SKIPPED",
		});
		const res = await post();
		expect(res.status).toBe(422);
		expect((await res.json()).error).toContain("allowlist");
		expect(objectCreate).not.toHaveBeenCalled();
	});

	it("an EMPTY allowlist admits every extension — parity with the sweep", async () => {
		inspectReceipt.mockResolvedValue({ ...SOURCE, objectKey: "in/any.bin" });
		lockRule.mockResolvedValue([{ enabled: true, extensions: [] }]);
		objectFindFirst.mockReset();
		objectFindFirst
			.mockResolvedValueOnce({ ...SOURCE, objectKey: "in/any.bin" })
			.mockResolvedValue(null);
		const res = await post();
		expect(res.status).toBe(201);
	});

	it("409 when the key already has a pending or in-flight row — the double-click bills ONCE (C-1)", async () => {
		objectFindFirst.mockReset();
		objectFindFirst
			.mockResolvedValueOnce({ ...SOURCE })
			.mockResolvedValueOnce({ id: "other", state: "STABLE" });
		const res = await post();
		expect(res.status).toBe(409);
		expect((await res.json()).error).toContain("bill twice");
		expect(objectCreate).not.toHaveBeenCalled();
		// The linked job can be retried even after a failed queue handoff
		// left the receipt in ERROR.
		const where = objectFindFirst.mock.calls[1]?.[0]?.where as {
			objectKey: string;
			OR: unknown[];
		};
		expect(where.objectKey).toBe("in/show.mp4");
		expect(where.OR).toEqual([
			{ state: { in: ["SEEN", "STABLE"] } },
			{ state: "SUBMITTED", encodingJobId: null },
			{
				encodingJob: {
					is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
				},
			},
			{
				encodingJob: {
					is: {
						vmafJobs: {
							some: { mode: "VOD", status: { in: ["PENDING", "RUNNING"] } },
						},
					},
				},
			},
		]);
	});

	it("orders the first re-arm after its receipt when the server clock is behind", async () => {
		const source = { ...SOURCE, createdAt: new Date(Date.now() + 60_000) };
		inspectReceipt.mockResolvedValue(source);
		objectFindFirst
			.mockReset()
			.mockResolvedValueOnce(source)
			.mockResolvedValue(null);
		expect((await post()).status).toBe(201);
		expect(objectCreate.mock.calls[0]?.[0].data.createdAt).toEqual(
			new Date(source.createdAt.getTime() + 1),
		);
	});

	it("orders nested re-arms after the latest sibling even if the clock repeats", async () => {
		const prior = new Date(Date.now() + 60_000);
		inspectReceipt.mockResolvedValue({
			...SOURCE,
			contentId: `${SOURCE.contentId}#rearm-11#rearm-12`,
		});
		objectFindFirst
			.mockReset()
			.mockResolvedValueOnce({
				...SOURCE,
				contentId: `${SOURCE.contentId}#rearm-11#rearm-12`,
			})
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: "sibling", createdAt: prior });
		expect((await post()).status).toBe(201);
		expect(objectFindFirst.mock.calls[2]?.[0].where).toEqual({
			watchRuleId: RULE_ID,
			objectKey: SOURCE.objectKey,
			contentId: { startsWith: `${SOURCE.contentId}#rearm-` },
		});
		expect(objectCreate.mock.calls[0]?.[0].data.createdAt).toEqual(
			new Date(prior.getTime() + 1),
		);
	});

	it("rejects a replaced event key before scheduling another encode", async () => {
		headObject.mockResolvedValue({ ...watchHeadFixture(), etag: "changed" });
		const res = await post();
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "WATCH_SOURCE_CHANGED" },
		});
		expect(objectCreate).not.toHaveBeenCalled();
	});

	it("409 when the bump suffix matches a historical attempt", async () => {
		const err = new Error("unique") as Error & { code: string };
		err.code = "P2002";
		objectCreate.mockRejectedValue(err);
		const res = await post();
		expect(res.status).toBe(409);
	});

	it("404 when the rule does not exist", async () => {
		lockRule.mockResolvedValue([]);
		expect((await post()).status).toBe(404);
	});

	it("404 when the object is not IN the rule", async () => {
		objectFindFirst.mockReset();
		objectFindFirst.mockResolvedValue(null);
		expect((await post()).status).toBe(404);
	});
});
