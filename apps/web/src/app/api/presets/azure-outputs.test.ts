import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	accountId,
	azureCredentials,
	azurePlan,
	hdCredential,
	presetId,
	sdCredential,
	singleAzurePlan,
	updatedAt,
} from "@/test/vod-azure-outputs";
import { POST as submit } from "../encoding-jobs/route";
import { GET, PATCH } from "./[id]/route";
import { POST } from "./route";

const createPreset = vi.fn();
const edit = vi.fn();
const existing = vi.fn();
const credentialLookup = vi.fn();
const watchers = vi.fn();
const launch = vi.fn();
const enqueue = vi.fn();
vi.mock("@/lib/server/queue", () => ({
	getOrchestratorQueue: () => ({ add: enqueue }),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: { organizationId: "org" },
		prisma: {
			$transaction<T>(run: (tx: unknown) => Promise<T>) {
				return run(this);
			},
			$executeRaw: vi.fn(async () => 0),
			$queryRaw: vi.fn(async () => []),
			credential: { findMany: credentialLookup },
			preset: { findFirst: existing, create: createPreset, updateMany: edit },
			watchRule: { findMany: watchers },
			appSetting: { findUnique: async () => ({ value: { qcVmaf: true } }) },
			encodingJob: {
				create: launch,
				findUniqueOrThrow: async () => ({ id: "job", status: "QUEUED" }),
			},
		},
		bitmovinAccounts: { get: async () => ({ id: accountId }) },
		credentials: { publishingAuthCredentialIds: async () => new Set() },
	}),
}));

function request(body: unknown, method = "POST") {
	return new Request("http://local.test", {
		method,
		body: JSON.stringify(body),
	});
}
const params = { params: Promise.resolve({ id: presetId }) };

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 1).toString("base64"));
	vi.stubEnv("DEPLOYMENT_PROFILE", "UNRESTRICTED");
	createPreset.mockResolvedValue({ id: presetId });
	edit.mockResolvedValue({ count: 1 });
	launch.mockResolvedValue({ id: "job" });
	existing.mockResolvedValue({ id: presetId, kind: "FULL_PLAN", body: {} });
	watchers.mockResolvedValue([]);
	credentialLookup.mockResolvedValue(azureCredentials("sdaccount"));
});
afterEach(() => {
	vi.unstubAllEnvs();
});

it.each([
	"qc",
	"delivery",
] as const)("saves, reloads, edits and queues a %s layout with distinct Azure accounts", async (mode) => {
	const plan = azurePlan(mode);
	expect((await POST(request({ name: "Azure", plan }))).status).toBe(201);
	expect(credentialLookup).toHaveBeenCalledWith({
		where: { id: { in: [hdCredential, sdCredential] }, provider: "AZURE_BLOB" },
		select: { id: true, config: true },
	});
	const saved = createPreset.mock.calls[0]?.[0].data.body;
	const pins = [
		{ expectedAccountName: "hdaccount" },
		{ expectedAccountName: "sdaccount" },
	];
	expect(saved.outputs).toMatchObject(pins);
	existing.mockResolvedValue({ id: presetId, kind: "FULL_PLAN", body: saved });
	expect(
		(await (await GET(new Request("http://local.test"), params)).json()).body
			.outputs,
	).toMatchObject(pins);
	for (const watched of [false, true]) {
		if (watched)
			watchers.mockResolvedValue([
				{
					name: "incoming",
					credentialId: "watch",
					credential: { provider: "AWS_S3" },
					bucket: "input",
					prefix: "incoming/",
					outputPrefixTemplate: "processed/{uuid}",
				},
			]);
		credentialLookup.mockClear();
		expect(
			(
				await PATCH(
					request({ plan, expectedUpdatedAt: updatedAt }, "PATCH"),
					params,
				)
			).status,
		).toBe(200);
		expect(credentialLookup).toHaveBeenCalledOnce();
		expect(edit.mock.calls.at(-1)?.[0].data.body.outputs).toMatchObject(pins);
		expect(edit.mock.calls.at(-1)?.[0].data).not.toHaveProperty("revision");
	}
	expect((await submit(request({ plan }))).status).toBe(201);
	expect(launch.mock.calls[0]?.[0].data.plan.outputs).toMatchObject(pins);
	expect(enqueue).toHaveBeenCalledOnce();
	expect(plan.outputs[0]).not.toHaveProperty("expectedAccountName");
});

