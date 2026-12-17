import { samplePresetPlan } from "@bitovp/core/presets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.fn();
const transaction = vi.fn();
const encrypt = vi.fn(async () => "encrypted");
const update = vi.fn();
const remove = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => {
	vi.unstubAllEnvs();
});

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		credentials: { get, update, remove },
		prisma: { $transaction: transaction },
		cipher: { encrypt },
	}),
}));

import { DELETE, GET, PATCH } from "./route";

const ID = "3f1f0e8e-2c5b-4a4e-9a64-0f6f4d2c9b11";
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function patchRequest(body: unknown): Request {
	return new Request(`http://test/api/credentials/${ID}`, {
		method: "PATCH",
		body: JSON.stringify(body),
	});
}

describe("PATCH /api/credentials/[id]", () => {
	it("rejects non-uuid ids without touching the store", async () => {
		const res = await PATCH(patchRequest({ label: "x" }), params("../etc"));
		expect(res.status).toBe(400);
		expect(get).not.toHaveBeenCalled();
	});

	it("404s on unknown credentials", async () => {
		get.mockResolvedValueOnce(null);
		const res = await PATCH(patchRequest({ label: "x" }), params(ID));
		expect(res.status).toBe(404);
	});

	it("updates label/config without re-encrypting the secret", async () => {
		get.mockResolvedValueOnce({ id: ID, provider: "AWS_S3" });
		update.mockResolvedValueOnce({ id: ID });
		const res = await PATCH(
			patchRequest({ label: "renamed", config: { region: "eu-west-1" } }),
			params(ID),
		);
		expect(res.status).toBe(200);
		expect(update).toHaveBeenCalledWith(ID, {
			label: "renamed",
			config: { region: "eu-west-1" },
			secret: undefined,
		});
	});

	it("re-serializes the secret when re-keying", async () => {
		get.mockResolvedValueOnce({ id: ID, provider: "AWS_S3" });
		update.mockResolvedValueOnce({ id: ID });
		await PATCH(
			patchRequest({
				secret: { accessKeyId: "a", secretAccessKey: "s" },
			}),
			params(ID),
		);
		expect(update).toHaveBeenCalledWith(ID, {
			label: undefined,
			config: undefined,
			secret: JSON.stringify({ accessKeyId: "a", secretAccessKey: "s" }),
		});
	});

	it("keeps an Azure key-only rotation independent of the watch graph", async () => {
		get.mockResolvedValueOnce({ id: ID, provider: "AZURE_BLOB" });
		update.mockResolvedValueOnce({ id: ID });
		const secret = { accountKey: "replacement" };
		expect((await PATCH(patchRequest({ secret }), params(ID))).status).toBe(
			200,
		);
		expect(update).toHaveBeenCalledWith(
			ID,
			expect.objectContaining({ secret: JSON.stringify(secret) }),
		);
		expect(transaction).not.toHaveBeenCalled();
	});

	it.each([
		["sourceacct", "template", 422],
		["otheracct", "template", 200],
		["deliveryacct", "template", 200],
		["sourceacct", "snapshot", 200],
		["sourceacct", "unrelated", 200],
	] as const)("serializes Azure account changes and rolls back a new watch cycle (%s, %s)", async (accountName, binding, status) => {
		const sourceId = "00000000-0000-4000-8000-0000000000c1";
		const s3Id = "00000000-0000-4000-8000-0000000000c2";
		const plan = samplePresetPlan("fixed-bitrate-hls-on-aws");
		const shared = { kind: "AZURE", container: "shared" };
		const s3 = { kind: "S3", bucket: "source-bucket", credentialId: s3Id };
		const base = { prefix: "in/", outputPrefixTemplate: "in/{uuid}" };
		// A portable template has no account pin. Its output account is
		// resolved afresh for every upload, unlike a location override.
		const rules = [
			{
				...base,
				id: s3Id,
				presetId: s3Id,
				bucket: s3.bucket,
				credentialId: s3Id,
				credential: { provider: "AWS_S3" },
				...(binding === "snapshot" && {
					outputCredentialId: ID,
					outputCredential: { provider: "AZURE_BLOB" },
					outputAzureAccountName: "deliveryacct",
					outputBucket: shared.container,
				}),
				preset: {
					body: {
						...plan,
						inputs: [{ ...s3, key: "main" }],
						outputs: [
							{
								...shared,
								key: "origin",
								credentialId: binding === "unrelated" ? sourceId : ID,
							},
						],
					},
				},
			},
			{
				...base,
				id: sourceId,
				presetId: sourceId,
				bucket: shared.container,
				credentialId: sourceId,
				credential: { provider: "AZURE_BLOB" },
				azureAccountName: "sourceacct",
				preset: {
					body: {
						...plan,
						inputs: [{ ...shared, key: "main", credentialId: sourceId }],
						outputs: [{ ...s3, key: "origin" }],
					},
				},
			},
		];
		const provider = "AZURE_BLOB";
		// The unlocked read may be stale even when it appears to match.
		get.mockResolvedValueOnce({ id: ID, provider, config: { accountName } });
		update.mockResolvedValue({ id: ID, provider, config: { accountName } });
		const events: string[] = [];
		let committed = {
			config: { accountName: "deliveryacct" },
			encryptedSecret: "original",
		};
		transaction.mockImplementationOnce(async (run) => {
			let row = committed;
			const result = await run({
				$executeRaw: async (sql: TemplateStringsArray) => {
					expect(sql.join("")).toContain("pg_advisory_xact_lock");
					expect(sql.join("")).toContain("watch-rules:");
					events.push("lock");
				},
				credential: {
					findUnique: async () => {
						events.push("read");
						return { id: ID, provider, config: row.config };
					},
					findUniqueOrThrow: async () => ({ provider }),
					update: async ({ data }: { data: typeof row }) => {
						events.push("update");
						row = { ...row, ...data };
						return { id: ID, provider, config: row.config };
					},
					findMany: async () => {
						events.push("resolve");
						return [{ id: ID, config: row.config }];
					},
				},
				watchRule: {
					findMany: async () => {
						events.push("rules");
						return rules;
					},
				},
			});
			committed = row;
			events.push("commit");
			return result;
		});
		const secret = { accountKey: "replacement" };
		const result = await PATCH(
			patchRequest({ config: { accountName }, secret }),
			params(ID.toUpperCase()),
		);
		expect(result.status).toBe(status);
		expect(update).not.toHaveBeenCalled();
		expect(encrypt).toHaveBeenCalledWith(
			JSON.stringify(secret),
			`credential:${ID}:AZURE_BLOB`,
		);
		expect(events).toEqual([
			"lock",
			"read",
			"update",
			...(accountName === "deliveryacct" ? [] : ["rules"]),
			...(accountName !== "deliveryacct" && binding === "template"
				? ["resolve"]
				: []),
			...(status === 200 ? ["commit"] : []),
		]);
		if (status === 422) {
			expect(await result.json()).toMatchObject({
				details: { code: "WATCH_RULE_CYCLE" },
			});
			expect(committed).toEqual({
				config: { accountName: "deliveryacct" },
				encryptedSecret: "original",
			});
		} else {
			expect(committed.config.accountName).toBe(accountName);
			expect(committed.encryptedSecret).toBe("encrypted");
			expect(await result.json()).not.toHaveProperty("encryptedSecret");
		}
	});

	it("rejects a secret of the wrong shape for the row's provider", async () => {
		get.mockResolvedValueOnce({ id: ID, provider: "AZURE_BLOB" });
		const res = await PATCH(
			patchRequest({ secret: { secretAccessKey: "wrong" } }),
			params(ID),
		);
		expect(res.status).toBe(400);
		expect(update).not.toHaveBeenCalled();
	});

	it("returns a stable locale-owned code when a Generic S3 endpoint is blocked", async () => {
		vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "allowed.example.com");
		get.mockResolvedValueOnce({ id: ID, provider: "GENERIC_S3" });
		const res = await PATCH(
			patchRequest({ config: { host: "blocked.example.com", ssl: true } }),
			params(ID),
		);
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({
			details: { code: "STORAGE_ENDPOINT_NOT_ALLOWED" },
		});
		expect(update).not.toHaveBeenCalled();
	});
});

