import { describeStorageError, type ObjectIdentity } from "@bitovp/storage";

export type HeadWatchObject = (location: {
	credentialId: string;
	bucket: string;
	key: string;
}) => Promise<ObjectIdentity>;

export class WatchStorageConfigurationError extends Error {}

type S3WatchObservation = {
	size: bigint | null;
	s3Event: unknown;
};

type VerificationFailure = {
	state: "SKIPPED" | "ERROR";
	reason: string;
};

export async function verifyS3WatchObject(
	observation: S3WatchObservation,
	head: () => Promise<ObjectIdentity>,
): Promise<VerificationFailure | null> {
	const { size, s3Event } = observation;
	if (
		size === null ||
		size <= 0n ||
		!s3Event ||
		typeof s3Event !== "object" ||
		!("etag" in s3Event) ||
		typeof s3Event.etag !== "string" ||
		!s3Event.etag ||
		("versionId" in s3Event && typeof s3Event.versionId !== "string")
	) {
		return { state: "ERROR", reason: "S3 event object identity is missing." };
	}
	let current: ObjectIdentity;
	try {
		current = await head();
	} catch (error) {
		const { status } = describeStorageError(error);
		if (status === 404) {
			return { state: "SKIPPED", reason: "S3 object no longer exists." };
		}
		if (
			error instanceof WatchStorageConfigurationError ||
			(status !== undefined &&
				status >= 400 &&
				status < 500 &&
				![408, 425, 429].includes(status))
		) {
			return {
				state: "ERROR",
				reason:
					"S3 object could not be verified. Check the storage credential and re-encode.",
			};
		}
		// The row is still STABLE. The notification pump retries a failed
		// dispatch without creating an unlinked encoding reservation.
		throw error;
	}
	if (!current.etag || !Number.isSafeInteger(current.size)) {
		return { state: "ERROR", reason: "S3 did not return an object identity." };
	}
	const currentEtag = current.etag.replace(/^"(.*)"$/, "$1");
	if (
		currentEtag !== s3Event.etag ||
		BigInt(current.size) !== size ||
		current.versionId !==
			("versionId" in s3Event ? s3Event.versionId : undefined)
	) {
		return {
			state: "SKIPPED",
			reason: "S3 object has changed since this upload event.",
		};
	}
	return null;
}