it.each([
	"alias",
	"QC alias",
	"forged pin",
	"missing account",
	"malformed account",
] as const)("rejects competing delivery writers with %s before any write", async (mode) => {
	const plan = azurePlan(mode === "QC alias" ? "qc" : "delivery");
	const rows = azureCredentials(
		mode === "malformed account"
			? "bad name"
			: mode === "forged pin"
				? "sdaccount"
				: "hdaccount",
	);
	if (mode === "missing account") rows.pop();
	if (mode === "forged pin") {
		const target = plan.outputs[1];
		if (target?.kind !== "AZURE") throw new Error("Missing fixture output");
		target.expectedAccountName = "claimed";
	}
	credentialLookup.mockResolvedValue(rows);
	expect((await POST(request({ name: "invalid", plan }))).status).toBe(400);
	expect(
		(
			await PATCH(
				request({ plan, expectedUpdatedAt: updatedAt }, "PATCH"),
				params,
			)
		).status,
	).toBe(400);
	expect((await submit(request({ plan }))).status).toBe(400);
	expect(createPreset).not.toHaveBeenCalled();
	expect(edit).not.toHaveBeenCalled();
	expect(launch).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
});

it("leaves unpinned independent Azure containers portable without an account lookup", async () => {
	const plan = azurePlan("delivery");
	const target = plan.outputs[1];
	if (target?.kind !== "AZURE") throw new Error("Missing fixture output");
	target.container = "separate";
	expect((await POST(request({ name: "independent", plan }))).status).toBe(201);
	expect(createPreset.mock.calls[0]?.[0].data.body.outputs).toEqual(
		plan.outputs,
	);
	expect(
		(
			await PATCH(
				request({ plan, expectedUpdatedAt: updatedAt }, "PATCH"),
				params,
			)
		).status,
	).toBe(200);
	expect(edit.mock.calls[0]?.[0].data.body.outputs).toEqual(plan.outputs);
	expect(credentialLookup).not.toHaveBeenCalled();
	expect((await submit(request({ plan }))).status).toBe(201);
	expect(launch.mock.calls[0]?.[0].data.plan.outputs).toEqual(plan.outputs);
	expect(credentialLookup).toHaveBeenCalledOnce();
	expect(credentialLookup).toHaveBeenCalledWith({
		select: { id: true, provider: true },
	});
});

it.each([
	"input",
	"output",
] as const)("validates a single Azure %s pin on all create and update paths", async (side) => {
	const plan = singleAzurePlan(side);
	credentialLookup.mockResolvedValue(azureCredentials("thirdaccount"));
	const save = () => POST(request({ name: "single", plan }));
	const patch = () =>
		PATCH(request({ plan, expectedUpdatedAt: updatedAt }, "PATCH"), params);
	const issue = () => submit(request({ plan }));
	for (const action of [save, patch, issue])
		expect((await action()).status).toBe(400);
	expect(createPreset).not.toHaveBeenCalled();
	expect(edit).not.toHaveBeenCalled();
	expect(launch).not.toHaveBeenCalled();
	expect(enqueue).not.toHaveBeenCalled();
	credentialLookup.mockResolvedValue(azureCredentials("sdaccount"));
	expect((await save()).status).toBe(201);
	expect((await patch()).status).toBe(200);
	expect((await issue()).status).toBe(201);
	expect(launch.mock.calls[0]?.[0].data.plan).toMatchObject({
		inputs: plan.inputs,
		outputs: plan.outputs,
	});
});
