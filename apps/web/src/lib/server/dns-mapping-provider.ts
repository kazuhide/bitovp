import "server-only";
import BitmovinApi from "@bitmovin/api-sdk";
import { z } from "zod";
import { LIST_LIMIT_MAX } from "@/lib/infrastructure/schemas";

const envelope = z.object({
	status: z.literal("SUCCESS"),
	data: z.object({ result: z.unknown() }),
});
const reference = z.object({ id: z.uuid(), encodingId: z.uuid().optional() });
const noLink = z.union([z.literal(""), z.null()]).optional();
const page = z.object({
	items: z.array(reference).max(LIST_LIMIT_MAX),
	totalCount: z.number().int().nonnegative(),
	offset: z.literal(0).optional(),
	limit: z.number().int().min(0).max(LIST_LIMIT_MAX).optional(),
	previous: noLink,
	next: noLink,
});
const equalIds = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const directRefusals = new Set([401, 403, 429]);
const resourceRefusals = new Set([400, 404, 409, 422]);

export function completeDnsMappingIds(value: unknown, encodingId: string) {
	const result = page.safeParse(value);
	if (!result.success) return null;
	const { totalCount, items, limit } = result.data;
	if (
		totalCount !== items.length ||
		(limit !== undefined && limit < items.length) ||
		items.some(
			(item) =>
				item.encodingId !== undefined && !equalIds(item.encodingId, encodingId),
		)
	)
		return null;
	return items.map(({ id }) => id);
}

export function dnsMappingProvider(
	binding: { apiKey: string; tenantOrgId: string | null },
	signal: AbortSignal,
	dispatch: {
		check: () => void;
		verifyPermit: () => Promise<void>;
		markSent: () => void;
		settle: () => void;
	},
) {
	let raw: unknown;
	let status: number | undefined;
	let refused = false;
	const api = new BitmovinApi({
		apiKey: binding.apiKey,
		...(binding.tenantOrgId !== null
			? { tenantOrgId: binding.tenantOrgId }
			: {}),
		fetch: async (url, init) => {
			dispatch.check();
			raw = undefined;
			status = undefined;
			refused = false;
			const mutation = init?.method === "POST" || init?.method === "DELETE";
			if (mutation) {
				await dispatch.verifyPermit();
				dispatch.markSent();
			}
			const response = await fetch(url, { ...init, signal, redirect: "error" });
			if (response.redirected) throw new Error("Unexpected provider redirect.");
			status = response.status;
			const deletingCollection =
				init?.method === "DELETE" &&
				new URL(String(url)).pathname.endsWith("/dns-mappings");
			if (
				mutation &&
				(directRefusals.has(status) ||
					(!deletingCollection && resourceRefusals.has(status)))
			) {
				refused = true;
				dispatch.settle();
			}
			if (response.ok && status !== 204)
				raw = envelope.parse(await response.clone().json()).data.result;
			return response;
		},
	});
	return {
		api,
		raw: () => raw,
		status: () => status,
		refused: () => refused,
		settle: dispatch.settle,
		async canReadEncoding(encodingId: string) {
			try {
				await api.encoding.encodings.get(encodingId);
			} catch {
				dispatch.check();
				return false;
			}
			const observed = reference.safeParse(raw);
			return (
				status === 200 &&
				observed.success &&
				equalIds(observed.data.id, encodingId)
			);
		},
		acceptMapping(encodingId: string, expectedId?: string) {
			const observed = reference.safeParse(raw);
			if (
				!(status === 200 || (expectedId === undefined && status === 201)) ||
				!observed.success ||
				(expectedId !== undefined && !equalIds(observed.data.id, expectedId)) ||
				(observed.data.encodingId !== undefined &&
					!equalIds(observed.data.encodingId, encodingId))
			)
				throw Object.assign(new Error("Unexpected DNS mapping response."), {
					httpStatusCode: 502,
				});
			dispatch.settle();
		},
	};
}

export type DnsMappingProvider = ReturnType<typeof dnsMappingProvider>;
