import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Override-and-deliver route . The
 * pins: QC_FAILED-only (atomic claim, not a read-then-write), the flag rides
 * the SAME claim write, the audit record exists, the enqueue id is unique
 * per attempt (the /retry swallow lesson), and an enqueue failure reverts
 * BOTH status and flag — an un-acted override must not linger.
 */

const findUnique = vi.fn();
const updateMany = vi.fn();
const update = vi.fn();
const auditCreate = vi.fn(async () => ({}));
const queueAdd = vi.fn();
const lockRule = vi.fn(async () => [{ enabled: true, maxConcurrentJobs: 2 }]);
const outputConflict = vi.hoisted(() => vi.fn());
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	watchOutputConflict: outputConflict,
}));

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			encodingJob: { findUnique, updateMany, update },
			auditLog: { create: auditCreate },
			$transaction: (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					$queryRaw: lockRule,
					watchedObject: {
						findFirst: async ({
							where,
						}: {
							where: { encodingJobId?: string };
						}) =>
							where.encodingJobId
								? {
										watchRuleId: "r",
										objectKey: "upload.mp4",
										contentId: "s3-upload",
										watchRule: { triggerMode: "AWS_S3_EVENT" },
									}
								: null,
						findMany: async () => [],
					},
					encodingJob: { updateMany },
				}),
		},
	}),
}));
vi.mock("@/lib/server/queue", () => ({
	getOrchestratorQueue: () => ({ add: queueAdd }),
}));

import { POST } from "./route";

const JOB_ID = "00000000-0000-4000-8000-0000000000aa";

/**
 * The actor the proxy stamps on an authenticated request. This route is the
 * one whose audit row was measured landing with an EMPTY actor ,
 * so its own test carries the header and asserts the value reaches the row.
 */
const ACTOR = "token:00000000-0000-4000-8000-0000000000ac";

function request(): [Request, { params: Promise<{ id: string }> }] {
	return [
		new Request(`http://test/api/encoding-jobs/${JOB_ID}/qc-override`, {
			method: "POST",
			headers: { "x-bitovp-actor": ACTOR },
		}),
		{ params: Promise.resolve({ id: JOB_ID }) },
	];
}

