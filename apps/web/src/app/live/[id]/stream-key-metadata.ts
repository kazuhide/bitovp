import type { LiveInput, StepLogEntry } from "@bitovp/core";
import type { PageDto } from "@/lib/infrastructure/schemas";
import type { StreamKeyDto } from "@/lib/live-runtime/schemas";

type StaticPoint = NonNullable<
	Extract<LiveInput, { kind: "REDUNDANT_RTMP" }>["staticIngestPoints"]
>[number];
export type KeyBinding = {
	id: string;
	type: "RESERVED" | "TEMPORARY";
	assignedEncodingId: string;
	assignedIngestPointId?: string;
};

export type KeyCheck =
	| { state: "ready"; bindings: KeyBinding[] }
	| { state: "unmapped"; bindings: KeyBinding[] }
	| {
			state: "waiting" | "manual" | "conflict" | "unavailable" | "denied";
	  }
	| { state: "limited"; until: number };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const base = "/api/live/stream-keys";

/** undefined means a legacy or ID-only receipt. null is an explicit
 * ambiguity and must never fall back to treating the receipt as absent. */
export type AssignedPoints = Readonly<Record<string, string>> | null;

export function recordedAssignments(
	entries: readonly Pick<
		StepLogEntry,
		"kind" | "status" | "response" | "resourceId"
	>[],
): AssignedPoints | undefined {
	const inputs = entries.filter(
		(e) => e.kind === "CREATE_INPUT_REDUNDANT_RTMP",
	);
	if (inputs.length > 1) return null;
	const input = inputs[0];
	const receipt = input?.response;
	if (!receipt || typeof receipt !== "object" || !("assignedPoints" in receipt))
		return;
	const points = receipt.assignedPoints;
	if (
		input.status !== "DONE" ||
		!input.resourceId ||
		!("id" in receipt) ||
		input.resourceId !== receipt.id ||
		!points ||
		typeof points !== "object" ||
		Array.isArray(points)
	)
		return null;
	const observed: Record<string, string> = {};
	const assigned = new Set<string>();
	for (const [key, point] of Object.entries(points)) {
		const id = key.toLowerCase();
		if (
			!uuid.test(id) ||
			Object.hasOwn(observed, id) ||
			typeof point !== "string" ||
			!point.trim() ||
			assigned.has(point.toLowerCase())
		)
			return null;
		observed[id] = point;
		assigned.add(point.toLowerCase());
	}
	return assigned.size ? observed : null;
}

export function matchesBinding(
	row: StreamKeyDto,
	expected: KeyBinding,
): boolean {
	return (
		row.id?.toLowerCase() === expected.id.toLowerCase() &&
		row.type === expected.type &&
		row.status === "ASSIGNED" &&
		row.assignedEncodingId === expected.assignedEncodingId &&
		(!expected.assignedIngestPointId ||
			row.assignedIngestPointId === expected.assignedIngestPointId)
	);
}

export function assignedTemporary(
	page: PageDto<StreamKeyDto>,
	encodingId: string,
	pointCount: number,
): KeyCheck {
	const { items, totalCount, offset } = page;
	// The Settings screen can page without a total. Inferring a specific
	// destination is stricter than displaying a page of choices.
	if (
		!Array.isArray(items) ||
		offset !== 0 ||
		!Number.isSafeInteger(totalCount) ||
		totalCount !== items.length ||
		items.length > 100 ||
		new Set(items.map((i) => i.id?.toLowerCase())).size !== items.length ||
		!items.every(
			(i) =>
				i.id &&
				uuid.test(i.id) &&
				i.type === "TEMPORARY" &&
				i.status === "ASSIGNED" &&
				i.assignedEncodingId === encodingId,
		)
	)
		return { state: "manual" };
	if (items.length < pointCount) return { state: "waiting" };
	// assignedIngestPointId is not the plan's name. Even one row arriving
	// early in a two-point provision cannot identify the primary.
	if (items.length !== pointCount || pointCount < 1 || pointCount > 2)
		return { state: "manual" };
	const bindings = items.map(
		(row): KeyBinding => ({
			id: row.id,
			type: "TEMPORARY",
			assignedEncodingId: encodingId,
			assignedIngestPointId: row.assignedIngestPointId,
		}),
	);
	if (pointCount === 1) return { state: "ready", bindings };
	const ids = bindings.map((b) =>
		b.assignedIngestPointId?.trim().toLowerCase(),
	);
	if (ids.some((point) => !point) || new Set(ids).size !== pointCount)
		return { state: "manual" };
	// A/B labels are stable when the list is reordered. They carry no claim
	// about the primary/backup roles named in the plan.
	return {
		state: "unmapped",
		bindings: bindings.sort((a, b) => a.id.localeCompare(b.id)),
	};
}

export function retryAfter(value: string | null, now: number) {
	const parsed =
		value && /^\d+$/.test(value)
			? now + Number(value) * 1000
			: Date.parse(value ?? "");
	return Number.isFinite(parsed) ? Math.max(parsed, now + 1000) : now + 60_000;
}

