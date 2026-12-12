import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
	type AppPrismaClient,
	ENCODING_ATTEMPT_LEASE_MS,
	type FileQcPublicationLease,
} from "@bitovp/db";
import {
	type BrowserCredential,
	ObjectCreateConflictError,
	ObjectVersionMismatchError,
	S3PublicationDestinationOccupiedError,
} from "@bitovp/storage";
import { afterEach, expect, it, vi } from "vitest";
import { runFileQcDeliveryAttempt } from "./file-qc-delivery-attempt";
import { deliverFileQcPromotion } from "./file-qc-promotion";

const db = vi.hoisted(() => ({
	loadFileQcPromotion: vi.fn(),
	prepareFileQcPublication: vi.fn(),
	ownsFileQcPublicationDeliveryAttempt: vi.fn(),
	beginFileQcPromotion: vi.fn(),
	rejectOccupiedFileQcDestination: vi.fn(),
	rejectFirstFileQcPublicationConflict: vi.fn(),
	completeFileQcPublication: vi.fn(),
	updateFileQcPublicationAttempt: vi.fn(),
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	...db,
}));

const orgId = "00000000-0000-4000-8000-000000000001";
const encodingJobId = "00000000-0000-4000-8000-000000000002";
const bytes = Buffer.from("synthetic QC media");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const inputIdentity = {
	versionId: "input-version",
	etag: '"input"',
	size: bytes.length,
};
const storedIdentity = {
	versionId: "output-version",
	etag: '"output"',
	size: bytes.length,
};
const target = (credentialId: string, bucket: string, key: string) => ({
	orgId,
	credentialId,
	object: { namespaceId: "s3:aws", bucket, key },
});
const staging = target(
	"staging-credential",
	"stage",
	"bitovp-file-qc-staging/job.mp4",
);
const destination = target(
	"delivery-credential",
	"delivery",
	"approved/output.mp4",
);
const proof = {
	intent: {
		encodingJobId,
		destination,
		expected: { sha256 },
		byteCount: bytes.length,
	},
	context: {
		staging,
		destination,
		stagingOwnerAccountId: "123456789012",
		destinationOwnerAccountId: "210987654321",
	},
	stagingIdentity: inputIdentity,
};
const saved = { ...storedIdentity, sha256, ownerJobId: encodingJobId };
const competingVersion = "different-destination-version";
const directories: string[] = [];

function prepareFirstPromotion() {
	db.loadFileQcPromotion.mockResolvedValueOnce(null);
	db.prepareFileQcPublication.mockResolvedValueOnce({
		decision: "AUTHORIZED",
		...proof,
	});
	db.beginFileQcPromotion.mockResolvedValueOnce(proof.intent);
}

function competingDestination() {
	return new S3PublicationDestinationOccupiedError(
		destination.object.bucket,
		destination.object.key,
		competingVersion,
	);
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { force: true, recursive: true })),
	);
	vi.resetAllMocks();
});

async function fixture(readBytes = bytes) {
	const scratchRoot = await mkdtemp(join(tmpdir(), "file-qc-promotion-"));
	directories.push(scratchRoot);
	db.loadFileQcPromotion.mockResolvedValue(proof);
	db.prepareFileQcPublication.mockResolvedValue(null);
	db.ownsFileQcPublicationDeliveryAttempt.mockResolvedValue(true);
	db.completeFileQcPublication.mockResolvedValue(true);
	const headSource = vi.fn(async () => inputIdentity);
	const readSource = vi.fn(async () => Readable.from([readBytes]));
	const stageBrowser = {
		listBuckets: async () => [],
		listObjects: async () => ({ objects: [], prefixes: [] }),
		headS3PublicationSource: headSource,
		getS3PublicationSource: readSource,
		dispose: vi.fn(),
	};
	const readDelivery = vi.fn().mockResolvedValue(null);
	const createDelivery = vi.fn(async (input: { filePath: string }) => {
		expect(await readFile(input.filePath)).toEqual(bytes);
		return storedIdentity;
	});
	const deliveryBrowser = {
		listBuckets: async () => [],
		listObjects: async () => ({ objects: [], prefixes: [] }),
		verifyS3PublicationBucket: vi.fn(),
		createS3PublicationObject: createDelivery,
		readS3PublicationObject: readDelivery,
		dispose: vi.fn(),
	};
	const options = {
		prisma: {} as AppPrismaClient,
		lease: () => ({ id: encodingJobId, attemptClaimedAt: new Date(0) }),
		resolveCredential: async (id: string): Promise<BrowserCredential> => ({
			provider: "AWS_S3",
			config: { region: "us-east-1" },
			secret: { accessKeyId: id },
		}),
		createBrowser: (credential: BrowserCredential) =>
			credential.secret.accessKeyId === destination.credentialId
				? deliveryBrowser
				: stageBrowser,
		scratchRoot,
		signal: new AbortController().signal,
	};
	return {
		options,
		stageBrowser,
		deliveryBrowser,
		headSource,
		readSource,
		readDelivery,
		createDelivery,
	};
}

