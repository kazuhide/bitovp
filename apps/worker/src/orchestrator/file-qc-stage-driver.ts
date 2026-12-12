import type {
	EncodingPlan,
	FileQcPublicationAdmission,
	StepLogEntry,
} from "@bitovp/core";
import type { FileQcSourceIdentity } from "@bitovp/db";
import type { ResolvedCredential } from "./executor";

export type FileQcStagedObject = {
	stagingIdentity: FileQcSourceIdentity;
	bucketOwnerAccountId: string;
};

export type QualifiedFileQcStaging = {
	/** Read only credentials checked by this qualification. */
	resolveCredential(credentialId: string): Promise<ResolvedCredential>;
	/** Recheck the actual provider input, encoding and muxing before START. */
	assertStartBindings(input: {
		providerEncodingId: string;
		entries: readonly StepLogEntry[];
	}): Promise<void>;
	/** Read the admitted private bucket and exact key with a native owner check. */
	readStagedObject(
		providerEncodingId: string,
	): Promise<FileQcStagedObject | null>;
};

export type FileQcStagingDriver = {
	/** Verify the immutable provider input, private write scope and any retained resource IDs. */
	qualify(input: {
		encodingJobId: string;
		organizationId: string;
		plan: EncodingPlan;
		admission: FileQcPublicationAdmission;
		entries: readonly StepLogEntry[];
		providerEncodingId: string | null;
	}): Promise<QualifiedFileQcStaging | null>;
};
