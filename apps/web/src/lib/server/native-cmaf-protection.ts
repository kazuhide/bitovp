import "server-only";

import { ContentProtection } from "@bitmovin/api-sdk";
import { z } from "zod";
import {
	type NativeCmafProtectionOperation,
	nativeOperationUuid,
} from "@/lib/native-account-operations";
import {
	type NativeProviderObservation,
	NativeProviderTargetError,
	NativeProviderThrottledWrite,
	providerHttpRefusal,
	providerStatus,
} from "./native-provider-observation";

type RepresentationPath = readonly [string, string, string, string];
type ReferencePair = { encodingId: string; muxingId: string };
type Create = Extract<
	NativeCmafProtectionOperation,
	{ action: "create-cmaf-content-protection" }
>;
type Delete = Extract<
	NativeCmafProtectionOperation,
	{ action: "delete-cmaf-content-protection" }
>;

const references = z.object({
	encodingId: nativeOperationUuid,
	muxingId: nativeOperationUuid,
});
const representation = references.extend({
	id: nativeOperationUuid,
	typeDiscriminator: z.literal("CMAF").optional(),
});
const protectionReferences = references.extend({ drmId: nativeOperationUuid });
const protection = protectionReferences.extend({
	id: nativeOperationUuid,
	typeDiscriminator: z.literal("CONTENT_PROTECTION").optional(),
});
const manifest = z.object({
	id: nativeOperationUuid,
	type: z.literal("DASH").optional(),
	status: z.string().optional(),
});
const nativeMuxing = z.object({
	id: nativeOperationUuid,
	type: z.literal("CMAF").optional(),
});
const listSize = 100;
const protectionPage = z.object({
	offset: z.literal(0).optional(),
	limit: z.literal(listSize).optional(),
	next: z.literal("").nullish(),
	previous: z.literal("").nullish(),
	totalCount: z.int().nonnegative(),
	items: z.array(protection).max(listSize),
});
const createdId = z.object({
	id: nativeOperationUuid,
	typeDiscriminator: z.literal("CONTENT_PROTECTION").optional(),
	...protectionReferences.partial().shape,
});
export type CmafProtectionProof = {
	references: z.infer<typeof protectionReferences>;
	existingIds: string[];
};
export const cmafProtectionCandidateSchema = z.strictObject({
	providerId: nativeOperationUuid,
	...protectionReferences.shape,
});
export type CmafProtectionCandidate = z.infer<
	typeof cmafProtectionCandidateSchema
>;
export type RecordCmafProtectionCandidate = (
	candidate: CmafProtectionCandidate,
) => Promise<boolean>;

function targetPath(
	command: NativeCmafProtectionOperation,
): RepresentationPath {
	return [
		command.manifestId,
		command.periodId,
		command.adaptationSetId,
		command.representationId,
	];
}

function sameReferences(left: ReferencePair, right: ReferencePair) {
	return (
		left.encodingId === right.encodingId && left.muxingId === right.muxingId
	);
}

async function readRepresentation(
	observed: NativeProviderObservation,
	path: RepresentationPath,
) {
	await observed.api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.get(
		...path,
	);
	const raw = representation.safeParse(observed.raw());
	if (!raw.success || raw.data.id !== path[3])
		throw new NativeProviderTargetError(404);
	return raw.data;
}

async function verifyNativeMuxing(
	observed: NativeProviderObservation,
	refs: ReferencePair,
) {
	await observed.api.encoding.encodings.muxings.cmaf.get(
		refs.encodingId,
		refs.muxingId,
	);
	const raw = nativeMuxing.safeParse(observed.raw());
	if (!raw.success || raw.data.id !== refs.muxingId)
		throw new NativeProviderTargetError(404);
}

async function readProtection(
	observed: NativeProviderObservation,
	path: RepresentationPath,
	id: string,
	expected: ReferencePair,
) {
	await observed.api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.get(
		...path,
		id,
	);
	const raw = protection.safeParse(observed.raw());
	if (!raw.success || raw.data.id !== id || !sameReferences(raw.data, expected))
		throw new NativeProviderTargetError(404);
	return raw.data;
}

async function verifyDraft(observed: NativeProviderObservation, id: string) {
	const dash = observed.api.encoding.manifests.dash;
	await dash.get(id);
	const raw = manifest.safeParse(observed.raw());
	if (!raw.success || raw.data.id !== id)
		throw new NativeProviderTargetError(404);
	if (raw.data.status === "CREATED") return;
	if (raw.data.status === undefined) {
		await dash.status(id);
		const state = z
			.object({ status: z.literal("CREATED") })
			.safeParse(observed.raw());
		if (state.success) return;
	}
	throw new NativeProviderTargetError(409);
}

