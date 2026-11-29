import BitmovinApi from "@bitmovin/api-sdk";
import { expect, it, vi } from "vitest";
import {
	CLOUD_ACCOUNT_CREATE_SCHEMAS,
	type CloudProviderId,
	REGION_SETTINGS_SCHEMAS,
} from "@/lib/infrastructure/schemas";
import { cloudAccountOps } from "./infrastructure-sdk";

vi.mock("server-only", () => ({}));

const common = {
	name: "Editorial account",
	description: "Reserved for editorial workloads",
};
const accountCases = [
	{
		provider: "aws",
		variant: "role",
		fields: { accountNumber: "123456789012", roleName: "EncodingRole" },
	},
	{
		provider: "aws",
		variant: "legacy keys",
		fields: {
			accountNumber: "123456789012",
			accessKey: "aws-test-key",
			secretKey: "aws-test-secret",
		},
	},
	{
		provider: "gce",
		variant: "service account credentials",
		fields: { serviceAccountCredentials: '{"project_id":"encoding-fixture"}' },
	},
	{
		provider: "gce",
		variant: "split credentials",
		fields: {
			serviceAccountEmail: "encode@example.test",
			privateKey: "gce-test-key",
			projectId: "encoding-fixture",
		},
	},
	{
		provider: "azure",
		variant: "subscription",
		fields: {
			subscriptionId: "azure-test-subscription",
			resourceGroupId: "azure-test-resource-group",
			tenantId: "azure-test-tenant",
		},
	},
	{
		provider: "akamai",
		variant: "API token",
		fields: { apiToken: "akamai-test-token" },
	},
	{
		provider: "oci",
		variant: "tenancy",
		fields: {
			tenancyId: "oci-test-tenancy",
			compartmentId: "oci-test-compartment",
		},
	},
] satisfies {
	provider: CloudProviderId;
	variant: string;
	fields: Record<string, unknown>;
}[];

const regionCases = [
	{
		provider: "aws",
		region: "AP_NORTHEAST_1",
		fields: {
			securityGroupId: "sg-test",
			subnetId: "subnet-test",
			limitParallelEncodings: 12,
			sshPort: 2222,
		},
	},
	{
		provider: "gce",
		region: "ASIA_NORTHEAST_1",
		fields: { network: "network-test", subnetId: "subnet-test" },
	},
	{
		provider: "azure",
		region: "JAPAN_EAST",
		fields: { networkName: "network-test", subnetName: "subnet-test" },
	},
	{
		provider: "akamai",
		region: "JP_OSA",
		fields: { subnetId: 172, firewallId: 593 },
	},
	{
		provider: "oci",
		region: "US_ASHBURN_1",
		fields: { subnetId: "subnet-test" },
	},
] satisfies {
	provider: CloudProviderId;
	region: string;
	fields: Record<string, unknown>;
}[];

const ID = "01ff147a-bce3-461f-93aa-21bc18a38a76";

function captureRequests() {
	const requests: {
		method: string | undefined;
		path: string;
		body: unknown;
	}[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		requests.push({
			method: init?.method,
			path: new URL(url).pathname,
			body: JSON.parse(String(init?.body)),
		});
		return Response.json({ status: "SUCCESS", data: { result: { id: ID } } });
	};
	return { api: new BitmovinApi({ apiKey: "fixture", fetch }), requests };
}

it.each(
	accountCases,
)("sends exact Cloud Connect account form fields for $provider ($variant)", async ({
	provider,
	fields,
}) => {
	const expected = { ...common, ...fields };
	const validated = CLOUD_ACCOUNT_CREATE_SCHEMAS[provider].parse(
		expected,
	) as Record<string, unknown>;
	const { api, requests } = captureRequests();

	await expect(
		cloudAccountOps(api, provider).create(validated),
	).resolves.toMatchObject({ id: ID });
	expect(requests).toEqual([
		{
			method: "POST",
			path: `/v1/encoding/infrastructure/${provider}`,
			body: expected,
		},
	]);
});

it.each(
	regionCases,
)("sends exact Cloud Connect region form fields for $provider", async ({
	provider,
	region,
	fields,
}) => {
	const expected = {
		...fields,
		name: "News network",
		description: "Primary editorial subnet",
	};
	const validated = REGION_SETTINGS_SCHEMAS[provider].parse(expected) as Record<
		string,
		unknown
	>;
	const { api, requests } = captureRequests();

	await expect(
		cloudAccountOps(api, provider).regions.create(ID, region, validated),
	).resolves.toMatchObject({ id: ID });
	expect(requests).toEqual([
		{
			method: "POST",
			path: `/v1/encoding/infrastructure/${provider}/${ID}/regions/${region}`,
			body: expected,
		},
	]);
});
