import { LiveStreamKeyError, readLiveStreamKeyMetadata } from "@bitovp/core";
import {
	type AppTransactionClient,
	liveStreamKeyTransaction,
	observeLiveStreamKeys,
} from "@bitovp/db";
import { bitmovinClientFromBinding } from "./bitmovin";
import type { ServerContext } from "./context";

/** Also cover waits before advisory admission (channel lock) and transaction
 * startup or commit failures. Business errors, unique receipts and authorization
 * errors keep their existing response paths. */
export async function writeLiveStart<T>(
	ctx: ServerContext,
	assigned: boolean,
	write: (tx: AppTransactionClient) => Promise<T>,
): Promise<T> {
	if (!assigned) return ctx.prisma.$transaction(write);
	try {
		return await ctx.prisma.$transaction(write, liveStreamKeyTransaction);
	} catch (error) {
		const { code, meta } = (error ?? {}) as {
			code?: string;
			meta?: { code?: string };
		};
		if (
			code &&
			(["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"].includes(
				code,
			) ||
				(code === "P2010" &&
					["55P03", "57014", "40P01"].includes(meta?.code ?? "")))
		)
			throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
		throw error;
	}
}

export function observeChannelKeys(
	ctx: ServerContext,
	channel: { plan: unknown; bitmovinAccountId?: string | null },
) {
	return observeLiveStreamKeys(ctx.prisma, channel, async (accountId) => {
		const binding = await ctx.bitmovinAccounts.revealForEncoding(accountId);
		if (!binding) return null;
		const api = bitmovinClientFromBinding(
			binding,
			AbortSignal.timeout(10_000),
			undefined,
			undefined,
			"error",
		);
		return {
			version: binding.resourceScopeVersion,
			get: (id) =>
				readLiveStreamKeyMetadata(id, () =>
					api.encoding.live.streamKeys.get(id),
				),
		};
	});
}
