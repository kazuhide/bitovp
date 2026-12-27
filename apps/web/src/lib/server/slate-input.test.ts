import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@bitmovin/api-sdk", () => {
	class Resource {
		constructor(obj?: Record<string, unknown>) {
			Object.assign(this, obj);
		}
	}
	return {
		S3Input: Resource,
		GenericS3Input: Resource,
		AwsCloudRegion: { AP_NORTHEAST_1: "AP_NORTHEAST_1" },
		S3AccessStyle: { VIRTUAL_HOSTED: "VIRTUAL_HOSTED", PATH: "PATH" },
		GcsInput: Resource,
		AzureInput: Resource,
		S3SignatureVersion: { V2: "S3_V2", V4: "S3_V4" },
	};
});

import { planSlateInput } from "./slate-input";

/**
 * The per-provider WIRE parameters, pinned against the worker's
 * `slate-register.ts` / `exec-shared.ts` table — the two must not drift, and
 * the one measured trap  is asserted.
 */
async function wire(
	plan: ReturnType<typeof planSlateInput>,
): Promise<{ path: string; call: string; params: Record<string, unknown> }> {
	if (!plan.ok) {
		throw new Error(plan.reason);
	}
	const calls: { call: string; params: Record<string, unknown> }[] = [];
	const create = (call: string) => async (params: Record<string, unknown>) => {
		calls.push({ call, params });
		return { id: "input-1" };
	};
	const api = {
		encoding: {
			inputs: {
				s3: { create: create("s3") },
				genericS3: { create: create("genericS3") },
				gcs: { create: create("gcs") },
				azure: { create: create("azure") },
			},
		},
	} as never;
	const id = await plan.create(api);
	expect(id).toBe("input-1");
	const [only] = calls;
	if (!only) {
		throw new Error("no SDK call");
	}
	return { path: plan.path, ...only };
}

const SECRET = { accessKeyId: "AKIAFAKE", secretAccessKey: "fake-secret" };

describe("planSlateInput — provider table (mirrors the worker's)", () => {
	it("AWS_S3", async () => {
		expect(
			await wire(
				planSlateInput(
					{
						provider: "AWS_S3",
						config: { region: "ap-northeast-1" },
						secret: SECRET,
					},
					"b",
					"n",
				),
			),
		).toEqual({
			path: "/encoding/inputs/s3",
			call: "s3",
			params: {
				name: "n",
				bucketName: "b",
				cloudRegion: "AP_NORTHEAST_1",
				accessKey: "AKIAFAKE",
				secretKey: "fake-secret",
			},
		});
	});

	it("AKAMAI_OBJECT_STORAGE uses the inspected cluster and path style over HTTPS", async () => {
		const plan = planSlateInput(
			{
				provider: "AKAMAI_OBJECT_STORAGE",
				config: { host: "jp-osa-1.linodeobjects.com" },
				secret: SECRET,
			},
			"b",
			"n",
		);
		expect((await wire(plan)).params).toMatchObject({
			host: "jp-osa-1.linodeobjects.com",
			port: 443,
			ssl: true,
			accessStyle: "PATH",
			signingRegion: "jp-osa-1",
			signatureVersion: "S3_V4",
		});
	});

	it("OCI_OBJECT_STORAGE derives the S3-compat host from namespace+region (C10)", async () => {
		const plan = planSlateInput(
			{
				provider: "OCI_OBJECT_STORAGE",
				config: { namespace: "ns", region: "ap-osaka-1" },
				secret: SECRET,
			},
			"b",
			"n",
		);
		expect((await wire(plan)).params).toMatchObject({
			host: "ns.compat.objectstorage.ap-osaka-1.oraclecloud.com",
			port: 443,
			ssl: true,
			accessStyle: "PATH",
			signingRegion: "ap-osaka-1",
			signatureVersion: "S3_V4",
		});
	});

	it.each([
		{ settings: {}, port: 443, ssl: true },
		{ settings: { ssl: false }, port: 80, ssl: false },
		{ settings: { port: 8443 }, port: 8443, ssl: true },
	])("sends the actual inspection port to GenericS3 for $settings", async ({
		settings,
		port,
		ssl,
	}) => {
		const plan = planSlateInput(
			{
				provider: "GENERIC_S3",
				config: { host: "storage.example.org", ...settings },
				secret: SECRET,
			},
			"bucket",
			"slate",
		);
		expect((await wire(plan)).params).toMatchObject({
			host: "storage.example.org",
			port,
			ssl,
			accessStyle: "PATH",
			signingRegion: "us-east-1",
			signatureVersion: "S3_V4",
			accessKey: SECRET.accessKeyId,
			secretKey: SECRET.secretAccessKey,
		});
	});

	it("GENERIC_S3 applies endpoint and addressing from its credential", async () => {
		const plan = planSlateInput(
			{
				provider: "GENERIC_S3",
				config: {
					host: "minio.local",
					port: 9000,
					ssl: false,
					signatureVersion: "S3_V2",
					accessStyle: "VIRTUAL_HOSTED",
					signingRegion: "eu-west-1",
				},
				secret: SECRET,
			},
			"b",
			"n",
		);
		expect((await wire(plan)).params).toMatchObject({
			host: "minio.local",
			port: 9000,
			ssl: false,
			signatureVersion: "S3_V2",
			accessStyle: "VIRTUAL_HOSTED",
			signingRegion: "eu-west-1",
		});
	});

	it("GCS_HMAC and AZURE_BLOB use their own secret fields", async () => {
		expect(
			(
				await wire(
					planSlateInput(
						{
							provider: "GCS_HMAC",
							config: {},
							secret: { accessKey: "g", secret: "s" },
						},
						"b",
						"n",
					),
				)
			).params,
		).toEqual({ name: "n", bucketName: "b", accessKey: "g", secretKey: "s" });
		expect(
			(
				await wire(
					planSlateInput(
						{
							provider: "AZURE_BLOB",
							config: { accountName: "acct" },
							secret: { accountKey: "k" },
						},
						"c",
						"n",
					),
				)
			).params,
		).toEqual({
			name: "n",
			container: "c",
			accountName: "acct",
			accountKey: "k",
		});
	});

	it("plans an Entra-authenticated Azure input for slate registration", async () => {
		const servicePrincipal = {
			tenantId: "2a1b4f67-149e-4871-90a4-a65bae17a3bd",
			clientId: "74b7454b-814b-418c-8203-07c1572c97b8",
			clientSecret: "fixture-client-secret",
		};
		const result = await wire(
			planSlateInput(
				{
					provider: "AZURE_BLOB",
					config: { accountName: "acct" },
					secret: servicePrincipal,
				},
				"c",
				"n",
			),
		);
		expect(result.params).toEqual({
			name: "n",
			container: "c",
			accountName: "acct",
			servicePrincipal,
		});
	});

	it("refuses a missing secret field BY NAME and an unsupported provider", () => {
		expect(
			planSlateInput(
				{ provider: "AWS_S3", config: {}, secret: { accessKeyId: "a" } },
				"b",
				"n",
			),
		).toEqual({
			ok: false,
			reason: "S3 credential carries no secretAccessKey",
		});
		expect(
			planSlateInput(
				{ provider: "AKAMAI_NETSTORAGE", config: {}, secret: {} },
				"b",
				"n",
			),
		).toMatchObject({
			ok: false,
			reason: expect.stringContaining("not supported"),
		});
	});
});