const priorToken = "00000000-0000-4000-8000-000000000003";
const successorToken = "00000000-0000-4000-8000-000000000004";
const otherTenant = "00000000-0000-4000-8000-000000000005";
const otherJob = "00000000-0000-4000-8000-000000000006";

function publicationSpoolRoot(root: string, organizationId = orgId) {
	return join(root, `.bitovp-publication-spools-${organizationId}`);
}

async function seedSpool(
	root: string,
	leaseToken: string,
	organizationId = orgId,
	jobId = encodingJobId,
) {
	const path = join(
		publicationSpoolRoot(root, organizationId),
		`${jobId}.${leaseToken}`,
		"input.mp4",
	);
	await mkdir(dirname(path), { mode: 0o700, recursive: true });
	await writeFile(path, bytes, { mode: 0o600 });
	return path;
}

it("reclaims only prior same-job spools before adopting a verified receipt", async () => {
	const f = await fixture();
	const abandoned = await seedSpool(f.options.scratchRoot, priorToken);
	const unrelated = await seedSpool(
		f.options.scratchRoot,
		priorToken,
		orgId,
		otherJob,
	);
	const foreign = await seedSpool(
		f.options.scratchRoot,
		priorToken,
		otherTenant,
	);
	let successor: string | undefined;
	db.ownsFileQcPublicationDeliveryAttempt.mockImplementationOnce(async () => {
		// Simulate a successor's allocation after the reclaimer took its snapshot.
		successor = await seedSpool(f.options.scratchRoot, successorToken);
		return true;
	});
	f.readDelivery.mockResolvedValueOnce(saved);
	await expect(deliverFileQcPromotion(f.options)).resolves.toBe(true);
	expect(
		db.ownsFileQcPublicationDeliveryAttempt,
	).toHaveBeenCalledExactlyOnceWith(f.options.prisma, {
		...f.options.lease(),
		organizationId: orgId,
	});
	await expect(readFile(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
	if (!successor) throw new Error("Missing successor fixture");
	for (const path of [successor, unrelated, foreign])
		await expect(readFile(path)).resolves.toEqual(bytes);
	expect(f.readSource).not.toHaveBeenCalled();
	expect(f.createDelivery).not.toHaveBeenCalled();
});

it("leaves the observed spool untouched when the current encoding attempt has expired", async () => {
	const f = await fixture();
	const retained = await seedSpool(f.options.scratchRoot, priorToken);
	db.ownsFileQcPublicationDeliveryAttempt.mockResolvedValueOnce(false);
	f.readDelivery.mockResolvedValueOnce(saved);
	await expect(deliverFileQcPromotion(f.options)).resolves.toBe(false);
	await expect(readFile(retained)).resolves.toEqual(bytes);
	expect(f.readSource).not.toHaveBeenCalled();
	expect(f.readDelivery).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
});

it("recovers an accepted create after a lost response using one write", async () => {
	const f = await fixture();
	f.createDelivery.mockImplementationOnce(async (input) => {
		expect(await readFile(input.filePath)).toEqual(bytes);
		throw new Error("fixture response interrupted");
	});
	f.readDelivery.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
	expect(await deliverFileQcPromotion(f.options)).toBe(true);
	expect(f.createDelivery).toHaveBeenCalledOnce();
	expect(f.readSource).toHaveBeenCalledOnce();
	expect(f.readSource).toHaveBeenCalledWith(
		expect.objectContaining({
			expectedBucketOwner: proof.context.stagingOwnerAccountId,
			expect: { versionId: inputIdentity.versionId, etag: inputIdentity.etag },
			expectSize: bytes.length,
		}),
	);
	expect(db.completeFileQcPublication).toHaveBeenCalledWith(
		f.options.prisma,
		f.options.lease(),
		{
			receipt: {
				ownerJobId: encodingJobId,
				object: destination.object,
				objectVersion: storedIdentity.versionId,
				sha256,
				byteCount: bytes.length,
			},
			sourceIdentity: storedIdentity,
			bucketOwnerAccountId: proof.context.destinationOwnerAccountId,
			credentialId: destination.credentialId,
		},
	);
	expect(f.stageBrowser.dispose).toHaveBeenCalledOnce();
	expect(f.deliveryBrowser.dispose).toHaveBeenCalledOnce();
	expect(await readdir(publicationSpoolRoot(f.options.scratchRoot))).toEqual(
		[],
	);
});

it("settles the original first conflict across an in-flight renewal of its own lease", async () => {
	const f = await fixture();
	prepareFirstPromotion();
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const initial = f.options.lease();
	const renewed = { ...initial, attemptClaimedAt: new Date(10_000) };
	const renewal = deferred<{
		phase: "PROMOTING";
		attemptClaimedAt: Date;
	}>();
	const readback = deferred();
	const writing = deferred();
	const finishWrite = deferred();
	let blocked = false;
	const prisma = {
		encodingJob: {
			findUnique: async () => ({
				status: blocked ? "QC_FAILED" : "RUNNING",
				fileQcPublicationPhase: blocked ? "BLOCKED" : "PROMOTING",
				attemptClaimedAt: blocked ? null : renewed.attemptClaimedAt,
			}),
		},
	} as unknown as AppPrismaClient;
	db.updateFileQcPublicationAttempt.mockImplementation(
		(_prisma, _lease, method) =>
			method === "RENEW"
				? renewal.promise
				: Promise.resolve({ phase: "PROMOTING", attemptClaimedAt: null }),
	);
	db.rejectFirstFileQcPublicationConflict.mockImplementation(
		async (_prisma, lease: FileQcPublicationLease) => {
			if (lease.attemptClaimedAt !== renewed.attemptClaimedAt) return false;
			writing.resolve();
			await finishWrite.promise;
			blocked = true;
			return true;
		},
	);
	f.createDelivery.mockRejectedValueOnce(new ObjectCreateConflictError());
	f.readDelivery
		.mockResolvedValueOnce(null)
		.mockImplementationOnce(async () => {
			vi.advanceTimersByTime(ENCODING_ATTEMPT_LEASE_MS / 6);
			readback.resolve();
			throw competingDestination();
		});

	const result = runFileQcDeliveryAttempt({
		prisma,
		lease: initial,
		deliver: (options) => deliverFileQcPromotion({ ...f.options, ...options }),
		onRenewed: vi.fn(),
	});
	await readback.promise;
	await new Promise<void>((resolve) => setImmediate(resolve));
	const writesBeforeRenewal =
		db.rejectFirstFileQcPublicationConflict.mock.calls.length;
	renewal.resolve({
		phase: "PROMOTING",
		attemptClaimedAt: renewed.attemptClaimedAt,
	});
	const terminalWriteInFlight = await Promise.race([
		writing.promise.then(() => true),
		result.then(() => false),
	]);
	if (terminalWriteInFlight)
		vi.advanceTimersByTime(ENCODING_ATTEMPT_LEASE_MS / 6);
	finishWrite.resolve();
	await expect(result).resolves.toEqual({ status: "QC_FAILED" });
	expect(writesBeforeRenewal).toBe(0);
	expect(db.updateFileQcPublicationAttempt).toHaveBeenCalledExactlyOnceWith(
		prisma,
		initial,
		"RENEW",
	);
	expect(f.readDelivery).toHaveBeenCalledTimes(2);
	expect(f.createDelivery).toHaveBeenCalledOnce();
	expect(f.createDelivery).toHaveBeenCalledAfter(db.beginFileQcPromotion);
	expect(
		db.rejectFirstFileQcPublicationConflict,
	).toHaveBeenCalledExactlyOnceWith(prisma, renewed, {
		intent: proof.intent,
		firstCreateToken:
			db.beginFileQcPromotion.mock.calls[0]?.[2].firstCreateToken,
		observedVersionId: competingVersion,
	});
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
	expect(await readdir(publicationSpoolRoot(f.options.scratchRoot))).toEqual(
		[],
	);
});

it.each([
	{ first: false, conditional: true, readback: competingDestination() },
	{ first: true, conditional: false, readback: competingDestination() },
	{
		first: true,
		conditional: true,
		readback: new ObjectVersionMismatchError(
			destination.object.bucket,
			destination.object.key,
			{},
		),
	},
])("retains an ambiguous write for recovery (%j)", async ({
	first,
	conditional,
	readback,
}) => {
	const f = await fixture();
	if (first) prepareFirstPromotion();
	f.createDelivery.mockRejectedValueOnce(
		conditional
			? new ObjectCreateConflictError()
			: new Error("fixture response lost"),
	);
	f.readDelivery.mockResolvedValueOnce(null).mockRejectedValueOnce(readback);

	await expect(deliverFileQcPromotion(f.options)).rejects.toBe(readback);
	expect(f.createDelivery).toHaveBeenCalledOnce();
	expect(db.rejectFirstFileQcPublicationConflict).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
});

it("leaves a first conflict recoverable when the terminal write loses ownership", async () => {
	const f = await fixture();
	prepareFirstPromotion();
	const competing = competingDestination();
	f.createDelivery.mockRejectedValueOnce(new ObjectCreateConflictError());
	f.readDelivery.mockResolvedValueOnce(null).mockRejectedValueOnce(competing);
	db.rejectFirstFileQcPublicationConflict.mockResolvedValueOnce(false);

	await expect(deliverFileQcPromotion(f.options)).rejects.toBe(competing);
	expect(db.rejectFirstFileQcPublicationConflict).toHaveBeenCalledOnce();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
});

it("adopts a matching committed version after a first conditional conflict", async () => {
	const f = await fixture();
	prepareFirstPromotion();
	f.createDelivery.mockRejectedValueOnce(new ObjectCreateConflictError());
	f.readDelivery.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);

	await expect(deliverFileQcPromotion(f.options)).resolves.toBe(true);
	expect(f.createDelivery).toHaveBeenCalledOnce();
	expect(db.rejectFirstFileQcPublicationConflict).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).toHaveBeenCalledOnce();
});

