import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import {
	fileQcTargetIdentitySchema,
	masterKeyFromEnv,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type Prisma,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
} from "@bitovp/db";
import { z } from "zod";
import {
	fileQcPlaybackRange,
	fileQcPlaybackStorage,
	fileQcPlaybackVideo,
} from "@/app/qc/files/file-qc-shared";
import type { AuthenticatedContext } from "@/lib/auth/tenancy";
import type { ServerContext } from "./context";

const GRANT_TTL_MS = 5 * 60_000;
const proofSchema = z.object({ target: fileQcTargetIdentitySchema });
const selection = {
	startSec: true,
	endSec: true,
	streamIndex: true,
	qcJob: {
		select: {
			credentialId: true,
			namespaceId: true,
			bucket: true,
			objectKey: true,
			sourceIdentity: true,
			targetSha256: true,
			targetBytes: true,
			profileSnapshot: true,
			provenance: true,
			structuralProbe: true,
		},
	},
} satisfies Prisma.FileQcFindingSelect;

export function fileQcPlaybackViewer(tenant: AuthenticatedContext | undefined) {
	if (!tenant?.payload || tenant.isImpersonating) return null;
	const { payload, actor, organizationId } = tenant;
	return {
		organizationId,
		expiresAt: Math.min(payload.exp, payload.abs),
		session: [
			actor,
			payload.iat,
			payload.abs,
			payload.mode === "users" ? payload.sessionGeneration : null,
		],
	};
}

export async function readFileQcPlayback(
	prisma: ServerContext["prisma"],
	organizationId: string,
	jobId: string,
	findingId: string,
) {
	const finding = await prisma.fileQcFinding.findFirst({
		where: {
			id: findingId,
			organizationId,
			qcJobId: jobId,
			qcJob: { organizationId, status: "FINISHED" },
		},
		select: selection,
	});
	if (!finding) return null;
	const job = finding.qcJob;
	const video = fileQcPlaybackVideo(job.objectKey, job.structuralProbe);
	const range = video && fileQcPlaybackRange(video, finding);
	const proof = proofSchema.safeParse(job.provenance).data?.target;
	const storage = fileQcPlaybackStorage(job.namespaceId);
	if (!range || !proof || !storage) return null;

	try {
		const identity = parseFileQcSourceIdentity(job.sourceIdentity);
		const { profileDigest } = parseFileQcProfileSnapshot(job.profileSnapshot);
		if (
			!identity.versionId ||
			identity.versionId === "null" ||
			identity.generation !== undefined ||
			identity.size <= 0 ||
			job.targetBytes !== BigInt(identity.size) ||
			proof.orgId !== organizationId ||
			proof.credentialId !== job.credentialId ||
			proof.namespaceId !== job.namespaceId ||
			proof.bucket !== job.bucket ||
			proof.key !== job.objectKey ||
			proof.objectVersion !== verificationRequestSha256(identity) ||
			proof.sha256 !== job.targetSha256 ||
			proof.profileDigest !== profileDigest
		)
			return null;
		return {
			range,
			storage,
			receipt: verificationRequestSha256({
				jobId,
				findingId,
				proof,
				range,
				size: identity.size,
			}),
			target: {
				credentialId: job.credentialId,
				bucket: job.bucket,
				key: job.objectKey,
				size: identity.size,
				expect: identity,
				contentType: "video/mp4",
			},
		};
	} catch {
		return null;
	}
}

type Viewer = NonNullable<ReturnType<typeof fileQcPlaybackViewer>>;
function playbackSignature(viewer: Viewer, receipt: string, expiresAt: number) {
	return createHmac("sha256", masterKeyFromEnv())
		.update("bitovp.file-qc-playback.v1\0")
		.update(
			JSON.stringify([
				viewer.organizationId,
				viewer.session,
				receipt,
				expiresAt,
			]),
		)
		.digest();
}

export function issueFileQcPlaybackGrant(
	viewer: Viewer,
	receipt: string,
	now = Date.now(),
) {
	const expiresAt = Math.min(viewer.expiresAt, now + GRANT_TTL_MS);
	if (expiresAt <= now) return null;
	return `${expiresAt}.${playbackSignature(viewer, receipt, expiresAt).toString("hex")}`;
}

export function verifyFileQcPlaybackGrant(
	grant: string,
	viewer: Viewer,
	receipt: string,
	now = Date.now(),
) {
	const match = /^([1-9][0-9]{0,15})\.([a-f0-9]{64})$/u.exec(grant);
	if (!match?.[2]) return false;
	const expiresAt = Number(match[1]);
	return (
		Number.isSafeInteger(expiresAt) &&
		expiresAt > now &&
		expiresAt <= viewer.expiresAt &&
		expiresAt <= now + GRANT_TTL_MS &&
		timingSafeEqual(
			Buffer.from(match[2], "hex"),
			playbackSignature(viewer, receipt, expiresAt),
		)
	);
}
