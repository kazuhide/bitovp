import { createHash } from "node:crypto";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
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
	const getObject = vi.fn<NonNullable<ObjectStorageBrowser["getObject"]>>(
		async () => Readable.from([body]),
	);
	const headObject = vi.fn<NonNullable<ObjectStorageBrowser["headObject"]>>(
		async () => ({
			...identity,
			lastModified: "2026-12-12T00:00:00.000Z",
			contentType: "video/quicktime",
		}),
	);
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
	expect(options.createBrowser).toHaveBeenCalledExactlyOnceWith(
		options.credential,
		expect.objectContaining({
			requireNativeS3: true,
			disableS3ExpressSessionAuth: true,
		}),
	);
	expect(browser.putObjectIfAbsent).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			bucket: destination.bucket,
			key: destination.key,
		}),
	);
	expect(browser.headObject).toHaveBeenCalledExactlyOnceWith({
		bucket: destination.bucket,
		key: destination.key,
		signal: options.signal,
	});
	expect(browser.getObject).toHaveBeenCalledExactlyOnceWith({
		bucket: destination.bucket,
		key: destination.key,
		expect: { etag: identity.etag, versionId: identity.versionId },
		expectSize: identity.size,
		signal: options.signal,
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
		signal: options.signal,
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

it.each([
	"headObject",
	"getObject",
] as const)("cancels recovery during pending %s even while the request is settling", async (method) => {
	const { browser, controller, options } = fixture();
	let markStarted!: (signal?: AbortSignal) => void;
	let finishRead!: (error: Error) => void;
	const started = new Promise<AbortSignal | undefined>((resolve) => {
		markStarted = resolve;
	});
	const pending = new Promise<never>((_resolve, reject) => {
		finishRead = reject;
	});
	browser[method].mockImplementationOnce(
		({ signal }: { signal?: AbortSignal }) => {
			markStarted(signal);
			return pending;
		},
	);
	const result = recoverRemediationOutput(options).catch(
		(error: unknown) => error,
	);
	const canceled = new Error("Lease canceled");
	try {
		expect(await started).toBe(options.signal);
		controller.abort(canceled);
		expect(await result).toBe(canceled);
		expect(browser.putObjectIfAbsent).not.toHaveBeenCalled();
		expect(browser.dispose).toHaveBeenCalledOnce();
	} finally {
		finishRead(canceled);
		await result;
	}
});

it("destroys a GET body that arrives after recovery was canceled", async () => {
	const { browser, controller, options } = fixture();
	const body = new PassThrough();
	let finishRead!: (stream: Readable) => void;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const pending = new Promise<Readable>((resolve) => {
		finishRead = resolve;
	});
	browser.getObject.mockImplementationOnce(() => {
		markStarted();
		return pending;
	});
	const result = recoverRemediationOutput(options).catch(
		(error: unknown) => error,
	);
	const canceled = new Error("Lease canceled");
	try {
		await started;
		controller.abort(canceled);
		expect(await result).toBe(canceled);
		const closed = once(body, "close");
		finishRead(body);
		await closed;
		expect(browser.dispose).toHaveBeenCalledOnce();
	} finally {
		finishRead(body);
		body.destroy();
		await result;
	}
});

it("observes cancellation during the final lease verification", async () => {
	const { controller, options } = fixture();
	const canceled = new Error("Lease canceled");
	options.verifyLease.mockImplementationOnce(async () => {});
	options.verifyLease.mockImplementationOnce(async () =>
		controller.abort(canceled),
	);
	await expect(recoverRemediationOutput(options)).rejects.toBe(canceled);
});
