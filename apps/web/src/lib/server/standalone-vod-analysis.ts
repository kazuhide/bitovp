import "server-only";
import {
	type EncodingPlan,
	hashEditingEvidence,
	isStandaloneVodAnalysisBinding,
	publicStorageDiagnostic,
	resolveStandaloneVodAnalysisTarget,
	STANDALONE_VOD_ANALYSIS_FILENAME,
	STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
	type StandaloneVodAnalysis,
	type StandaloneVodAnalysisBinding,
	standaloneVodAnalysisMetadataSchema,
	standaloneVodAnalysisPendingBindingSchema,
	vodClipBindingSchema,
	vodClipDeliverySchema,
	vodClipIdSchema,
	vodClipStateSchema,
} from "@bitovp/core";
import type { AppTransactionClient, Prisma } from "@bitovp/db";
import { z } from "zod";
import {
	passiveOrganizationBinding,
	requestOrganizationId,
} from "@/lib/passive-request";
import type { StandaloneVodAnalysisView } from "@/lib/standalone-vod-analysis";
import type { ServerContext } from "./context";
import { jsonError } from "./http";
import { boundMediaUrl } from "./library-editing-common";
import { serveObjectDownload } from "./object-download";

export class StandaloneVodAnalysisSourceError extends Error {}

export function standaloneVodClipRequestHash(
	analysisTaskId: string,
	prompt: string,
	subtitles: boolean,
) {
	return hashEditingEvidence({ analysisTaskId, prompt, subtitles });
}

/** Reserve the independent operations in the encoding's create transaction. */
export async function createStandaloneVodAnalysis(
	tx: AppTransactionClient,
	job: { id: string; bitmovinAccountId: string; plan: EncodingPlan },
	options: StandaloneVodAnalysis,
) {
	const target = resolveStandaloneVodAnalysisTarget(job.plan);
	if (!target) throw new StandaloneVodAnalysisSourceError();
	const account = await tx.bitmovinAccount.findUniqueOrThrow({
		where: { id: job.bitmovinAccountId },
		select: { resourceScopeVersion: true },
	});
	const binding = standaloneVodAnalysisPendingBindingSchema.parse({
		...target,
		kind: "ENCODING",
		encodingJobId: job.id,
		accountId: job.bitmovinAccountId,
		scopeVersion: account.resourceScopeVersion,
		renderSource: options.mode !== "ANALYSIS",
	});
	const shared = {
		encodingJobId: job.id,
		settingsVersion: job.id,
		outputCredentialId: binding.destination.credentialId,
		requestKey: STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
		requestHash: hashEditingEvidence({ binding, options }),
		binding,
	};
	const analysis = await tx.vodClipOperation.create({
		data: { ...shared, kind: "ANALYSIS", state: "WAITING_FOR_ENCODING" },
		select: { id: true },
	});
	if (options.mode === "GENERATE_CLIPS")
		await tx.vodClipOperation.create({
			data: {
				...shared,
				kind: "CLIP",
				state: "WAITING_FOR_ANALYSIS",
				analysisTaskId: analysis.id,
				requestHash: standaloneVodClipRequestHash(
					analysis.id,
					options.prompt,
					options.subtitles,
				),
				prompt: options.prompt,
				subtitles: options.subtitles,
			},
		});
}

const outputSelect = {
	id: true,
	kind: true,
	state: true,
	analysisTaskId: true,
	binding: true,
	outputCredentialId: true,
	analysisMetadata: true,
	renders: true,
} as const;
type OutputRow = Prisma.VodClipOperationGetPayload<{
	select: typeof outputSelect;
}>;

async function readOutputs(ctx: ServerContext, jobId: string) {
	const rows = await ctx.prisma.vodClipOperation.findMany({
		where: {
			encodingJobId: jobId,
			requestKey: STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
			kind: { in: ["ANALYSIS", "CLIP"] },
		},
		select: outputSelect,
		take: 2,
	});
	const analysis = rows.find((row) => row.kind === "ANALYSIS");
	const clip = rows.find(
		(row) => row.kind === "CLIP" && row.analysisTaskId === analysis?.id,
	);
	return { analysis, clip };
}