it.each([
	"different object",
	"matching receipt",
] as const)("blocks an occupied delivery key with a %s before recording any promotion", async (occupancy) => {
	const f = await fixture();
	db.loadFileQcPromotion.mockResolvedValueOnce(null);
	db.prepareFileQcPublication.mockResolvedValueOnce({
		decision: "AUTHORIZED",
		...proof,
	});
	db.beginFileQcPromotion.mockResolvedValueOnce(proof.intent);
	if (occupancy === "different object") {
		f.readDelivery.mockRejectedValueOnce(
			new ObjectVersionMismatchError(
				destination.object.bucket,
				destination.object.key,
				{},
			),
		);
	} else {
		f.readDelivery.mockResolvedValueOnce(saved);
	}
	db.rejectOccupiedFileQcDestination.mockResolvedValueOnce(true);

	await expect(deliverFileQcPromotion(f.options)).resolves.toBe(false);
	expect(db.beginFileQcPromotion).not.toHaveBeenCalled();
	expect(db.rejectOccupiedFileQcDestination).toHaveBeenCalledExactlyOnceWith(
		f.options.prisma,
		f.options.lease(),
		proof.intent,
	);
	expect(f.createDelivery).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
	expect(f.deliveryBrowser.dispose).toHaveBeenCalledOnce();
});