export async function prepareCmafProtection(
	observed: NativeProviderObservation,
	command: NativeCmafProtectionOperation,
): Promise<CmafProtectionProof> {
	await verifyDraft(observed, command.manifestId);
	const target = targetPath(command);
	const refs = await readRepresentation(observed, target);
	await verifyNativeMuxing(observed, refs);
	if (command.action === "delete-cmaf-content-protection") {
		const child = await readProtection(
			observed,
			target,
			command.resourceId,
			refs,
		);
		return { references: protectionReferences.parse(child), existingIds: [] };
	}
	const source = [
		command.sourceManifestId,
		command.sourcePeriodId,
		command.sourceAdaptationSetId,
		command.sourceRepresentationId,
	] as const;
	const sourceRefs = await readRepresentation(observed, source);
	if (!sameReferences(refs, sourceRefs))
		throw new NativeProviderTargetError(409);
	const child = await readProtection(
		observed,
		source,
		command.sourceContentProtectionId,
		sourceRefs,
	);
	await observed.api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.list(
		...target,
		{ offset: 0, limit: listSize },
	);
	const page = protectionPage.safeParse(observed.raw());
	if (!page.success || page.data.totalCount !== page.data.items.length)
		throw new NativeProviderTargetError(409);
	const existingIds = new Set(page.data.items.map(({ id }) => id));
	if (
		existingIds.size !== page.data.items.length ||
		page.data.items.some(
			(row) => !sameReferences(row, refs) || row.drmId === child.drmId,
		)
	)
		throw new NativeProviderTargetError(409);
	return {
		references: protectionReferences.parse(child),
		existingIds: [...existingIds],
	};
}

export async function readCmafProtectionAbsence(
	observed: NativeProviderObservation,
	command: Delete,
	expected?: ReferencePair,
) {
	const target = targetPath(command);
	try {
		await observed.api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.get(
			...target,
			command.resourceId,
		);
		return false;
	} catch (error) {
		if (providerStatus(error) !== 404 || !observed.missingResource())
			throw error;
	}
	// A child 404 is conclusive only with the exact parent still present.
	const current = await readRepresentation(observed, target);
	if (expected && !sameReferences(current, expected)) return false;
	await verifyNativeMuxing(observed, current);
	return true;
}

export async function readCmafProtectionCreation(
	observed: NativeProviderObservation,
	command: Create,
	candidate: CmafProtectionCandidate,
) {
	const target = targetPath(command);
	const current = await readRepresentation(observed, target);
	if (!sameReferences(current, candidate)) return false;
	await verifyNativeMuxing(observed, current);
	return (
		(await readProtection(observed, target, candidate.providerId, candidate))
			.drmId === candidate.drmId
	);
}

export async function dispatchCmafProtection(
	observed: NativeProviderObservation,
	command: NativeCmafProtectionOperation,
	proof: CmafProtectionProof,
	recordCandidate: RecordCmafProtectionCandidate,
) {
	const { api } = observed;
	const target = targetPath(command);
	if (command.action === "create-cmaf-content-protection") {
		try {
			await api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.create(
				...target,
				new ContentProtection(proof.references),
			);
		} catch (error) {
			if (observed.directWriteThrottled("POST"))
				throw new NativeProviderThrottledWrite();
			throw error;
		}
		try {
			const ack = createdId.parse(observed.raw());
			const { drmId, encodingId, muxingId } = proof.references;
			if (
				observed.status() !== 201 ||
				ack.id === command.sourceContentProtectionId ||
				proof.existingIds.includes(ack.id) ||
				(ack.drmId !== undefined && ack.drmId !== drmId) ||
				(ack.encodingId !== undefined && ack.encodingId !== encodingId) ||
				(ack.muxingId !== undefined && ack.muxingId !== muxingId)
			)
				throw new Error("CMAF protection creation could not be verified");
			if (!(await recordCandidate({ providerId: ack.id, ...proof.references })))
				throw new Error(
					"CMAF protection acknowledgement could not be recorded",
				);
			if (
				(await readProtection(observed, target, ack.id, proof.references))
					.drmId !== drmId
			)
				throw new Error("CMAF protection creation could not be verified");
			return { providerId: ack.id };
		} catch {
			// Verification may fail after the provider has created the child.
			throw new Error("CMAF protection creation could not be verified");
		}
	}
	try {
		await api.encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.delete(
			...target,
			command.resourceId,
		);
	} catch (error) {
		if (observed.directWriteThrottled("DELETE"))
			throw new NativeProviderThrottledWrite();
		if (providerStatus(error) !== 404 && providerHttpRefusal(error))
			throw error;
	}
	if (
		!(await readCmafProtectionAbsence(
			observed,
			command,
			proof.references,
		).catch(() => false))
	)
		throw new Error("CMAF protection removal could not be verified");
	return { providerId: command.resourceId };
}
