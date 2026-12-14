import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as createJob } from "@/app/api/encoding-jobs/route";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { createRequestIdentity } from "@/lib/server/create-request";
import { workOrderRequestKey } from "@/lib/server/work-order-batch";
import {
	accountId,
	azureCredentials,
	azurePlan,
	presetId,
	singleAzurePlan,
} from "@/test/vod-azure-outputs";
import { POST } from "./route";

const organizationId = "00000000-0000-4000-8000-000000000103";
const jobId = "00000000-0000-4000-8000-000000000104";
const tenant = {
	organizationId,
	actor: "session",
	role: "OPERATOR",
	isImpersonating: false,
};
const credentials = vi.fn();
const templates = vi.fn();
const accepted = vi.fn();
const enqueue = vi.fn();
const compensate = vi.fn();
const confirm = vi.fn();
const transaction = vi.fn();
const tx = {
	$queryRaw: vi.fn(),
	$executeRaw: vi.fn(),
	encodingJob: { create: vi.fn() },
	createRequest: { create: vi.fn() },
};
const prisma = {
	credential: {
		findMany: (query: { where?: unknown }) =>
			query.where ? credentials(query) : azureCredentials("sdaccount"),
	},
	preset: { findMany: templates, findFirst: async () => ({ id: presetId }) },
	appSetting: { findUnique: async () => ({ value: { qcVmaf: true } }) },
	createRequest: { findFirst: accepted },
	encodingJob: {
		updateMany: compensate,
		findUnique: async () => ({ id: jobId, status: "RUNNING" }),
		findUniqueOrThrow: async () => ({ id: jobId, status: "QUEUED" }),
	},
	$transaction: transaction,
	$executeRaw: confirm,
};
vi.mock("@/lib/server/queue", () => ({
	getOrchestratorQueue: () => ({ add: enqueue }),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant,
		prisma,
		bitmovinAccounts: { get: async () => ({ id: accountId, defaults: {} }) },
		credentials: { publishingAuthCredentialIds: async () => new Set() },
	}),
}));

const seed = "4".repeat(32);
const id = "wo-1";
const requestKey = workOrderRequestKey(seed, id);
function preset(account: string | null, revision = 1) {
	const body = azurePlan("delivery");
	if (account)
		for (const [i, output] of body.outputs.entries())
			if (output.kind === "AZURE")
				output.expectedAccountName = i ? account : "hdaccount";
	return { id: presetId, name: "Azure", revision, body };
}

async function post(digest?: string) {
	return POST(
		new Request("http://local.test/api/work-orders", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(digest && {
					"Idempotency-Key": requestKey,
					[CREATE_SESSION_HEADER]: JSON.stringify([
						organizationId,
						"main:password",
					]),
				}),
			},
			body: JSON.stringify({
				format: "JSON",
				document: JSON.stringify([{ id, name: "Promo", source: "input.mov" }]),
				seed,
				defaultTemplateId: presetId,
				aisaSelection: "OFF",
				pricing: {
					aisaBilling: "CONTRACT",
					monthlyRepeats: 1,
					paygAisaAllowanceMinutes: 0,
				},
				...(digest && { managedBatch: true, submit: { id, digest } }),
			}),
		}),
	);
}

async function validDigest() {
	const preview = await post();
	expect(preview.status).toBe(200);
	const { rows } = await preview.json();
	expect(rows[0].errors).toEqual([]);
	expect(rows[0].launchDigest).toMatch(/^[0-9a-f]{64}$/);
	return rows[0].launchDigest as string;
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 1).toString("base64"));
	vi.stubEnv("DEPLOYMENT_PROFILE", "UNRESTRICTED");
	vi.stubEnv("BITOVP_WORK_ORDER_ALLOWED_REGIONS", "");
	templates.mockResolvedValue([preset("sdaccount")]);
	credentials.mockResolvedValue(azureCredentials("sdaccount"));
	accepted.mockResolvedValue(null);
	confirm.mockResolvedValue(1);
	tx.$queryRaw.mockResolvedValue([{ submitted: {} }]);
	tx.$executeRaw.mockResolvedValue(1);
	tx.encodingJob.create.mockResolvedValue({ id: jobId });
	transaction.mockImplementation((fn) => fn(tx));
});
afterEach(() => vi.unstubAllEnvs());