type AnalysisFileRow = Pick<
	OutputRow,
	"id" | "analysisMetadata" | "binding" | "outputCredentialId"
>;
function resolvedBinding(row: AnalysisFileRow, jobId: string) {
	const result = vodClipBindingSchema.safeParse(row.binding).data;
	return result &&
		isStandaloneVodAnalysisBinding(result) &&
		result.encodingJobId === jobId &&
		result.destination.credentialId === row.outputCredentialId
		? result
		: undefined;
}

function analysisFile(
	row: AnalysisFileRow,
	binding: StandaloneVodAnalysisBinding,
) {
	const stored = standaloneVodAnalysisMetadataSchema.safeParse(
		row.analysisMetadata,
	).data;
	return stored?.key ===
		`${binding.destination.prefix}/analyses/${row.id}/analysis/${STANDALONE_VOD_ANALYSIS_FILENAME}`
		? stored
		: undefined;
}

export function standaloneVodAnalysisMetadataUrl(
	ctx: ServerContext,
	jobId: string,
	row: AnalysisFileRow,
) {
	const binding = resolvedBinding(row, jobId);
	return binding && analysisFile(row, binding)
		? boundMediaUrl(
				ctx,
				`/api/encoding-jobs/${jobId}/standalone-analysis/metadata`,
			)
		: undefined;
}

function clipFiles(row: OutputRow, binding: StandaloneVodAnalysisBinding) {
	const files =
		z.array(vodClipDeliverySchema).safeParse(row.renders).data ?? [];
	return files.filter((file) =>
		file.key.startsWith(`${binding.destination.prefix}/clips/${row.id}/`),
	);
}

export async function standaloneVodAnalysisView(
	ctx: ServerContext,
	jobId: string,
): Promise<StandaloneVodAnalysisView | undefined> {
	const { analysis, clip } = await readOutputs(ctx, jobId);
	if (!analysis) return undefined;
	const state = vodClipStateSchema.safeParse(analysis.state).data;
	if (!state) return undefined;
	const path = `/api/encoding-jobs/${jobId}/standalone-analysis`;
	const clipBinding = clip && resolvedBinding(clip, jobId);
	return {
		state,
		clipState: vodClipStateSchema.safeParse(clip?.state).data,
		metadataUrl: standaloneVodAnalysisMetadataUrl(ctx, jobId, analysis),
		clips:
			clip && clipBinding
				? clipFiles(clip, clipBinding).map((file) => ({
						id: file.renderId,
						title: publicStorageDiagnostic(file.title) ?? "Clip",
						width: file.width,
						height: file.height,
						downloadUrl: boundMediaUrl(ctx, `${path}/render-${file.renderId}`),
					}))
				: [],
	};
}

export async function downloadStandaloneVodAnalysis(
	ctx: ServerContext,
	req: Request,
	jobId: string,
	file: string,
) {
	const expected = passiveOrganizationBinding(new URL(req.url), req.method);
	if (
		expected.kind !== "bound" ||
		expected.organizationId !== requestOrganizationId(ctx)
	)
		return jsonError(409, "VOD analysis context changed");
	const renderId = file.startsWith("render-")
		? vodClipIdSchema.safeParse(file.slice("render-".length)).data
		: undefined;
	const metadata = file === "metadata";
	if (!metadata && !renderId) return jsonError(404, "Not found");
	const { analysis, clip } = await readOutputs(ctx, jobId);
	const row = metadata ? analysis : clip;
	const binding = row && resolvedBinding(row, jobId);
	if (!row || !binding) return jsonError(404, "Not found");
	const artifact = metadata
		? analysisFile(row, binding)
		: clipFiles(row, binding).find((entry) => entry.renderId === renderId);
	if (!artifact) return jsonError(404, "Not found");
	return serveObjectDownload(
		ctx,
		req,
		{
			credentialId: row.outputCredentialId,
			bucket: binding.destination.bucket,
			key: artifact.key,
			size: artifact.identity.size,
			expect: artifact.identity,
			contentType: metadata ? "application/json" : "video/mp4",
		},
		row.id,
	);
}
