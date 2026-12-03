import "server-only";
import {
	AisaLiveError,
	aisaClipId,
	aisaLivePreviewEnabled,
	createAisaLiveReadClient,
} from "@bitovp/core/aisa-live-client";
import { z } from "zod";
import type {
	AisaLiveClipRender,
	AisaLiveClipSource,
} from "@/lib/aisa-live/clips";
import { aisaAnalysisSchema } from "@/lib/aisa-live/contracts";
import { requestOrganizationId } from "@/lib/passive-request";
import { aisaLiveAccessAllowed } from "./aisa-live-access";
import { getServerContext } from "./context";
import { jsonError, routeError } from "./http";

const headers = {
	"Cache-Control": "private, no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	Vary: "Cookie, Authorization",
};
const scopeQuery = z.strictObject({
	expectedOrganizationId: z.uuid(),
	bitmovinAccountId: z.uuid(),
	encodingId: z.uuid(),
});
const queryInteger = z
	.string()
	.regex(/^\d{1,10}$/)
	.transform(Number)
	.pipe(z.number().int().min(0).max(2_147_483_647));
const listQuery = scopeQuery.extend({
	offset: queryInteger.default(0),
	limit: queryInteger.pipe(z.number().min(1).max(100)).default(25),
});
const mediaQuery = scopeQuery.extend({ download: z.literal("1").optional() });
const renderIds = z.object({ clipId: aisaClipId, renderId: aisaClipId });

async function withScope<Q extends z.infer<typeof scopeQuery>>(
	req: Request,
	analysisId: string,
	schema: z.ZodType<Q>,
	read: (
		client: ReturnType<typeof createAisaLiveReadClient>,
		query: Q,
	) => Promise<Response>,
	version?: z.infer<typeof renderIds>,
): Promise<Response> {
	let result: Response;
	try {
		result = await respond();
	} catch (error) {
		if (error instanceof AisaLiveError) {
			result = jsonError(
				[404, 409, 416, 503].includes(error.httpStatusCode)
					? error.httpStatusCode
					: 502,
				"Live clip could not be read.",
				{ code: error.code ?? "AISA_LIVE_UPSTREAM_UNAVAILABLE" },
			);
		} else {
			result = routeError(error);
		}
	}
	for (const [key, value] of Object.entries(headers))
		result.headers.set(key, value);
	return result;

	async function respond() {
		if (!aisaLivePreviewEnabled()) return jsonError(404, "Not found");
		const ctx = await getServerContext();
		if (!aisaLiveAccessAllowed(ctx.tenant)) return jsonError(404, "Not found");
		const params = new URL(req.url).searchParams;
		const parsed = schema.safeParse(Object.fromEntries(params));
		if (
			!parsed.success ||
			!z.uuid().safeParse(analysisId).success ||
			new Set(params.keys()).size !== params.size ||
			(version !== undefined && !renderIds.safeParse(version).success)
		)
			return jsonError(400, "Invalid Live clip request");
		const { bitmovinAccountId, encodingId, expectedOrganizationId } =
			parsed.data;
		if (requestOrganizationId(ctx) !== expectedOrganizationId)
			return jsonError(409, "The selected organization changed");
		const run = await ctx.prisma.liveChannelRun.findFirst({
			where: {
				aisaAnalysisId: analysisId,
				bitmovinEncodingId: encodingId,
				liveChannel: { bitmovinAccountId },
			},
			select: { id: true },
		});
		if (!run) return jsonError(404, "Not found");
		const account = await ctx.bitmovinAccounts.get(bitmovinAccountId);
		if (!account) return jsonError(404, "Not found");
		const client = createAisaLiveReadClient({
			apiKey: await ctx.bitmovinAccounts.revealApiKey(bitmovinAccountId),
			tenantOrgId: account.tenantOrgId ?? undefined,
			signal: req.signal,
		});
		const analysis = aisaAnalysisSchema.safeParse(await client.get(analysisId));
		if (
			!analysis.success ||
			analysis.data.analysisId !== analysisId ||
			analysis.data.encodingId !== encodingId
		)
			throw new AisaLiveError(502);
		return read(client, parsed.data);
	}
}

export function aisaClips(req: Request, analysisId: string) {
	return withScope(req, analysisId, listQuery, async (client, query) =>
		Response.json(
			await client.clips(analysisId, {
				offset: query.offset,
				limit: query.limit,
			}),
		),
	);
}

