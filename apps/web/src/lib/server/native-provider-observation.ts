import "server-only";

import { BitmovinError } from "@bitmovin/api-sdk";
import { z } from "zod";
import { bitmovinClientFromBinding } from "./bitmovin";

type Binding = Parameters<typeof bitmovinClientFromBinding>[0];

const envelope = z.object({
	status: z.literal("SUCCESS"),
	data: z.object({ result: z.unknown() }),
});
const missingResource = z.object({
	status: z.literal("ERROR"),
	data: z.object({ code: z.literal(1001) }),
});
export function observeNativeProvider(
	binding: Binding,
	signal: AbortSignal,
	options?: { direct?: boolean; beforeFetch?: (method?: string) => void },
) {
	let requestMethod: string | undefined;
	let raw: unknown;
	let noContent = false;
	let status: number | undefined;
	let absent = false;
	const api = bitmovinClientFromBinding(
		binding,
		signal,
		async (url, response) => {
			if (
				options?.direct &&
				(response.redirected || (response.url && response.url !== url))
			)
				throw new Error(
					"CMAF provider response did not come from the requested endpoint",
				);
			status = response.status;
			noContent = response.status === 204;
			if (response.ok && !noContent)
				raw = envelope.parse(await response.clone().json()).data.result;
			else if (status === 404)
				absent = missingResource.safeParse(
					await response
						.clone()
						.json()
						.catch(() => undefined),
				).success;
		},
		(method) => {
			requestMethod = method;
			raw = undefined;
			status = undefined;
			noContent = false;
			absent = false;
			options?.beforeFetch?.(method);
		},
		options?.direct ? "error" : undefined,
	);
	return {
		api,
		raw: () => raw,
		noContent: () => noContent,
		status: () => status,
		missingResource: () => absent,
		directWriteThrottled: (method: "POST" | "DELETE") =>
			options?.direct === true && requestMethod === method && status === 429,
	};
}

export function providerStatus(error: unknown) {
	return (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
}

export class NativeProviderTargetError extends Error {
	constructor(readonly status: 404 | 409) {
		super(
			status === 404
				? "Resource not found in this Bitmovin account."
				: "The resource state changed. Refresh the resource.",
		);
	}
}

export type NativeProviderObservation = ReturnType<
	typeof observeNativeProvider
>;

export class NativeProviderThrottledWrite extends Error {}

export function providerHttpRefusal(error: unknown) {
	return (
		error instanceof NativeProviderThrottledWrite ||
		(error instanceof BitmovinError &&
			[400, 401, 403, 404, 409, 422, 429].includes(error.httpStatusCode))
	);
}
