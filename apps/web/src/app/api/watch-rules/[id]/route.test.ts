import { encodingPlanSchema } from "@bitovp/core";
import { samplePresetPlan } from "@bitovp/core/presets";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 *  (review-87b I-5): the [id] routes had zero tests. GET's
 * BigInt serialization, PATCH's reversible-knobs contract (including the
 * I-3 template refine — an update must not bypass the create door), and
 * DELETE's count-gated 404.
 */

const ruleFindUnique = vi.fn();
const findRules = vi.fn();
const findCredentials = vi.fn();
const createRevision = vi.fn();
const updateRevision = vi.fn();
const ruleUpdateMany = vi.fn();
const ruleDeleteMany = vi.fn();
const objectFindMany = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			$transaction<T>(run: (tx: unknown) => Promise<T>) {
				return run(this);
			},
			$executeRaw: vi.fn(async () => 0),
			$queryRaw: vi.fn(async () => []),
			watchRule: {
				findMany: findRules,
				update: updateRevision,
				findUnique: ruleFindUnique,
				updateMany: ruleUpdateMany,
				deleteMany: ruleDeleteMany,
			},
			watchRuleConfigRevision: { create: createRevision },
			credential: { findMany: findCredentials },
			watchedObject: { findMany: objectFindMany },
		},
	}),
}));

import { DELETE, GET, PATCH } from "./route";

const RULE_ID = "00000000-0000-4000-8000-0000000000c1";
const params = { params: Promise.resolve({ id: RULE_ID }) };

const RULE = {
	id: RULE_ID,
	name: "drop",
	triggerMode: "POLL",
	enabled: true,
	credentialId: RULE_ID,
	bucket: "hot",
	prefix: "in/",
	outputPrefixTemplate: "out/{uuid}",
	credential: { label: "prod-s3", provider: "AWS_S3" },
	preset: {
		name: "mezz-1080p",
		body: samplePresetPlan("fixed-bitrate-hls-on-aws"),
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	ruleFindUnique.mockResolvedValue({ ...RULE });
	findRules.mockResolvedValue([]);
	findCredentials.mockResolvedValue([]);
	objectFindMany.mockResolvedValue([
		{
			id: "obj-1",
			objectKey: "in/a.mp4",
			state: "SUBMITTED",
			size: 123n,
			encodingJob: { id: "job-1", status: "RUNNING", name: "a" },
		},
	]);
	ruleUpdateMany.mockResolvedValue({ count: 1 });
	ruleDeleteMany.mockResolvedValue({ count: 1 });
});

describe("GET /api/watch-rules/[id]", () => {
	it("flattens credential/preset labels and serializes BigInt sizes", async () => {
		const res = await GET(new Request("http://test"), params);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.credentialLabel).toBe("prod-s3");
		expect(body.presetName).toBe("mezz-1080p");
		expect(body.objects[0].size).toBe(123);
	});

	it("rejects malformed cursors and pages only unlinked receipts awaiting review", async () => {
		const get = (query: string) =>
			GET(new Request(`http://test/rule?${query}`), params);
		expect((await get("held=1&after=not-an-id")).status).toBe(400);
		expect(objectFindMany).not.toHaveBeenCalled();
		const response = await get(`held=1&after=${RULE_ID}`);
		expect(response.status).toBe(200);
		expect(objectFindMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					watchRuleId: RULE_ID,
					holdReason: "WATCH_CONFIG_REVISION_CHANGED",
					state: "ERROR",
					encodingJobId: null,
					id: { gt: RULE_ID },
				},
				take: 101,
				orderBy: { id: "asc" },
				omit: { s3Event: true },
			}),
		);
	});
	it("404 on unknown rule", async () => {
		ruleFindUnique.mockResolvedValue(null);
		expect((await GET(new Request("http://test"), params)).status).toBe(404);
	});
});