it("withholds stale pinned Azure previews without a seal or private credential metadata", async () => {
	credentials.mockResolvedValue(azureCredentials("thirdaccount"));
	const result = await (await post()).json();
	expect(result.rows[0].errors).toContain("AZURE_OUTPUT_ACCOUNT_CHANGED");
	expect(result.rows[0].launchDigest).toBeUndefined();
	expect(JSON.stringify(result)).not.toContain("thirdaccount");
	expect(transaction).not.toHaveBeenCalled();
});

it.each([
	"preflight",
	"final dispatch",
] as const)("rejects a rotation during %s before sealing, then accepts a corrected preset with its new digest", async (stage) => {
	const digest = await validDigest();
	if (stage === "final dispatch")
		credentials.mockResolvedValueOnce(azureCredentials("sdaccount"));
	credentials.mockResolvedValue(azureCredentials("thirdaccount"));
	const rejected = await post(digest);
	expect(rejected.status).toBe(409);
	expect(await rejected.json()).toMatchObject({
		details: {
			code: "WORK_ORDER_PREVIEW_CHANGED",
			errors: ["AZURE_OUTPUT_ACCOUNT_CHANGED"],
		},
	});
	expect(transaction).not.toHaveBeenCalled();
	expect(confirm).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	templates.mockResolvedValue([preset("thirdaccount", 2)]);
	const next = await validDigest();
	expect(next).not.toBe(digest);
	const created = await post(next);
	expect(created.status).toBe(201);
	expect(await created.json()).toMatchObject({
		id: jobId,
		enqueueConfirmed: true,
	});
	expect(tx.$executeRaw).toHaveBeenCalledBefore(tx.encodingJob.create);
	expect(tx.$executeRaw.mock.calls[0]).toContain(requestKey);
	expect(tx.$executeRaw.mock.calls[0]).toContain(next);
	expect(
		tx.encodingJob.create.mock.calls[0]?.[0].data.plan.outputs,
	).toMatchObject([
		{ expectedAccountName: "hdaccount" },
		{ expectedAccountName: "thirdaccount" },
	]);
	expect(tx.createRequest.create).toHaveBeenCalledWith({
		data: {
			kind: "VOD_JOB",
			requestKey,
			requestSha256: next,
			resourceId: jobId,
		},
	});
	expect(transaction).toHaveBeenCalledTimes(1);
	expect(tx.createRequest.create).toHaveBeenCalledBefore(enqueue);
	expect(enqueue).toHaveBeenCalledBefore(confirm);
});