const BLOCKED_LOG = [
	{ step: "encoding", kind: "CREATE_ENCODING", status: "DONE" },
	{
		step: "manifest:hls",
		kind: "CREATE_MANIFEST_HLS",
		status: "PENDING",
		phase: "post-qc",
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	outputConflict.mockResolvedValue(false);
	// review-203 N3: the route fail-fasts on the master key like /retry.
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	findUnique.mockResolvedValue({
		id: JOB_ID,
		status: "QC_FAILED",
		queueGeneration: 2,
		watchedObjects: [],
		createdBy: null,
		stepLog: BLOCKED_LOG,
	});
	updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("POST /api/encoding-jobs/[id]/qc-override", () => {
	it("a broken MASTER_KEY fails BEFORE consuming the override (review-203 N3)", async () => {
		vi.unstubAllEnvs();
		const [req, params] = request();
		const res = await POST(req, params);
		expect(res.status).toBeGreaterThanOrEqual(500);
		// Nothing was claimed, audited or enqueued — the decision is intact.
		expect(updateMany).not.toHaveBeenCalled();
		expect(auditCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("404s an unknown job", async () => {
		findUnique.mockResolvedValue(null);
		const [req, params] = request();
		expect((await POST(req, params)).status).toBe(404);
	});

	it("409s any status but QC_FAILED — override is not a generic resume", async () => {
		for (const status of ["FINISHED", "AWAITING_QC", "ERROR", "RUNNING"]) {
			findUnique.mockResolvedValue({
				id: JOB_ID,
				status,
				stepLog: BLOCKED_LOG,
			});
			const [req, params] = request();
			const res = await POST(req, params);
			expect(res.status, status).toBe(409);
		}
		expect(updateMany).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("409s a QC_FAILED job with no blocked manifest steps", async () => {
		findUnique.mockResolvedValue({
			id: JOB_ID,
			status: "QC_FAILED",
			stepLog: [{ step: "encoding", kind: "CREATE_ENCODING", status: "DONE" }],
		});
		const [req, params] = request();
		expect((await POST(req, params)).status).toBe(409);
	});

	it("claims atomically: the flag rides the SAME write as the status flip", async () => {
		const [req, params] = request();
		const res = await POST(req, params);
		expect(res.status).toBe(200);
		expect(outputConflict).not.toHaveBeenCalled();
		const body = (await res.json()) as { status: string; overriddenAt: string };
		expect(body.status).toBe("QUEUED");
		expect(updateMany).toHaveBeenCalledWith({
			where: {
				id: JOB_ID,
				status: "QC_FAILED",
				queueGeneration: 2,
				createdBy: null,
				watchSourceDetached: false,
				watchedObjects: { none: {} },
			},
			data: expect.objectContaining({
				status: "QUEUED",
				queueGeneration: { increment: 1 },
				error: null,
				qcOverriddenAt: expect.any(Date),
			}),
		});
		// Audited (the whole point of an OVERRIDE vs a silent resume) — and
		// ATTRIBUTED. `toHaveBeenCalled` alone was what let the original
		// defect ship: the row was written, with a NULL actor, and this
		// assertion could not tell the difference.
		expect(auditCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ actor: ACTOR }),
			}),
		);
		// Enqueued with a unique-per-attempt id (the /retry swallow lesson) —
		// and a DASH-joined one (BullMQ rejects ':').
		const opts = queueAdd.mock.calls[0]?.[2] as { jobId: string };
		expect(opts.jobId).toBe(`${JOB_ID}-qc-override-g3`);
		expect(opts.jobId).not.toContain(":");
	});

	it.each([
		{ createdBy: "worker:watch-sweep", watchSourceDetached: false },
		{ createdBy: null, watchSourceDetached: true },
	])("refuses to publish an orphaned Watch job ($createdBy) without consuming the override", async (job) => {
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "QC_FAILED",
			queueGeneration: 0,
			...job,
			watchedObjects: [],
			stepLog: BLOCKED_LOG,
		});
		const res = await POST(...request());
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "WATCH_RECEIPT_MISSING" },
		});
		expect(updateMany).not.toHaveBeenCalled();
		expect(auditCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	const watchJob = {
		id: JOB_ID,
		status: "QC_FAILED",
		queueGeneration: 3,
		watchHandoff: null,
		createdBy: "worker:watch-sweep",
		organizationId: "org",
		watchedObjects: [{ id: "obj", watchRuleId: "r" }],
		stepLog: BLOCKED_LOG,
	};

	it("does not publish a blocked manifest when another Watch upload owns its outputs", async () => {
		findUnique.mockResolvedValueOnce(watchJob);
		outputConflict.mockResolvedValueOnce(true);
		const res = await POST(...request());
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: expect.stringContaining("{uuid}"),
			details: { code: "WATCH_UPLOAD_CHANGED" },
		});
		expect(lockRule).toHaveBeenCalledBefore(outputConflict);
		expect(outputConflict).toHaveBeenCalledWith(
			expect.objectContaining({ $queryRaw: lockRule }),
			"obj",
		);
		expect(updateMany).not.toHaveBeenCalled();
		expect(auditCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("marks only the claimed watch generation and rolls back its override on a failed handoff", async () => {
		findUnique.mockResolvedValueOnce(watchJob);
		queueAdd.mockRejectedValueOnce(new Error("redis unavailable"));
		expect((await POST(...request())).status).toBe(500);
		expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
			where: {
				status: "QC_FAILED",
				queueGeneration: 3,
				attemptClaimedAt: null,
				watchHandoff: null,
			},
			data: {
				watchHandoff: "QC_OVERRIDE",
				watchContinuationId: null,
				queueGeneration: { increment: 1 },
				qcOverriddenAt: expect.any(Date),
			},
		});
		expect(queueAdd).toHaveBeenCalledWith(
			"orchestrate",
			{ encodingJobId: JOB_ID, queueGeneration: 4 },
			expect.objectContaining({ jobId: `${JOB_ID}-watch-4` }),
		);
		expect(updateMany.mock.calls[1]?.[0]).toMatchObject({
			where: {
				id: JOB_ID,
				status: "QUEUED",
				queueGeneration: 4,
				attemptClaimedAt: null,
				watchHandoff: "QC_OVERRIDE",
			},
			data: { watchHandoff: null, status: "QC_FAILED", qcOverriddenAt: null },
		});
	});

	it("reserves generation one for migrated jobs even when an override fails to enqueue", async () => {
		findUnique.mockResolvedValueOnce({
			id: JOB_ID,
			status: "QC_FAILED",
			queueGeneration: 0,
			watchedObjects: [],
			createdBy: null,
			stepLog: BLOCKED_LOG,
		});
		queueAdd.mockRejectedValueOnce(new Error("queue unavailable"));
		const [req, params] = request();
		expect((await POST(req, params)).status).toBe(500);
		expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
			where: { queueGeneration: 0 },
			data: { queueGeneration: { increment: 2 } },
		});
		expect(queueAdd).toHaveBeenCalledWith(
			"orchestrate",
			{ encodingJobId: JOB_ID },
			expect.objectContaining({ jobId: `${JOB_ID}-qc-override-g2` }),
		);
		expect(updateMany.mock.calls[1]?.[0]).toMatchObject({
			where: { queueGeneration: 2, attemptClaimedAt: null },
			data: { status: "QC_FAILED", qcOverriddenAt: null },
		});
	});
	it("409s when a concurrent override wins the claim", async () => {
		updateMany.mockResolvedValue({ count: 0 });
		const [req, params] = request();
		expect((await POST(req, params)).status).toBe(409);
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("an enqueue failure reverts status AND flag — no QUEUED-forever, no stale override", async () => {
		queueAdd.mockRejectedValueOnce(new Error("redis gone"));
		const [req, params] = request();
		const res = await POST(req, params);
		expect(res.status).toBe(500);
		expect(update).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenNthCalledWith(2, {
			where: {
				id: JOB_ID,
				status: "QUEUED",
				queueGeneration: 3,
				attemptClaimedAt: null,
			},
			data: expect.objectContaining({
				status: "QC_FAILED",
				qcOverriddenAt: null,
			}),
		});
		expect(auditCreate).toHaveBeenNthCalledWith(2, {
			data: expect.objectContaining({
				statusCode: 500,
				actor: ACTOR,
				response: expect.objectContaining({ id: JOB_ID, reverted: true }),
			}),
		});
	});

	it("preserves an override taken by the worker and records the lost acknowledgement accurately", async () => {
		queueAdd.mockRejectedValueOnce(new Error("acknowledgement lost"));
		updateMany
			.mockResolvedValueOnce({ count: 1 })
			.mockResolvedValueOnce({ count: 0 });
		const [req, params] = request();
		const res = await POST(req, params);
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({
			details: { code: "QUEUE_ACK_UNCONFIRMED" },
		});
		expect(update).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				where: {
					id: JOB_ID,
					status: "QUEUED",
					queueGeneration: 3,
					attemptClaimedAt: null,
				},
			}),
		);
		expect(auditCreate).toHaveBeenNthCalledWith(2, {
			data: expect.objectContaining({
				actor: ACTOR,
				statusCode: 500,
				response: expect.objectContaining({ id: JOB_ID, reverted: false }),
			}),
		});
	});
});