it("adopts an already verified destination without opening the staging object", async () => {
	const f = await fixture();
	f.readDelivery.mockResolvedValueOnce(saved);
	expect(await deliverFileQcPromotion(f.options)).toBe(true);
	expect(f.headSource).not.toHaveBeenCalled();
	expect(f.createDelivery).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).toHaveBeenCalledOnce();
});

it("leaves a changed staged object unpublished even when it has the same size", async () => {
	const f = await fixture(Buffer.alloc(bytes.length));
	await expect(deliverFileQcPromotion(f.options)).rejects.toMatchObject({
		code: "FILE_QC_PUBLICATION_STAGED_CONTENT_CHANGED",
	});
	expect(f.createDelivery).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
	expect(await readdir(publicationSpoolRoot(f.options.scratchRoot))).toEqual(
		[],
	);
});

it("rechecks the durable promotion before the first upload", async () => {
	const f = await fixture();
	db.loadFileQcPromotion
		.mockResolvedValueOnce(proof)
		.mockResolvedValueOnce(null);
	expect(await deliverFileQcPromotion(f.options)).toBe(false);
	expect(f.createDelivery).not.toHaveBeenCalled();
	expect(db.completeFileQcPublication).not.toHaveBeenCalled();
});

it.each([
	null,
	{ decision: "PENDING" },
	{ decision: "DENIED" },
] as const)("does not open storage when the publication decision is %j", async (assessment) => {
	const f = await fixture();
	db.loadFileQcPromotion.mockResolvedValue(null);
	db.prepareFileQcPublication.mockResolvedValue(assessment);
	expect(await deliverFileQcPromotion(f.options)).toBe(false);
	expect(f.headSource).not.toHaveBeenCalled();
	expect(f.readDelivery).not.toHaveBeenCalled();
	expect(db.beginFileQcPromotion).not.toHaveBeenCalled();
});

