import { StorageEndpointBlockedError } from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { signWatermarkImage } from "./watermark-image";

const hostname = "s3.origin.example.test";
const bucket = "watermark-fixture";
const source = {
	key: "in",
	kind: "GENERIC_S3",
	credentialId: "00000000-0000-4000-8000-000000000001",
	bucket,
};
const credential = (accessStyle: "PATH" | "VIRTUAL_HOSTED") => async () => ({
	provider: "GENERIC_S3",
	config: { host: hostname, ssl: true, accessStyle },
	secret: { accessKeyId: "fixture-key", secretAccessKey: "fixture-secret" },
});

afterEach(() => vi.unstubAllEnvs());

it("will not return a signed watermark URL for an unlisted derived bucket host", async () => {
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", hostname);
	await expect(
		signWatermarkImage(source, "logo.png", credential("VIRTUAL_HOSTED")),
	).rejects.toEqual(new StorageEndpointBlockedError(`${bucket}.${hostname}`));
	const pathStyle = await signWatermarkImage(
		source,
		"logo.png",
		credential("PATH"),
	);
	expect(new URL(pathStyle).hostname).toBe(hostname);
});

it("returns a virtual-host watermark URL when the matching suffix is configured", async () => {
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", ".origin.example.test");
	const signed = await signWatermarkImage(
		source,
		"logo.png",
		credential("VIRTUAL_HOSTED"),
	);
	expect(new URL(signed).hostname).toBe(`${bucket}.${hostname}`);
});
