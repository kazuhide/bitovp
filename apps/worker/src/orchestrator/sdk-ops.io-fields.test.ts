import {
	type CompiledOperation,
	planInputSchema,
	planOutputSchema,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep, type ResolvedCredential } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());

const fixtureName = "Transport fixture";
const fixtureId = "00000000-0000-4000-8000-000000000006";
const destination = { bucketName: "reference-media" };
const bucket = { bucket: destination.bucketName };
const s3Secret = {
	accessKeyId: "fixture-key",
	secretAccessKey: "fixture-secret",
};
const s3Wire = { accessKey: "fixture-key", secretKey: "fixture-secret" };
const awsRegion = { region: "ap-northeast-1" };
const awsCloudRegion = { cloudRegion: "AP_NORTHEAST_1" };
const gcsJson = '{"project_id":"fixture"}';
const gcsRegion = { cloudRegion: "ASIA_NORTHEAST_1" };
const gcsServiceAccount: ResolvedCredential = {
	provider: "GCS_SERVICE_ACCOUNT",
	config: {},
	secret: { serviceAccountJson: gcsJson },
};
const azureCredential: ResolvedCredential = {
	provider: "AZURE_BLOB",
	config: { accountName: "encode-fixture" },
	secret: { accountKey: "fixture-key" },
};
const azureWire = {
	container: "encodings",
	accountName: "encode-fixture",
	accountKey: "fixture-key",
};
const genericS3Config = {
	host: "s3.example.test",
	port: 8080,
	ssl: false,
	signatureVersion: "S3_V2",
};
const genericS3AdvancedConfig = {
	host: "virtual-s3.example.test",
	port: 443,
	ssl: true,
	signatureVersion: "S3_V4",
	accessStyle: "VIRTUAL_HOSTED",
	signingRegion: "eu-west-1",
};
const genericS3Credential: ResolvedCredential = {
	provider: "GENERIC_S3",
	config: genericS3Config,
	secret: s3Secret,
};
const roleArn = "arn:aws:iam::123456789012:role/fixture";
const roleCredential: ResolvedCredential = {
	provider: "AWS_S3_ROLE_BASED",
	config: { roleArn, region: "ap-northeast-1" },
	secret: {},
};
const roleWire = {
	...destination,
	roleArn,
	externalIdMode: "GLOBAL",
	cloudRegion: "AP_NORTHEAST_1",
};
const roleLookupName = `bitovp-role-${fixtureId}`;
const netStorageConfig = {
	host: "storage.example.test",
	username: "fixture-user",
};
const netStorageCredential: ResolvedCredential = {
	provider: "AKAMAI_NETSTORAGE",
	config: netStorageConfig,
	secret: { password: "fixture-password" },
};
const netStorageWire = { ...netStorageConfig, ...netStorageCredential.secret };

const staticIngestPoints = [
	{
		name: "Reference primary",
		streamKeyConfiguration: { type: "ASSIGN", streamKeyId: fixtureId },
	},
];
const dynamicIngestPoints = [
	{ applicationName: "feed", streamKey: "fixture-key" },
];
const srtConnection = {
	mode: "CALLER",
	host: "feed.example.test",
	port: 4200,
	path: "fixture-stream",
	latency: 145,
	keyLength: 128,
};
const srtBackup = {
	delayThreshold: 8,
	srtInputs: [{ mode: "LISTENER", port: 3200 }],
};
const zixiConnection = {
	host: "zixi.example.test",
	port: 2077,
	stream: "fixture-feed",
	latency: 1600,
	minBitrate: 1500,
	decryptionType: "AES_128",
};
const zixiSecret = {
	password: "fixture-password",
	decryptionKey: "fixture-key",
};
const hlsFeed = {
	url: "https://feed.example.test/index.m3u8",
	adMarkersSource: "MANIFEST",
};

type RequestFixture = {
	kind: CompiledOperation["kind"];
	path: string;
	type: string;
	payload: Record<string, unknown>;
	credential?: ResolvedCredential;
	wire: Record<string, unknown>;
	defaultName?: string;
	declaration?: Record<string, unknown>;
};

