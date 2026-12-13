import { compilePlan, initStepLog, stepLogSchema } from "@bitovp/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { azureOutputAccountError } from "@/lib/vod-azure-outputs";
import {
	accountId,
	azureCredentials,
	azurePlan,
	hdCredential,
	sdCredential,
	singleAzurePlan,
} from "@/test/vod-azure-outputs";
import { POST as rerun } from "./[id]/re-run-as-new/route";
import { POST as retry } from "./[id]/retry/route";
import { POST as bulk } from "./bulk-re-run/route";

const source = vi.fn();
const create = vi.fn();
const update = vi.fn();
const updateMany = vi.fn();
const credentials = vi.fn();
const enqueue = vi.fn();
vi.mock("@/lib/server/queue", () => ({
	getOrchestratorQueue: () => ({ add: enqueue }),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			credential: { findMany: credentials },
			appSetting: { findUnique: async () => ({ value: { qcVmaf: true } }) },
			encodingJob: { findUnique: source, create, update, updateMany },
		},
		bitmovinAccounts: { get: async () => ({ id: accountId }) },
		credentials: { publishingAuthCredentialIds: async () => new Set() },
	}),
}));

const id = "00000000-0000-4000-8000-0000000000aa";
const second = "00000000-0000-4000-8000-0000000000bb";
const params = { params: Promise.resolve({ id }) };
let clientId = 0;
function request(body?: unknown) {
	return new Request("http://local.test", {
		method: "POST",
		headers: { "x-forwarded-for": `10.0.0.${++clientId}` },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 1).toString("base64"));
	vi.stubEnv("DEPLOYMENT_PROFILE", "UNRESTRICTED");
	create.mockResolvedValue({ id: "new" });
	credentials.mockResolvedValue(azureCredentials("sdaccount"));
});
afterEach(() => {
	vi.unstubAllEnvs();
});

function expectPinnedJob() {
	expect(create).toHaveBeenCalledOnce();
	const { plan, stepLog } = create.mock.calls[0]?.[0].data ?? {};
	const pins = [
		{ credentialId: hdCredential, expectedAccountName: "hdaccount" },
		{ credentialId: sdCredential, expectedAccountName: "sdaccount" },
	];
	expect(plan.outputs).toMatchObject(pins);
	expect(
		stepLogSchema
			.parse(stepLog)
			.filter((step) => step.kind === "CREATE_OUTPUT_AZURE")
			.map((step) => step.payload),
	).toMatchObject(pins);
	expect(update).not.toHaveBeenCalled();
	expect(enqueue).toHaveBeenCalledOnce();
}

it.each([
	"FINISHED",
	"ERROR",
])("re-runs an unpinned %s job across distinct Azure accounts without changing the source", async (status) => {
	const plan = azurePlan("qc");
	source.mockResolvedValueOnce({ id, plan, status });
	const recovery =
		status === "ERROR" ? { decodingErrorMode: "DUPLICATE_FRAMES" } : undefined;
	const response = await rerun(request(recovery), params);
	expect(response.status).toBe(201);
	expect(credentials).toHaveBeenCalledWith({
		where: { id: { in: [hdCredential, sdCredential] }, provider: "AZURE_BLOB" },
		select: { id: true, config: true },
	});
	expectPinnedJob();
	if (recovery)
		expect(create.mock.calls[0]?.[0].data.plan.bitmovin).toMatchObject(
			recovery,
		);
	expect(plan).toEqual(azurePlan("qc"));
});

function pinnedPlan(account = "original") {
	const plan = azurePlan("qc");
	const output = plan.outputs[1];
	if (output?.kind !== "AZURE") throw new Error("Expected Azure");
	output.expectedAccountName = account;
	return plan;
}

