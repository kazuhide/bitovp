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
	beforeFetch?: (method?: string) => void,
) {
	let raw: unknown;
	let noContent = false;
	let status: number | undefined;
	let absent = false;
	const api = bitmovinClientFromBinding(
		binding,
		signal,
		async (_url, response) => {
			raw = undefined;
			status = response.status;
			noContent = response.status === 204;
			absent = false;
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
		beforeFetch,
	);
	return {
		api,
		raw: () => raw,
		noContent: () => noContent,
		status: () => status,
		missingResource: () => absent,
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

export function providerHttpRefusal(error: unknown) {
	return (
		error instanceof BitmovinError &&
		[400, 401, 403, 404, 409, 422, 429].includes(error.httpStatusCode)
	);
}
