import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 *  PR3 — rule creation is validated AT THE DOOR: the preset must
 * be a usable watch template (core's one-input rule), so the sweep never
 * discovers an unusable rule at fire time.
 */

const ruleFindMany = vi.fn().mockResolvedValue([]);
const ruleCreate = vi.fn();
const groupBy = vi.fn();
const presetFindUnique = vi.fn();
const credentialFindUnique = vi.fn();
const credentialFindMany = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			$transaction<T>(run: (tx: unknown) => Promise<T>) {
				return run(this);
			},
			$executeRaw: vi.fn(async () => 0),
			$queryRaw: vi.fn(async () => []),
			watchRule: { findMany: ruleFindMany, create: ruleCreate },
			watchedObject: { groupBy },
			preset: { findUnique: presetFindUnique },
			credential: {
				findUnique: credentialFindUnique,
				findMany: credentialFindMany,
			},
		},
	}),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GET, POST } from "./route";

const PRESET_ID = "00000000-0000-4000-8000-0000000000e1";
const CRED_ID = "00000000-0000-4000-8000-0000000000e2";

const VALID_PLAN = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"../../../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-dash-hls-streamcondition-on-aws.plan.json",
		),
		"utf8",
	),
);

const body = (over: Record<string, unknown> = {}) => ({
	name: "mezz-drop",
	credentialId: CRED_ID,
	bucket: "hot",
	prefix: "in/",
	presetId: PRESET_ID,
	outputPrefixTemplate: "watch/{basename}",
	...over,
});

const post = (payload: unknown) =>
	new Request("http://test/api/watch-rules", {
		method: "POST",
		body: JSON.stringify(payload),
	});

beforeEach(() => {
	vi.clearAllMocks();
	presetFindUnique.mockResolvedValue({ kind: "FULL_PLAN", body: VALID_PLAN });
	// The HEALTHY default: a real provider that matches the fixture's S3 input.
	// Returning no provider would leave every test in this file exercising the
	// "caller could not resolve one" arm, where the compatibility check is
	// skipped by design — the arm would then be the silent default rather than
	// the deliberate case it is meant to be.
	credentialFindUnique.mockResolvedValue({ id: CRED_ID, provider: "AWS_S3" });
	ruleCreate.mockImplementation(async ({ data }) => ({ id: "r-1", ...data }));
});