it.each([
	"rotated",
	"missing",
	"aliased",
])("does not submit the source with a %s Azure destination", async (scenario) => {
	const plan = scenario === "rotated" ? pinnedPlan() : azurePlan("qc");
	const rows = azureCredentials(
		scenario === "aliased" ? "hdaccount" : "sdaccount",
	);
	if (scenario === "missing") rows.pop();
	credentials.mockResolvedValue(rows);
	source.mockResolvedValueOnce({ id, plan, status: "FINISHED" });
	const response = await rerun(request(), params);
	expect(response.status).toBe(400);
	const result = await response.json();
	if (scenario === "aliased")
		expect(result.details.issues).toContainEqual(
			expect.objectContaining({
				code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
				level: "error",
			}),
		);
	else expect(result.error).toBe(azureOutputAccountError);
	expect(create).not.toHaveBeenCalled();
	expect(update).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it("isolates a stale account from a valid legacy source in a bulk re-run", async () => {
	source
		.mockResolvedValueOnce({ id, plan: pinnedPlan() })
		.mockResolvedValueOnce({ id: second, plan: azurePlan("qc") });
	const response = await bulk(request({ ids: [id, second] }));
	expect(response.status).toBe(201);
	expect(await response.json()).toEqual({
		created: [{ sourceId: second, newId: "new" }],
		failed: [{ sourceId: id, error: azureOutputAccountError }],
	});
	expectPinnedJob();
});

it.each([
	"unchanged",
	"rotated",
])("checks existing Azure pins before resuming a failed job (%s)", async (mode) => {
	const plan = pinnedPlan("sdaccount");
	const hd = plan.outputs[0];
	if (hd?.kind !== "AZURE") throw new Error("Expected Azure");
	hd.expectedAccountName = "hdaccount";
	if (mode === "rotated")
		credentials.mockResolvedValue(azureCredentials("newaccount"));
	const stepLog = initStepLog(compilePlan(plan));
	const output = stepLog.find((entry) => entry.step === "output:sd");
	if (!output) throw new Error("Expected a retained output");
	output.status = "DONE";
	output.resourceId = "created";
	source.mockResolvedValueOnce({
		id,
		plan,
		status: "ERROR",
		stepLog,
		queueGeneration: 0,
		watchedObjects: [],
	});
	updateMany.mockResolvedValue({ count: 1 });
	const response = await retry(request(), params);
	expect(create).not.toHaveBeenCalled();
	if (mode === "rotated") {
		expect(response.status).toBe(409);
		expect((await response.json()).error).toBe(azureOutputAccountError);
		expect(updateMany).not.toHaveBeenCalled();
		expect(enqueue).not.toHaveBeenCalled();
		return;
	}
	expect(response.status).toBe(200);
	expect(updateMany.mock.calls[0]?.[0].data).not.toHaveProperty("plan");
	expect(updateMany.mock.calls[0]?.[0].data.stepLog).toMatchObject(stepLog);
	expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
		where: { queueGeneration: 0 },
		data: { queueGeneration: { increment: 2 } },
	});
	expect(enqueue).toHaveBeenCalledExactlyOnceWith(
		"orchestrate",
		{ encodingJobId: id },
		expect.objectContaining({ jobId: `${id}-retry-g2` }),
	);
});

it.each([
	"input",
	"output",
] as const)("checks the single pinned Azure %s before retry, rerun or bulk admission", async (side) => {
	const plan = singleAzurePlan(side);
	const stepLog = [
		{
			step: side === "output" ? "output:sd" : "input:main",
			kind: side === "output" ? "CREATE_OUTPUT_AZURE" : "CREATE_INPUT_AZURE",
			status: "DONE",
			payload: {
				credentialId: sdCredential,
				container: "media",
				expectedAccountName: "sdaccount",
			},
			refs: {},
		},
	];
	source.mockResolvedValue({
		id,
		plan,
		status: "ERROR",
		stepLog,
		queueGeneration: 1,
		watchedObjects: [],
	});
	credentials.mockResolvedValue(azureCredentials("changed"));
	updateMany.mockResolvedValue({ count: 1 });
	const resume = await retry(request(), params);
	expect(resume.status).toBe(409);
	expect(await resume.json()).toMatchObject({
		details: { code: "AZURE_OUTPUT_ACCOUNT_CHANGED" },
	});
	expect((await rerun(request(), params)).status).toBe(400);
	expect(await (await bulk(request({ ids: [id] }))).json()).toEqual({
		created: [],
		failed: [{ sourceId: id, error: azureOutputAccountError }],
	});
	expect(updateMany).not.toHaveBeenCalled();
	expect(create).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	credentials.mockResolvedValue(azureCredentials("sdaccount"));
	expect((await retry(request(), params)).status).toBe(200);
	expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
		where: { queueGeneration: 1 },
		data: { queueGeneration: { increment: 1 } },
	});
	expect(enqueue).toHaveBeenCalledExactlyOnceWith(
		"orchestrate",
		{ encodingJobId: id },
		expect.objectContaining({ jobId: `${id}-retry-g2` }),
	);
	expect((await rerun(request(), params)).status).toBe(201);
	expect(await (await bulk(request({ ids: [id] }))).json()).toEqual({
		created: [{ sourceId: id, newId: "new" }],
		failed: [],
	});
	const section = side === "output" ? "outputs" : "inputs";
	expect(create.mock.calls[0]?.[0].data.plan[section]).toEqual(plan[section]);
});

