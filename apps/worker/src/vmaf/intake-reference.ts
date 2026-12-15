import { type EncodingPlan, stepLogSchema } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import {
	assertGenericS3ObjectEndpointAllowed,
	fileQcStorageNamespace,
	type ObjectIdentity,
} from "@bitovp/storage";
import type { ResolvedCredential } from "../orchestrator/executor";
import { readVerifiedIntakeCapture } from "../orchestrator/intake-qc";
import type { DownloadProvenance } from "./download";

const fail = (): never => {
	throw new Error(
		"The VMAF/PSNR reference could not be verified against the input QC capture.",
	);
};

/** Require the actual ingest version even if the current key or intake report
 * has changed. A measurement never reopens the provider's temporary URL. */
export async function bindIntakeQcReference(
	prisma: AppPrismaClient,
	job: {
		organizationId: string;
		jobId: string | null;
		encodingId: string | null;
		plan: EncodingPlan;
		stepLog: unknown;
	},
	source: {
		credential: ResolvedCredential;
		credentialId: string;
		bucket: string;
		key: string;
	},
) {
	try {
		if (!job.jobId || !job.organizationId || !job.plan.intakeQc) return fail();
		const proof = await readVerifiedIntakeCapture(
			{
				prisma,
				organizationId: job.organizationId,
				jobId: job.jobId,
				plan: job.plan,
				entries: stepLogSchema.parse(job.stepLog),
			},
			{ kind: "MEASUREMENT", encodingId: job.encodingId },
		);
		const { credential } = source;
		const { storage, provider, namespaceId, sha256 } = proof;
		const { bucket, key, size, expect } = storage;
		if (
			credential.provider !== provider ||
			source.credentialId !== storage.credentialId ||
			source.bucket !== bucket ||
			source.key.replace(/^\//u, "") !== key ||
			!size ||
			!expect?.etag ||
			!expect.versionId ||
			fileQcStorageNamespace({ provider, config: credential.config }) !==
				namespaceId
		)
			return fail();
		if (provider === "GENERIC_S3")
			await assertGenericS3ObjectEndpointAllowed(credential.config, {
				bucket,
				key,
			});
		const identity = { size, etag: expect.etag, versionId: expect.versionId };
		const requireIdentity = (current: ObjectIdentity | undefined) => {
			if (
				current?.size !== identity.size ||
				current.etag !== identity.etag ||
				current.versionId !== identity.versionId ||
				current.generation !== undefined
			)
				return fail();
		};
		return {
			key,
			identity,
			requireIdentity,
			verify(download: DownloadProvenance) {
				requireIdentity(download.identity);
				if (
					!download.pinned ||
					download.bucket !== bucket ||
					download.key !== key ||
					download.bytes !== size ||
					download.sha256 !== sha256
				)
					return fail();
			},
		};
	} catch {
		// Never expose persisted requests, capture metadata or credential config.
		return fail();
	}
}