describe("PATCH /api/watch-rules/[id]", () => {
	it("stores the revision for an uppercase path UUID returned in lowercase by PostgreSQL", async () => {
		findRules.mockResolvedValueOnce([
			{
				...RULE,
				configRevision: 3,
				presetId: RULE_ID,
				preset: { ...RULE.preset, revision: 7 },
				extensions: ["mov"],
			},
		]);
		const result = await PATCH(
			new Request("http://test", {
				method: "PATCH",
				body: JSON.stringify({ extensions: ["mov"] }),
			}),
			{ params: Promise.resolve({ id: RULE_ID.toUpperCase() }) },
		);
		expect(result.status).toBe(200);
		expect(updateRevision).toHaveBeenCalledWith({
			where: { id: RULE_ID },
			data: { configRevision: 4 },
		});
		expect(createRevision).toHaveBeenCalledWith({
			data: expect.objectContaining({
				watchRuleId: RULE_ID,
				revision: 4,
				presetRevision: 7,
				extensions: ["mov"],
			}),
		});
	});
	const patch = (body: unknown) =>
		PATCH(
			new Request("http://test", {
				method: "PATCH",
				body: JSON.stringify(body),
			}),
			params,
		);

	it.each([
		["template", "deliveryacct", 200],
		["template", "sourceacct", 422],
		["template", null, 422],
		["snapshot", "deliveryacct", 200],
		["snapshot", "sourceacct", 422],
	] as const)("checks Azure accounts for an unchanged %s destination (%s) before deciding a multi-rule cycle", async (binding, accountName, status) => {
		const s3Id = "00000000-0000-4000-8000-0000000000c2";
		const azureId = "00000000-0000-4000-8000-0000000000c3";
		const azure = { kind: "AZURE", container: "shared" };
		const s3 = { kind: "S3", bucket: "source-bucket", credentialId: s3Id };
		// S3 -> Azure and Azure -> S3 close a loop only when the matching
		// Azure container and prefix are in the same storage account.
		const existing = {
			...RULE,
			id: s3Id,
			presetId: s3Id,
			bucket: s3.bucket,
			credentialId: s3Id,
			enabled: false,
			outputPrefixTemplate: "in/{uuid}",
			preset: {
				...RULE.preset,
				body: {
					...RULE.preset.body,
					inputs: [{ ...s3, key: "main" }],
					outputs: [
						binding === "template"
							? { ...azure, key: "origin", credentialId: azureId }
							: { ...s3, key: "origin", bucket: "ignored" },
					],
				},
			},
			...(binding === "snapshot" && {
				outputBucket: azure.container,
				outputCredentialId: azureId,
				outputCredential: { provider: "AZURE_BLOB" },
				outputAzureAccountName: accountName,
			}),
		};
		const changed = {
			...RULE,
			configRevision: 3,
			presetId: RULE_ID,
			bucket: azure.container,
			azureAccountName: "sourceacct",
			credential: { provider: "AZURE_BLOB" },
			outputPrefixTemplate: "in/{uuid}",
			preset: {
				...RULE.preset,
				revision: 7,
				body: {
					...RULE.preset.body,
					inputs: [{ ...azure, key: "main", credentialId: RULE_ID }],
					outputs: [{ ...s3, key: "origin" }],
				},
			},
		};
		findRules.mockResolvedValueOnce([existing, changed]);
		if (accountName)
			findCredentials.mockResolvedValue([
				{ id: azureId, config: { accountName } },
			]);
		const result = await patch({ extensions: ["mp4"] });
		if (status === 422) {
			expect(await result.json()).toMatchObject({
				details: { code: "WATCH_RULE_CYCLE" },
			});
			expect(createRevision).not.toHaveBeenCalled();
		}
		expect(result.status).toBe(status);
		if (binding === "snapshot") expect(findCredentials).not.toHaveBeenCalled();
		else
			expect(findCredentials).toHaveBeenCalledWith(
				expect.objectContaining({
					where: { id: { in: [azureId] }, provider: "AZURE_BLOB" },
				}),
			);
		if (status === 200) expect(createRevision).toHaveBeenCalledOnce();
	});
	it.each([
		"POLL",
		"AWS_S3_EVENT",
	])("rechecks the stored template when enabling %s but still permits disabling", async (triggerMode) => {
		ruleFindUnique.mockResolvedValue({
			...RULE,
			triggerMode,
			disarmedByResetAt: null,
			preset: {
				body: {
					...RULE.preset.body,
					outputs: [{ key: "origin", kind: "SFTP", credentialId: RULE_ID }],
				},
			},
		});
		const response = await patch({ enabled: true });
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			details: { issues: [{ code: "PLAN_RETIRED_OUTPUT" }] },
		});
		expect(ruleUpdateMany).not.toHaveBeenCalled();
		expect((await patch({ enabled: false })).status).toBe(200);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID },
			data:
				triggerMode === "POLL" ? { enabled: false } : { eventEnabled: false },
		});
	});
	it("does not consume reset acknowledgement when a speed preset can no longer be used", async () => {
		const plan = encodingPlanSchema.parse(RULE.preset.body);
		ruleFindUnique.mockResolvedValue({
			...RULE,
			disarmedByResetAt: new Date(),
			preset: {
				body: {
					...plan,
					renditions: plan.renditions.map((r) =>
						r.codec === "H264"
							? { ...r, presetConfiguration: "VOD_HIGH_SPEED" }
							: r,
					),
				},
			},
		});
		const response = await patch({
			enabled: true,
			acknowledgeRedetection: true,
		});
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			details: { issues: [{ code: "NOT_A_PLAN" }] },
		});
		expect(ruleUpdateMany).not.toHaveBeenCalled();
	});
	it("updates the reversible knobs and echoes them", async () => {
		const res = await patch({ enabled: false, maxConcurrentJobs: 5 });
		expect(res.status).toBe(200);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID },
			data: { enabled: false, maxConcurrentJobs: 5 },
		});
		expect(await res.json()).toEqual({
			id: RULE_ID,
			enabled: false,
			maxConcurrentJobs: 5,
		});
	});

	it("REFUSES a template without a uniquifying token — PATCH cannot bypass the create door (I-3)", async () => {
		const res = await patch({ outputPrefixTemplate: "watch/out" });
		expect(res.status).toBe(400);
		expect(ruleUpdateMany).not.toHaveBeenCalled();
	});

	it("checks the stored preset before accepting a new output prefix", async () => {
		const rule = {
			...RULE,
			credential: { provider: "AWS_S3" },
			credentialId: RULE_ID,
			bucket: "hot",
			prefix: "in/",
		};
		const body = samplePresetPlan("fixed-bitrate-hls-on-aws");
		const edit = () => patch({ outputPrefixTemplate: "watch/{uuid}" });
		ruleFindUnique.mockResolvedValueOnce({
			...rule,
			preset: { body: { ...body, qc: { vmaf: true, mirrorPath: "../in" } } },
		});
		expect((await edit()).status).toBe(422);
		expect(ruleUpdateMany).not.toHaveBeenCalled();
		ruleFindUnique.mockResolvedValueOnce({ ...rule, preset: { body } });
		expect((await edit()).status).toBe(200);
	});

	it("enabling a reset-disarmed rule REFUSES without the acknowledgement (ledger #132)", async () => {
		ruleFindUnique.mockResolvedValue({
			...RULE,
			disarmedByResetAt: new Date("2026-08-21T00:00:00.000Z"),
		});
		const res = await patch({ enabled: true });
		expect(res.status).toBe(409);
		// The refusal must SAY it is about billing, and nothing may be written.
		expect(JSON.stringify(await res.json())).toMatch(/billable/);
		expect(ruleUpdateMany).not.toHaveBeenCalled();
	});

	it("the acknowledgement enables AND consumes the stamp (ledger #132)", async () => {
		const disarmedByResetAt = new Date("2026-08-21T00:00:00.000Z");
		ruleFindUnique.mockResolvedValue({
			...RULE,
			disarmedByResetAt,
		});
		const res = await patch({ enabled: true, acknowledgeRedetection: true });
		expect(res.status).toBe(200);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID, disarmedByResetAt },
			// The stamp clears WITH the enable: the next reset stamps again,
			// and until then re-enabling needs no ceremony.
			data: { enabled: true, disarmedByResetAt: null },
		});
		// The ack is a request field, not a column — it must not be echoed.
		expect(await res.json()).toEqual({ id: RULE_ID, enabled: true });
	});

	it("an un-stamped rule enables without ceremony (ledger #132)", async () => {
		ruleFindUnique.mockResolvedValue({ ...RULE, disarmedByResetAt: null });
		const res = await patch({ enabled: true });
		expect(res.status).toBe(200);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID, disarmedByResetAt: null },
			data: { enabled: true },
		});
	});

	it.each([
		"POLL",
		"AWS_S3_EVENT",
		"GCS_PUBSUB",
		"AZURE_EVENT_GRID",
	])("refuses an enable if a reset stamps the %s rule before the write", async (triggerMode) => {
		ruleFindUnique
			.mockResolvedValueOnce({
				...RULE,
				triggerMode,
				disarmedByResetAt: null,
			})
			.mockResolvedValueOnce({ id: RULE_ID });
		ruleUpdateMany.mockImplementationOnce(async ({ where }) => ({
			count: where.disarmedByResetAt === null ? 0 : 1,
		}));
		const res = await patch({ enabled: true });
		expect(res.status).toBe(409);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID, disarmedByResetAt: null },
			data: triggerMode === "POLL" ? { enabled: true } : { eventEnabled: true },
		});
	});

	it("DISABLING a stamped rule needs no acknowledgement (ledger #132)", async () => {
		ruleFindUnique.mockResolvedValue({
			...RULE,
			disarmedByResetAt: new Date("2026-08-21T00:00:00.000Z"),
		});
		const res = await patch({ enabled: false });
		expect(res.status).toBe(200);
		expect(ruleUpdateMany).toHaveBeenCalledWith({
			where: { id: RULE_ID },
			data: { enabled: false },
		});
	});

	it("rejects non-knob fields (strict)", async () => {
		const res = await patch({ bucket: "elsewhere" });
		expect(res.status).toBe(400);
	});

	it("404 when nothing matched", async () => {
		ruleFindUnique
			.mockResolvedValueOnce({ ...RULE, disarmedByResetAt: null })
			.mockResolvedValueOnce(null);
		ruleUpdateMany.mockResolvedValue({ count: 0 });
		expect((await patch({ enabled: true })).status).toBe(404);
	});
});

describe("DELETE /api/watch-rules/[id]", () => {
	it("returns actionable guidance when a running job or its measurement still owns a receipt", async () => {
		ruleDeleteMany.mockRejectedValueOnce({
			code: "P2003",
			meta: { constraint: "WatchedObject_pendingS3Handoff_fkey" },
		});
		const response = await DELETE(new Request("http://test"), params);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: expect.stringContaining("QC measurements to finish"),
			details: { code: "WATCH_S3_HANDOFF_PENDING" },
		});
	});
	it("deletes and reports; 404 when already gone", async () => {
		const res = await DELETE(new Request("http://test"), params);
		expect(await res.json()).toEqual({ id: RULE_ID, deleted: true });
		ruleDeleteMany.mockResolvedValue({ count: 0 });
		expect((await DELETE(new Request("http://test"), params)).status).toBe(404);
	});
});