describe("POST /api/watch-rules", () => {
	it("refuses retired output templates even when creating an initially disabled rule", async () => {
		presetFindUnique.mockResolvedValueOnce({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				outputs: [{ key: "origin", kind: "SFTP", credentialId: CRED_ID }],
			},
		});
		const response = await POST(post(body({ enabled: false })));
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			details: { issues: [{ code: "PLAN_RETIRED_OUTPUT" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("creates a rule with defaults applied", async () => {
		const res = await POST(post(body()));
		expect(res.status).toBe(201);
		expect(ruleCreate).toHaveBeenCalledWith({
			omit: { s3EventTokenHash: true },
			data: expect.objectContaining({
				name: "mezz-drop",
				triggerMode: "POLL",
				pollIntervalSec: 120,
				stabilityChecks: 2,
				maxConcurrentJobs: 3,
				enabled: true,
			}),
		});
	});

	it("uses directory semantics for event prefixes and rejects other storage providers", async () => {
		const input = body({ triggerMode: "AWS_S3_EVENT", prefix: "in" });
		const res = await POST(post(input));
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({
			triggerMode: "AWS_S3_EVENT",
			enabled: true,
			prefix: "in/",
		});
		expect(ruleCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({ enabled: false, eventEnabled: true }),
			omit: { s3EventTokenHash: true },
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "GENERIC_S3",
		});
		const mismatch = await POST(post(input));
		expect(mismatch.status).toBe(422);
		expect(await mismatch.json()).toEqual({
			error: "Choose a storage credential that supports this event trigger",
			details: { code: "WATCH_TRIGGER_CREDENTIAL_MISMATCH" },
		});
		expect(ruleCreate).toHaveBeenCalledTimes(1);
	});

	it.each([
		"/in/",
		"in//",
		"映".repeat(342),
	])("identifies an invalid event prefix (#%#)", async (prefix) => {
		const res = await POST(post(body({ triggerMode: "AWS_S3_EVENT", prefix })));
		expect(res.status).toBe(422);
		expect(await res.json()).toEqual({
			error: "Choose a valid folder prefix",
			details: { code: "WATCH_FOLDER_PREFIX_INVALID" },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("identifies an invalid Azure account on a matching Azure input", async () => {
		presetFindUnique.mockResolvedValueOnce({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [
					{
						key: "main",
						kind: "AZURE",
						container: "source",
						credentialId: CRED_ID,
					},
				],
			},
		});
		credentialFindUnique.mockResolvedValueOnce({
			id: CRED_ID,
			provider: "AZURE_BLOB",
			config: { accountName: "invalid name" },
		});
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(await res.json()).toEqual({
			error: "Choose an Azure credential with a valid storage account name",
			details: { code: "WATCH_AZURE_ACCOUNT_INVALID" },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it.each([
		["AZURE_BLOB", "AZURE_EVENT_GRID", "AZURE"],
		["GCS_SERVICE_ACCOUNT", "GCS_PUBSUB", "GCS_SERVICE_ACCOUNT"],
	] as const)("binds %s to its event mode and a compatible input", async (provider, triggerMode, kind) => {
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [
					{
						key: "main",
						kind,
						credentialId: CRED_ID,
						name: "upload",
						...(kind === "AZURE"
							? { container: "source" }
							: { bucket: "source" }),
					},
				],
			},
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider,
			config: { accountName: "sourceacct" },
		});
		expect((await POST(post(body({ triggerMode })))).status).toBe(201);
		expect(
			(await POST(post(body({ triggerMode: "AWS_S3_EVENT" })))).status,
		).toBe(422);
		expect(ruleCreate).toHaveBeenCalledTimes(1);
		expect(ruleCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({
				enabled: false,
				eventEnabled: true,
				triggerMode,
			}),
			omit: { s3EventTokenHash: true },
		});
	});

	it("checks Azure scan prefixes literally and requires distinct storage accounts for overlapping containers", async () => {
		const azure = {
			key: "main",
			kind: "AZURE",
			credentialId: CRED_ID,
			container: "hot",
		};
		const outputId = "00000000-0000-4000-8000-0000000000e3";
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [azure],
				outputs: [{ ...azure, key: "origin", credentialId: outputId }],
			},
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "AZURE_BLOB",
			config: { accountName: "sourceacct" },
		});
		credentialFindMany.mockResolvedValue([
			{ id: outputId, config: { accountName: "sourceacct" } },
		]);
		const rule = body({ prefix: "in", outputPrefixTemplate: "in-out/{uuid}" });
		const blocked = await POST(post(rule));
		expect(blocked.status).toBe(422);
		expect(await blocked.json()).toMatchObject({
			details: { issues: [{ code: "SELF_INTERSECTION" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
		const event = await POST(
			post({ ...rule, triggerMode: "AZURE_EVENT_GRID" }),
		);
		expect(event.status).toBe(201);
		expect(await event.json()).toMatchObject({
			prefix: "in/",
			azureAccountName: "sourceacct",
		});
		credentialFindMany.mockResolvedValue([
			{ id: outputId, config: { accountName: "deliveryacct" } },
		]);
		const distinct = await POST(post(rule));
		expect(distinct.status).toBe(201);
		expect(await distinct.json()).toMatchObject({
			prefix: "in",
			azureAccountName: "sourceacct",
		});
	});

	it("requires an Azure output account even when watching GCS uploads", async () => {
		const outputId = "00000000-0000-4000-8000-0000000000e3";
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [{ ...VALID_PLAN.inputs[0], kind: "GCS_SERVICE_ACCOUNT" }],
				outputs: [
					{
						key: "origin",
						kind: "AZURE",
						container: "delivery",
						credentialId: outputId,
					},
				],
			},
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "GCS_SERVICE_ACCOUNT",
		});
		const create = () => POST(post(body({ triggerMode: "GCS_PUBSUB" })));
		credentialFindMany.mockResolvedValue([]);
		const rejected = await create();
		expect(rejected.status).toBe(422);
		expect(await rejected.json()).toMatchObject({
			details: { issues: [{ code: "CREDENTIAL_PROVIDER" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
		credentialFindMany.mockResolvedValue([
			{ id: outputId, config: { accountName: "deliveryacct" } },
		]);
		expect((await create()).status).toBe(201);
	});

	it("rejects a fixed Dolby video path even when it matches the original Azure audio source", async () => {
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [
					{
						key: "main",
						kind: "AZURE",
						container: "source",
						credentialId: CRED_ID,
					},
				],
				ingest: [VALID_PLAN.ingest[1]],
				dolbyStreams: [
					{
						kind: "VISION",
						key: "video",
						inputKey: "main",
						videoInputPath: VALID_PLAN.ingest[1].inputPath,
					},
				],
			},
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "AZURE_BLOB",
			config: { accountName: "sourceacct" },
		});
		const result = await POST(post(body({ triggerMode: "AZURE_EVENT_GRID" })));
		expect(result.status).toBe(422);
		expect(await result.json()).toMatchObject({
			details: { issues: [{ code: "UNSUPPORTED_SOURCE" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("refuses a watch preset with fixed HDR10+ video and JSON before saving the rule", async () => {
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				hdr10PlusStreams: [
					{
						key: "picture",
						inputKey: "main",
						videoInputPath: "old.mov",
						metadataInputPath: "old.json",
					},
				],
			},
		});
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({
			details: { issues: [{ code: "HDR10_PLUS_SIDECAR" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("refuses a credential whose provider cannot back the template's input", async () => {
		// The fixture's sole input is S3, so an Azure credential cannot back it.
		// Before this check the rule saved happily, claimed objects, and failed
		// on every one of them in the worker's credential mapping — with the
		// reason invisible at folder-configuration time.
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "AZURE_BLOB",
		});
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(JSON.stringify(await res.json())).toContain("CREDENTIAL_PROVIDER");
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("refuses a template whose input kind substitution cannot target", async () => {
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [
					{
						key:
							(VALID_PLAN as { inputs: { key: string }[] }).inputs[0]?.key ??
							"in",
						kind: "HTTPS",
						host: "example.com",
						name: "external in",
					},
				],
			},
		});
		credentialFindUnique.mockResolvedValue({
			id: CRED_ID,
			provider: "AZURE_BLOB",
		});
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(JSON.stringify(await res.json())).toContain("INPUT_KIND");
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("still creates when the credential DOES back the input kind", async () => {
		// The accept arm, so the two refusals above cannot be satisfied by a
		// guard that refuses everything — the failure mode this file already
		// caught once (review-299 F2 pinned the WIRING, not just the rule).
		credentialFindUnique.mockResolvedValue({ id: CRED_ID, provider: "AWS_S3" });
		expect((await POST(post(body()))).status).toBe(201);
		expect(ruleCreate).toHaveBeenCalled();
	});

	it("refuses an uppercase/spacey name (it becomes a label and a path token)", async () => {
		expect((await POST(post(body({ name: "Mezz Drop" })))).status).toBe(400);
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("refuses a rule whose preset writes into the folder it watches", async () => {
		/**
		 * The guard's WIRING, which was pinned by nothing (review-299 F2):
		 * deleting the `watchSelfIntersectionIssues` call from this route left
		 * all 27 tests here green. The core rule was well tested; the route that
		 * has to call it was not, which is the same shape as the corpus
		 * verifier's unpinned call site one PR earlier.
		 *
		 * The plan's outputs are pointed at the watched bucket, and the template
		 * renders under the watched prefix — the unbounded, billable re-encode
		 * loop of F63-RUN-002.
		 */
		const looping = structuredClone(VALID_PLAN) as {
			outputs: Record<string, unknown>[];
		};
		for (const output of looping.outputs) {
			output.credentialId = CRED_ID;
			output.bucket = "hot";
		}
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: looping,
		});
		const res = await POST(
			post(body({ prefix: "in/", outputPrefixTemplate: "in/out/{basename}" })),
		);
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({
			details: { issues: [{ code: "SELF_INTERSECTION" }] },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("still creates the rule when the outputs are somewhere else", async () => {
		// The arm that keeps the pin above honest: the 422 must come from the
		// OVERLAP, not from the fixture being unusable as a template.
		const elsewhere = structuredClone(VALID_PLAN) as {
			outputs: Record<string, unknown>[];
		};
		for (const output of elsewhere.outputs) {
			output.credentialId = CRED_ID;
			output.bucket = "delivery";
		}
		presetFindUnique.mockResolvedValue({ kind: "FULL_PLAN", body: elsewhere });
		const res = await POST(
			post(body({ prefix: "in/", outputPrefixTemplate: "in/out/{basename}" })),
		);
		expect(res.status).toBe(201);
		expect(ruleCreate).toHaveBeenCalled();
	});

	it.each([
		null,
		{ kind: "LADDER", body: {} },
	])("identifies a missing or incompatible preset (#%#)", async (preset) => {
		presetFindUnique.mockResolvedValueOnce(preset);
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(await res.json()).toEqual({
			error: "Preset must exist and be a FULL_PLAN preset",
			details: { code: "WATCH_PRESET_UNAVAILABLE" },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("refuses a preset that cannot serve as a watch TEMPLATE, naming why", async () => {
		presetFindUnique.mockResolvedValue({
			kind: "FULL_PLAN",
			body: {
				...VALID_PLAN,
				inputs: [
					...VALID_PLAN.inputs,
					{ ...VALID_PLAN.inputs[0], key: "second" },
				],
			},
		});
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		const payload = (await res.json()) as {
			details: { issues: { code: string }[] };
		};
		expect(payload.details.issues[0]).toMatchObject({ code: "INPUT_COUNT" });
	});

	it("refuses a missing credential", async () => {
		credentialFindUnique.mockResolvedValue(null);
		const res = await POST(post(body()));
		expect(res.status).toBe(422);
		expect(await res.json()).toEqual({
			error: "Credential does not exist",
			details: { code: "WATCH_CREDENTIAL_UNAVAILABLE" },
		});
		expect(ruleCreate).not.toHaveBeenCalled();
	});

	it("maps the unique-name P2002 to a 409", async () => {
		const err = new Error("unique") as Error & { code: string };
		err.code = "P2002";
		ruleCreate.mockRejectedValue(err);
		expect((await POST(post(body()))).status).toBe(409);
	});
});

describe("GET /api/watch-rules", () => {
	it("merges per-state object counts onto each rule", async () => {
		ruleFindMany.mockResolvedValue([
			{
				id: "r-1",
				name: "a",
				credential: { label: "cred" },
				preset: { name: "p" },
			},
		]);
		groupBy.mockResolvedValue([
			{ watchRuleId: "r-1", state: "SUBMITTED", _count: { _all: 3 } },
			{ watchRuleId: "r-1", state: "ERROR", _count: { _all: 1 } },
		]);
		const res = await GET();
		const rows = (await res.json()) as {
			objectCounts: Record<string, number>;
			credentialLabel: string;
		}[];
		expect(rows[0]?.objectCounts).toEqual({ SUBMITTED: 3, ERROR: 1 });
		expect(rows[0]?.credentialLabel).toBe("cred");
	});
});
