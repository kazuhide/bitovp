import { randomUUID } from "node:crypto";
import { z } from "zod";
import { aisaResultSchema } from "./aisa-result";

export const AISA_API_BASE = "https://api.bitmovin.com/v1";
const LIVE_PATH = "/ai-scene-analysis/live-analyses";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_COLLECTION_ITEMS = 100_000;
const sequence = z.number().int().min(1);
const seconds = z.number().finite().nonnegative();
const timestamp = z.iso.datetime({ offset: true });
const recordId = z.string().trim().min(1);

export const aisaClipId = z
	.string()
	.max(200)
	.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const clipStatus = z.enum(["QUEUED", "RUNNING", "FINISHED", "ERROR"]);
const upstreamCodes = z.enum([
	"LIVE_ANALYSIS_RESULT_NOT_AVAILABLE",
	"LIVE_ANALYSIS_CLIP_MEDIA_NOT_READY",
	"LIVE_ANALYSIS_CLIP_RENDER_FAILED",
	"LIVE_ANALYSIS_CLIP_MEDIA_NOT_AVAILABLE",
	"LIVE_ANALYSIS_CLIP_MEDIA_EXPIRED",
	"LIVE_ANALYSIS_CLIP_MEDIA_UNAVAILABLE",
]);

export type AisaLiveErrorCode =
	| z.infer<typeof upstreamCodes>
	| "AISA_LIVE_RESULT_CHANGED"
	| "AISA_LIVE_SDK_UNAVAILABLE"
	| "AISA_LIVE_SDK_VERSION_MISMATCH";

/** Carries no request, response, credentials or raw provider error. */
export class AisaLiveError extends Error {
	constructor(
		readonly httpStatusCode: number,
		readonly code?: AisaLiveErrorCode,
	) {
		super(
			code === "AISA_LIVE_SDK_UNAVAILABLE"
				? "The AISA Live Preview SDK is not installed or could not be loaded"
				: code === "AISA_LIVE_SDK_VERSION_MISMATCH"
					? "The installed AISA Live Preview SDK does not match the required version"
					: `AISA Live API request failed (${httpStatusCode})`,
		);
		this.name = "AisaLiveError";
	}
}

