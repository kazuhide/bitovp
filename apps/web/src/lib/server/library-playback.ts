import "server-only";
import { createHash } from "node:crypto";
import {
	type EncodingPlan,
	historicalEncodingPlanSchema,
	isLibraryFileKind,
	type LibrarySourceView,
	libraryFileOutputs,
	libraryPlaybackLinks,
	matchesExpectedAzureAccount,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import {
	bindPassiveRequestUrl,
	isPublicLibraryPlaybackUrl,
} from "@/lib/passive-request";

type PlaybackLinks = LibrarySourceView["snapshot"]["playbackLinks"];
type FileSource = {
	jobId: string | null;
	planHash: string;
	fileOutputs?: ReturnType<typeof libraryFileOutputs>;
};
type PlaybackSource = FileSource & {
	sourceId: string;
	playbackLinks: PlaybackLinks;
};

export const needsLibraryPlaybackProjection = (source: PlaybackSource) =>
	source.fileOutputs === undefined &&
	!source.playbackLinks.some(
		(link) =>
			isLibraryFileKind(link.kind) &&
			link.url &&
			isPublicLibraryPlaybackUrl(link.url),
	);

/** Older captures omitted this newly supported file kind, sometimes retaining an empty list. */
function uncapturedWebmPlan(plan: EncodingPlan, source: FileSource) {
	if (source.fileOutputs?.length !== 0 || plan.qc?.only) return undefined;
	const muxings = plan.muxings.filter(
		(muxing) => muxing.kind === "PROGRESSIVE_WEBM",
	);
	return muxings.length ? { ...plan, muxings, manifests: [] } : undefined;
}

export async function matchingLibraryPlans(
	prisma: Pick<AppPrismaClient, "encodingJob" | "credential">,
	sources: readonly FileSource[],
) {
	const ids = [
		...new Set(
			sources.flatMap((source) => (source.jobId ? [source.jobId] : [])),
		),
	];
	const jobs = ids.length
		? await prisma.encodingJob.findMany({
				where: { id: { in: ids } },
				select: { id: true, plan: true },
			})
		: [];
	return new Map(
		jobs.flatMap((job) => {
			const hash = createHash("sha256")
				.update(JSON.stringify(job.plan))
				.digest("hex");
			if (
				!sources.some(
					(source) => source.jobId === job.id && source.planHash === hash,
				)
			)
				return [];
			const parsed = historicalEncodingPlanSchema.safeParse(job.plan);
			return parsed.success
				? [[job.id, { plan: parsed.data, hash }] as const]
				: [];
		}),
	);
}

type FileOutput = ReturnType<typeof libraryFileOutputs>[number];
type PublicCredential = { provider: string; config: unknown };

/** Older captures stored a credential ID but omitted the account. Never infer
 * the original account from today's credential. Only the same plan can prove
 * the output, including whether the container was shared by other credentials. */
function verifiedAzureFile(
	file: FileOutput,
	credential: PublicCredential | undefined,
	jobId: string | null,
	plan: EncodingPlan | undefined,
	planned: readonly FileOutput[],
) {
	if (credential?.provider !== "AZURE_BLOB") return;
	if (jobId === null)
		return file.expectedAccountName &&
			matchesExpectedAzureAccount(file.expectedAccountName, credential)
			? file
			: undefined;
	if (
		!plan?.outputs.some(
			(output) =>
				output.kind === "AZURE" &&
				output.credentialId === file.credentialId &&
				output.container === file.bucket,
		)
	)
		return;
	// libraryFileOutputs omits unbound shared containers. A single unbound
	// Azure output remains supported when these exact coordinates are retained.
	const matches = planned.filter((candidate) => candidate.key === file.key);
	const original = matches[0];
	if (
		matches.length !== 1 ||
		!original ||
		original.kind !== file.kind ||
		original.credentialId !== file.credentialId ||
		original.bucket !== file.bucket ||
		original.path !== file.path ||
		(file.expectedAccountName !== undefined &&
			file.expectedAccountName !== original.expectedAccountName) ||
		!matchesExpectedAzureAccount(original.expectedAccountName, credential)
	)
		return;
	return original;
}

/** Batch both the catalog and the single-source path through the same
 * selection. Existing non-Azure captures do not need a live encoding job. */
async function resolveFileSources<T extends FileSource>(
	prisma: Pick<AppPrismaClient, "encodingJob" | "credential">,
	sources: readonly T[],
	projectionEligible: (source: T) => boolean,
) {
	const plans = await matchingLibraryPlans(
		prisma,
		sources.filter(
			(source) =>
				projectionEligible(source) || source.fileOutputs?.length === 0,
		),
	);
	const credentialIds = [
		...new Set([
			...sources.flatMap(
				(source) => source.fileOutputs?.map((file) => file.credentialId) ?? [],
			),
			...[...plans.values()].flatMap(({ plan }) => [
				...plan.muxings.flatMap((muxing) => {
					if (
						(muxing.kind !== "MP4" &&
							!(muxing.kind === "WEBM" && muxing.progressive === true)) ||
						!muxing.destination
					)
						return [];
					const output = plan.outputs.find(
						(item) => item.key === muxing.destination?.outputKey,
					);
					return output ? [output.credentialId] : [];
				}),
				...libraryFileOutputs(plan).map((file) => file.credentialId),
			]),
		]),
	];
	const credentials = credentialIds.length
		? await prisma.credential.findMany({
				where: { id: { in: credentialIds } },
				select: { id: true, provider: true, config: true },
			})
		: [];
	const byId = new Map(
		credentials.map((credential) => [credential.id, credential]),
	);
	const azure = (file: FileOutput) =>
		file.expectedAccountName !== undefined ||
		byId.get(file.credentialId)?.provider === "AZURE_BLOB";
	const retained = sources.filter(
		(source) =>
			source.jobId &&
			!plans.has(source.jobId) &&
			source.fileOutputs?.some(
				(file) => azure(file) || !byId.has(file.credentialId),
			),
	);
	for (const [id, match] of await matchingLibraryPlans(prisma, retained))
		plans.set(id, match);
	const resolved = sources.map((source) => {
		const match = source.jobId ? plans.get(source.jobId) : undefined;
		const samePlan =
			match && source.planHash === match.hash ? match.plan : undefined;
		const recovered = samePlan
			? uncapturedWebmPlan(samePlan, source)
			: undefined;
		const projected = projectionEligible(source) ? samePlan : recovered;
		const planned = samePlan ? libraryFileOutputs(recovered ?? samePlan) : [];
		const azureIds = new Set(
			samePlan?.outputs
				.filter((output) => output.kind === "AZURE")
				.map((output) => output.credentialId),
		);
		const captured = source.fileOutputs?.length
			? source.fileOutputs
			: undefined;
		const candidates =
			captured ??
			(source.fileOutputs === undefined || recovered ? planned : []);
		const files: FileOutput[] = [];
		const publicFallback = new Set<string>();
		const counts = new Map<string, number>();
		for (const { key } of candidates)
			counts.set(key, (counts.get(key) ?? 0) + 1);
		for (const file of candidates) {
			if (counts.get(file.key) !== 1) continue;
			const credential = byId.get(file.credentialId);
			// The catalog and the media route require the same live tenant
			// credential. A separately captured public URL may still be usable,
			// provided a changed plan or Azure binding has not ruled it out.
			if (!credential) {
				if (
					(!source.jobId || samePlan) &&
					!azure(file) &&
					!azureIds.has(file.credentialId)
				)
					publicFallback.add(file.key);
				continue;
			}
			if (!azure(file) && !azureIds.has(file.credentialId)) {
				files.push(file);
				continue;
			}
			const verified = verifiedAzureFile(
				file,
				credential,
				source.jobId,
				samePlan,
				planned,
			);
			if (verified) files.push(verified);
		}
		return { source, files, projected, publicFallback };
	});
	return { resolved, credentials };
}

export async function libraryFileOutputsForSource(
	prisma: Pick<AppPrismaClient, "encodingJob" | "credential">,
	source: FileSource,
): Promise<ReturnType<typeof libraryFileOutputs>> {
	const { resolved } = await resolveFileSources(
		prisma,
		[source],
		(item) => item.fileOutputs === undefined,
	);
	return resolved[0]?.files ?? [];
}

/** Read-only compatibility for manifest-only snapshots; never reconstruct a deleted job. */
export async function enrichLibraryPlayback(
	prisma: Pick<AppPrismaClient, "encodingJob" | "credential">,
	sources: readonly PlaybackSource[],
	organizationId: string,
	/** A batched catalog supplies eligibility from its complete matched snapshot. */
	projectionEligible = needsLibraryPlaybackProjection,
): Promise<PlaybackLinks[]> {
	const { resolved, credentials } = await resolveFileSources(
		prisma,
		sources,
		projectionEligible,
	);
	return resolved.map(({ source, files, projected, publicFallback }) => {
		const keys = new Set(source.playbackLinks.map((link) => link.key));
		const links = [
			...source.playbackLinks,
			...(projected
				? libraryPlaybackLinks(
						projected,
						credentials.map((credential) => ({
							...credential,
							config: (credential.config ?? {}) as Record<string, unknown>,
						})),
					).filter(
						(link) => isLibraryFileKind(link.kind) && !keys.has(link.key),
					)
				: []),
		];
		return links.map((link) => {
			if (!isLibraryFileKind(link.kind)) return link;
			if (
				!files.some((file) => file.key === link.key && file.kind === link.kind)
			) {
				const captured = source.fileOutputs?.find(
					(file) => file.key === link.key,
				);
				if (!link.url && !captured) return link;
				if (
					link.url &&
					!link.reason &&
					link.via !== "library" &&
					isPublicLibraryPlaybackUrl(link.url) &&
					(!captured ||
						(captured.kind === link.kind && publicFallback.has(link.key)))
				)
					return link;
				return { ...link, url: null, reason: { code: "NO_CREDENTIAL" } };
			}
			const { reason: _unneeded, ...available } = link;
			return {
				...available,
				url: bindPassiveRequestUrl(
					`/api/library/sources/${source.sourceId}/media?key=${encodeURIComponent(link.key)}`,
					organizationId,
				),
				via: "library",
			};
		});
	});
}
