import { randomUUID } from "node:crypto";
import { verificationRequestSha256 } from "@bitovp/core";
import {
	type AppPrismaClient,
	beginFileQcPromotion,
	completeFileQcPublication,
	type FileQcPublicationLease,
	loadFileQcPromotion,
	ownsFileQcPublicationDeliveryAttempt,
	prepareFileQcPublication,
	rejectFirstFileQcPublicationConflict,
	rejectOccupiedFileQcDestination,
} from "@bitovp/db";
import {
	type BrowserCredential,
	createBrowserForCredential,
	fileQcStorageNamespace,
	ObjectCreateConflictError,
	type ObjectVersion,
	ObjectVersionMismatchError,
	S3PublicationDestinationOccupiedError,
} from "@bitovp/storage";
import {
	FileQcMediaError,
	withSpooledFileQcObject,
} from "../file-qc/media-job";
import {
	type FileQcSpoolOwner,
	reclaimPreviousFileQcJobSpools,
} from "../file-qc/scratch";

type Promotion = NonNullable<Awaited<ReturnType<typeof loadFileQcPromotion>>>;
type StagedFile = { path: string; sha256: string; bytes: number };
type PublicationWorkerOptions = {
	prisma: AppPrismaClient;
	lease: () => FileQcPublicationLease;
	/** Serialize this terminal write with renewal of the same delivery attempt. */
	settleFirstConflict?: (
		settle: (lease: FileQcPublicationLease) => Promise<boolean>,
	) => Promise<boolean>;
	resolveCredential(id: string): Promise<BrowserCredential>;
	scratchRoot: string;
	signal: AbortSignal;
	createBrowser?: typeof createBrowserForCredential;
};

type PublicationSpoolOptions = PublicationWorkerOptions & {
	spoolOwner: FileQcSpoolOwner;
};

async function preparePublicationSpool(
	options: PublicationWorkerOptions,
	promotion: Promotion,
): Promise<PublicationSpoolOptions | null> {
	const { prisma, scratchRoot, lease, signal } = options;
	const spoolOwner = {
		organizationId: promotion.context.staging.orgId,
		id: lease().id,
		leaseToken: randomUUID(),
		kind: "publication",
	} satisfies FileQcSpoolOwner;
	const owned = await reclaimPreviousFileQcJobSpools(
		scratchRoot,
		spoolOwner,
		() =>
			ownsFileQcPublicationDeliveryAttempt(prisma, {
				...lease(),
				organizationId: spoolOwner.organizationId,
			}),
		signal,
	);
	return owned ? { ...options, spoolOwner } : null;
}

async function nativePublicationBrowser(
	options: PublicationWorkerOptions,
	target: Promotion["context"]["staging"],
) {
	const credential = await options.resolveCredential(target.credentialId);
	if (
		credential.provider !== "AWS_S3" ||
		fileQcStorageNamespace(credential) !== target.object.namespaceId
	) {
		throw new FileQcMediaError("FILE_QC_PUBLICATION_STORAGE_CHANGED");
	}
	options.signal.throwIfAborted();
	const createBrowser = options.createBrowser ?? createBrowserForCredential;
	return {
		credential,
		open: () =>
			createBrowser(credential, {
				readTimeoutMs: 30_000,
				requireNativeS3: true,
			}),
	};
}

async function withStagedPublicationObject<T>(
	options: PublicationSpoolOptions,
	promotion: Promotion,
	use: (file: StagedFile) => Promise<T>,
): Promise<T> {
	const { staging, stagingOwnerAccountId } = promotion.context;
	const { bucket, key, namespaceId } = staging.object;
	const { credential, open } = await nativePublicationBrowser(options, staging);
	const scope = {
		bucket,
		key,
		expectedBucketOwner: stagingOwnerAccountId,
		signal: options.signal,
	};
	return withSpooledFileQcObject(
		{
			credential,
			namespaceId,
			bucket,
			key,
			identity: promotion.stagingIdentity,
		},
		{
			scratchRoot: options.scratchRoot,
			lease: options.spoolOwner,
			signal: options.signal,
			createBrowser: () => {
				const browser = open();
				const head = browser.headS3PublicationSource;
				const read = browser.getS3PublicationSource;
				if (!head || !read) {
					browser.dispose?.();
					throw new FileQcMediaError("FILE_QC_PUBLICATION_STORAGE_UNAVAILABLE");
				}
				const { etag, versionId, size } = promotion.stagingIdentity;
				return {
					...browser,
					headObject: () => head(scope),
					getObject: () =>
						read({ ...scope, expect: { etag, versionId }, expectSize: size }),
				};
			},
		},
		use,
	);
}

function assertStagedFileMatches(
	file: StagedFile,
	intent: Promotion["intent"],
) {
	if (file.sha256 !== intent.expected.sha256 || file.bytes !== intent.byteCount)
		throw new FileQcMediaError("FILE_QC_PUBLICATION_STAGED_CONTENT_CHANGED");
}