export async function readBoundedAisaBody(
	response: Response,
	limit = MAX_RESPONSE_BYTES,
): Promise<Uint8Array | null> {
	const declared = response.headers.get("content-length");
	if (declared && /^\d+$/.test(declared) && Number(declared) > limit) {
		void response.body?.cancel().catch(() => {});
		return null;
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const bytes = new Uint8Array(limit);
	let used = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return bytes.subarray(0, used);
			if (value.byteLength > limit - used) {
				void reader.cancel().catch(() => {});
				return null;
			}
			bytes.set(value, used);
			used += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
}

const readyEnvelope = z.object({
	status: z.literal("SUCCESS"),
	data: z.object({ result: z.unknown() }),
});
const errorEnvelope = z.object({
	data: z.object({ developerMessage: upstreamCodes }),
});
const collectionLink = z
	.object({ href: z.string(), title: z.string().optional() })
	.optional();
const headSchema = z.object({
	analysisId: z.uuid(),
	encodingId: z.uuid(),
	sequence,
	producedAt: timestamp,
	isFinal: z.boolean(),
	mediaTimeOriginUnixMs: z.number().int().positive(),
	metadata: z.object({ version: z.string(), disclaimer: z.string() }),
	progress: z
		.object({
			observedAt: timestamp,
			mediaStartInSeconds: seconds,
			mediaEndInSeconds: seconds,
			resolvedThroughInSeconds: seconds.optional(),
		})
		.refine((value) => value.mediaEndInSeconds >= value.mediaStartInSeconds),
	collections: z.object({
		observations: collectionLink,
		keyMoments: collectionLink,
		compositions: collectionLink,
		shots: collectionLink,
		transcriptUtterances: collectionLink,
		contentTypes: collectionLink,
		sourceGaps: collectionLink,
	}),
});
const item = z.object({
	id: recordId,
	lastUpdatedSequence: sequence,
	startInSeconds: seconds,
	endInSeconds: seconds,
});
const observation = item.extend({
	summary: z.string().trim().min(1),
	importanceLevel: sequence,
});
const gap = item.extend({ reason: z.string() });
const keyMoment = item
	.extend({
		anchorInSeconds: seconds,
		summary: z.string().trim().min(1),
		state: z.enum(["OPEN", "CLOSED"]),
		importanceLevel: sequence,
		observations: z.array(recordId).optional(),
		categories: z.array(z.string()).optional(),
	})
	.refine(
		(value) =>
			value.anchorInSeconds >= value.startInSeconds &&
			value.anchorInSeconds < value.endInSeconds,
	);
const sourceRange = z
	.object({
		startInSeconds: seconds,
		endInSeconds: seconds,
	})
	.refine((value) => value.endInSeconds > value.startInSeconds);
const composition = z.object({
	id: recordId,
	lastUpdatedSequence: sequence,
	state: z.enum(["OPEN", "CLOSED"]),
	segments: z.array(sourceRange).min(1),
});
const clip = z.object({
	analysisId: z.uuid(),
	clipId: aisaClipId,
	compositionId: recordId,
	compositionRevision: sequence,
	summary: z.string(),
	initialRenderId: aisaClipId,
	renderStatus: clipStatus,
	createdAt: timestamp,
});
const render = z
	.object({
		analysisId: z.uuid(),
		clipId: aisaClipId,
		renderId: aisaClipId,
		kind: z.literal("INITIAL"),
		status: clipStatus,
		mediaReady: z.boolean(),
		durationInSeconds: seconds.optional(),
		width: z.number().int().positive().optional(),
		height: z.number().int().positive().optional(),
		media: z
			.object({ url: z.url().optional(), availableUntil: timestamp.optional() })
			.optional(),
	})
	.refine((value) =>
		value.mediaReady
			? value.status === "FINISHED" && Boolean(value.media?.url)
			: value.media?.url === undefined,
	);
const clipMedia = z.object({ url: z.url(), expiresAt: timestamp });

type PageQuery = { offset: number; limit: number };
type ReadOptions = {
	apiKey: string;
	tenantOrgId?: string;
	fetch?: typeof fetch;
	signal?: AbortSignal;
};

function validate<T>(schema: z.ZodType<T>, raw: unknown): T {
	const result = schema.safeParse(raw);
	if (!result.success) throw new AisaLiveError(502);
	return result.data;
}

const runPath = (id: string) => `/${validate(z.uuid(), id)}`;
const renderPath = (id: string, clipId: string, renderId: string) =>
	`${runPath(id)}/clips/${validate(aisaClipId, clipId)}/renders/${validate(aisaClipId, renderId)}`;

export function createAisaLiveReadClient(options: ReadOptions) {
	const { apiKey, tenantOrgId, signal } = options;
	const transport = options.fetch ?? fetch;
	const requestDeadline = () =>
		AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]);

	async function get(
		path = "",
		page?: PageQuery,
		deadline = requestDeadline(),
	): Promise<unknown> {
		const url = new URL(AISA_API_BASE + LIVE_PATH + path);
		if (page) {
			url.searchParams.set("offset", String(page.offset));
			url.searchParams.set("limit", String(page.limit));
		}
		let response: Response;
		let raw: unknown;
		try {
			response = await transport(url.href, {
				method: "GET",
				headers: {
					"X-Api-Key": apiKey,
					"Correlation-Id": randomUUID(),
					...(tenantOrgId ? { "X-Tenant-Org-Id": tenantOrgId } : {}),
				},
				signal: deadline,
				redirect: "error",
				cache: "no-store",
			});
			const bytes = await readBoundedAisaBody(response);
			if (bytes === null) throw new AisaLiveError(502);
			const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			try {
				raw = JSON.parse(text);
			} catch {
				if (response.ok) throw new AisaLiveError(502);
			}
		} catch {
			throw new AisaLiveError(502);
		}
		if (!response.ok) {
			const parsed = errorEnvelope.safeParse(raw);
			throw new AisaLiveError(
				response.status,
				parsed.data?.data.developerMessage,
			);
		}
		return validate(readyEnvelope, raw).data.result;
	}

	async function page<T>(
		path: string,
		schema: z.ZodType<T>,
		query: PageQuery,
		deadline?: AbortSignal,
	) {
		const result = validate(
			z.object({
				items: z.array(schema).max(query.limit),
				offset: z.number().int().nonnegative().optional(),
				limit: z.number().int().min(1).max(PAGE_SIZE).optional(),
				totalCount: z.number().int().nonnegative().optional(),
			}),
			await get(path, query, deadline),
		);
		if (
			(result.offset !== undefined && result.offset !== query.offset) ||
			(result.limit !== undefined && result.limit !== query.limit)
		)
			throw new AisaLiveError(503, "AISA_LIVE_RESULT_CHANGED");
		return result;
	}

	async function collection<T extends { id: string }>(
		path: string,
		schema: z.ZodType<T>,
		deadline: AbortSignal,
		find?: (item: T) => boolean,
	) {
		const items = new Map<string, T>();
		let total: number | undefined;
		let offset = 0;
		do {
			const result = await page(
				path,
				schema,
				{ offset, limit: PAGE_SIZE },
				deadline,
			);
			// The head contains links, so page counts are the completeness evidence.
			const count = result.totalCount;
			if (
				count === undefined ||
				count > MAX_COLLECTION_ITEMS ||
				(total !== undefined && count !== total)
			)
				throw new AisaLiveError(503, "AISA_LIVE_RESULT_CHANGED");
			total = count;
			const nextOffset = offset + result.items.length;
			if (nextOffset > total || (nextOffset === offset && offset < total))
				throw new AisaLiveError(503, "AISA_LIVE_RESULT_CHANGED");
			for (const item of result.items) {
				if (items.has(item.id))
					throw new AisaLiveError(503, "AISA_LIVE_RESULT_CHANGED");
				if (find?.(item)) return [item];
				items.set(item.id, item);
			}
			offset = nextOffset;
		} while (offset < total);
		return [...items.values()];
	}

	async function latest(id: string, expectedEncodingId?: string) {
		const base = `${runPath(id)}/results`;
		const deadline = requestDeadline();
		const raw = await get(`${base}/latest`, undefined, deadline);
		// A head may include legacy bounds without embedding its collections.
		const collectionHead =
			raw !== null &&
			typeof raw === "object" &&
			("progress" in raw || "collections" in raw);
		const head = collectionHead
			? validate(headSchema, raw)
			: validate(aisaResultSchema, raw);
		if (
			head.analysisId !== id ||
			(expectedEncodingId && head.encodingId !== expectedEncodingId)
		)
			throw new AisaLiveError(502);
		if (!("progress" in head)) return head;

		const [keyMoments, observations, sourceGaps] = await Promise.all([
			collection(`${base}/key-moments`, keyMoment, deadline),
			collection(`${base}/observations`, observation, deadline),
			collection(`${base}/source-gaps`, gap, deadline),
		]);
		const confirmed = validate(
			headSchema,
			await get(`${base}/latest`, undefined, deadline),
		);
		if (
			confirmed.analysisId !== id ||
			confirmed.encodingId !== head.encodingId ||
			confirmed.mediaTimeOriginUnixMs !== head.mediaTimeOriginUnixMs
		)
			throw new AisaLiveError(502);
		if (JSON.stringify(head) !== JSON.stringify(confirmed))
			throw new AisaLiveError(503, "AISA_LIVE_RESULT_CHANGED");
		for (const entries of [observations, sourceGaps, keyMoments]) {
			if (
				entries.some(
					(entry) =>
						entry.lastUpdatedSequence > head.sequence ||
						entry.endInSeconds <= entry.startInSeconds,
				)
			)
				throw new AisaLiveError(502);
		}
		return validate(aisaResultSchema, {
			analysisId: head.analysisId,
			encodingId: head.encodingId,
			sequence: head.sequence,
			producedAt: head.producedAt,
			isFinal: head.isFinal,
			mediaTimeOriginUnixMs: head.mediaTimeOriginUnixMs,
			metadata: head.metadata,
			// Preserve the existing snapshot shape for consumers. Only mediaProgress
			// carries the provider's current received/initially processed bounds.
			analyzedStartTimeSeconds: head.progress.mediaStartInSeconds,
			analyzedEndTimeSeconds: head.progress.mediaEndInSeconds,
			mediaProgress: head.progress,
			keyMoments,
			observations: observations.map((row) => ({
				id: row.id,
				text: row.summary,
				startTimeSeconds: row.startInSeconds,
				endTimeSeconds: row.endInSeconds,
				lastUpdatedSequence: row.lastUpdatedSequence,
			})),
			sourceGaps: sourceGaps.map((row) => ({
				startTimeSeconds: row.startInSeconds,
				endTimeSeconds: row.endInSeconds,
				reason: row.reason,
			})),
		});
	}

	async function clips(id: string, query: PageQuery) {
		const { items, totalCount, offset, limit } = await page(
			`${runPath(id)}/clips`,
			clip,
			query,
		);
		if (
			totalCount === undefined ||
			offset === undefined ||
			limit === undefined ||
			items.length !== Math.max(0, Math.min(limit, totalCount - offset)) ||
			items.some((item) => item.analysisId !== id) ||
			new Set(items.map((item) => item.clipId)).size !== items.length
		)
			throw new AisaLiveError(502);
		return { items, totalCount, offset, limit };
	}

	async function findClip(id: string, clipId: string) {
		const deadline = requestDeadline();
		const path = `${runPath(id)}/clips`;
		const found = await collection(
			path,
			clip.transform((value) => ({ ...value, id: value.clipId })),
			deadline,
			(item) => item.clipId === clipId,
		);
		const result = found.find((item) => item.clipId === clipId);
		if (result && result.analysisId !== id) throw new AisaLiveError(502);
		return result;
	}

	async function clipRender(id: string, clipId: string, renderId: string) {
		const result = validate(
			render,
			await get(renderPath(id, clipId, renderId)),
		);
		if (
			result.analysisId !== id ||
			result.clipId !== clipId ||
			result.renderId !== renderId
		)
			throw new AisaLiveError(502);
		return result;
	}

	async function clipSource(id: string, clipId: string, renderId: string) {
		const source = await findClip(id, clipId);
		if (source?.initialRenderId !== renderId) return [];
		const match = (row: z.infer<typeof composition>) =>
			row.id === source.compositionId &&
			row.lastUpdatedSequence === source.compositionRevision &&
			row.state === "CLOSED";
		const rows = await collection(
			`${runPath(id)}/results/compositions`,
			composition,
			requestDeadline(),
			match,
		);
		return rows.find(match)?.segments ?? [];
	}

	return {
		list: (query: PageQuery) => get("", query),
		get: (id: string) => get(runPath(id)),
		latest,
		clips,
		clipRender,
		clipSource,
		clipMedia: async (id: string, clipId: string, renderId: string) =>
			validate(
				clipMedia,
				await get(`${renderPath(id, clipId, renderId)}/media`),
			),
	};
}