describe("GET/DELETE /api/credentials/[id]", () => {
	it("GET 404s when missing", async () => {
		get.mockResolvedValueOnce(null);
		const res = await GET(new Request("http://test"), params(ID));
		expect(res.status).toBe(404);
	});

	it("DELETE returns 204", async () => {
		remove.mockResolvedValueOnce(undefined);
		const res = await DELETE(new Request("http://test"), params(ID));
		expect(res.status).toBe(204);
	});

	it("returns 404 when the organization cannot see the credential", async () => {
		remove.mockRejectedValueOnce({ code: "P2025" });
		const res = await DELETE(new Request("http://test"), params(ID));
		expect(res.status).toBe(404);
	});

	it.each([
		{ constraint: "FileQcJob_activeCredentialId_tenant_fkey" },
		{ field_name: "RemediationJob_activeSrcCredentialId_tenant_fkey" },
		{ field_name: "RemediationJob_activeDstCredentialId_tenant_fkey (index)" },
		{
			field_name:
				"EncodingJob_activeFileQcStagingCredentialId_tenant_fkey (index)",
		},
		{
			constraint: "EncodingJob_activeFileQcDestinationCredentialId_tenant_fkey",
		},
	])("reports an active File QC credential dependency (%j)", async (meta) => {
		remove.mockRejectedValueOnce({ code: "P2003", meta });
		const res = await DELETE(new Request("http://test"), params(ID));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "FILE_QC_CREDENTIAL_IN_USE" },
		});
	});

	it.each([
		{ constraint: "VodClipOperation_outputCredentialId_fkey" },
		{ field_name: "VodClipOperation_outputCredentialId_fkey" },
		{ field_name: "VodClipOperation_outputCredentialId_fkey (index)" },
	])("reports that deleting a saved VOD delivery credential is blocked (%j)", async (meta) => {
		remove.mockRejectedValueOnce({
			code: "P2003",
			meta,
		});
		const res = await DELETE(new Request("http://test"), params(ID));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "VOD_CLIP_CREDENTIAL_IN_USE" },
		});
	});
});
