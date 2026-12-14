import {
	canPinWatchReference,
	matchesExpectedAzureAccount,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import {
	type BrowserCredential,
	createBrowserForCredential,
	type ObjectIdentity,
	readWatchObject,
	type WatchObjectIdentity,
	type WatchPollIdentity,
} from "@bitovp/storage";
import type { ResolvedCredential } from "../orchestrator/executor";
import { WatchStorageConfigurationError } from "../watch/event-identity";
import { verifyLinkedWatchSource } from "../watch/source-identity";
import type { DownloadProvenance } from "./download";

type Source = {
	credential: ResolvedCredential;
	credentialId: string;
	bucket: string;
	key: string;
};

type WatchLink = {
	encodingJobId: string | null;
	generation: number;
	receipts: { id: string }[];
};

const UNVERIFIED =
	"Cannot verify the original Watch Folder reference for VMAF.";
const CHANGED = "The Watch Folder reference changed during VMAF measurement.";

// Use the exact credential snapshot that the conditional GET will use, even if
// the named credential changes during this measurement.
async function headReference(
	{ credential, bucket, key }: Source,
	signal: AbortSignal,
	poll?: WatchPollIdentity,
): Promise<WatchObjectIdentity> {
	signal.throwIfAborted();
	const browser = createBrowserForCredential(credential as BrowserCredential, {
		readTimeoutMs: 5_000,
	});
	const dispose = () => browser.dispose?.();
	signal.addEventListener("abort", dispose, { once: true });
	try {
		if (!browser.headObject)
			throw new WatchStorageConfigurationError(UNVERIFIED);
		return await readWatchObject(browser, {
			bucket,
			key,
			signal,
			provider: credential.provider,
			poll,
		});
	} finally {
		signal.removeEventListener("abort", dispose);
		if (!signal.aborted) dispose();
	}
}

function sameObject(a: ObjectIdentity, b: ObjectIdentity | undefined) {
	return (
		b?.size === a.size &&
		b.etag === a.etag &&
		b.generation === a.generation &&
		b.versionId === a.versionId &&
		b.lastModified === a.lastModified
	);
}

/** Bind a VMAF reference to the committed Watch receipt, including on retry.
 * POLL only records size and mtime. Also pin the provider version observed at
 * this check across the actual download and subsequent scoring. */
export async function bindWatchReference(
	prisma: AppPrismaClient,
	link: WatchLink,
	input: Source,
	signal: AbortSignal,
	head = headReference,
) {
	const { encodingJobId, generation, receipts } = link;
	const receiptId = receipts?.[0]?.id;
	if (!encodingJobId || !receiptId || receipts.length !== 1)
		throw new Error(UNVERIFIED);
	async function read(id: string) {
		signal.throwIfAborted();
		let identity: ObjectIdentity | undefined;
		const failure = await verifyLinkedWatchSource(
			prisma,
			id,
			generation,
			async ({ credentialId, bucket, key, source, poll, signal: deadline }) => {
				if (
					credentialId !== input.credentialId ||
					bucket !== input.bucket ||
					key !== input.key ||
					source.provider !== input.credential.provider ||
					(source.provider === "AZURE_BLOB" &&
						!matchesExpectedAzureAccount(source.accountName, input.credential))
				)
					throw new WatchStorageConfigurationError(UNVERIFIED);
				const bounded = deadline ? AbortSignal.any([signal, deadline]) : signal;
				const current = poll
					? await head(input, bounded, poll)
					: await head(input, bounded);
				const { pollListing: _listing, ...pinned } = current;
				identity = pinned;
				return current;
			},
			receiptId,
		).catch(() => UNVERIFIED);
		signal.throwIfAborted();
		if (failure) throw new Error(failure);
		if (!identity || !canPinWatchReference(input.credential.provider, identity))
			throw new Error(UNVERIFIED);
		return identity;
	}
	const identity = await read(encodingJobId);
	// A ladder can dispatch many pairs concurrently against the same input.
	// Share concurrent checks, but never reuse a completed check.
	let checking: Promise<void> | undefined;
	const revalidate = () => {
		checking ??= read(encodingJobId)
			.then((current) => {
				if (!sameObject(identity, current)) throw new Error(CHANGED);
			})
			.finally(() => {
				checking = undefined;
			});
		return checking;
	};
	return {
		identity,
		revalidate,
		async verify(download: DownloadProvenance) {
			if (
				!download.pinned ||
				download.bucket !== input.bucket ||
				download.key !== input.key ||
				download.bytes !== identity.size ||
				!sameObject(identity, download.identity) ||
				!/^[a-f0-9]{64}$/i.test(download.sha256)
			)
				throw new Error(UNVERIFIED);
			await revalidate();
		},
	};
}
export type WatchReference = Awaited<ReturnType<typeof bindWatchReference>>;