async function deliverAuthorizedFile(
	options: PublicationSpoolOptions,
	promotion: Promotion,
	prepared?: {
		file: StagedFile;
		firstCreateToken: string;
		begin(): Promise<boolean>;
	},
) {
	const { prisma, lease, signal } = options;
	const { intent, context } = promotion;
	const destination = intent.destination;
	const { open } = await nativePublicationBrowser(options, destination);
	const scope = {
		bucket: destination.object.bucket,
		key: destination.object.key,
		expectedBucketOwner: context.destinationOwnerAccountId,
		ownerJobId: intent.encodingJobId,
		sha256: intent.expected.sha256,
		byteCount: intent.byteCount,
		signal,
	};
	const browser = open();
	try {
		const qualify = browser.verifyS3PublicationBucket;
		const create = browser.createS3PublicationObject;
		const read = browser.readS3PublicationObject;
		if (!qualify || !create || !read) {
			throw new FileQcMediaError("FILE_QC_PUBLICATION_STORAGE_UNAVAILABLE");
		}
		await qualify(scope);
		let receipt: Awaited<ReturnType<typeof read>>;
		try {
			receipt = await read(scope);
		} catch (error) {
			if (!prepared || !(error instanceof ObjectVersionMismatchError))
				throw error;
			await rejectOccupiedFileQcDestination(prisma, lease(), intent);
			return false;
		}
		if (prepared) {
			if (receipt) {
				await rejectOccupiedFileQcDestination(prisma, lease(), intent);
				return false;
			}
			if (!(await prepared.begin())) return false;
		}
		if (!receipt) {
			const createFromSpool = async (file: StagedFile) => {
				assertStagedFileMatches(file, intent);
				const current = await loadFileQcPromotion(prisma, lease());
				if (
					!current ||
					current.context.stagingOwnerAccountId !==
						context.stagingOwnerAccountId ||
					current.context.destinationOwnerAccountId !==
						context.destinationOwnerAccountId ||
					verificationRequestSha256(current.intent) !==
						verificationRequestSha256(intent)
				)
					return null;
				signal.throwIfAborted();
				let created: ObjectVersion | undefined;
				let definitiveConflict = false;
				try {
					created = await create({
						...scope,
						filePath: file.path,
						timeoutMs: 3_600_000,
					});
				} catch (error) {
					// A response can be lost after S3 has accepted the complete body.
					// Resolve the existing key before any future delivery tries again.
					signal.throwIfAborted();
					definitiveConflict = error instanceof ObjectCreateConflictError;
				}
				let saved: Awaited<ReturnType<typeof read>>;
				try {
					saved = await read({ ...scope, versionId: created?.versionId });
				} catch (error) {
					if (
						!prepared ||
						!definitiveConflict ||
						!(error instanceof S3PublicationDestinationOccupiedError) ||
						error.bucket !== scope.bucket ||
						error.key !== scope.key
					)
						throw error;
					signal.throwIfAborted();
					const reject = (ownedLease: FileQcPublicationLease) =>
						rejectFirstFileQcPublicationConflict(prisma, ownedLease, {
							intent,
							firstCreateToken: prepared.firstCreateToken,
							observedVersionId: error.observedVersionId,
						});
					const blocked = await (options.settleFirstConflict
						? options.settleFirstConflict(reject)
						: reject(lease()));
					if (!blocked) throw error;
					return null;
				}
				if (!saved)
					throw new FileQcMediaError("FILE_QC_PUBLICATION_UNCONFIRMED", true);
				return saved;
			};
			receipt = prepared
				? await createFromSpool(prepared.file)
				: await withStagedPublicationObject(
						options,
						promotion,
						createFromSpool,
					);
		}
		if (!receipt) return false;
		signal.throwIfAborted();
		return completeFileQcPublication(prisma, lease(), {
			receipt: {
				ownerJobId: receipt.ownerJobId,
				object: destination.object,
				objectVersion: receipt.versionId,
				sha256: receipt.sha256,
				byteCount: receipt.size,
			},
			credentialId: destination.credentialId,
			bucketOwnerAccountId: context.destinationOwnerAccountId,
			sourceIdentity: {
				versionId: receipt.versionId,
				etag: receipt.etag,
				size: receipt.size,
			},
		});
	} finally {
		browser.dispose?.();
	}
}

/** The first attempt checks and delivers the same local copy. Recovery can
 * adopt an existing verified upload without reading the staged object again. */
export async function deliverFileQcPromotion(
	options: PublicationWorkerOptions,
) {
	const { prisma, lease, signal } = options;
	signal.throwIfAborted();
	const promoting = await loadFileQcPromotion(prisma, lease());
	if (promoting) {
		const scoped = await preparePublicationSpool(options, promoting);
		return scoped ? deliverAuthorizedFile(scoped, promoting) : false;
	}
	const candidate = await prepareFileQcPublication(prisma, lease());
	if (candidate?.decision !== "AUTHORIZED") return false;
	const scoped = await preparePublicationSpool(options, candidate);
	if (!scoped) return false;
	return withStagedPublicationObject(scoped, candidate, async (file) => {
		assertStagedFileMatches(file, candidate.intent);
		signal.throwIfAborted();
		const firstCreateToken = randomUUID();
		return deliverAuthorizedFile(scoped, candidate, {
			file,
			firstCreateToken,
			async begin() {
				const intent = await beginFileQcPromotion(prisma, lease(), {
					stagingIdentity: candidate.stagingIdentity,
					stagingSha256: file.sha256,
					bucketOwnerAccountId: candidate.context.stagingOwnerAccountId,
					firstCreateToken,
				});
				return (
					intent !== null &&
					verificationRequestSha256(intent) ===
						verificationRequestSha256(candidate.intent)
				);
			},
		});
	});
}
