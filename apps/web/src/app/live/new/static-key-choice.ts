import {
	type LiveChannelPlan,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import type { StreamKeyDto } from "@/lib/live-runtime/schemas";
import type { LiveWizardState } from "./build-live-plan";

export function clearReservedKeySelection(
	state: LiveWizardState,
): LiveWizardState {
	const r = state.redundantRtmp;
	if (!r.staticIngestPoints.some((p) => p.streamKeyId)) return state;
	return {
		...state,
		redundantRtmp: {
			...r,
			staticIngestPoints: r.staticIngestPoints.map((p) => ({
				...p,
				streamKeyId: "",
			})),
		},
	};
}

export type Reservation = { name: string; id: string; point: number };
export function reservations(plan: LiveChannelPlan | null): Reservation[] {
	const input = plan?.liveInput;
	if (input?.kind !== "REDUNDANT_RTMP") return [];
	return (
		input.staticIngestPoints?.flatMap((point, index) =>
			point.streamKeyConfiguration?.type === "ASSIGN"
				? [
						{
							point: index,
							name: point.name ?? "",
							id: point.streamKeyConfiguration.streamKeyId?.toLowerCase() ?? "",
						},
					]
				: [],
		) ?? []
	);
}
export function selectedKeys(state: LiveWizardState): Reservation[] {
	const r = state.redundantRtmp;
	if (state.inputKind !== "REDUNDANT_RTMP" || r.pointsMode !== "STATIC")
		return [];
	return r.staticIngestPoints.flatMap((p, index) =>
		p.streamKeyType === "ASSIGN"
			? [{ point: index, name: p.name, id: p.streamKeyId.toLowerCase() }]
			: [],
	);
}
export const isKeyId = (id: unknown): id is string =>
	typeof id === "string" &&
	/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
export function isAvailable(row: StreamKeyDto) {
	return (
		isKeyId(row.id) &&
		row.type === "RESERVED" &&
		row.status === "UNASSIGNED" &&
		!row.assignedEncodingId &&
		!row.assignedIngestPointId
	);
}

// The editable channel keeps its reservations. Only this saved copy may
// opt into a fresh provider-issued value on every launch.
export function withoutReservations(plan: LiveChannelPlan) {
	const input = plan.liveInput;
	if (input.kind !== "REDUNDANT_RTMP" || !reservations(plan).length)
		return plan;
	const copy = liveChannelPlanSchema.safeParse({
		...plan,
		liveInput: {
			...input,
			staticIngestPoints: input.staticIngestPoints?.map((point) =>
				point.streamKeyConfiguration?.type === "ASSIGN"
					? { ...point, streamKeyConfiguration: { type: "GENERATE" } }
					: point,
			),
		},
	});
	if (
		!copy.success ||
		validateLiveChannel(copy.data).some((issue) => issue.level === "error")
	)
		return null;
	return copy.data;
}
