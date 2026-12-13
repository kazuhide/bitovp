import { watchEventTriggerFor } from "@bitovp/core";
import {
	describeStorageError,
	type ObjectIdentity,
	UnsupportedBrowseError,
} from "@bitovp/storage";
import { z } from "zod";

export type WatchSource =
	| {
			provider:
				| "AWS_S3"
				| "GCS_SERVICE_ACCOUNT"
				| "GCS_HMAC"
				| "AKAMAI_OBJECT_STORAGE"
				| "OCI_OBJECT_STORAGE"
				| "GENERIC_S3";
	  }
	| { provider: "AZURE_BLOB"; accountName: string };
export type HeadWatchObject = (location: {
	credentialId: string;
	bucket: string;
	key: string;
	source: WatchSource;
	signal?: AbortSignal;
}) => Promise<ObjectIdentity>;

export class WatchStorageConfigurationError extends Error {}

type VerificationFailure = {
	state: "SKIPPED" | "ERROR";
	reason: string;
};

// Preserve already committed AWS receipts, which predate the provider tag.
const identity = z.union([
	z.strictObject({
		provider: z.literal("GCS_SERVICE_ACCOUNT"),
		generation: z.string().regex(/^[1-9]\d{0,19}$/),
	}),
	z.strictObject({
		provider: z.literal("AZURE_BLOB"),
		accountName: z.string().regex(/^[a-z0-9]{3,24}$/),
		etag: z.string().regex(/^0x[\da-f]+$/i),
	}),
	z.strictObject({
		provider: z.literal("AWS_S3").default("AWS_S3"),
		etag: z.string().min(1),
		versionId: z.string().min(1).optional(),
		sequencer: z.string().optional(),
	}),
]);

export function watchReadFailure(error: unknown): VerificationFailure {
	const { status } = describeStorageError(error);
	if (status === 404)
		return {
			state: "SKIPPED",
			reason: "The uploaded object no longer exists.",
		};
	if (
		error instanceof WatchStorageConfigurationError ||
		error instanceof UnsupportedBrowseError ||
		(status !== undefined &&
			status >= 400 &&
			status < 500 &&
			![408, 425, 429].includes(status))
	) {
		return {
			state: "ERROR",
			reason:
				"The object could not be verified. Check the storage credential and re-encode.",
		};
	}
	// The receipt is unchanged on transient errors.
	throw error;
}

export async function verifyWatchObject(
	rule: { triggerMode: string; credential: { provider: string } },
	observation: { size: bigint | null; s3Event: unknown },
	head: (source: WatchSource) => Promise<ObjectIdentity>,
): Promise<VerificationFailure | null> {
	const { size } = observation;
	const parsed = identity.safeParse(observation.s3Event);
	if (
		size === null ||
		size <= 0n ||
		!parsed.success ||
		parsed.data.provider !== rule.credential.provider ||
		watchEventTriggerFor(parsed.data.provider) !== rule.triggerMode
	) {
		return {
			state: "ERROR",
			reason: "Upload identity is missing or does not match this rule.",
		};
	}
	const event = parsed.data;
	let current: ObjectIdentity;
	try {
		current = await head(
			event.provider === "AZURE_BLOB"
				? { provider: event.provider, accountName: event.accountName }
				: { provider: event.provider },
		);
	} catch (error) {
		return watchReadFailure(error);
	}
	const actual =
		event.provider === "GCS_SERVICE_ACCOUNT"
			? current.generation
			: current.etag?.replace(/^"(.*)"$/, "$1");
	if (!actual || !Number.isSafeInteger(current.size)) {
		return {
			state: "ERROR",
			reason: "Storage did not return an object identity.",
		};
	}
	const expected =
		event.provider === "GCS_SERVICE_ACCOUNT" ? event.generation : event.etag;
	if (
		actual !== expected ||
		BigInt(current.size) !== size ||
		(event.provider === "AWS_S3" && current.versionId !== event.versionId)
	) {
		return {
			state: "SKIPPED",
			reason: "The object has changed since this upload event.",
		};
	}
	return null;
}
