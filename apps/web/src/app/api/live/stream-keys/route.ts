import { StreamKey, type StreamKeyType } from "@bitmovin/api-sdk";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	auditSnapshot,
	listQuerySchema,
	sanitizePage,
} from "@/lib/infrastructure/schemas";
import {
	sanitizeStreamKey,
	sanitizeStreamKeyListItem,
	streamKeyCreateSchema,
	streamKeyListQuerySchema,
} from "@/lib/live-runtime/schemas";
import {
	auditedBitmovinCall,
	bitmovinClientForAccount,
	bitmovinProxyError,
} from "@/lib/server/bitmovin";
import { getServerContext } from "@/lib/server/context";
import {
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";

/**
 * Reserved stream keys: account-level ingest credentials that survive across
 * live encodings, so a contribution encoder can be configured once and re-used.
 * A key is ASSIGNED while an encoding holds it and UNASSIGNED otherwise;
 * RESERVED keys are the ones you create here, TEMPORARY ones are minted by
 * Bitmovin for a single encoding.
 *
 * GET — list (C6 paging) with the SDK's type/status/assignedEncodingId filters.
 */
export async function GET(req: Request) {
	const url = new URL(req.url);
	const query = listQuerySchema.safeParse({
		bitmovinAccountId: url.searchParams.get("bitmovinAccountId") ?? undefined,
		offset: url.searchParams.get("offset") ?? undefined,
		limit: url.searchParams.get("limit") ?? undefined,
	});
	if (!query.success) {
		return validationError(query.error);
	}
	const filters = streamKeyListQuerySchema.safeParse({
		type: url.searchParams.get("type") ?? undefined,
		status: url.searchParams.get("status") ?? undefined,
		assignedEncodingId: url.searchParams.get("assignedEncodingId") ?? undefined,
	});
	if (!filters.success) {
		return validationError(filters.error);
	}
	try {
		const ctx = await getServerContext();
		const api = await bitmovinClientForAccount(
			ctx,
			query.data.bitmovinAccountId,
		);
		if (!api) {
			return jsonError(404, "Bitmovin account not found");
		}
		try {
			const page = await api.encoding.live.streamKeys.list({
				offset: query.data.offset,
				limit: query.data.limit,
				...filters.data,
			});
			// LIST withholds `value` — revealing is a per-key GET (review M6).
			return NextResponse.json(sanitizePage(page, sanitizeStreamKeyListItem));
		} catch (apiErr) {
			return bitmovinProxyError(apiErr);
		}
	} catch (err) {
		return routeError(err);
	}
}

// A separate strict request shape prevents older servers from falling back
// to a create response containing the ingest secret.
const wizardSchema = z.discriminatedUnion("mode", [
	z.strictObject({
		mode: z.literal("reserveForLive"),
		bitmovinAccountId: z.uuid(),
		name: z
			.string()
			.max(256)
			.regex(/^[^\p{Cc}]+$/u)
			.trim()
			.min(1),
	}),
	z.strictObject({
		mode: z.literal("inspectForLive"),
		bitmovinAccountId: z.uuid(),
		streamKeyId: z.uuid(),
	}),
]);

function metadata(raw: unknown) {
	const { id, name, type, status, assignedEncodingId, assignedIngestPointId } =
		sanitizeStreamKeyListItem(raw);
	return { id, name, type, status, assignedEncodingId, assignedIngestPointId };
}

function upstreamStatus(error: unknown) {
	const status = (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
	return typeof status === "number" &&
		Number.isInteger(status) &&
		status >= 400 &&
		status <= 599
		? status
		: 502;
}

async function wizardResponse(
	req: Request,
	body: z.infer<typeof wizardSchema>,
) {
	const { bitmovinAccountId } = body;
	const ctx = await getServerContext();
	let retryAfter: string | null = null;
	const api = await bitmovinClientForAccount(
		ctx,
		bitmovinAccountId,
		AbortSignal.timeout(15000),
		async (_, response) => {
			if (response.status === 429)
				retryAfter = response.headers.get("Retry-After");
		},
	);
	if (!api) return jsonError(404, "Bitmovin account not found");
	const keys = api.encoding.live.streamKeys;
	if (body.mode === "inspectForLive") {
		try {
			const data = metadata(await keys.get(body.streamKeyId));
			if (data.id !== body.streamKeyId)
				return jsonError(502, "Stream key not confirmed");
			return NextResponse.json(data);
		} catch (error) {
			const status = upstreamStatus(error);
			const res = jsonError(
				status === 404 || status === 429 ? status : 502,
				"Unable to confirm stream key",
			);
			if (status === 429 && retryAfter)
				res.headers.set("Retry-After", retryAfter);
			return res;
		}
	}
	const request = { name: body.name, type: "RESERVED" as StreamKeyType };
	const result = await auditedBitmovinCall({
		req,
		ctx,
		bitmovinAccountId,
		method: "POST",
		path: "/encoding/live/stream-keys",
		request: auditSnapshot(request, ["value"]),
		call: async () => {
			try {
				return metadata(await keys.create(new StreamKey(request)));
			} catch (error) {
				// An SDK error may echo its raw response. Keep only the status.
				throw Object.assign(new Error("Stream key reservation failed"), {
					httpStatusCode: upstreamStatus(error),
				});
			}
		},
		responseSnapshot: (item) => ({
			id: item.id,
			status: item.status,
			type: item.type,
		}),
	});
	if (!result.ok) return result.response;
	if (
		!z.uuid().safeParse(result.result.id).success ||
		result.result.type !== "RESERVED"
	)
		return jsonError(502, "Stream key reservation not confirmed");
	return NextResponse.json(result.result, { status: 201 });
}

const bodySchema = z.strictObject({
	bitmovinAccountId: z.uuid(),
	streamKey: streamKeyCreateSchema,
});

/**
 * POST — reserve a stream key. Omit `value` and Bitmovin generates a secure
 * random one (recommended: a guessable key lets anyone push to your encoding).
 *
 * AUDIT CARE — the key material is called `value` on this model, and `value` is
 * NOT matched by redactSecrets' SENSITIVE_SUFFIX (only `*key`-suffixed names
 * like the LiveChannel.streamKey column and LiveStandbyPoolEncodingIngestPoint
 * .streamKey are). The backstop therefore does NOT cover it, so both audit
 * snapshots are hand-built with a `valueProvided` presence flag (the PR-2
 * auditSnapshot precedent) and `value` is excluded from them outright. It stays
 * in the HTTP RESPONSE — the ledgered display exception, same as
 * LiveChannel.streamKey.
 */
export async function POST(req: Request) {
	const input = await readJson(req);
	if (input && typeof input === "object" && "mode" in input) {
		const form = wizardSchema.safeParse(input);
		if (!form.success) return jsonError(400, "Invalid stream key operation");
		let response: NextResponse;
		try {
			response = await wizardResponse(req, form.data);
		} catch (error) {
			response = routeError(error);
		}
		response.headers.set("Cache-Control", "no-store");
		return response;
	}
	const parsed = bodySchema.safeParse(input);
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	const { bitmovinAccountId, streamKey } = parsed.data;
	try {
		const ctx = await getServerContext();
		const api = await bitmovinClientForAccount(ctx, bitmovinAccountId);
		if (!api) {
			return jsonError(404, "Bitmovin account not found");
		}
		const outcome = await auditedBitmovinCall({
			req,
			ctx,
			bitmovinAccountId,
			method: "POST",
			path: "/encoding/live/stream-keys",
			request: auditSnapshot(streamKey, ["value"]),
			call: () => {
				const { type, ...rest } = streamKey;
				return api.encoding.live.streamKeys.create(
					new StreamKey({
						...rest,
						...(type ? { type: type as StreamKeyType } : {}),
					}),
				);
			},
			responseSnapshot: (result) =>
				auditSnapshot(sanitizeStreamKey(result), ["value"]),
		});
		if (!outcome.ok) {
			return outcome.response;
		}
		return NextResponse.json(sanitizeStreamKey(outcome.result), {
			status: 201,
		});
	} catch (err) {
		return routeError(err);
	}
}