const cases: RequestFixture[] = [
	{
		kind: "CREATE_INPUT_REDUNDANT_RTMP",
		path: "inputs/redundant-rtmp",
		type: "REDUNDANT_RTMP",
		payload: { delayThreshold: 12, staticIngestPoints },
		wire: { delayThreshold: 12, staticIngestPoints },
	},
	{
		kind: "CREATE_INPUT_REDUNDANT_RTMP",
		path: "inputs/redundant-rtmp",
		type: "REDUNDANT_RTMP",
		payload: { delayThreshold: 12, ingestPoints: dynamicIngestPoints },
		wire: { delayThreshold: 12, ingestPoints: dynamicIngestPoints },
	},
	{
		kind: "CREATE_INPUT_SRT",
		path: "inputs/srt",
		type: "SRT",
		payload: { ...srtConnection, backupSrtInputs: srtBackup },
		credential: {
			provider: "SRT_PASSPHRASE",
			config: {},
			secret: { passphrase: "0123456789abcdef" },
		},
		wire: {
			...srtConnection,
			passphrase: "0123456789abcdef",
			backupSrtInputs: {
				delayThreshold: 8,
				srtInputs: [{ type: "SRT", mode: "LISTENER", port: 3200 }],
			},
		},
	},
	{
		kind: "CREATE_INPUT_ZIXI",
		path: "inputs/zixi",
		type: "ZIXI",
		payload: zixiConnection,
		credential: { provider: "ZIXI", config: {}, secret: zixiSecret },
		wire: { ...zixiConnection, ...zixiSecret },
	},
	{
		kind: "CREATE_INPUT_HLS_LIVE",
		path: "inputs/hls",
		type: "HLS",
		payload: hlsFeed,
		wire: hlsFeed,
	},
	{
		kind: "CREATE_INPUT_HTTPS",
		path: "inputs/https",
		type: "HTTPS",
		payload: { host: "source.example.test" },
		wire: { host: "source.example.test" },
		defaultName: "HTTPS Input",
		declaration: { host: "source.example.test" },
	},
	{
		kind: "CREATE_INPUT_S3",
		path: "inputs/s3",
		type: "S3",
		payload: destination,
		credential: { provider: "AWS_S3", config: awsRegion, secret: s3Secret },
		wire: { ...destination, ...s3Wire, ...awsCloudRegion },
		defaultName: "S3 Input",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_S3",
		path: "outputs/s3",
		type: "S3",
		payload: destination,
		credential: { provider: "AWS_S3", config: awsRegion, secret: s3Secret },
		wire: { ...destination, ...s3Wire, ...awsCloudRegion },
		defaultName: "S3 Output",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_S3",
		path: "outputs/s3",
		type: "S3",
		payload: destination,
		credential: {
			provider: "AWS_S3",
			config: { region: "il-central-1" },
			secret: s3Secret,
		},
		wire: { ...destination, ...s3Wire },
		defaultName: "S3 Output",
		declaration: bucket,
	},
	{
		kind: "CREATE_INPUT_S3_ROLE_BASED",
		path: "inputs/s3-role-based",
		type: "S3_ROLE_BASED",
		payload: destination,
		credential: roleCredential,
		wire: roleWire,
		defaultName: "S3 Role-Based Input",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_S3_ROLE_BASED",
		path: "outputs/s3-role-based",
		type: "S3_ROLE_BASED",
		payload: destination,
		credential: roleCredential,
		wire: roleWire,
		defaultName: "S3 Role-Based Output",
		declaration: bucket,
	},
	{
		kind: "CREATE_INPUT_AZURE",
		path: "inputs/azure",
		type: "AZURE",
		payload: { container: "encodings" },
		credential: azureCredential,
		wire: azureWire,
		defaultName: "Azure Input",
		declaration: { container: "encodings" },
	},
	{
		kind: "CREATE_OUTPUT_AZURE",
		path: "outputs/azure",
		type: "AZURE",
		payload: { container: "encodings" },
		credential: azureCredential,
		wire: azureWire,
		defaultName: "Azure Output",
		declaration: { container: "encodings" },
	},
	{
		kind: "CREATE_INPUT_GENERIC_S3",
		path: "inputs/generic-s3",
		type: "GENERIC_S3",
		payload: destination,
		credential: genericS3Credential,
		wire: { ...destination, ...s3Wire, ...genericS3Config },
		defaultName: "Generic S3 Input",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_GENERIC_S3",
		path: "outputs/generic-s3",
		type: "GENERIC_S3",
		payload: destination,
		credential: genericS3Credential,
		wire: { ...destination, ...s3Wire, ...genericS3Config },
		defaultName: "Generic S3 Output",
		declaration: bucket,
	},
	...(["INPUT", "OUTPUT"] as const).map(
		(direction): RequestFixture => ({
			kind: `CREATE_${direction}_GENERIC_S3`,
			path: direction === "INPUT" ? "inputs/generic-s3" : "outputs/generic-s3",
			type: "GENERIC_S3",
			payload: destination,
			credential: { ...genericS3Credential, config: genericS3AdvancedConfig },
			wire: { ...destination, ...s3Wire, ...genericS3AdvancedConfig },
			defaultName:
				direction === "INPUT" ? "Generic S3 Input" : "Generic S3 Output",
			declaration: bucket,
		}),
	),
	{
		kind: "CREATE_OUTPUT_GCS",
		path: "outputs/gcs",
		type: "GCS",
		payload: { ...destination, ...gcsRegion },
		credential: {
			provider: "GCS_HMAC",
			config: {},
			secret: { accessKey: "gcs-fixture", secret: "gcs-secret-fixture" },
		},
		wire: {
			...destination,
			...gcsRegion,
			accessKey: "gcs-fixture",
			secretKey: "gcs-secret-fixture",
		},
		defaultName: "GCS Output",
		declaration: bucket,
	},
	{
		kind: "CREATE_INPUT_GCS",
		path: "inputs/gcs",
		type: "GCS",
		payload: { ...destination, ...gcsRegion },
		credential: {
			provider: "GCS_HMAC",
			config: {},
			secret: { accessKey: "gcs-fixture", secret: "gcs-secret-fixture" },
		},
		wire: {
			...destination,
			...gcsRegion,
			accessKey: "gcs-fixture",
			secretKey: "gcs-secret-fixture",
		},
		defaultName: "GCS Input",
		declaration: bucket,
	},
	{
		kind: "CREATE_INPUT_GCS_SERVICE_ACCOUNT",
		path: "inputs/gcs-service-account",
		type: "GCS_SERVICE_ACCOUNT",
		payload: { ...destination, ...gcsRegion },
		credential: gcsServiceAccount,
		wire: { ...destination, ...gcsRegion, serviceAccountCredentials: gcsJson },
		defaultName: "GCS Service Account Input",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_GCS_SERVICE_ACCOUNT",
		path: "outputs/gcs-service-account",
		type: "GCS_SERVICE_ACCOUNT",
		payload: { ...destination, ...gcsRegion },
		credential: gcsServiceAccount,
		wire: { ...destination, ...gcsRegion, serviceAccountCredentials: gcsJson },
		defaultName: "GCS Service Account Output",
		declaration: bucket,
	},
	{
		kind: "CREATE_OUTPUT_AKAMAI_MSL",
		path: "outputs/akamai-msl",
		type: "AKAMAI_MSL",
		payload: { streamFormat: "CMAF", mslVersion: "MSL5" },
		declaration: { streamFormat: "CMAF", mslVersion: "MSL5" },
		defaultName: "Akamai MSL Output",
		credential: {
			provider: "AKAMAI_MSL",
			config: { streamId: 24680, eventName: "fixture-event" },
			secret: { username: "fixture-user", password: "fixture-password" },
		},
		wire: {
			streamId: 24680,
			eventName: "fixture-event",
			streamFormat: "CMAF",
			mslVersion: "MSL5",
			publishingAuthentication: {
				enabled: true,
				username: "fixture-user",
				password: "fixture-password",
			},
		},
	},
	{
		kind: "CREATE_OUTPUT_SFTP",
		path: "outputs/sftp",
		type: "SFTP",
		payload: {},
		credential: {
			provider: "SFTP",
			config: {
				host: "sftp.example.test",
				port: 2200,
				username: "fixture-user",
			},
			secret: { password: "fixture-password" },
		},
		wire: {
			host: "sftp.example.test",
			port: 2200,
			username: "fixture-user",
			password: "fixture-password",
		},
		defaultName: "SFTP Output",
		declaration: {},
	},
	{
		kind: "CREATE_INPUT_AKAMAI_NETSTORAGE",
		path: "inputs/akamai-netstorage",
		type: "AKAMAI_NETSTORAGE",
		payload: {},
		credential: netStorageCredential,
		wire: netStorageWire,
		defaultName: "Akamai NetStorage Input",
		declaration: {},
	},
	{
		kind: "CREATE_OUTPUT_AKAMAI_NETSTORAGE",
		path: "outputs/akamai-netstorage",
		type: "AKAMAI_NETSTORAGE",
		payload: {},
		credential: netStorageCredential,
		wire: netStorageWire,
		defaultName: "Akamai NetStorage Output",
		declaration: {},
	},
	{
		kind: "CREATE_OUTPUT_LIVE_MEDIA_INGEST",
		path: "outputs/live-media-ingest",
		type: "LIVE_MEDIA_INGEST",
		payload: { scte35Passthrough: true },
		credential: {
			provider: "LIVE_MEDIA_INGEST",
			config: {},
			secret: { publishingPoint: "https://origin.example.test/channel.isml" },
		},
		wire: {
			publishingPoint: "https://origin.example.test/channel.isml",
			scte35Passthrough: true,
		},
		defaultName: "Live Media Ingest Output",
		declaration: {},
	},
	{
		kind: "CREATE_OUTPUT_MOQ",
		path: "outputs/moq",
		type: "MOQ",
		payload: { draftVersion: "DRAFT_18", trackNamespace: ["fixture"] },
		credential: {
			provider: "MOQ",
			config: {},
			secret: { relayUrl: "moqt://relay.example.test:443" },
		},
		wire: {
			draftVersion: "DRAFT_18",
			trackNamespace: ["fixture"],
			relayUrl: "moqt://relay.example.test:443",
		},
		defaultName: "MoQ Relay Output",
		declaration: { draftVersion: "DRAFT_18", trackNamespace: ["fixture"] },
	},
];