it("attests once and uses the same staged bytes for the first upload", async () => {
	const f = await fixture();
	db.loadFileQcPromotion.mockResolvedValueOnce(null);
	db.prepareFileQcPublication.mockResolvedValue({
		decision: "AUTHORIZED",
		...proof,
	});
	db.beginFileQcPromotion.mockResolvedValue(proof.intent);
	let current = f.options.lease().attemptClaimedAt;
	f.options.lease = () => ({ id: encodingJobId, attemptClaimedAt: current });
	let spool: string | undefined;
	f.readSource.mockImplementationOnce(async () => {
		const roots = await readdir(publicationSpoolRoot(f.options.scratchRoot));
		expect(roots).toHaveLength(1);
		expect(roots[0]).toMatch(/^[a-f0-9-]+\.[a-f0-9-]+$/u);
		spool = join(publicationSpoolRoot(f.options.scratchRoot), roots[0] ?? "");
		current = new Date(10_000); // Renewal does not change the allocated spool.
		return Readable.from([bytes]);
	});
	f.createDelivery.mockImplementationOnce(async ({ filePath }) => {
		expect(dirname(filePath)).toBe(spool);
		expect(await readFile(filePath)).toEqual(bytes);
		return storedIdentity;
	});
	f.readDelivery.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
	expect(await deliverFileQcPromotion(f.options)).toBe(true);
	expect(f.readSource).toHaveBeenCalledOnce();
	expect(f.createDelivery).toHaveBeenCalledOnce();
	expect(db.beginFileQcPromotion).toHaveBeenCalledWith(
		f.options.prisma,
		f.options.lease(),
		{
			stagingIdentity: inputIdentity,
			stagingSha256: sha256,
			bucketOwnerAccountId: proof.context.stagingOwnerAccountId,
			firstCreateToken: expect.any(String),
		},
	);
	expect(await readdir(publicationSpoolRoot(f.options.scratchRoot))).toEqual(
		[],
	);
});

it("does not open delivery storage when authorization loses its lease", async () => {
	const f = await fixture();
	db.loadFileQcPromotion.mockResolvedValue(null);
	db.prepareFileQcPublication.mockResolvedValue({
		decision: "AUTHORIZED",
		...proof,
	});
	db.beginFileQcPromotion.mockResolvedValue(null);
	expect(await deliverFileQcPromotion(f.options)).toBe(false);
	expect(f.readSource).toHaveBeenCalledOnce();
	expect(f.readDelivery).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ key: destination.object.key }),
	);
	expect(f.readDelivery).toHaveBeenCalledBefore(db.beginFileQcPromotion);
	expect(f.createDelivery).not.toHaveBeenCalled();
	expect(await readdir(publicationSpoolRoot(f.options.scratchRoot))).toEqual(
		[],
	);
});
