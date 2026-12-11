import { VOD_TERMINAL_WAKE_PREFIX, type WakeBus } from "../notify/wake-bus";
import { requireOrganizationId } from "./scope";

/** The Redis callback has no job ALS; capture its tenant when the sleep is registered. */
export function tenantWakeSleep(bus: WakeBus) {
	return (ms: number, interestedIds: () => string[]) => {
		const organizationId = requireOrganizationId();
		return bus.sleep(ms, (identity) =>
			interestedIds().some((id) => identity === `${organizationId}:${id}`),
		);
	};
}

/** Latch VOD terminal wakes for one encoding in the current tenant. */
export function tenantVodEncodingWake(bus: WakeBus) {
	return (encodingId: string) =>
		bus.watch(
			`${VOD_TERMINAL_WAKE_PREFIX}${requireOrganizationId()}:${encodingId}`,
		);
}
