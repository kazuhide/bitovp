import { compareWatchEvent, watchEventIdentity } from "@bitovp/core";
import {
	describeStorageError,
	type ObjectIdentity,
	UnsupportedBrowseError,
	type WatchObjectIdentity,
	type WatchPollIdentity,
} from "@bitovp/storage";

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
	poll?: WatchPollIdentity;
	signal?: AbortSignal;
}) => Promise<WatchObjectIdentity>;

export class WatchStorageConfigurationError extends Error {}

type VerificationFailure = {
	state: "SKIPPED" | "ERROR";
	reason: string;
};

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
	const event = watchEventIdentity(rule, observation);
	if (!event || size === null) {
		return {
			state: "ERROR",
			reason: "Upload identity is missing or does not match this rule.",
		};
	}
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
	const result = compareWatchEvent(event, size, current);
	if (result === "unverified") {
		return {
			state: "ERROR",
			reason: "Storage did not return an object identity.",
		};
	}
	if (result === "changed") {
		return {
			state: "SKIPPED",
			reason: "The object has changed since this upload event.",
		};
	}
	return null;
}
