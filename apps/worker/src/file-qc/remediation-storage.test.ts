import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
	type BrowserCredential,
	ObjectCreateConflictError,
	ObjectCreateSizeLimitError,
	type ObjectStorageBrowser,
} from "@bitovp/storage";
import { expect, it, vi } from "vitest";
import {
	recoverRemediationOutput,
	saveRemediationOutput,
} from "./remediation-storage";

const bytes = Buffer.from("synthetic corrected media");
const identity = { etag: '"correction"', versionId: "v1", size: bytes.length };
const credential: BrowserCredential = {
	provider: "AWS_S3",
	config: { region: "eu-central-1" },
	secret: {},
};
const source = { namespaceId: "s3:aws", bucket: "masters", key: "source.mov" };
const destination = { ...source, key: "qc-corrections/fixture.mov" };

function fixture({ conflict = false, body = bytes } = {}) {
	const controller = new AbortController();
	const verifyLease = vi.fn(async () => controller.signal.throwIfAborted());
	const putObjectIfAbsent = vi.fn(async () => {
		if (conflict) throw new ObjectCreateConflictError();
		return identity;
	});
	const getObject = vi.fn(async () => Readable.from([body]));
	const headObject = vi.fn(async () => ({
		...identity,
		lastModified: "2026-12-12T00:00:00.000Z",
		contentType: "video/quicktime",
	}));
	const dispose = vi.fn();
	const browser = {
		headObject,
		getObject,
		putObjectIfAbsent,
		dispose,
		listBuckets: async () => [],
		listObjects: async () => ({ objects: [], prefixes: [] }),
	} satisfies ObjectStorageBrowser;
	return {
		controller,
		browser,
		options: {
			source,
			destination,
			credential,
			localPath: "/synthetic/output.mov",
			expectedBytes: bytes.length,
			expectedSha256: createHash("sha256").update(bytes).digest("hex"),
			verifyLease,
			signal: controller.signal,
			createBrowser: vi.fn(() => browser),
		},
	};
}

it.each([
	false,
	true,
])("pins the readback of a conditional put, including conflict %s", async (conflict) => {
	const { browser, options } = fixture({ conflict });
	await expect(saveRemediationOutput(options)).resolves.toEqual(identity);
	expect(browser.putObjectIfAbsent).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			bucket: destination.bucket,
			key: destination.key,
		}),
	);
	expect(browser.getObject).toHaveBeenCalledExactlyOnceWith({
		bucket: destination.bucket,
		key: destination.key,
		expect: { etag: identity.etag, versionId: identity.versionId },
		expectSize: identity.size,
	});
	expect(options.verifyLease).toHaveBeenCalledTimes(2);
	expect(browser.dispose).toHaveBeenCalledOnce();
});

it("rejects a conflicting object with the same byte count and different contents", async () => {
	const { browser, options } = fixture({
		conflict: true,
		body: Buffer.alloc(bytes.length),
	});
	await expect(saveRemediationOutput(options)).rejects.toMatchObject({
		code: "REMEDIATION_READBACK_CONTENT_CHANGED",
		retry: false,
	});
	expect(browser.putObjectIfAbsent).toHaveBeenCalledOnce();
	expect(browser.dispose).toHaveBeenCalledOnce();
});

it("allows the leased job to recover an ambiguous upload after a fresh claim", async () => {
	const { browser, options } = fixture();
	browser.putObjectIfAbsent.mockRejectedValueOnce(
		new Error("connection closed"),
	);
	await expect(saveRemediationOutput(options)).rejects.toMatchObject({
		code: "REMEDIATION_UPLOAD_UNCONFIRMED",
		retry: true,
	});
	expect(browser.headObject).not.toHaveBeenCalled();
	expect(browser.dispose).toHaveBeenCalledOnce();
});

it("proves an existing committed destination without uploading again", async () => {
	const { browser, options } = fixture();
	await expect(recoverRemediationOutput(options)).resolves.toEqual(identity);
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
	expect(browser.getObject).toHaveBeenCalledExactlyOnceWith({
		bucket: destination.bucket,
		key: destination.key,
		expect: { etag: identity.etag, versionId: identity.versionId },
		expectSize: identity.size,
	});
});

it("distinguishes a confirmed missing key from an indeterminate destination", async () => {
	const { browser, options } = fixture();
	browser.headObject.mockRejectedValueOnce({
		name: "NotFound",
		$metadata: { httpStatusCode: 404 },
	});
	await expect(recoverRemediationOutput(options)).resolves.toBeNull();
	browser.headObject.mockRejectedValueOnce({
		name: "AccessDenied",
		$metadata: { httpStatusCode: 403 },
	});
	await expect(recoverRemediationOutput(options)).rejects.toMatchObject({
		code: "REMEDIATION_READBACK_UNCONFIRMED",
		retry: true,
	});
	expect(browser.getObject).not.toHaveBeenCalled();
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});

it("rejects a recovered same-size destination whose digest differs", async () => {
	const { browser, options } = fixture({ body: Buffer.alloc(bytes.length) });
	await expect(recoverRemediationOutput(options)).rejects.toMatchObject({
		code: "REMEDIATION_READBACK_CONTENT_CHANGED",
		retry: false,
	});
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
});

it("reports a permanent single-PUT preflight refusal without attempting readback", async () => {
	const { browser, options } = fixture();
	browser.putObjectIfAbsent.mockRejectedValueOnce(
		new ObjectCreateSizeLimitError(),
	);
	await expect(saveRemediationOutput(options)).rejects.toMatchObject({
		code: "REMEDIATION_OUTPUT_TOO_LARGE",
		retry: false,
	});
	expect(browser.headObject).not.toHaveBeenCalled();
});

it("rejects the master's own location before opening the storage driver", async () => {
	const { options } = fixture();
	await expect(
		saveRemediationOutput({ ...options, destination: source }),
	).rejects.toMatchObject({
		code: "REMEDIATION_DESTINATION_UNVERIFIED",
		retry: false,
	});
	expect(options.createBrowser).not.toHaveBeenCalled();
});

it("stops a canceled lease before attempting the upload", async () => {
	const { browser, controller, options } = fixture();
	options.verifyLease.mockImplementationOnce(async () => controller.abort());
	await expect(saveRemediationOutput(options)).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
	expect(browser.dispose).toHaveBeenCalledOnce();
});