export function aisaClipRender(
	req: Request,
	analysisId: string,
	clipId: string,
	renderId: string,
) {
	return withScope(
		req,
		analysisId,
		scopeQuery,
		async (client) => {
			const render = await client.clipRender(analysisId, clipId, renderId);
			let source: AisaLiveClipSource = {
				sourceAvailability: "unavailable",
				sourceRanges: [],
			};
			if (render.status === "FINISHED") {
				try {
					const ranges = await client.clipSource(analysisId, clipId, renderId);
					if (ranges.length > 0) {
						source = {
							sourceAvailability: "available",
							sourceRanges: ranges.map((range) => ({
								...range,
								anchorInSeconds: range.startInSeconds,
							})),
						};
					}
				} catch (error) {
					if (!(error instanceof AisaLiveError)) throw error;
					if (
						error.httpStatusCode === 408 ||
						error.httpStatusCode === 429 ||
						error.httpStatusCode >= 500 ||
						(error.httpStatusCode === 404 &&
							error.code === "LIVE_ANALYSIS_RESULT_NOT_AVAILABLE")
					)
						source = { sourceAvailability: "pending", sourceRanges: [] };
				}
			}
			const view: AisaLiveClipRender = {
				analysisId,
				clipId,
				renderId,
				status: render.status,
				mediaReady: render.mediaReady,
				durationInSeconds: render.durationInSeconds,
				width: render.width,
				height: render.height,
				availableUntil: render.media?.availableUntil,
				...source,
			};
			return Response.json(view);
		},
		{ clipId, renderId },
	);
}

function signedMediaUrl(value: string) {
	const url = new URL(value);
	if (
		url.origin !== "https://storage.googleapis.com" ||
		url.username ||
		url.password ||
		url.hash ||
		url.pathname.split("/").length < 3 ||
		url.searchParams.getAll("X-Goog-Signature").length !== 1 ||
		!url.searchParams.get("X-Goog-Signature")
	)
		throw new AisaLiveError(502);
	return url.href;
}

function requestRange(value: string | null) {
	if (value === null) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(value);
	if (!match || !(match[1] || match[2])) throw new AisaLiveError(416);
	const start = match[1] ? Number(match[1]) : null;
	const end = match[2] ? Number(match[2]) : null;
	if (
		(start !== null && !Number.isSafeInteger(start)) ||
		(end !== null && !Number.isSafeInteger(end)) ||
		(start === null && end === 0) ||
		(start !== null && end !== null && start > end)
	)
		throw new AisaLiveError(416);
	return { start, end, value };
}

function byteHeaders(
	response: Response,
	range: ReturnType<typeof requestRange>,
) {
	const output = new Headers({
		"Content-Type": "video/mp4",
		"Accept-Ranges": "bytes",
	});
	const length = response.headers.get("Content-Length");
	const contentRange = response.headers.get("Content-Range") ?? "";
	if (length && /^\d+$/.test(length) && Number.isSafeInteger(Number(length)))
		output.set("Content-Length", length);
	if (response.status === 206) {
		const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
		if (!match || !range) throw new AisaLiveError(502);
		const start = Number(match[1]);
		const end = Number(match[2]);
		const total = Number(match[3]);
		if (
			![start, end, total].every(Number.isSafeInteger) ||
			start > end ||
			end >= total ||
			(range.start === null
				? start !== Math.max(0, total - (range.end ?? 0)) || end !== total - 1
				: start !== range.start ||
					end !== Math.min(range.end ?? total - 1, total - 1)) ||
			(length !== null && Number(length) !== end - start + 1)
		)
			throw new AisaLiveError(502);
		output.set("Content-Range", contentRange);
	}
	return output;
}

export function aisaClipMedia(
	req: Request,
	analysisId: string,
	clipId: string,
	renderId: string,
) {
	return withScope(
		req,
		analysisId,
		mediaQuery,
		async (client, query) => {
			const range = requestRange(req.headers.get("Range"));
			const signed = await client.clipMedia(analysisId, clipId, renderId);
			if (Date.parse(signed.expiresAt) <= Date.now())
				throw new AisaLiveError(502);
			const url = signedMediaUrl(signed.url);
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 20_000);
			let media: Response;
			try {
				// A signed GET URL need not authorize HEAD. Close the body below for HEAD.
				media = await fetch(url, {
					headers: range ? { Range: range.value } : {},
					signal: AbortSignal.any([req.signal, controller.signal]),
					credentials: "omit",
					cache: "no-store",
					redirect: "error",
				});
			} catch {
				throw new AisaLiveError(502);
			} finally {
				clearTimeout(timeout);
			}
			try {
				if (media.status === 416) {
					const bytes = media.headers.get("Content-Range");
					void media.body?.cancel().catch(() => {});
					return new Response(null, {
						status: 416,
						headers:
							bytes && /^bytes \*\/\d+$/.test(bytes)
								? { "Content-Range": bytes }
								: {},
					});
				}
				const contentType = media.headers
					.get("Content-Type")
					?.split(";")[0]
					?.trim();
				if (
					!(
						[200, 206].includes(media.status) &&
						(!contentType ||
							["video/mp4", "application/octet-stream"].includes(
								contentType,
							)) &&
						[null, "identity"].includes(media.headers.get("Content-Encoding"))
					)
				)
					throw new AisaLiveError(502);
				const responseHeaders = byteHeaders(media, range);
				if (query.download === "1")
					responseHeaders.set(
						"Content-Disposition",
						'attachment; filename="live-clip.mp4"',
					);
				if (req.method === "HEAD") void media.body?.cancel().catch(() => {});
				return new Response(req.method === "HEAD" ? null : media.body, {
					status: media.status,
					headers: responseHeaders,
				});
			} catch (error) {
				void media.body?.cancel().catch(() => {});
				throw error;
			}
		},
		{ clipId, renderId },
	);
}
