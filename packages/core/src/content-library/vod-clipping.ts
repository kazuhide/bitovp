import { z } from "zod";
import { parseInputCaptureGatewayUrl } from "../content-editing/input-capture-url";
import type { EncodingPlan } from "../plan/schema";

export const VOD_CLIP_SETTING = "library.vod-clip-method";
export const vodClipIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
export const vodClipStorageKindSchema = z.enum(["S3", "GCS_SERVICE_ACCOUNT"]);
export type VodClipStorageKind = z.infer<typeof vodClipStorageKindSchema>;

// Keep the release on hold until the target service can start an analysis and deliver a playable clip.
const VOD_CLIPPING_RELEASE_AVAILABLE = false;

export function vodClipEnabled(
	env: Record<string, string | undefined>,
): boolean {
	return (
		VOD_CLIPPING_RELEASE_AVAILABLE && env.BITOVP_AISA_VOD_CLIPPING === "true"
	);
}

/** A bucket-relative path, never a URL or an alternate encoding of a path. */
export function vodClipObjectKey(path: string): string | null {
	const key = path.replace(/^\//, "").replace(/\/$/, "");
	return key.length > 0 &&
		key.length <= 1024 &&
		!/[\\:?#%]/.test(key) &&
		![...key].some((character) => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127;
		}) &&
		key.split("/").every((part) => part && part !== "." && part !== "..")
		? key
		: null;
}
const pathSchema = z.string().transform((path, ctx) => {
	const key = vodClipObjectKey(path);
	if (key) return key;
	ctx.addIssue({ code: "custom", message: "Expected a relative storage path" });
	return z.NEVER;
});
const storageSchema = z.strictObject({
	kind: vodClipStorageKindSchema,
	credentialId: z.uuid(),
	bucket: z.string().min(1).max(255),
});
export const standaloneVodAnalysisSchema = z.discriminatedUnion("mode", [
	z.strictObject({ mode: z.literal("ANALYSIS") }),
	z.strictObject({ mode: z.literal("PREPARE_CLIPS") }),
	z.strictObject({
		mode: z.literal("GENERATE_CLIPS"),
		prompt: z.string().trim().min(1).max(4000),
		subtitles: z.boolean(),
	}),
]);
export type StandaloneVodAnalysis = z.infer<typeof standaloneVodAnalysisSchema>;
export const STANDALONE_VOD_ANALYSIS_FILENAME = "asset-description.json";
export const STANDALONE_VOD_ANALYSIS_REQUEST_KEY = "encoding-launch";
const storageKeyByteLimit = 1024;
const exampleAnalysisId = "00000000-0000-4000-8000-000000000000";

const standaloneSourceSchema = storageSchema.extend({
	inputKey: z.string().min(1).max(64),
	key: pathSchema,
});
const standaloneDestinationSchema = storageSchema.extend({
	outputKey: z.string().min(1).max(64),
	prefix: pathSchema,
});
type StandaloneTarget = {
	source: z.infer<typeof standaloneSourceSchema>;
	destination: z.infer<typeof standaloneDestinationSchema>;
};

const originalVideoCodecs = new Set(["H264", "H265", "H262", "AV1", "VP9"]);

/** The standalone API reads one original picture file and writes to one output. */
export function resolveStandaloneVodAnalysisTarget(
	plan: EncodingPlan,
): StandaloneTarget | null {
	// Clipping binds a native input resource. Intake QC compiles to a
	// version-pinned HTTP capture instead. Inline AISA uses START directly.
	if (plan.qc?.only || plan.intakeQc) return null;
	const pictureIngest = plan.renditions
		.filter((rendition) => originalVideoCodecs.has(rendition.codec))
		.map((rendition) =>
			plan.ingest.find((entry) => entry.key === rendition.ingestKey),
		);
	const picture = pictureIngest[0];
	if (
		!picture ||
		pictureIngest.some(
			(entry) =>
				!entry ||
				entry.inputKey !== picture.inputKey ||
				entry.inputPath !== picture.inputPath ||
				entry.selectionMode !== "VIDEO_RELATIVE" ||
				entry.position !== 0,
		)
	)
		return null;
	const input = plan.inputs.find((entry) => entry.key === picture.inputKey);
	const output = plan.outputs[0];
	if (
		(input?.kind !== "S3" && input?.kind !== "GCS_SERVICE_ACCOUNT") ||
		(output?.kind !== "S3" && output?.kind !== "GCS_SERVICE_ACCOUNT")
	)
		return null;
	// Audio passthrough replaces the native Input event for the same storage.
	if (
		plan.renditions.some(
			(rendition) =>
				rendition.codec === "AUDIO_PASSTHROUGH" &&
				plan.ingest.find((entry) => entry.key === rendition.ingestKey)
					?.inputKey === input.key,
		)
	)
		return null;

	const key = vodClipObjectKey(picture.inputPath);
	const delivery =
		plan.manifests.find((item) => item.destination?.outputKey === output.key)
			?.destination ??
		plan.muxings.find(
			(item) =>
				"destination" in item && item.destination?.outputKey === output.key,
		)?.destination;
	const base = delivery?.path.replace(/^\/+|\/+$/g, "") ?? "";
	if (!key || (base && !vodClipObjectKey(base))) return null;
	const prefix = base ? `${base}/vod-analysis` : "vod-analysis";
	const encoder = new TextEncoder();
	const metadataKey = `${prefix}/analyses/${exampleAnalysisId}/analysis/${STANDALONE_VOD_ANALYSIS_FILENAME}`;
	if (
		encoder.encode(key).length > storageKeyByteLimit ||
		encoder.encode(metadataKey).length > storageKeyByteLimit
	)
		return null;

	return {
		source: {
			kind: input.kind,
			inputKey: input.key,
			credentialId: input.credentialId,
			bucket: input.bucket,
			key,
		},
		destination: {
			kind: output.kind,
			outputKey: output.key,
			credentialId: output.credentialId,
			bucket: output.bucket,
			prefix,
		},
	};
}

export const standaloneVodAnalysisPendingBindingSchema = z.strictObject({
	kind: z.literal("ENCODING"),
	encodingJobId: z.uuid(),
	accountId: z.uuid(),
	scopeVersion: z.uuid(),
	renderSource: z.boolean(),
	source: standaloneSourceSchema,
	destination: standaloneDestinationSchema,
});
export type StandaloneVodAnalysisPendingBinding = z.infer<
	typeof standaloneVodAnalysisPendingBindingSchema
>;
const standaloneVodAnalysisBindingSchema =
	standaloneVodAnalysisPendingBindingSchema.extend({
		source: standaloneSourceSchema.extend({
			id: z.uuid(),
			captureReceiptId: z.uuid().optional(),
		}),
		destination: standaloneDestinationSchema.extend({ id: z.uuid() }),
	});
export type StandaloneVodAnalysisBinding = z.infer<
	typeof standaloneVodAnalysisBindingSchema
>;

const destinationSchema = storageSchema.extend({
	id: vodClipIdSchema,
	prefix: pathSchema,
});
export const vodClipDestinationInputSchema = destinationSchema.omit({
	bucket: true,
});
export type VodClipDestinationInput = z.infer<
	typeof vodClipDestinationInputSchema
>;
export type VodClipDestinationOptions = {
	accountName: string;
	outputs: Array<{
		id: string;
		label: string;
		kind: VodClipStorageKind;
		bucket?: string;
	}>;
	credentials: Array<{
		id: string;
		label: string;
		kind: VodClipStorageKind;
	}>;
};
export const vodClipObjectIdentitySchema = z
	.strictObject({
		size: z.number().int().positive(),
		etag: z.string().optional(),
		versionId: z.string().optional(),
		generation: z.string().optional(),
		lastModified: z.string().optional(),
	})
	.refine((identity) =>
		Boolean(
			identity.etag ||
				identity.generation ||
				(identity.versionId && identity.versionId !== "null"),
		),
	);
const legacySourceSchema = storageSchema.extend({
	id: vodClipIdSchema,
	key: pathSchema,
	identity: vodClipObjectIdentitySchema,
});
const exactSourceSchema = z.strictObject({
	id: z.uuid(),
	receiptId: z.uuid(),
	proofHash: z.string().regex(/^[a-f0-9]{64}$/),
	gatewayOrigin: z
		.string()
		.refine((origin) => parseInputCaptureGatewayUrl(origin)?.origin === origin),
});
const capturedVodClipBindingSchema = z.strictObject({
	accountId: z.uuid(),
	scopeVersion: z.uuid(),
	contentRevisionId: z.uuid(),
	source: exactSourceSchema,
	destination: destinationSchema,
});
export const vodClipBindingSchema = z.union([
	capturedVodClipBindingSchema,
	standaloneVodAnalysisBindingSchema,
]);
export type VodClipBinding = z.infer<typeof vodClipBindingSchema>;
export function isStandaloneVodAnalysisBinding(
	binding: VodClipBinding,
): binding is StandaloneVodAnalysisBinding {
	return "kind" in binding && binding.kind === "ENCODING";
}
/** Existing private clips retain their delivery path. Legacy sources cannot enqueue work. */
export const vodClipDeliveryBindingSchema = z.union([
	capturedVodClipBindingSchema.extend({
		source: z.union([exactSourceSchema, legacySourceSchema]),
	}),
	standaloneVodAnalysisBindingSchema,
]);
export const standaloneVodAnalysisMetadataSchema = z.strictObject({
	key: pathSchema,
	identity: vodClipObjectIdentitySchema,
});

const bitmovinMethodPatchSchema = z.strictObject({
	method: z.literal("BITMOVIN"),
	expectedVersion: z.uuid().nullable(),
});
export const clipMethodPatchSchema = z.union([
	z.strictObject({
		method: z.literal("LOCAL"),
		expectedVersion: z.uuid().nullable(),
	}),
	bitmovinMethodPatchSchema,
	bitmovinMethodPatchSchema.extend({
		accountId: z.uuid(),
		destination: vodClipDestinationInputSchema,
	}),
]);
const bitmovinMethodSettingSchema = z.strictObject({
	method: z.literal("BITMOVIN"),
	version: z.uuid(),
});
export const clipMethodSettingSchema = z.union([
	z.strictObject({ method: z.literal("LOCAL"), version: z.uuid().nullable() }),
	bitmovinMethodSettingSchema,
	bitmovinMethodSettingSchema.extend({
		accountId: z.uuid(),
		scopeVersion: z.uuid(),
		destination: destinationSchema,
	}),
]);
export type ClipMethodSetting = z.infer<typeof clipMethodSettingSchema>;
export type ClipMethodSettingsView = ClipMethodSetting & {
	providerEnabled: boolean;
};

export const vodClipPrepareRequestSchema = z.strictObject({
	settingsVersion: z.uuid(),
	contentRevision: z.number().int().positive(),
	destination: vodClipDestinationInputSchema.optional(),
	retryAnalysisTaskId: z.uuid().optional(),
});
export const vodClipGenerateRequestSchema = z.strictObject({
	settingsVersion: z.uuid(),
	requestKey: z.uuid(),
	prompt: z.string().trim().min(1).max(4000),
	subtitles: z.boolean(),
});
export const vodClipStateSchema = z.enum([
	"WAITING_FOR_ENCODING",
	"WAITING_FOR_ANALYSIS",
	"QUEUED",
	"CREATING",
	"START_PENDING",
	"STARTING",
	"RUNNING",
	"READY",
	"FINISHED",
	"FAILED",
	"UNCERTAIN",
]);
export type VodClipState = z.infer<typeof vodClipStateSchema>;
export const ACTIVE_VOD_CLIP_STATES: readonly VodClipState[] = [
	"WAITING_FOR_ENCODING",
	"WAITING_FOR_ANALYSIS",
	"QUEUED",
	"CREATING",
	"START_PENDING",
	"STARTING",
	"RUNNING",
	"UNCERTAIN",
];

const workStatus = z.enum([
	"QUEUED",
	"RUNNING",
	"FINISHED",
	"CANCELED",
	"ERROR",
]);
const resolvedOutput = z.object({
	outputId: vodClipIdSchema,
	outputPath: z.string(),
});
const analysisSchema = z.object({
	analysisId: vodClipIdSchema,
	encodingId: vodClipIdSchema,
	origin: z.enum(["STANDALONE", "ENCODING"]),
	status: workStatus.or(z.literal("CREATED")),
	name: z.string().optional(),
	inputId: vodClipIdSchema.optional(),
	inputPath: z.string().optional(),
	videoOutputs: z.array(resolvedOutput).optional(),
	assetDescriptionOutputs: z.array(resolvedOutput).optional(),
	assetDescriptionReady: z.boolean().optional(),
	renderSource: resolvedOutput.optional(),
	renderSourceFilePath: z.string().optional(),
});
const jobSchema = z.object({
	clippingJobId: vodClipIdSchema,
	analysisId: vodClipIdSchema,
	mode: z.enum(["PROMPTED_CLIPS", "FULL_VERTICAL_CROP", "MICRODRAMA"]),
	prompt: z.string().optional(),
	subtitles: z.boolean(),
	outputs: z.array(resolvedOutput).min(1),
	status: workStatus,
});
const clipSchema = z.object({
	clipId: vodClipIdSchema,
	analysisId: vodClipIdSchema,
	clippingJobId: vodClipIdSchema,
	title: z.string().max(1000).optional(),
	initialRenderId: vodClipIdSchema.optional(),
});
const renderSchema = z.object({
	renderId: vodClipIdSchema,
	clipId: vodClipIdSchema,
	analysisId: vodClipIdSchema,
	clippingJobId: vodClipIdSchema,
	kind: z.enum(["INITIAL", "EDITED"]),
	status: workStatus,
	mediaReady: z.boolean(),
	deliveries: z.array(resolvedOutput.extend({ status: workStatus })).min(1),
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
	durationInSeconds: z.number().nonnegative().optional(),
	sizeInBytes: z.number().int().nonnegative().optional(),
});
export const vodClipDeliverySchema = z.strictObject({
	renderId: vodClipIdSchema,
	clipId: vodClipIdSchema,
	title: z.string().max(1000),
	kind: renderSchema.shape.kind,
	width: renderSchema.shape.width,
	height: renderSchema.shape.height,
	durationInSeconds: renderSchema.shape.durationInSeconds,
	key: pathSchema,
	identity: vodClipObjectIdentitySchema,
});
export type VodClipDelivery = z.infer<typeof vodClipDeliverySchema>;
export type VodClipAnalysis = z.infer<typeof analysisSchema>;
export type VodClipJob = z.infer<typeof jobSchema>;

export type VodClipReceiptView = {
	id: string;
	kind: "ANALYSIS" | "CLIP";
	state: VodClipState;
	createdAt: string;
	analysisTaskId: string | null;
	metadataUrl?: string;
	renders: (Omit<VodClipDelivery, "key" | "identity"> & {
		mediaUrl: string;
		downloadUrl: string;
	})[];
};
export type VodClipWorkspaceView = {
	method: ClipMethodSetting["method"];
	settingsVersion: string | null;
	providerEnabled: boolean;
	contentRevision: number;
	sourceName: string | null;
	outputPath: string | null;
	destination?: VodClipDestinationInput | null;
	canPrepare: boolean;
	canGenerate: boolean;
	currentAnalysisId: string | null;
	nextCursor: string | null;
	receipts: VodClipReceiptView[];
};

type Destination = { id: string; prefix: string };
function privateOutput(output: Destination) {
	return {
		outputId: output.id,
		outputPath: `${output.prefix}/`,
		acl: [{ permission: "PRIVATE" }],
	};
}

export function vodClipAnalysisPayload(input: {
	name: string;
	inputId: string;
	inputPath: string;
	output: Destination;
	filename?: string;
	renderSource?: boolean;
}) {
	const { output } = input;
	const at = (name: string) =>
		privateOutput({ id: output.id, prefix: `${output.prefix}/${name}` });
	return {
		name: input.name,
		input: { inputId: input.inputId, inputPath: input.inputPath },
		video: { outputs: [at("video")] },
		assetDescription: {
			outputs: [at("analysis")],
			...(input.filename ? { filename: input.filename } : {}),
		},
		...(input.renderSource === false ? {} : { renderSource: at("source") }),
	};
}

export function deliveredVodClipKey(
	delivery: { status: string; outputId: string; outputPath: string },
	output: Destination,
): string | null {
	const key = vodClipObjectKey(delivery.outputPath);
	return delivery.status === "FINISHED" &&
		delivery.outputId === output.id &&
		key?.startsWith(`${output.prefix}/`) &&
		key.toLowerCase().endsWith(".mp4")
		? key
		: null;
}

export class VodClipProviderError extends Error {
	constructor(readonly status: number | null) {
		super("Vod clip provider response unavailable");
	}
}

const providerBase = "https://api.bitmovin.com/v1";
const analysisPath = "/ai-scene-analysis/vod-analyses";
const resourceUrl = (base: string, id: string) =>
	`${base}/${vodClipIdSchema.parse(id)}`;
const paging = (offset: number) => `offset=${offset}&limit=100`;
function page<T extends z.ZodType>(schema: T) {
	return z.object({
		items: z.array(schema).max(100),
		totalCount: z.number().int().nonnegative(),
	});
}
function requireProviderMatch(condition: unknown): asserts condition {
	if (!condition) throw new VodClipProviderError(null);
}
export function vodClipOutputMatches(
	output: { outputId: string; outputPath: string },
	target: Destination,
) {
	return (
		output.outputId === target.id &&
		vodClipObjectKey(output.outputPath) === target.prefix
	);
}

export function createVodClipClient(
	binding: { apiKey: string; tenantOrgId?: string | null },
	transport: typeof fetch = fetch,
) {
	async function request<T extends z.ZodType>(
		schema: T,
		path: string,
		method = "GET",
		payload?: unknown,
	): Promise<z.output<T>> {
		const response = await transport(`${providerBase}${path}`, {
			method,
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.timeout(10_000),
			headers: {
				"X-Api-Key": binding.apiKey,
				...(binding.tenantOrgId
					? { "X-Tenant-Org-Id": binding.tenantOrgId }
					: {}),
				...(payload === undefined
					? {}
					: { "Content-Type": "application/json" }),
			},
			...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new VodClipProviderError(response.status);
		}
		const reader = response.body?.getReader();
		if (!reader) throw new VodClipProviderError(null);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let length = 0;
		let body = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				length += value.length;
				if (length > 1024 * 1024) {
					await reader.cancel();
					throw new VodClipProviderError(null);
				}
				body += decoder.decode(value, { stream: true });
			}
			body += decoder.decode();
			const envelope = z
				.object({ data: z.object({ result: z.unknown() }) })
				.parse(JSON.parse(body));
			return schema.parse(envelope.data.result);
		} catch {
			throw new VodClipProviderError(null);
		} finally {
			reader.releaseLock();
		}
	}
	const analysis = (id: string) => resourceUrl(analysisPath, id);
	return {
		async readHttpsInputTarget(id: string) {
			const result = await request(
				z.object({
					id: z.uuid(),
					host: z.string().min(1).max(253),
					port: z.number().int().min(1).max(65_535).optional(),
				}),
				resourceUrl("/encoding/inputs/https", id),
			);
			requireProviderMatch(result.id === id);
			return { host: result.host, port: result.port };
		},
		async readBucket(
			resource: "inputs" | "outputs",
			kind: VodClipStorageKind,
			id: string,
		) {
			const segment = kind === "S3" ? "s3" : "gcs-service-account";
			const result = await request(
				z.object({ id: vodClipIdSchema, bucketName: z.string().min(1) }),
				resourceUrl(`/encoding/${resource}/${segment}`, id),
			);
			requireProviderMatch(result.id === id);
			return result.bucketName;
		},
		createAnalysis(payload: ReturnType<typeof vodClipAnalysisPayload>) {
			return request(analysisSchema, analysisPath, "POST", payload);
		},
		async startAnalysis(id: string) {
			const result = await request(
				analysisSchema,
				`${analysis(id)}/start`,
				"POST",
			);
			requireProviderMatch(result.analysisId === id);
			return result;
		},
		async analysis(id: string) {
			const result = await request(analysisSchema, analysis(id));
			requireProviderMatch(result.analysisId === id);
			return result;
		},
		analyses(offset: number) {
			return request(page(analysisSchema), `${analysisPath}?${paging(offset)}`);
		},
		async createClipJob(
			id: string,
			input: { prompt: string; subtitles: boolean; output: Destination },
		) {
			const result = await request(
				jobSchema,
				`${analysis(id)}/clipping-jobs`,
				"POST",
				{
					mode: "PROMPTED_CLIPS",
					prompt: input.prompt,
					subtitles: input.subtitles,
					outputs: [privateOutput(input.output)],
				},
			);
			requireProviderMatch(
				result.analysisId === id &&
					result.outputs.length === 1 &&
					result.mode === "PROMPTED_CLIPS" &&
					result.subtitles === input.subtitles &&
					(result.prompt === undefined || result.prompt === input.prompt) &&
					result.outputs.every((output) =>
						vodClipOutputMatches(output, input.output),
					),
			);
			return result;
		},
		async clipJob(id: string, jobId: string) {
			const result = await request(
				jobSchema,
				resourceUrl(`${analysis(id)}/clipping-jobs`, jobId),
			);
			requireProviderMatch(
				result.analysisId === id && result.clippingJobId === jobId,
			);
			return result;
		},
		clipJobs(id: string, offset: number) {
			return request(
				page(jobSchema),
				`${analysis(id)}/clipping-jobs?${paging(offset)}`,
			);
		},
		async clips(id: string, jobId: string, offset: number) {
			const parsedJob = vodClipIdSchema.parse(jobId);
			const result = await request(
				page(clipSchema),
				`${analysis(id)}/clips?${paging(offset)}&clippingJobId=${parsedJob}`,
			);
			requireProviderMatch(
				result.items.every(
					(clip) => clip.analysisId === id && clip.clippingJobId === jobId,
				),
			);
			return result;
		},
		async renders(id: string, jobId: string, clipId: string, offset: number) {
			const result = await request(
				page(renderSchema),
				`${resourceUrl(`${analysis(id)}/clips`, clipId)}/renders?${paging(offset)}`,
			);
			requireProviderMatch(
				result.items.every(
					(render) =>
						render.analysisId === id &&
						render.clippingJobId === jobId &&
						render.clipId === clipId,
				),
			);
			return result;
		},
	};
}