it("binds legacy unpinned shared containers in the digest and refuses a retargeted submission", async () => {
	templates.mockResolvedValue([preset(null)]);
	const digest = await validDigest();
	credentials.mockResolvedValue(azureCredentials("thirdaccount"));
	expect((await post(digest)).status).toBe(409);
	expect(await validDigest()).not.toBe(digest);
	expect(transaction).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it("replays the original committed job before checking a now-stale template", async () => {
	const digest = await validDigest();
	accepted.mockResolvedValue({ requestSha256: digest, resourceId: jobId });
	templates.mockClear();
	credentials.mockClear().mockResolvedValue(azureCredentials("thirdaccount"));
	const replay = await post(digest);
	expect(await replay.json()).toMatchObject({ id: jobId, replayed: true });
	expect(templates).not.toHaveBeenCalled();
	expect(credentials).not.toHaveBeenCalled();
	expect(transaction).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	expect(confirm).not.toHaveBeenCalled();
});

it("never changes an earlier unresolved seal when a corrected preview has a different digest", async () => {
	const digest = await validDigest();
	tx.$queryRaw.mockResolvedValue([
		{ submitted: { [requestKey]: "0".repeat(64) } },
	]);
	const rejected = await post(digest);
	expect(rejected.status).toBe(409);
	expect(await rejected.json()).toMatchObject({
		details: { code: "WORK_ORDER_RECEIPT_PENDING" },
	});
	expect(tx.$executeRaw).not.toHaveBeenCalled();
	expect(tx.encodingJob.create).not.toHaveBeenCalled();
	expect(tx.createRequest.create).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	expect(confirm).not.toHaveBeenCalled();
});

it("never issues enqueue confirmation for a competing transaction's receipt", async () => {
	const digest = await validDigest();
	accepted
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({ requestSha256: digest, resourceId: jobId });
	tx.createRequest.create.mockRejectedValueOnce({ code: "P2002" });
	const replay = await post(digest);
	expect(replay.status).toBe(200);
	expect(await replay.json()).toMatchObject({ id: jobId, replayed: true });
	expect(tx.createRequest.create).toHaveBeenCalledOnce();
	expect(enqueue).not.toHaveBeenCalled();
	expect(confirm).not.toHaveBeenCalled();
});

it("requires the exact authorized session, row key and body digest in the internal entry point", async () => {
	const body = { plan: preset("sdaccount").body };
	function request(key = true, session = true) {
		return new Request("http://local.test/api/encoding-jobs", {
			method: "POST",
			headers: {
				...(key && { "Idempotency-Key": requestKey }),
				...(session && {
					[CREATE_SESSION_HEADER]: JSON.stringify([
						organizationId,
						"main:password",
					]),
				}),
			},
			body: JSON.stringify(body),
		});
	}
	const expected = createRequestIdentity(request(), body);
	if (!expected) throw new Error("Missing identity");
	const seal = vi.fn(async () => true);
	const admission = { ...expected, actor: tenant.actor, organizationId, seal };
	for (const change of [
		{ actor: "user:other" },
		{ organizationId: "other" },
		{ requestKey: "other" },
		{ requestSha256: "a".repeat(64) },
	]) {
		expect(
			(await createJob.fromWorkOrder(request(), { ...admission, ...change }))
				.status,
		).toBe(409);
	}
	expect(
		(await createJob.fromWorkOrder(request(false), admission)).status,
	).toBe(409);
	expect(
		(await createJob.fromWorkOrder(request(true, false), admission)).status,
	).toBe(409);
	expect(seal).not.toHaveBeenCalled();
	expect(transaction).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it.each([
	"input",
	"output",
] as const)("checks a single Azure %s pin on preview and final admission before sealing", async (side) => {
	templates.mockResolvedValue([
		{ ...preset(null), body: singleAzurePlan(side) },
	]);
	const digest = await validDigest();
	credentials
		.mockResolvedValueOnce(azureCredentials("sdaccount"))
		.mockResolvedValue(azureCredentials("changed"));
	const response = await post(digest);
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({
		details: {
			code: "WORK_ORDER_PREVIEW_CHANGED",
			errors: ["AZURE_OUTPUT_ACCOUNT_CHANGED"],
		},
	});
	const preview = await post();
	expect((await preview.json()).rows[0].errors).toContain(
		"AZURE_OUTPUT_ACCOUNT_CHANGED",
	);
	expect(transaction).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it("does not acknowledge a lost queue response even when the worker has claimed the Work Order job", async () => {
	const digest = await validDigest();
	enqueue.mockRejectedValueOnce(new Error("response lost after acceptance"));
	compensate.mockResolvedValue({ count: 0 });
	const first = await post(digest);
	expect(first.status).toBe(500);
	expect(compensate).toHaveBeenCalledWith({
		where: {
			id: jobId,
			status: "QUEUED",
			queueGeneration: 0,
			attemptClaimedAt: null,
		},
		data: expect.objectContaining({ status: "ERROR" }),
	});
	expect(confirm).not.toHaveBeenCalled();
	accepted.mockResolvedValue({ requestSha256: digest, resourceId: jobId });
	const replay = await post(digest);
	expect(replay.status).toBe(200);
	const body = await replay.json();
	expect(body).toMatchObject({ id: jobId, replayed: true });
	expect(body.enqueueConfirmed).not.toBe(true);
	expect(enqueue).toHaveBeenCalledOnce();
	expect(tx.encodingJob.create).toHaveBeenCalledOnce();
	expect(confirm).not.toHaveBeenCalled();
});

it("keeps externally managed access distinct and rejects it when explicit ACLs are required", async () => {
	const digest = await validDigest();
	vi.stubEnv("BITOVP_WORK_ORDER_REQUIRE_PRIVATE_ACL", "1");
	const { rows } = await (await post()).json();
	expect(rows[0].errors).toContain("OUTPUT_ACL_UNRESOLVED");
	expect(rows[0].launchDigest).toBeUndefined();
	expect((await post(digest)).status).toBe(409);
	expect(enqueue).not.toHaveBeenCalled();
});
