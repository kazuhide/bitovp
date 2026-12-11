import { type AppTransactionClient, dbSql } from "@bitovp/db";

/** The run-first caller has to skip a channel held by a transition.
 * A Push-aware heartbeat write takes the channel first so both sources
 * can commit in observation order without locking each other out. */
export async function tryLockCurrentPollChannel(
	tx: AppTransactionClient,
	channelId: string,
	runId: string,
	encodingId: string,
	order: "run-first" | "channel-first" = "run-first",
): Promise<boolean> {
	const channels = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "LiveChannel"
		WHERE id = ${channelId}::uuid
			AND "bitmovinEncodingId" = ${encodingId}
		${
			order === "channel-first"
				? dbSql`AND status = 'RUNNING' FOR UPDATE`
				: dbSql`FOR UPDATE SKIP LOCKED`
		}`;
	if (channels.length !== 1) return false;
	const latest = await tx.liveChannelRun.findFirst({
		where: { liveChannelId: channelId },
		orderBy: { seq: "desc" },
		select: { id: true },
	});
	return latest?.id === runId;
}
