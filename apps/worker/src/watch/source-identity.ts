import { isManagedEditingObjectKey, watchObjectExtension } from "@bitovp/core";
import type { AppPrismaClient, Prisma } from "@bitovp/db";
import {
	compareWatchPoll,
	describeStorageError,
	type WatchObjectIdentity,
	type WatchPollIdentity,
} from "@bitovp/storage";
import {
	type HeadWatchObject,
	verifyWatchObject,
	type WatchSource,
	WatchStorageConfigurationError,
	watchReadFailure,
} from "./event-identity";

const WATCH_HEAD_TIMEOUT_MS = 15_000;
const MISSING = "The original Watch Folder upload cannot be verified.";
const CHANGED =
	"The watched upload has been replaced. Check the newer upload before submitting another job.";

type Rule = {
	awsManagedEventRouting?: boolean;
	configRevision?: number;
	id: string;
	triggerMode: string;
	credential: { provider: string };
	credentialId: string;
	bucket: string;
	azureAccountName: string | null;
	prefix: string;
	extensions: string[];
};

type Observation = {
	acceptedEventTime?: Date | null;
	acceptedConfigRevision?: number | null;
	objectKey: string;
	size: bigint | null;
	s3Event: Prisma.JsonValue;
};

async function boundedHead(
	rule: Rule,
	key: string,
	source: WatchSource,
	head?: HeadWatchObject,
	poll?: WatchPollIdentity,
) {
	if (
		!head ||
		(source.provider === "AZURE_BLOB" &&
			source.accountName !== rule.azureAccountName)
	)
		throw new WatchStorageConfigurationError("Watch source is unavailable");
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Error("Watch source verification timed out");
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort(timeout);
			reject(timeout);
		}, WATCH_HEAD_TIMEOUT_MS);
		timer.unref();
	});
	try {
		return await Promise.race([
			deadline,
			head({
				credentialId: rule.credentialId,
				bucket: rule.bucket,
				key,
				source,
				...(poll && { poll }),
				signal: controller.signal,
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function inRule(rule: Rule, key: string) {
	return (
		key.startsWith(rule.prefix) &&
		!key.endsWith("/") &&
		!isManagedEditingObjectKey(key) &&
		(!rule.extensions.length ||
			rule.extensions.includes(watchObjectExtension(key)))
	);
}

export async function verifyEventCandidate(
	rule: Rule,
	candidate: Observation,
	head?: HeadWatchObject,
) {
	// A managed receipt was already admitted against the upload-time allowlist.
	// A reviewed replay can have a different current extension. Keep every other
	// scope and immutable upload-identity check, including the second HEAD.
	const approved =
		rule.awsManagedEventRouting &&
		candidate.acceptedEventTime &&
		candidate.acceptedConfigRevision === rule.configRevision;
	if (
		!inRule(approved ? { ...rule, extensions: [] } : rule, candidate.objectKey)
	)
		return {
			state: "SKIPPED" as const,
			reason: "The object is outside this watch rule.",
		};
	return verifyWatchObject(rule, candidate, (source) =>
		boundedHead(rule, candidate.objectKey, source, head),
	);
}

function pollSource(rule: Rule): WatchSource | null {
	const provider = rule.credential.provider;
	switch (provider) {
		case "AWS_S3":
		case "AKAMAI_OBJECT_STORAGE":
		case "GENERIC_S3":
		case "OCI_OBJECT_STORAGE":
		case "GCS_HMAC":
		case "GCS_SERVICE_ACCOUNT":
			return { provider };
		case "AZURE_BLOB":
			return rule.azureAccountName
				? { provider, accountName: rule.azureAccountName }
				: null;
		default:
			return null;
	}
}

// A completed LIST is not a snapshot. In particular, an object on a previous
// page can still be current. Require independent storage evidence before
// releasing a POLL hold. Never skip on a timeout or an ambiguous identity.
export async function confirmRetiredSighting(
	db: Pick<AppPrismaClient, "watchedObject">,
	rule: Rule,
	row: { id: string; objectKey: string },
	head: HeadWatchObject,
): Promise<string | null> {
	const source = pollSource(rule);
	const key = row.objectKey;
	if (!source || !key.startsWith(rule.prefix)) return null;
	let current: WatchObjectIdentity;
	try {
		current = await boundedHead(rule, key, source, head);
	} catch (error) {
		const { code, status } = describeStorageError(error);
		if (
			status === 404 &&
			["NotFound", "NoSuchKey", "BlobNotFound", "ApiError"].includes(code)
		)
			return "The upload disappeared before it became stable.";
		return null;
	}

	const modified = Date.parse(current.lastModified ?? "");
	if (
		!Number.isSafeInteger(current.size) ||
		current.size <= 0 ||
		!Number.isSafeInteger(modified) ||
		modified <= 0
	)
		return null;
	const size = BigInt(current.size);
	// S3 HEAD rounds to seconds. Ask the storage adapter for the exact-key
	// LIST stamp in this second, including when the original stamp was .000.
	// Never interpret a failure of this supplemental read as a deletion.
	if (
		source.provider !== "GCS_SERVICE_ACCOUNT" &&
		source.provider !== "AZURE_BLOB" &&
		modified % 1000 === 0 &&
		current.pollListing === undefined
	) {
		try {
			const precise = await boundedHead(rule, key, source, head, {
				size,
				mtimeMs: modified,
			});
			if (
				precise.size !== current.size ||
				precise.lastModified !== current.lastModified
			)
				return null;
			current = precise;
		} catch {
			return null;
		}
	}
	const mtimeMs = current.pollListing
		? Date.parse(current.pollListing.lastModified ?? "")
		: modified;
	if (compareWatchPoll({ size, mtimeMs }, key, current) !== "match")
		return null;
	// Removing newer versions can restore an arbitrary older upload. Only the
	// receipt for this exact observation protects the replacement from loss.
	const replacement = await db.watchedObject.findUnique({
		where: {
			watchRuleId_objectKey_contentId: {
				watchRuleId: rule.id,
				objectKey: key,
				contentId: `${size}:${mtimeMs}`,
			},
		},
		select: { id: true, size: true, mtimeMs: true },
	});
	return replacement &&
		replacement.id !== row.id &&
		replacement.size === size &&
		replacement.mtimeMs === mtimeMs
		? "The upload was replaced before it became stable."
		: null;
}

// Both recovery and the consumer resolve the actual committed receipt. Never
// mint an encoding plan or accept prefix siblings as evidence of an upload.
export async function verifyLinkedWatchSource(
	prisma: AppPrismaClient,
	encodingJobId: string,
	queueGeneration: number,
	head: HeadWatchObject | undefined,
	expectedReceiptId?: string,
): Promise<string | null> {
	const records = await prisma.watchedObject.findMany({
		where: {
			encodingJobId,
			encodingJob: { is: { queueGeneration, watchSourceDetached: false } },
		},
		take: 2,
		select: {
			id: true,
			state: true,
			watchRuleId: true,
			objectKey: true,
			size: true,
			mtimeMs: true,
			createdAt: true,
			contentId: true,
			s3Event: true,
			acceptedConfigRevision: true,
			acceptedEventTime: true,
			watchRule: {
				select: {
					id: true,
					triggerMode: true,
					awsManagedEventRouting: true,
					configRevision: true,
					credentialId: true,
					credential: { select: { provider: true } },
					bucket: true,
					prefix: true,
					extensions: true,
					azureAccountName: true,
				},
			},
		},
	});
	const [row] = records;
	if (
		records.length !== 1 ||
		!row ||
		!["SUBMITTED", "ERROR"].includes(row.state) ||
		(expectedReceiptId && row.id !== expectedReceiptId)
	)
		return MISSING;
	const { watchRule: rule, objectKey, size, mtimeMs, watchRuleId } = row;
	if (rule.triggerMode !== "POLL") {
		const failure = await verifyEventCandidate(rule, row, head);
		return failure?.reason ?? null;
	}
	const source = pollSource(rule);
	if (
		!source ||
		!inRule(rule, objectKey) ||
		size === null ||
		size <= 0n ||
		!Number.isSafeInteger(mtimeMs) ||
		!mtimeMs ||
		mtimeMs < 0
	)
		return MISSING;
	const contentId = `${size}:${mtimeMs}`;
	if (row.contentId.split("#rearm-", 1)[0] !== contentId) return MISSING;
	const root =
		row.contentId === contentId
			? row
			: await prisma.watchedObject.findUnique({
					where: {
						watchRuleId_objectKey_contentId: {
							watchRuleId,
							objectKey,
							contentId,
						},
					},
					select: { id: true, createdAt: true, size: true, mtimeMs: true },
				});
	if (!root || root.size !== size || root.mtimeMs !== mtimeMs) return MISSING;
	// Explicit re-arms are dated by their first observation. A newer upload
	// can still be SEEN, even if storage currently serves an older version.
	const replacement = () =>
		prisma.watchedObject.findFirst({
			where: {
				watchRuleId,
				objectKey,
				id: { not: root.id },
				createdAt: { gte: root.createdAt },
				NOT: { contentId: { contains: "#rearm-" } },
			},
			select: { id: true },
		});
	if (await replacement()) return CHANGED;
	const poll = { size, mtimeMs };
	let current: Awaited<ReturnType<HeadWatchObject>>;
	try {
		current = await boundedHead(rule, objectKey, source, head, poll);
	} catch (error) {
		return watchReadFailure(error).reason;
	}
	const result = compareWatchPoll(poll, objectKey, current);
	if (result === "unverified") return MISSING;
	if (result === "changed" || (await replacement())) return CHANGED;
	return null;
}