it.each(
	cases,
)("sends exact request fields for $kind at $path", async (spec) => {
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
		return Response.json({
			status: "SUCCESS",
			data: { result: { id: fixtureId } },
		});
	};
	vi.stubGlobal("fetch", fetch);
	const isInput = spec.path.startsWith("inputs/");
	const roleStorage = spec.type === "S3_ROLE_BASED";
	const sdk = createBitmovinSdkOps(
		{
			apiKey: "fixture",
			stamp: {
				jobId: fixtureId,
				currentStep: () => "io:fixture",
				...(roleStorage
					? {
							roleStorageCreateJournal: () => ({
								current: () => undefined,
								reserve: async () => ({
									id: fixtureId,
									lookupName: roleLookupName,
								}),
								release: async () => {},
							}),
						}
					: {}),
			},
		},
		async () => {},
	);
	const resolveCredential = vi.fn(async () => {
		if (!spec.credential) throw new Error("Unexpected credential lookup");
		return spec.credential;
	});
	const credential = spec.credential ? { credentialId: fixtureId } : {};
	const schema = isInput ? planInputSchema : planOutputSchema;
	const name = spec.defaultName
		? schema.parse({
				key: "fixture",
				kind: spec.type,
				...credential,
				...spec.declaration,
			}).name
		: fixtureName;
	const op: CompiledOperation = {
		step: "io:fixture",
		kind: spec.kind,
		payload: {
			name,
			...credential,
			...spec.payload,
		},
		refs: {},
	};
	await expect(
		executeStep(op, {
			sdk,
			ids: new Map(),
			resolveCredential,
			poll: { intervalMs: 1, timeoutMs: 2, sleep: async () => {} },
		}),
	).resolves.toMatchObject({ resourceId: fixtureId });
	expect(requests).toEqual([
		{
			method: "POST",
			path: `/v1/encoding/${spec.path}`,
			body: {
				name: roleStorage ? roleLookupName : (spec.defaultName ?? fixtureName),
				...(roleStorage ? { description: spec.defaultName } : {}),
				type: spec.type,
				...spec.wire,
				...(isInput
					? { customData: { bitovp: { job: fixtureId, step: "io:fixture" } } }
					: {}),
			},
		},
	]);
});
