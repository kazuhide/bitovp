import { isDeepStrictEqual } from "node:util";
import {
	canPinWatchReference,
	compareWatchEvent,
	isManagedEditingObjectKey,
	watchEventIdentity,
	watchObjectExtension,
} from "@bitovp/core";
import type { AppTransactionClient, Prisma, WatchedObject } from "@bitovp/db";
import type { getServerContext } from "./context";
import { browserForCredentialId } from "./storage";

// The poller records size:mtime. A re-arm appends this suffix, including
// when the selected receipt is itself a re-arm.
export const uploadId = (contentId: string) =>
	contentId.split("#rearm-", 1)[0] ?? contentId;

export const watchReceiptFields = {
	id: true,
	watchRuleId: true,
	objectKey: true,
	contentId: true,
	createdAt: true,
	size: true,
	mtimeMs: true,
	s3Event: true,
	watchRule: {
		select: {
			triggerMode: true,
			credentialId: true,
			bucket: true,
			prefix: true,
			extensions: true,
			azureAccountName: true,
			credential: { select: { provider: true, updatedAt: true } },
		},
	},
} satisfies Prisma.WatchedObjectSelect;
type Receipt = Prisma.WatchedObjectGetPayload<{
	select: typeof watchReceiptFields;
}>;
type SourceConflict = "WATCH_SOURCE_UNVERIFIED" | "WATCH_SOURCE_CHANGED";
export type WatchSourceProof = Receipt | SourceConflict;

const READ_TIMEOUT_MS = 3000;

function inRule(source: Receipt) {
	const { prefix, extensions } = source.watchRule;
	return (
		source.objectKey.startsWith(prefix) &&
		!source.objectKey.endsWith("/") &&
		!isManagedEditingObjectKey(source.objectKey) &&
		(!extensions.length ||
			extensions.includes(watchObjectExtension(source.objectKey)))
	);
}

function hasPollIdentity(source: Receipt) {
	return (
		source.mtimeMs !== null &&
		Number.isSafeInteger(source.mtimeMs) &&
		source.mtimeMs > 0 &&
		uploadId(source.contentId) === `${source.size}:${source.mtimeMs}`
	);
}

/** Only operations which may read the input need HEAD. Keep storage I/O
 * outside the rule lock. The locked transaction rechecks the snapshot. */
export async function inspectWatchSource(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	link: Pick<WatchedObject, "id" | "watchRuleId">,
	encodingJobId?: string,
	mode: "ENCODE" | "RETRY_QC" | "MEASURE" = "ENCODE",
): Promise<WatchSourceProof> {
	const source = await ctx.prisma.watchedObject.findFirst({
		where: {
			id: link.id,
			watchRuleId: link.watchRuleId,
			...(encodingJobId ? { encodingJobId } : {}),
			...(mode !== "MEASURE"
				? {
						watchRule: {
							is: {
								OR: [
									{ triggerMode: "POLL", enabled: true },
									{ triggerMode: { not: "POLL" }, eventEnabled: true },
								],
							},
						},
					}
				: {}),
		},
		select: watchReceiptFields,
	});
	if (!source || !inRule(source) || source.size === null || source.size <= 0n)
		return "WATCH_SOURCE_UNVERIFIED";
	const { size } = source;
	const { credentialId, bucket, credential, azureAccountName, triggerMode } =
		source.watchRule;
	if (credential.provider === "AZURE_BLOB" && !azureAccountName)
		return "WATCH_SOURCE_UNVERIFIED";
	const event =
		triggerMode === "POLL"
			? null
			: watchEventIdentity(source.watchRule, source);
	if (triggerMode === "POLL" ? !hasPollIdentity(source) : !event)
		return "WATCH_SOURCE_UNVERIFIED";
	if (
		event?.provider === "AZURE_BLOB" &&
		event.accountName !== azureAccountName
	)
		return "WATCH_SOURCE_CHANGED";
	const controller = new AbortController();
	let dispose: (() => void) | undefined;
	const read = async (): Promise<WatchSourceProof> => {
		const browser = await browserForCredentialId(ctx, credentialId, undefined, {
			readTimeoutMs: READ_TIMEOUT_MS,
			expectedCredential: credential,
			...(azureAccountName ? { expectedAccountName: azureAccountName } : {}),
		});
		if (controller.signal.aborted || !browser?.headObject) {
			browser?.dispose?.();
			return "WATCH_SOURCE_UNVERIFIED";
		}
		dispose = () => browser.dispose?.();
		const current = await browser.headObject({
			bucket,
			key: source.objectKey,
			signal: controller.signal,
		});
		const verified =
			mode === "ENCODE" || canPinWatchReference(credential.provider, current)
				? source
				: "WATCH_SOURCE_UNVERIFIED";
		if (event) {
			const result = compareWatchEvent(event, size, current);
			if (result === "unverified") return "WATCH_SOURCE_UNVERIFIED";
			return result === "match" ? verified : "WATCH_SOURCE_CHANGED";
		}
		const modified = Date.parse(current.lastModified ?? "");
		if (
			!Number.isSafeInteger(current.size) ||
			!Number.isSafeInteger(modified) ||
			modified <= 0
		)
			return "WATCH_SOURCE_UNVERIFIED";
		return BigInt(current.size) === source.size && modified === source.mtimeMs
			? verified
			: "WATCH_SOURCE_CHANGED";
	};
	// Some providers cannot abort every request. Bound acquisition and HEAD
	// together and dispose even a driver which opens after the deadline.
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<SourceConflict>((resolve) => {
			timer = setTimeout(
				() => resolve("WATCH_SOURCE_UNVERIFIED"),
				READ_TIMEOUT_MS,
			);
		});
		return await Promise.race([read(), timeout]);
	} catch {
		return "WATCH_SOURCE_UNVERIFIED";
	} finally {
		clearTimeout(timer);
		controller.abort();
		dispose?.();
	}
}

