import { createHash } from "node:crypto";
import {
	hasPrivateStorageLocator,
	historicalEncodingPlanSchema,
	isLibraryFileKind,
	libraryFileOutputs,
	libraryHdr10PlusInputs,
	libraryIngestInputs,
	libraryPlaybackLinks,
	librarySnapshotSchema,
	missingLibraryHdrInputs,
	publicLibraryQcEvidence,
	recoverLibraryIngestInputs,
	redactSecrets,
	sceneAnalysisLocales,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";

export class LibrarySourceError extends Error {
	constructor(
		public readonly status: 400 | 404 | 409,
		/** Authored customer guidance only. Never pass an SDK/DB error here. */
		public readonly publicMessage: string,
	) {
		super(publicMessage);
	}
}

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function safeCapturedInput<
	T extends { path: string; pathKind?: "OBJECT_KEY" | "HTTPS_PATH" },
>(row: T): T {
	return hasPrivateStorageLocator(row.path, row.pathKind)
		? { ...row, path: "" }
		: row;
}

/** The caller holds the job lock. Keep a historical source readable when an
 * authorized local delete clears its job FK before the next capture sweep.
 * Read the current source under lock and update only its inputs. */
export async function retainLibraryInputsBeforeJobDeletion(
	tx: AppTransactionClient,
	jobId?: string,
) {
	const rows = await tx.$queryRaw<
		{
			id: string;
			jobId: string;
			sourceKey: string;
			bitmovinEncodingId: string | null;
			plan: Prisma.JsonValue;
			snapshot: Prisma.JsonObject;
		}[]
	>`
		SELECT s.id, s."jobId", s."sourceKey", j."bitmovinEncodingId", j.plan, s.snapshot
		FROM "LibrarySource" s JOIN "EncodingJob" j ON j.id=s."jobId" AND j."organizationId"=s."organizationId"
		WHERE (${jobId ?? null}::uuid IS NULL OR j.id=${jobId ?? null}::uuid)
		AND s."originalJobId"=j.id AND s."sourceKind"='VOD_JOB'
		AND (
			s.snapshot @? '$.inputs[*] ? (!exists (@.pathKind) && !exists (@.hdr10Plus))'
			OR j.plan @? '$.hdr10PlusStreams[*]'
		)
		ORDER BY s.id FOR UPDATE OF s`;
	for (const row of rows) {
		const planHash = hash(row.plan);
		if (
			row.snapshot.planHash !== planHash ||
			row.sourceKey !== hash([row.jobId, row.bitmovinEncodingId, planHash])
		)
			continue;
		const parsed = historicalEncodingPlanSchema.safeParse(row.plan),
			captured = librarySnapshotSchema.safeParse(row.snapshot);
		if (!parsed.success || !captured.success) continue;
		const inputs = recoverLibraryIngestInputs(
			captured.data.inputs,
			libraryIngestInputs(parsed.data),
		);
		const additions = missingLibraryHdrInputs(
			captured.data.inputs,
			libraryHdr10PlusInputs(parsed.data),
		);
		if (inputs || additions.length)
			await tx.librarySource.update({
				where: { id: row.id },
				data: {
					snapshot: {
						...row.snapshot,
						inputs: [
							...(inputs?.map(safeCapturedInput) ?? captured.data.inputs),
							...additions,
						],
					} as Prisma.InputJsonObject,
				},
			});
	}
}

/** Capture and enqueue in one transaction; the row lock orders capture vs deletion. */
export async function requestLibrarySource(
	prisma: AppPrismaClient,
	jobId: string,
	options: { explicit?: boolean } = {},
) {
	return prisma.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${jobId}::uuid FOR UPDATE`;
		const job = await tx.encodingJob.findUnique({
			where: { id: jobId },
			select: {
				id: true,
				organizationId: true,
				name: true,
				status: true,
				libraryCaptureSuppressed: true,
				plan: true,
				bitmovinEncodingId: true,
				bitmovinAccountId: true,
				qcVerdict: true,
				qcOverriddenAt: true,
			},
		});
		if (!job) throw new LibrarySourceError(404, "Encoding job not found");
		if (job.libraryCaptureSuppressed && !options.explicit) {
			throw new LibrarySourceError(
				409,
				"Reset disabled automatic library capture for this job. Request capture explicitly to register it again.",
			);
		}
		if (job.status !== "FINISHED")
			throw new LibrarySourceError(409, "Only finished jobs can be captured");
		const parsed = historicalEncodingPlanSchema.safeParse(job.plan);
		if (!parsed.success) {
			throw new LibrarySourceError(409, "Job has no valid encoding plan");
		}
		if (
			!job.bitmovinEncodingId ||
			!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
				job.bitmovinEncodingId,
			) ||
			!job.bitmovinAccountId
		) {
			throw new LibrarySourceError(
				409,
				"Encoding or account identity is missing",
			);
		}
		const plan = parsed.data;
		const hdrInputs = libraryHdr10PlusInputs(plan);
		const locales = plan.aiSceneAnalysis
			? sceneAnalysisLocales(plan.aiSceneAnalysis.outputLanguageCodes)
			: [];
		const description = plan.aiSceneAnalysis?.assetDescription;
		const output = plan.outputs.find(
			(item) => item.key === description?.destination.outputKey,
		);
		const analysisOutput =
			description && output && "credentialId" in output && "bucket" in output
				? {
						credentialId: output.credentialId,
						bucket: output.bucket,
						path: description.destination.path,
						filename: description.filename,
					}
				: undefined;
		if (
			locales.some(
				(locale) => !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale),
			)
		) {
			throw new LibrarySourceError(409, "Analysis language codes are invalid");
		}
		const planHash = hash(job.plan);
		const sourceKey = hash([job.id, job.bitmovinEncodingId, planHash]);
		// Order legacy snapshot upgrade against both ingestion leases and manual registration.
		await tx.$queryRaw`SELECT id FROM "LibrarySource" WHERE "sourceKey" = ${sourceKey} FOR UPDATE`;
		const existing = await tx.librarySource.findUnique({
			where: { sourceKey },
		});
		const playbackLinks = async () => {
			const credentials = await tx.credential.findMany({
				where: {
					id: {
						in: plan.outputs.flatMap((output) =>
							"credentialId" in output ? [output.credentialId] : [],
						),
					},
				},
				select: { id: true, provider: true, config: true },
			});
			return libraryPlaybackLinks(
				plan,
				credentials.map((credential) => ({
					...credential,
					config: credential.config as Record<string, unknown>,
				})),
			);
		};
		const register = async (source: NonNullable<typeof existing>) => {
			// Same lock as manual registration: one asset even with concurrent callers.
			await tx.$queryRaw`SELECT id FROM "LibrarySource" WHERE id = ${source.id}::uuid FOR UPDATE`;
			let content = await tx.content.findUnique({
				where: { registrationKey: source.id },
			});
			let initialRevision: { id: string } | null;
			if (!content) {
				const metadata = {
					title: job.name.trim().slice(0, 500) || "Untitled",
					description: "",
					tags: [] as string[],
					locale: locales[0] ?? "und",
				};
				content = await tx.content.create({
					data: { registrationKey: source.id, ...metadata },
				});
				initialRevision = await tx.contentRevision.create({
					data: {
						contentId: content.id,
						sourceId: source.id,
						revision: 1,
						...metadata,
						createdBy: null,
					},
					select: { id: true },
				});
			} else {
				initialRevision = await tx.contentRevision.findFirst({
					where: { contentId: content.id, sourceId: source.id, revision: 1 },
					select: { id: true },
				});
			}
			if (initialRevision) {
				await tx.vodClipOperation.updateMany({
					where: {
						organizationId: job.organizationId,
						encodingJobId: job.id,
						contentId: null,
						contentRevisionId: null,
					},
					data: {
						contentId: content.id,
						contentRevisionId: initialRevision.id,
					},
				});
			}
			// A row lock alone does not advance a waiting Serializable reset's
			// snapshot. Always version the locked job after registration, including
			// automatic capture, so that reset aborts rather than missing this new
			// source. The suppression guard above still requires explicit recapture
			// to clear true; any failed registration rolls this transaction back.
			await tx.encodingJob.update({
				where: { id: jobId },
				data: { libraryCaptureSuppressed: false },
			});
			return source;
		};
		if (existing) {
			const snapshot = librarySnapshotSchema.parse(existing.snapshot);
			// Only the identical plan can supply missing historical HDR inputs.
			const restoredInputs =
				snapshot.planHash === planHash
					? recoverLibraryIngestInputs(
							snapshot.inputs,
							libraryIngestInputs(plan),
						)
					: undefined;
			const missingHdr =
				snapshot.planHash === planHash
					? missingLibraryHdrInputs(snapshot.inputs, hdrInputs)
					: [];
			const expectedFiles =
				snapshot.planHash === planHash ? libraryFileOutputs(plan) : [];
			const storedFiles = snapshot.fileOutputs ?? [];
			const storedKeys = new Set(storedFiles.map((file) => file.key));
			const missingFiles = expectedFiles
				.filter((file) => !storedKeys.has(file.key))
				.slice(0, 100 - storedFiles.length);
			const fileOutputs = missingFiles.length
				? [...storedFiles, ...missingFiles]
				: undefined;
			const sameFileIdentity = (key: string) => {
				const stored = storedFiles.find((file) => file.key === key);
				if (!stored) return true;
				const expected = expectedFiles.find((file) => file.key === key);
				return (
					expected !== undefined &&
					stored.kind === expected.kind &&
					stored.credentialId === expected.credentialId &&
					stored.bucket === expected.bucket &&
					stored.path === expected.path
				);
			};
			const missingFileLink =
				snapshot.planHash === planHash &&
				libraryPlaybackLinks(plan, []).some(
					(link) =>
						isLibraryFileKind(link.kind) &&
						sameFileIdentity(link.key) &&
						!snapshot.playbackLinks.some((stored) => stored.key === link.key),
				);
			const upgradeAnalysis = analysisOutput && !snapshot.analysisOutput;
			const upgradeLocales =
				options.explicit === true &&
				snapshot.planHash === planHash &&
				locales.some((locale) => !existing.locales.includes(locale));
			// Fill missing capture metadata once, without rewriting editorial metadata.
			if (
				(upgradeAnalysis ||
					upgradeLocales ||
					missingFileLink ||
					missingHdr.length ||
					restoredInputs ||
					fileOutputs?.length) &&
				existing.state !== "RUNNING"
			) {
				const additions = missingFileLink
					? (await playbackLinks()).filter(
							(link) =>
								isLibraryFileKind(link.kind) &&
								sameFileIdentity(link.key) &&
								!snapshot.playbackLinks.some(
									(stored) => stored.key === link.key,
								),
						)
					: [];
				const upgraded = await tx.librarySource.update({
					where: { id: existing.id },
					data: {
						...(upgradeLocales
							? { locales: [...new Set([...existing.locales, ...locales])] }
							: {}),
						snapshot: {
							...(existing.snapshot as Prisma.InputJsonObject),
							playbackLinks: [...snapshot.playbackLinks, ...additions],
							...(missingHdr.length || restoredInputs
								? {
										inputs: [
											...(restoredInputs?.map(safeCapturedInput) ??
												snapshot.inputs),
											...missingHdr,
										],
									}
								: {}),
							...(fileOutputs ? { fileOutputs } : {}),
							...(upgradeAnalysis ? { analysisOutput } : {}),
						} as Prisma.InputJsonValue,
						...(upgradeLocales ||
						(upgradeAnalysis && existing.state === "ERROR")
							? {
									state: "PENDING",
									attempts: 0,
									availableAt: new Date(),
									error: null,
								}
							: {}),
					},
				});
				return register(upgraded);
			}
			return register(existing);
		}
		const qcEvidence = await tx.vmafJob.findMany({
			where: { encodingJobId: jobId },
			orderBy: { createdAt: "desc" },
			take: 20,
			select: {
				id: true,
				mode: true,
				model: true,
				scoringVersion: true,
				status: true,
				gateVerdict: true,
				createdAt: true,
				results: {
					take: 100,
					orderBy: { id: "asc" },
					select: {
						id: true,
						renditionRef: true,
						pooled: true,
						provenance: true,
					},
				},
			},
		});
		const snapshot = {
			schemaVersion: 1,
			kind: "VOD_JOB",
			name: job.name,
			planHash,
			identity: "UNVERIFIED",
			inputs: [
				...libraryIngestInputs(plan).map(safeCapturedInput),
				...hdrInputs,
			],
			playbackLinks: await playbackLinks(),
			fileOutputs: libraryFileOutputs(plan),
			qcVerdict: redactSecrets(job.qcVerdict),
			qcOverriddenAt: job.qcOverriddenAt?.toISOString() ?? null,
			qcEvidence: redactSecrets(publicLibraryQcEvidence(qcEvidence)),
			...(analysisOutput ? { analysisOutput } : {}),
		};
		const source = await tx.librarySource.create({
			data: {
				sourceKey,
				jobId,
				originalJobId: jobId,
				encodingId: job.bitmovinEncodingId,
				accountId: job.bitmovinAccountId,
				locales,
				state: locales.length ? "PENDING" : "READY",
				snapshot: JSON.parse(JSON.stringify(snapshot)) as Prisma.InputJsonValue,
			},
		});
		return register(source);
	});
}