it.each([
	"same account",
	"common Azure mirror",
	"alias of primary",
] as const)("refuses confirmed delivery conflicts (%s) for a legacy rerun, bulk rerun and retry", async (mode) => {
	const plan = azurePlan("delivery");
	if (mode !== "same account") {
		const mirror = {
			key: "third",
			kind: "AZURE" as const,
			credentialId: sdCredential,
			name: "third",
			container: mode === "common Azure mirror" ? "elsewhere" : "media",
		};
		plan.outputs.push(mirror);
		plan.deliveryMirrors = [{ outputKey: "third" }];
	}
	if (mode === "alias of primary")
		plan.muxings = plan.muxings.map((m) =>
			m.key === "sd" ? { ...m, filename: "another.mp4" } : m,
		);
	if (mode === "same account")
		credentials.mockResolvedValue(azureCredentials("hdaccount"));
	source.mockResolvedValue({ id, plan, status: "ERROR", stepLog: [] });
	updateMany.mockResolvedValue({ count: 1 });
	const result = await rerun(request(), params);
	expect(result.status).toBe(400);
	expect((await result.json()).details.issues).toContainEqual(
		expect.objectContaining({
			code: "PLAN_OUTPUT_FILE_COLLISION",
			level: "error",
		}),
	);
	expect(await (await bulk(request({ ids: [id] }))).json()).toEqual({
		created: [],
		failed: [{ sourceId: id, error: "Source job plan failed validation" }],
	});
	expect((await retry(request(), params)).status).toBe(409);
	expect(updateMany).not.toHaveBeenCalled();
	expect(create).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it("accepts identical delivery paths on distinct accounts in both rerun APIs", async () => {
	const plan = azurePlan("delivery");
	source.mockResolvedValue({ id, plan, status: "FINISHED" });
	expect((await rerun(request(), params)).status).toBe(201);
	expectPinnedJob();
	create.mockClear();
	enqueue.mockClear();
	expect(await (await bulk(request({ ids: [id] }))).json()).toEqual({
		created: [{ sourceId: id, newId: "new" }],
		failed: [],
	});
	expectPinnedJob();
	expect(plan).toEqual(azurePlan("delivery"));
});

it.each([
	"completed",
	"pending",
	"plan only",
	"drift",
	"malformed plan",
	"malformed log",
] as const)("rejects unproven shared Azure storage before claiming an ERROR row (%s)", async (state) => {
	const plan = azurePlan("delivery");
	const stepLog = initStepLog(compilePlan(plan));
	const hd = stepLog.find((entry) => entry.step === "output:hd");
	if (!hd) throw new Error("Missing output");
	if (state !== "pending") {
		hd.status = "DONE";
		hd.resourceId = "previously-created-on-alpha";
	}
	if (state === "plan only" || state === "drift") {
		for (const output of plan.outputs) {
			if (output.kind !== "AZURE") throw new Error("Expected Azure");
			output.expectedAccountName = output.key === "hd" ? "gamma" : "alpha";
		}
	}
	if (state === "drift") hd.payload.expectedAccountName = "alpha";
	const saved = {
		id,
		status: "ERROR",
		plan: state === "malformed plan" ? { ...plan, bitmovin: null } : plan,
		stepLog: state === "malformed log" ? [{ ...hd, payload: null }] : stepLog,
	};
	credentials.mockResolvedValue(
		azureCredentials("alpha").map((row, index) =>
			index ? row : { ...row, config: { accountName: "gamma" } },
		),
	);
	updateMany.mockResolvedValue({ count: 1 });
	const before = structuredClone(saved);
	source.mockResolvedValueOnce(saved);
	const response = await retry(request(), params);
	expect(response.status).toBe(409);
	expect((await response.json()).error).toContain("re-run-as-new");
	expect(credentials).not.toHaveBeenCalled();
	expect(updateMany).not.toHaveBeenCalled();
	expect(update).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	expect(saved).toEqual(before);
});