function failure(response: Response): KeyCheck {
	if (response.status === 429)
		return {
			state: "limited",
			until: retryAfter(response.headers.get("Retry-After"), Date.now()),
		};
	if (response.status === 401 || response.status === 403)
		return { state: "denied" };
	return { state: "unavailable" };
}

export async function inspectKey(
	bitmovinAccountId: string,
	streamKeyId: string,
	signal?: AbortSignal,
) {
	return fetch(base, {
		method: "POST",
		cache: "no-store",
		signal,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			mode: "inspectForLive",
			bitmovinAccountId,
			streamKeyId,
		}),
	});
}

/** No query/mutation cache, no credential-bearing GET. Only this run's
 * point IDs are usable. An unknown key policy stays unknown. */
export async function checkBindings(
	accountId: string,
	encodingId: string,
	points: readonly StaticPoint[],
	signal: AbortSignal,
	assignedPoints?: AssignedPoints,
): Promise<KeyCheck> {
	if (!points.length || points.some((p) => !p.streamKeyConfiguration))
		return { state: "manual" };
	const reserved = points.flatMap((p) =>
		p.streamKeyConfiguration?.type === "ASSIGN"
			? [p.streamKeyConfiguration.streamKeyId?.toLowerCase() ?? ""]
			: [],
	);
	if (
		new Set(reserved).size !== reserved.length ||
		reserved.some((id) => !uuid.test(id))
	)
		return { state: "conflict" };
	if (
		assignedPoints === null ||
		(assignedPoints &&
			(Object.keys(assignedPoints).length !== reserved.length ||
				reserved.some((id) => !assignedPoints[id])))
	)
		return { state: "manual" };
	const bindings: KeyBinding[] = [];
	for (const id of reserved) {
		const res = await inspectKey(accountId, id, signal);
		if (!res.ok) return failure(res);
		const row: StreamKeyDto = await res.json();
		if (row.id?.toLowerCase() !== id || row.type !== "RESERVED")
			return { state: "unavailable" };
		if (row.status === "UNASSIGNED" && !row.assignedEncodingId)
			return { state: "waiting" };
		const expectedPoint = assignedPoints?.[id];
		if (expectedPoint && row.assignedIngestPointId !== expectedPoint)
			return { state: "manual" };
		const binding: KeyBinding = {
			id,
			type: "RESERVED",
			assignedEncodingId: encodingId,
			// With only an ID receipt, pin the first observed point for the
			// later value and copy checks. It does not establish a role name.
			assignedIngestPointId: expectedPoint ?? row.assignedIngestPointId,
		};
		if (!matchesBinding(row, binding))
			return {
				state:
					row.assignedEncodingId && row.assignedEncodingId !== encodingId
						? "conflict"
						: "unavailable",
			};
		bindings.push(binding);
	}
	const knownPoints = bindings.flatMap((b) =>
		b.assignedIngestPointId ? [b.assignedIngestPointId] : [],
	);
	if (new Set(knownPoints).size !== knownPoints.length)
		return { state: "conflict" };
	if (reserved.length === points.length) return { state: "ready", bindings };
	const query = new URLSearchParams({
		bitmovinAccountId: accountId,
		assignedEncodingId: encodingId,
		type: "TEMPORARY",
		status: "ASSIGNED",
		offset: "0",
		limit: "100",
	});
	const response = await fetch(`${base}?${query}`, {
		cache: "no-store",
		signal,
	});
	if (!response.ok) return failure(response);
	const page: PageDto<StreamKeyDto> = await response.json();
	// The upstream first page can omit its offset. Only this dedicated
	// offset=0 request proves which page it returned. Never infer the offset
	// for a settings page, or replace an explicit conflicting field.
	const firstPage = Object.hasOwn(page, "offset")
		? page
		: { ...page, offset: 0 };
	const generated = assignedTemporary(
		firstPage,
		encodingId,
		points.length - reserved.length,
	);
	if (!reserved.length) return generated;
	if (generated.state === "unmapped") return { state: "manual" };
	if (generated.state !== "ready") return generated;
	// Mixed: all named reservations have now been checked independently.
	// With one remaining point, require distinct provider point identities.
	const temporary = generated.bindings[0];
	if (
		!temporary ||
		knownPoints.length !== reserved.length ||
		!temporary.assignedIngestPointId ||
		knownPoints.includes(temporary.assignedIngestPointId) ||
		reserved.includes(temporary.id.toLowerCase())
	)
		return { state: "manual" };
	const paired: KeyBinding[] = [];
	for (const point of points) {
		const config = point.streamKeyConfiguration;
		const binding =
			config?.type === "ASSIGN"
				? bindings[reserved.indexOf(config.streamKeyId?.toLowerCase() ?? "")]
				: temporary;
		if (!binding) return { state: "manual" };
		paired.push(binding);
	}
	return { state: "ready", bindings: paired };
}