/** Compare the original poll sightings, not when someone re-armed them.
 * A different upload seen in the same millisecond is ambiguous. */
async function pollHistoryChanged(tx: AppTransactionClient, source: Receipt) {
	const root = uploadId(source.contentId);
	const key = { watchRuleId: source.watchRuleId, objectKey: source.objectKey };
	const first =
		source.contentId === root
			? source
			: await tx.watchedObject.findFirst({
					where: { ...key, contentId: root },
					select: { id: true, createdAt: true, size: true, mtimeMs: true },
				});
	if (!first || first.size !== source.size || first.mtimeMs !== source.mtimeMs)
		return true;
	const replacement = await tx.watchedObject.findFirst({
		where: {
			...key,
			id: { not: first.id },
			createdAt: { gte: first.createdAt },
			NOT: { contentId: { contains: "#rearm-" } },
		},
		select: { id: true },
	});
	return !!replacement;
}

export async function watchSourceConflict(
	tx: AppTransactionClient,
	source: Receipt,
	proof: WatchSourceProof | "OUTPUT_ONLY",
): Promise<SourceConflict | null> {
	const rule = source.watchRule;
	if (rule.triggerMode === "POLL" && (await pollHistoryChanged(tx, source)))
		return "WATCH_SOURCE_CHANGED";
	// Manifest override and CAMBI-only measurements never read the input.
	if (proof === "OUTPUT_ONLY") return null;
	if (typeof proof === "string") return proof;
	const checked = proof.watchRule;
	if (
		!inRule(source) ||
		proof.id !== source.id ||
		proof.watchRuleId !== source.watchRuleId ||
		proof.objectKey !== source.objectKey ||
		proof.contentId !== source.contentId ||
		proof.createdAt.getTime() !== source.createdAt.getTime() ||
		!isDeepStrictEqual(proof.s3Event, source.s3Event) ||
		proof.size !== source.size ||
		proof.mtimeMs !== source.mtimeMs ||
		checked.bucket !== rule.bucket ||
		checked.triggerMode !== rule.triggerMode ||
		checked.credentialId !== rule.credentialId ||
		checked.azureAccountName !== rule.azureAccountName ||
		checked.credential.provider !== rule.credential.provider ||
		checked.credential.updatedAt.getTime() !==
			rule.credential.updatedAt.getTime()
	)
		return "WATCH_SOURCE_CHANGED";
	return null;
}
