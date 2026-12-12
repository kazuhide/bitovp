import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserForCredential } from "./factory";
import { probeReaperForCredential } from "./reaper";
import { assertGenericS3ObjectEndpointAllowed } from "./s3-endpoint";

const transport = vi.hoisted(() =>
	vi.fn(async (_request: { hostname: string; path: string }) => {
		throw new Error("storage transport reached");
	}),
);

vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@aws-sdk/client-s3")>();
	return {
		...sdk,
		S3Client: class extends sdk.S3Client {
			constructor(config: import("@aws-sdk/client-s3").S3ClientConfig) {
				super({
					...config,
					maxAttempts: 1,
					requestHandler: { handle: transport },
				});
			}
		},
	};
});

const baseHost = "s3.origin.example.test";
const bucket = "media-assets";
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
});
afterEach(() => vi.unstubAllEnvs());

it("resolves playback eligibility without invoking the storage transport", async () => {
	await expect(
		assertGenericS3ObjectEndpointAllowed(credential.config, bucket, [baseHost]),
	).rejects.toMatchObject(blockedBucket);
	await expect(
		assertGenericS3ObjectEndpointAllowed(credential.config, bucket, [
			baseHost,
			bucketHost,
		]),
	).resolves.toBeUndefined();
	await expect(
		assertGenericS3ObjectEndpointAllowed(credential.config, "dotted.bucket", [
			baseHost,
		]),
	).resolves.toBeUndefined();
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
