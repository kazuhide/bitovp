export type HeartbeatPosition = { at: Date; id: string };

/** Retention can remove the last row between reads. Carry the complete
 * ordering key so the next page never needs to look that row up. */
export function afterHeartbeat(cursor?: HeartbeatPosition) {
	return cursor
		? {
				OR: [
					{ at: { gt: cursor.at } },
					{ at: cursor.at, id: { gt: cursor.id } },
				],
			}
		: {};
}
