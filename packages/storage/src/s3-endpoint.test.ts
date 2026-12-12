import { fileURLToPath } from "node:url";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserForCredential } from "./factory";
import { probeReaperForCredential } from "./reaper";
import { assertGenericS3ObjectEndpointAllowed } from "./s3-endpoint";

const transport = vi.hoisted(() =>
	vi.fn(
		async (_request: { hostname: string; path: string; method: string }) => {
			throw new Error("storage transport reached");
		},
	),
);
const sdkConfig = vi.hoisted(() => vi.fn<(config: S3ClientConfig) => void>());
const offlineRequest = vi.hoisted(() => vi.fn<(request: unknown) => void>());

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...sdk,
		S3Client: class extends sdk.S3Client {
			constructor(config: S3ClientConfig) {
				sdkConfig(config);
				const configured = config.requestHandler;
				const offline = configured && "handle" in configured;
				super({
					...config,
					maxAttempts: 1,
					requestHandler: offline ? configured : { handle: transport },
				});
				if (offline)
					this.middlewareStack.add(
						(next) => async (args) => {
							offlineRequest(args.request);
							return next(args);
						},
						{ name: "recordOfflineRequest", step: "build" },
					);
			}
		},
	};
});

const baseHost = "s3.origin.example.test";
const bucket = "media-assets";
const target = { bucket, key: "fixture.mp4" };
const bucketHost = `${bucket}.${baseHost}`;
const blockedBucket = {
	name: "StorageEndpointBlockedError",
	message: expect.stringContaining(bucketHost),
};
const credential = {
	provider: "GENERIC_S3" as const,
	config: { host: baseHost, ssl: true, accessStyle: "VIRTUAL_HOSTED" },
	secret: { accessKeyId: "fixture-key", secretAccessKey: "fixture-secret" },
};

beforeEach(() => {
	transport.mockClear();
	sdkConfig.mockClear();
	offlineRequest.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

it("resolves playback eligibility without invoking the storage transport", async () => {
	await expect(
		assertGenericS3ObjectEndpointAllowed(credential.config, target, [baseHost]),
	).rejects.toMatchObject(blockedBucket);
	await expect(
		assertGenericS3ObjectEndpointAllowed(credential.config, target, [
			baseHost,
			bucketHost,
		]),
	).resolves.toBeUndefined();
	await expect(
		assertGenericS3ObjectEndpointAllowed(
			credential.config,
			{ ...target, bucket: "dotted.bucket" },
			[baseHost],
		),
	).resolves.toBeUndefined();
	expect(transport).not.toHaveBeenCalled();
});

it("matches the real SDK's HTTP path-style GET for a dotted bucket with an IPv4 suffix", async () => {
	const dotted = "media.100.101.102.103";
	const key = "proof/media + detail.mp4";
	const config = { ...credential.config, ssl: false };
	const browser = createBrowserForCredential(
		{ ...credential, config },
		{ endpointAllowlist: [baseHost] },
	);
	const expected = {
		method: "GET",
		hostname: baseHost,
		path: `/${dotted}/proof/media%20%2B%20detail.mp4`,
	};
	try {
		await expect(browser.getObject?.({ bucket: dotted, key })).rejects.toThrow(
			"storage transport reached",
		);
		expect(transport).toHaveBeenCalledOnce();
		expect(transport.mock.calls[0]?.[0]).toMatchObject(expected);
		transport.mockClear();
		await expect(
			assertGenericS3ObjectEndpointAllowed(config, { bucket: dotted, key }, [
				baseHost,
			]),
		).resolves.toBeUndefined();
		expect(offlineRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(expected),
		);
		expect(transport).not.toHaveBeenCalled();
	} finally {
		await browser.dispose?.();
	}
});

it("pins metadata-free SDK configuration for offline endpoint resolution under auto defaults", async () => {
	vi.stubEnv("AWS_DEFAULTS_MODE", "auto");
	await assertGenericS3ObjectEndpointAllowed(credential.config, target, [
		baseHost,
		bucketHost,
	]);
	expect(sdkConfig).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			defaultsMode: "standard",
			credentials: expect.objectContaining({
				accessKeyId: "offline",
				secretAccessKey: "offline",
			}),
			disableS3ExpressSessionAuth: true,
			maxAttempts: 1,
			requestHandler: { handle: expect.any(Function) },
		}),
	);
	expect(transport).not.toHaveBeenCalled();
});

it("checks the SDK-resolved hostname with an exact base-only allowlist", async () => {
	const browser = createBrowserForCredential(credential, {
		endpointAllowlist: [baseHost],
	});
	try {
		await expect(browser.listObjects({ bucket })).rejects.toMatchObject(
			blockedBucket,
		);
		expect(transport).not.toHaveBeenCalled();
	} finally {
		await browser.dispose?.();
	}
});

it("allows the resolved virtual host through the configured suffix", async () => {
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", ".origin.example.test");
	const browser = createBrowserForCredential(credential);
	try {
		await expect(browser.listObjects({ bucket })).rejects.toThrow(
			"storage transport reached",
		);
		expect(transport.mock.calls[0]?.[0].hostname).toBe(bucketHost);
	} finally {
		await browser.dispose?.();
	}
});

it("checks the exact base without requiring bucket host admission in path style", async () => {
	const browser = createBrowserForCredential(
		{ ...credential, config: { ...credential.config, accessStyle: "PATH" } },
		{ endpointAllowlist: [baseHost] },
	);
	try {
		await expect(browser.listObjects({ bucket })).rejects.toThrow(
			"storage transport reached",
		);
		expect(transport.mock.calls[0]?.[0]).toMatchObject({
			hostname: baseHost,
			path: `/${bucket}/`,
		});
	} finally {
		await browser.dispose?.();
	}
});

it("checks resolved hosts on timed uploads and the destructive reaper", async () => {
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", baseHost);
	const browser = createBrowserForCredential(credential);
	try {
		await expect(
			browser.putObject?.({
				bucket,
				key: "probe.txt",
				filePath: fileURLToPath(import.meta.url),
				timeoutMs: 15_000,
			}),
		).rejects.toMatchObject(blockedBucket);
	} finally {
		await browser.dispose?.();
	}
	const reaper = probeReaperForCredential(credential);
	await expect(
		reaper.deleteObjectsUnderPrefix({ bucket, prefix: "probes/startup/one/" }),
	).rejects.toMatchObject(blockedBucket);
	expect(transport).not.toHaveBeenCalled();
});
