import {
	DEFAULT_BRANDING_SETTINGS,
	encodingPlanSchema,
	liveChannelPlanSchema,
	liveOriginPlaybackSchema,
	providerHeartbeatEvents,
	summarizeRunHeartbeats,
} from "@bitovp/core";
import { z } from "zod";
import type {
	HeartbeatLogResponse,
	HeartbeatLogRow,
} from "@/app/api/live-channels/[id]/runs/[runId]/heartbeats/route";
import { deliveryTerms, liveDeliveryFilter } from "@/lib/live-delivery";
import { createDemoFeederRoutes } from "./feeder-routes";
import { createDemoFileQcRoutes } from "./file-qc-routes";
import {
	DEMO_ACCOUNT_ID,
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_LIVE_CHANNEL_ID,
	DEMO_ORGANIZATION_ID,
	DEMO_STORAGE_ID,
	DEMO_USER_ID,
	DEMO_VMAF_JOB_ID,
	DEMO_VOD_JOB_ID,
	DEMO_VOD_SAMPLE_KEY,
	type DemoRecord,
	demoAccount,
	demoChannels,
	demoCredentials,
	demoHealth,
	demoHeartbeatHistory,
	demoJobs,
	demoSession,
	demoUsage,
	demoVmafReport,
	heartbeatRaw,
	initialDemoRunId,
	liveRecord,
	vodRecord,
} from "./fixtures";
import { createDemoLibraryRoutes } from "./library-routes";
import { createDemoVodInputRoutes } from "./vod-input-routes";

export const DEMO_STORAGE_KEY = "bitovp.pages-demo.v2";
export const DEMO_LIMITATION_EVENT = "bitovp:demo-limitation";
const MAX_RECORDS = 25;
const MAX_STORED_CHARACTERS = 800_000;
const MAX_REQUEST_CHARACTERS = 160_000;
const SIMULATED_START_MS = 1_200;
const SIMULATED_VOD_FINISH_MS = 8_000;
const SIMULATED_HEARTBEAT_MS = 30_000;
const MAX_HEARTBEAT_LOG_ROWS = 200;
const MAX_ARCHIVED_RUNS = 5;
const DEMO_LIMITATION =
	"This operation is not available in the browser demo. No cloud request was sent.";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
// The demo keeps only fictitious, session-local metadata. No reveal route.
const keyPage = z.strictObject({
	bitmovinAccountId: z.literal(DEMO_ACCOUNT_ID),
	type: z.literal("RESERVED"),
	limit: z.coerce.number().int().min(1).max(100).default(20),
	offset: z.coerce.number().int().nonnegative().default(0),
});
const keyRequest = z.discriminatedUnion("mode", [
	z.strictObject({
		mode: z.literal("inspectForLive"),
		bitmovinAccountId: z.literal(DEMO_ACCOUNT_ID),
		streamKeyId: z.uuid(),
	}),
	z.strictObject({
		mode: z.literal("reserveForLive"),
		bitmovinAccountId: z.literal(DEMO_ACCOUNT_ID),
		name: z
			.string()
			.max(256)
			.regex(/^[^\p{Cc}]+$/u)
			.trim()
			.min(1),
	}),
]);
function demoStreamKey(name: string, assigned = false) {
	return {
		id: crypto.randomUUID(),
		name,
		type: "RESERVED",
		status: assigned ? "ASSIGNED" : "UNASSIGNED",
		...(assigned && { assignedEncodingId: crypto.randomUUID() }),
	};
}

const storedTime = z.number().finite().nonnegative();
const runSchema = z.strictObject({
	id: z.uuid(),
	seq: z.number().int().positive(),
	createdAt: storedTime,
	runningSince: storedTime,
	endedAt: storedTime.optional(),
});
const entrySchema = z.strictObject({
	id: z.uuid(),
	kind: z.enum(["vod", "live"]),
	plan: z.unknown(),
	originPlayback: liveOriginPlaybackSchema.optional(),
	createdAt: storedTime,
	status: z.enum(["AUTO", "FINISHED", "CANCELED", "RUNNING", "STOPPED"]),
	requestKey: z.string().min(1).max(200).optional(),
	generation: z.number().int().nonnegative().max(1000).optional(),
	runCreatedAt: storedTime.optional(),
	runEndedAt: storedTime.optional(),
	run: runSchema.optional(),
	archivedRuns: z
		.array(runSchema.extend({ endedAt: storedTime }))
		.max(MAX_ARCHIVED_RUNS)
		.optional(),
});
const originEdit = z.strictObject({
	originPlayback: liveOriginPlaybackSchema,
	previousOriginPlayback: liveOriginPlaybackSchema,
});
const stateSchema = z.strictObject({
	version: z.literal(2),
	entries: z.array(entrySchema).max(MAX_RECORDS),
});
type Entry = z.infer<typeof entrySchema>;
type State = z.infer<typeof stateSchema>;
type DemoRun = z.infer<typeof runSchema>;
type HeartbeatSnapshot = {
	firstIndex: number;
	endedAt: string | null;
	rows: HeartbeatLogRow[];
	summary: HeartbeatLogResponse["run"]["summary"];
};
const heartbeatLogQuerySchema = z
	.object({
		from: z.iso.datetime({ offset: true }).optional(),
		to: z.iso.datetime({ offset: true }).optional(),
		cursor: z.uuid().optional(),
		limit: z.coerce.number().int().min(1).max(500).default(200),
	})
	.refine(
		(query) =>
			!query.from ||
			!query.to ||
			Date.parse(query.from) <= Date.parse(query.to),
	);

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: {
			"content-type": "application/json",
			"cache-control": "no-store",
			"x-bitovp-demo": "simulated",
		},
	});
}

function error(status: number, message = DEMO_LIMITATION) {
	return json({ error: message }, status);
}

class DemoRequestError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** The demo accepts plans, not credentials, headers, or signed playback URLs. */
function containsSecret(value: unknown, depth = 0): boolean {
	if (depth > 60) return true;
	if (typeof value === "string") {
		return /\bBearer\s+|:\/\/[^/\s]*@|[?&](?:x-amz-|x-goog-|sig=|token=|key=)/i.test(
			value,
		);
	}
	if (Array.isArray(value))
		return value.some((item) => containsSecret(item, depth + 1));
	if (!value || typeof value !== "object") return false;
	return Object.entries(value).some(
		([key, item]) =>
			(/(?:password|passphrase|secret|apiKey|accessKeyId|authorization|licenseKey|serviceAccountJson)$/i.test(
				key,
			) &&
				item !== "" &&
				item !== undefined &&
				item !== null) ||
			containsSecret(item, depth + 1),
	);
}

function parsePlan(kind: Entry["kind"], value: unknown) {
	if (containsSecret(value))
		throw new DemoRequestError(
			400,
			"Use sample references in the demo. Credentials and signed URLs are not accepted or stored.",
		);
	const parsed =
		kind === "vod"
			? encodingPlanSchema.safeParse(value)
			: liveChannelPlanSchema.safeParse(value);
	if (!parsed.success)
		throw new DemoRequestError(
			400,
			"The demo plan does not pass the application's plan validation.",
		);
	return parsed.data;
}

function initialState(now: number): State {
	return {
		version: 2,
		entries: [
			...demoJobs(now).map(
				(row): Entry => ({
					id: String(row.id),
					kind: "vod",
					plan: row.plan,
					createdAt: Date.parse(String(row.createdAt)),
					status: "FINISHED",
				}),
			),
			...demoChannels(now).map((row): Entry => {
				const endedAt = (row.currentRun as DemoRecord).endedAt;
				return {
					id: String(row.id),
					kind: "live",
					plan: row.plan,
					createdAt: Date.parse(String(row.createdAt)),
					status: row.status === "RUNNING" ? "RUNNING" : "STOPPED",
					...(typeof endedAt === "string"
						? { runEndedAt: Date.parse(endedAt) }
						: {}),
				};
			}),
		],
	};
}

function restore(storage: Store | undefined, now: number): State {
	try {
		storage?.removeItem("bitovp.pages-demo.v1");
		const raw = storage?.getItem(DEMO_STORAGE_KEY);
		if (!raw) return initialState(now);
		if (raw.length > MAX_STORED_CHARACTERS)
			throw new Error("Oversized demo state");
		const state = stateSchema.parse(JSON.parse(raw));
		if (
			new Set(state.entries.map((entry) => entry.id)).size !==
			state.entries.length
		)
			throw new Error("Duplicate demo IDs");
		const runIds = new Set<string>();
		for (const entry of state.entries) {
			if (
				entry.createdAt > now + 60_000 ||
				(entry.runCreatedAt ?? entry.createdAt) > now + 60_000 ||
				(entry.runEndedAt ?? now) > now + 60_000 ||
				now - entry.createdAt > 7 * 86_400_000
			)
				throw new Error("Expired demo state");
			entry.plan = parsePlan(entry.kind, entry.plan);
			if (entry.kind === "live") {
				const runs = [currentDemoRun(entry), ...(entry.archivedRuns ?? [])];
				let previousSeq = Infinity;
				for (const run of runs) {
					if (
						runIds.has(run.id) ||
						run.seq >= previousSeq ||
						Math.max(run.createdAt, run.runningSince, run.endedAt ?? 0) >
							now + 60_000
					)
						throw new Error("Invalid demo run history");
					runIds.add(run.id);
					previousSeq = run.seq;
				}
			}
		}
		return state;
	} catch {
		try {
			storage?.removeItem(DEMO_STORAGE_KEY);
		} catch {
			/* Storage may be unavailable. */
		}
		return initialState(now);
	}
}

function simulatedLiveStatus(entry: Entry, now: number) {
	if (entry.status !== "AUTO") return entry.status;
	return now - entry.createdAt < SIMULATED_START_MS
		? "PROVISIONING"
		: "RUNNING";
}

function currentDemoRun(entry: Entry): DemoRun {
	if (entry.run) return entry.run;
	const createdAt = entry.runCreatedAt ?? entry.createdAt;
	// Saved state from before separate run ids retains its existing URL and clock.
	return {
		id: initialDemoRunId(entry.id),
		seq: 1,
		createdAt,
		runningSince: entry.runCreatedAt ?? entry.createdAt + SIMULATED_START_MS,
		...(entry.status === "STOPPED"
			? { endedAt: Math.max(createdAt, entry.runEndedAt ?? createdAt) }
			: {}),
	};
}

function simulatedObservationTime(run: DemoRun, now: number) {
	return Math.max(run.createdAt, run.endedAt ?? now);
}

function demoRunRecord(entry: Entry, run: DemoRun, now: number) {
	return liveRecord(
		entry.id,
		entry.plan,
		simulatedObservationTime(run, now),
		run.endedAt === undefined ? simulatedLiveStatus(entry, now) : "STOPPED",
		run,
	);
}

function record(entry: Entry, now: number, activeFeeders = 0): DemoRecord {
	const elapsed = now - entry.createdAt;
	if (entry.kind === "vod") {
		const status =
			entry.status === "AUTO"
				? elapsed < SIMULATED_START_MS
					? "QUEUED"
					: elapsed < SIMULATED_VOD_FINISH_MS
						? "RUNNING"
						: "FINISHED"
				: entry.status;
		const row = vodRecord(
			entry.id,
			entry.plan,
			entry.createdAt + 60_000,
			status,
		);
		row.updatedAt = new Date(now).toISOString();
		if (status === "FINISHED")
			row.finishedAt = new Date(
				entry.createdAt + SIMULATED_VOD_FINISH_MS,
			).toISOString();
		return row;
	}
	const row = demoRunRecord(entry, currentDemoRun(entry), now);
	row.serverNow = new Date(now).toISOString();
	// External playback stays disabled in Pages. Supply the edited values for display and copies only.
	if (entry.originPlayback)
		row.plan = {
			...(row.plan as DemoRecord),
			originPlayback: entry.originPlayback,
		};
	row.liveEffectFenceVersion = entry.generation ?? 0;
	row.createdAt = new Date(entry.createdAt).toISOString();
	const health = row.health as DemoRecord;
	health.activeFeeders = activeFeeders;
	return row;
}

function utcDay(now: number) {
	return new Date(now).toISOString().slice(0, 10);
}

/** Pure factory keeps the transport independently testable without a running server. */
export function createDemoTransport(
	options: {
		storage?: Store;
		now?: () => number;
		origin?: string;
		assetBase?: string;
		assetFetch?: typeof fetch;
	} = {},
) {
	const now = options.now ?? Date.now;
	const origin =
		options.origin ?? globalThis.location?.origin ?? "https://demo.invalid";
	const assetBase = options.assetBase ?? "/bitovp/";
	let state = restore(options.storage, now());
	const templates: DemoRecord[] = [];
	const initialKeys = [
		demoStreamKey("Demo primary"),
		demoStreamKey("Demo backup"),
		demoStreamKey("Demo event", true),
	];
	const streamKeys = [...initialKeys];
	const deletedReports = new Set<string>();
	const heartbeatSnapshots = new Map<string, HeartbeatSnapshot>();
	const activityListeners = new Set<
		ReadableStreamDefaultController<Uint8Array>
	>();
	const transitionTimers = new Set<ReturnType<typeof setTimeout>>();
	let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
	const encoder = new TextEncoder();

	function clearTransitions() {
		for (const timer of transitionTimers) clearTimeout(timer);
		transitionTimers.clear();
	}

	function publishActivity(
		area: Entry["kind"] | "library" | "qc",
		channelId?: string,
		kind: "channel" | "heartbeat" = "channel",
		runId?: string,
	) {
		const change = channelId ? { area, kind, channelId, runId } : { area };
		const frame = encoder.encode(
			`event: change\ndata: ${JSON.stringify(change)}\n\n`,
		);
		for (const listener of activityListeners) listener.enqueue(frame);
	}

	function runningLiveEntries() {
		const time = now();
		return state.entries.filter(
			(entry) =>
				entry.kind === "live" && simulatedLiveStatus(entry, time) === "RUNNING",
		);
	}

	function reconcileHeartbeats() {
		if (!activityListeners.size || !runningLiveEntries().length) {
			clearTimeout(heartbeatTimer);
			heartbeatTimer = undefined;
			return;
		}
		if (heartbeatTimer !== undefined) return;
		// The Pages fixture generates local observations at the demo cadence.
		heartbeatTimer = setTimeout(() => {
			heartbeatTimer = undefined;
			for (const entry of runningLiveEntries())
				publishActivity(
					"live",
					entry.id,
					"heartbeat",
					currentDemoRun(entry).id,
				);
			reconcileHeartbeats();
		}, SIMULATED_HEARTBEAT_MS);
	}

	function scheduleTransitions(entry: Entry) {
		if (!activityListeners.size || entry.status !== "AUTO") return;
		const transitions =
			entry.kind === "vod"
				? [SIMULATED_START_MS, SIMULATED_VOD_FINISH_MS]
				: [SIMULATED_START_MS];
		for (const transition of transitions) {
			const delay = entry.createdAt + transition - now();
			if (delay <= 0) continue;
			const timer = setTimeout(() => {
				transitionTimers.delete(timer);
				if (entry.status !== "AUTO" || !state.entries.includes(entry)) return;
				publishActivity(
					entry.kind,
					entry.kind === "live" ? entry.id : undefined,
				);
				if (entry.kind === "live") reconcileHeartbeats();
			}, delay);
			transitionTimers.add(timer);
		}
	}

	function openActivity(signal: AbortSignal) {
		let release: () => void;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				if (signal.aborted) {
					controller.close();
					return;
				}
				const abort = () => {
					release();
					controller.close();
				};
				release = () => {
					signal.removeEventListener("abort", abort);
					activityListeners.delete(controller);
					if (!activityListeners.size) clearTransitions();
					reconcileHeartbeats();
				};
				signal.addEventListener("abort", abort, { once: true });
				activityListeners.add(controller);
				controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
				if (activityListeners.size === 1)
					for (const entry of state.entries) scheduleTransitions(entry);
				reconcileHeartbeats();
			},
			cancel() {
				release?.();
			},
		});
		return new Response(stream, {
			headers: { "Content-Type": "text/event-stream" },
		});
	}

	const demoRouteOptions = { json, readBody: body, now };
	const feeders = createDemoFeederRoutes({
		...demoRouteOptions,
		findChannel: (id) => {
			const entry = state.entries.find(
				(item) => item.kind === "live" && item.id === id,
			);
			return entry ? record(entry, now()) : undefined;
		},
	});
	const demoRoutes = [
		feeders,
		createDemoFileQcRoutes(demoRouteOptions),
		createDemoVodInputRoutes(demoRouteOptions),
		createDemoLibraryRoutes(demoRouteOptions),
	];

	function persist() {
		const serialized = JSON.stringify(state);
		if (serialized.length > MAX_STORED_CHARACTERS)
			throw new DemoRequestError(
				413,
				"The demo's local data limit was reached. Reset the demo to continue.",
			);
		try {
			options.storage?.setItem(DEMO_STORAGE_KEY, serialized);
		} catch {
			/* In-memory exploration still works without storage. */
		}
	}

	function find(id: string, kind: Entry["kind"]) {
		const entry = state.entries.find(
			(item) => item.id === id && item.kind === kind,
		);
		if (!entry)
			throw new DemoRequestError(
				404,
				"This demo record was not found. Reset the demo to restore the samples.",
			);
		return entry;
	}

	function liveAction(id: string, action: unknown) {
		const entry = find(id, "live");
		const latest = currentDemoRun(entry);
		const timestamp = now();
		const observedAt = simulatedObservationTime(latest, timestamp);
		const updated = { ...entry, run: latest };
		let evicted: string | undefined;
		switch (action) {
			case "stop":
				updated.status = "STOPPED";
				updated.run = { ...latest, endedAt: observedAt };
				break;
			case "start": {
				if (latest.endedAt === undefined)
					return error(
						409,
						"Stop the current demo run before starting a new one.",
					);
				const archive = [
					{ ...latest, endedAt: latest.endedAt },
					...(entry.archivedRuns ?? []),
				];
				evicted = archive[MAX_ARCHIVED_RUNS]?.id;
				updated.archivedRuns = archive.slice(0, MAX_ARCHIVED_RUNS);
				const createdAt = Math.max(observedAt, timestamp);
				updated.run = {
					id: crypto.randomUUID(),
					seq: latest.seq + 1,
					createdAt,
					runningSince: createdAt,
				};
				updated.status = "RUNNING";
				break;
			}
			case "restart":
				if (
					latest.endedAt !== undefined ||
					simulatedLiveStatus(entry, timestamp) !== "RUNNING"
				)
					return error(
						409,
						"Restart is available during a running demo broadcast. Use Start for a new broadcast.",
					);
				updated.run = {
					...latest,
					runningSince: Math.max(latest.runningSince, observedAt),
				};
				updated.status = "RUNNING";
				break;
			default:
				return error(501);
		}
		if (action !== "stop")
			updated.generation = Math.min(1000, (entry.generation ?? 0) + 1);
		delete updated.runCreatedAt;
		delete updated.runEndedAt;
		const previous = state;
		state = {
			...state,
			entries: state.entries.map((item) => (item === entry ? updated : item)),
		};
		try {
			persist();
		} catch (err) {
			state = previous;
			throw err;
		}
		if (evicted) heartbeatSnapshots.delete(evicted);
		feeders.stopChannel(id);
		publishActivity("live", id);
		reconcileHeartbeats();
		return json({ ok: true, id, simulated: true });
	}

	async function heartbeatSampleId(runId: string, index: number) {
		// A run-qualified UUID stays usable as a cursor across Pages reloads.
		const hash = await crypto.subtle.digest(
			"SHA-256",
			encoder.encode(`bitovp:demo-heartbeat:${runId}:${index}`),
		);
		const bytes = new Uint8Array(hash, 0, 16);
		bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
		bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
		const hex = Array.from(bytes, (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	}

	async function heartbeatLog(
		entry: Entry,
		run: DemoRun,
		url: URL,
		timestamp: number,
	): Promise<Response> {
		const parsed = heartbeatLogQuerySchema.safeParse({
			from: url.searchParams.get("from") ?? undefined,
			to: url.searchParams.get("to") ?? undefined,
			cursor: url.searchParams.get("cursor") ?? undefined,
			limit: url.searchParams.get("limit") ?? undefined,
		});
		if (!parsed.success) return error(400, "Invalid demo Heartbeat log query.");
		const { from, to, cursor, limit } = parsed.data;
		const start = run.createdAt;
		const end = simulatedObservationTime(run, timestamp);
		const endedAt =
			run.endedAt === undefined ? null : new Date(end).toISOString();
		const count =
			Math.floor(Math.max(0, end - start) / SIMULATED_HEARTBEAT_MS) + 1;
		const firstIndex = Math.max(0, count - MAX_HEARTBEAT_LOG_ROWS);
		const size = count - firstIndex;
		const retained = heartbeatSnapshots.get(run.id);
		let snapshot = retained;
		if (
			!snapshot ||
			snapshot.firstIndex !== firstIndex ||
			snapshot.rows.length !== size ||
			snapshot.endedAt !== endedAt
		) {
			const rows = await Promise.all(
				Array.from({ length: size }, async (_, offset) => {
					const index = firstIndex + offset;
					const existing = retained
						? retained.rows[index - retained.firstIndex]
						: undefined;
					if (existing) return existing;
					const at = start + index * SIMULATED_HEARTBEAT_MS;
					return {
						id: await heartbeatSampleId(run.id, index),
						at: new Date(at).toISOString(),
						raw: heartbeatRaw(at, true, start),
						deltas: {
							droppedPacketsVideo: index === 12 ? 2 : 0,
							droppedPacketsAudio: 0,
							corruptPacketsVideo: 0,
							corruptPacketsAudio: 0,
						},
					};
				}),
			);
			snapshot = {
				firstIndex,
				endedAt,
				rows,
				summary:
					endedAt === null
						? null
						: summarizeRunHeartbeats(rows, {
								computedAt: endedAt,
								rowsPruned: firstIndex > 0,
							}),
			};
			if (
				state.entries.includes(entry) &&
				heartbeatSnapshots.get(run.id) === retained
			)
				heartbeatSnapshots.set(run.id, snapshot);
		}
		const filtered = snapshot.rows.filter(
			(sample) =>
				(!from || Date.parse(sample.at) >= Date.parse(from)) &&
				(!to || Date.parse(sample.at) <= Date.parse(to)),
		);
		const cursorIndex = cursor
			? filtered.findIndex((sample) => sample.id === cursor)
			: -1;
		if (cursor && cursorIndex === -1)
			return error(
				400,
				"The demo Heartbeat cursor does not belong to this run and time window.",
			);
		const offset = cursorIndex + 1;
		const rows = filtered.slice(offset, offset + limit);
		const response: HeartbeatLogResponse = {
			run: {
				id: run.id,
				seq: run.seq,
				status:
					endedAt === null ? simulatedLiveStatus(entry, timestamp) : "STOPPED",
				createdAt: new Date(start).toISOString(),
				endedAt,
				summary: snapshot.summary,
			},
			rows,
			...(filtered.length > offset + limit
				? { nextCursor: rows.at(-1)?.id }
				: {}),
			...(!cursor
				? { latestEvents: providerHeartbeatEvents(snapshot.rows.at(-1)?.raw) }
				: {}),
		};
		return json(response);
	}

	function create(kind: Entry["kind"], raw: unknown, requestKey?: string) {
		const plan = parsePlan(kind, raw);
		if (requestKey) {
			const prior = state.entries.find(
				(entry) => entry.requestKey === requestKey && entry.kind === kind,
			);
			if (prior) {
				if (JSON.stringify(prior.plan) !== JSON.stringify(plan))
					throw new DemoRequestError(
						409,
						"This demo request key already belongs to another plan.",
					);
				return { id: prior.id };
			}
		}
		if (state.entries.length >= MAX_RECORDS)
			throw new DemoRequestError(
				409,
				"The demo holds up to 20 new jobs and channels. Reset it to continue.",
			);
		const entry: Entry = {
			id: crypto.randomUUID(),
			kind,
			plan,
			createdAt: now(),
			status: "AUTO",
			...(requestKey ? { requestKey } : {}),
		};
		const next = { ...state, entries: [entry, ...state.entries] };
		if (JSON.stringify(next).length > MAX_STORED_CHARACTERS)
			throw new DemoRequestError(
				413,
				"The demo's local data limit was reached. Reset it to continue.",
			);
		state = next;
		persist();
		publishActivity(entry.kind, entry.kind === "live" ? entry.id : undefined);
		scheduleTransitions(entry);
		return { id: entry.id };
	}

	async function body(request: Request): Promise<DemoRecord> {
		const text = await request.text();
		if (text.length > MAX_REQUEST_CHARACTERS)
			throw new DemoRequestError(
				413,
				"This plan is too large for the browser demo.",
			);
		try {
			const value: unknown = JSON.parse(text);
			if (!value || typeof value !== "object" || Array.isArray(value))
				throw new Error("Not an object");
			return value as DemoRecord;
		} catch {
			throw new DemoRequestError(
				400,
				"The demo request must contain a JSON object.",
			);
		}
	}

	async function route(request: Request, url: URL): Promise<Response> {
		const path = url.pathname.replace(/\/$/, "");
		const method = request.method;
		const get = method === "GET";
		const timestamp = now();
		if (get && path === "/api/activity") return openActivity(request.signal);
		const page = (items: unknown[]) =>
			json({
				items,
				totalCount: items.length,
				offset: 0,
				limit: 100,
				serverNow: new Date(timestamp).toISOString(),
			});
		for (const handler of demoRoutes) {
			const response = await handler.route(request, url);
			if (response) return response;
		}
		if (get && path === "/api/auth/session") return json(demoSession);
		if (get && path === "/api/settings/branding")
			return json({ ...DEFAULT_BRANDING_SETTINGS, displayName: "bitovp demo" });
		if (get && path === "/api/bitmovin-accounts")
			return json([demoAccount(timestamp)]);
		if (get && path === `/api/bitmovin-accounts/${DEMO_ACCOUNT_ID}`)
			return json(demoAccount(timestamp));
		if (path === "/api/live/stream-keys" && get) {
			const query = keyPage.safeParse(Object.fromEntries(url.searchParams));
			if (!query.success) return error(400);
			const { limit, offset } = query.data;
			return json({
				items: streamKeys.slice(offset, offset + limit),
				totalCount: streamKeys.length,
				limit,
				offset,
			});
		}
		if (path === "/api/live/stream-keys" && method === "POST") {
			const parsed = keyRequest.safeParse(await body(request));
			if (!parsed.success) return error(400);
			const data = parsed.data;
			if (data.mode === "inspectForLive") {
				const key = streamKeys.find((key) => key.id === data.streamKeyId);
				return key ? json(key) : error(404);
			}
			if (containsSecret(data.name)) return error(400);
			const key = demoStreamKey(data.name);
			streamKeys.unshift(key);
			return json(key, 201);
		}
		if (get && path === "/api/credentials")
			return json(demoCredentials(timestamp));
		const storage =
			/^\/api\/credentials\/([^/]+)\/storage\/(buckets|objects)$/.exec(path);
		if (
			get &&
			storage &&
			(storage[1] === DEMO_STORAGE_ID || storage[1] === DEMO_GENERIC_S3_ID)
		) {
			if (storage[2] === "buckets") return json({ buckets: [DEMO_BUCKET] });
			const prefix = url.searchParams.get("prefix") ?? "";
			const keys = [DEMO_VOD_SAMPLE_KEY, "encodings/", "live/studio/"];
			const prefixes = [
				...new Set(
					keys
						.filter((key) => key.startsWith(prefix))
						.map((key) => {
							const next = key.indexOf("/", prefix.length);
							return next >= 0 ? key.slice(0, next + 1) : "";
						})
						.filter(Boolean),
				),
			];
			return json({
				prefixes,
				objects: keys
					.filter(
						(key) =>
							!key.endsWith("/") &&
							key.startsWith(prefix) &&
							!key.slice(prefix.length).includes("/"),
					)
					.map((key) => ({
						key,
						size: 3_200_000,
						lastModified: new Date(timestamp - 86_400_000).toISOString(),
					})),
			});
		}
		if (get && path === "/api/storage-presets")
			return json([
				{
					id: "demo-input",
					name: "Sample input",
					credentialId: DEMO_STORAGE_ID,
					bucket: DEMO_BUCKET,
					prefix: "samples/",
					role: "INPUT",
				},
				{
					id: "demo-output",
					name: "Demo output",
					credentialId: DEMO_STORAGE_ID,
					bucket: DEMO_BUCKET,
					prefix: "encodings/",
					role: "OUTPUT",
				},
			]);
		if (get && path === "/api/dashboard/usage") {
			const from =
				url.searchParams.get("from") ?? utcDay(timestamp - 29 * 86_400_000);
			const to = url.searchParams.get("to") ?? utcDay(timestamp);
			if (
				!/^\d{4}-\d{2}-\d{2}$/.test(from) ||
				!/^\d{4}-\d{2}-\d{2}$/.test(to) ||
				!Number.isFinite(Date.parse(from)) ||
				!Number.isFinite(Date.parse(to)) ||
				from > to ||
				Date.parse(to) - Date.parse(from) >= 366 * 86_400_000
			)
				return error(400, "Select a demo range of up to one year.");
			const series = demoUsage(from, to, timestamp);
			const label = url.searchParams.get("label");
			return label
				? json({
						scope: "LABEL",
						account: { id: DEMO_ACCOUNT_ID, label: "Demo account (simulated)" },
						label,
						from,
						to,
						days: series.days.map((day) => ({
							date: day.date,
							billableEncodingMinutes: day.VOD.billableEncodingMinutes / 2,
							bytesEncoded: day.VOD.bytesEncoded / 2,
							billableEgressBytes: day.VOD.bytesEgress / 2,
						})),
						totals: {
							billableEncodingMinutes:
								series.totals.VOD.billableEncodingMinutes / 2,
							bytesEncoded: series.totals.VOD.bytesEncoded / 2,
							billableEgressBytes: series.totals.VOD.bytesEgress / 2,
						},
						breakdown: [
							{
								codec: "H264",
								resolution: "HD",
								billableMinutes: series.totals.VOD.billableEncodingMinutes / 2,
							},
						],
						coverage: { missingDays: 0 },
						refreshedAt: new Date(timestamp).toISOString(),
					})
				: json(series);
		}
		if (get && path === "/api/dashboard/usage/labels")
			return json({
				labels: ["demo", "Big Buck Bunny"],
				totalCount: 2,
				offset: 0,
				nextOffset: null,
				readAt: new Date(timestamp).toISOString(),
				source: "CACHE",
			});
		if (path === "/api/dashboard/usage/backfill" && (get || method === "POST"))
			return json({ job: null });
		if (get && path === "/api/vmaf-compute-profiles") return page([]);
		if (get && path === "/api/infrastructure/infrastructures")
			return json({ items: [], skipped: [] });
		if (
			get &&
			[
				"/api/infrastructure/static-ips",
				"/api/infrastructure/prewarmed-pools",
				"/api/live/inputs",
				"/api/live/stream-keys",
			].includes(path)
		)
			return page([]);
		if (get && path === "/api/storage-inspections")
			return json({ items: [], latest: null });
		if (get && path === "/api/sample-presets") return json([]);
		if (get && path.startsWith("/api/sample-presets/")) {
			const { samplePresetPlan } = await import("@bitovp/core/presets");
			const plan = samplePresetPlan(
				decodeURIComponent(path.slice("/api/sample-presets/".length)),
			);
			return plan
				? json(plan)
				: error(404, "This sample preset was not found.");
		}
		if (path === "/api/presets" && get) return json(templates);
		if (path === "/api/presets" && method === "POST") {
			const input = await body(request);
			if (templates.length >= 10)
				return error(409, "The demo holds up to ten templates per visit.");
			const raw = input.plan ?? input.body;
			const kind =
				input.kind === "LIVE" ||
				(raw && typeof raw === "object" && "liveInput" in raw)
					? "live"
					: "vod";
			const plan = parsePlan(kind, raw);
			const template = {
				id: crypto.randomUUID(),
				name:
					typeof input.name === "string"
						? input.name.slice(0, 120)
						: "Demo template",
				kind: kind.toUpperCase(),
				body: plan,
				revision: 1,
				createdAt: new Date(timestamp).toISOString(),
				updatedAt: new Date(timestamp).toISOString(),
			};
			templates.push(template);
			return json(template, 201);
		}
		if (get && path.startsWith("/api/presets/")) {
			const template = templates.find((item) => item.id === path.split("/")[3]);
			return template
				? json(template)
				: error(404, "This demo template was not found.");
		}
		if (get && path === "/api/vmaf-jobs") {
			const { results, ...report } = demoVmafReport(timestamp);
			const encodingId = url.searchParams.get("encodingJobId");
			return page(
				!deletedReports.has(report.id) &&
					(!encodingId || encodingId === report.encodingJobId)
					? [
							{
								...report,
								renditionMeans: results.map((result) => ({
									label: result.renditionRef.label,
									mean: result.pooled.mean,
								})),
								renditionBanding: results.map(({ renditionRef, pooled }) => ({
									label: renditionRef.label,
									mean: pooled.banding.mean,
									max: pooled.banding.max,
								})),
							},
						]
					: [],
			);
		}
		if (path.startsWith("/api/vmaf-jobs/")) {
			const id = path.split("/")[3];
			if (id !== DEMO_VMAF_JOB_ID || deletedReports.has(id))
				return error(404, "This demo report was not found.");
			if (get && path === `/api/vmaf-jobs/${id}`)
				return json(demoVmafReport(timestamp));
			if (method === "DELETE" && path === `/api/vmaf-jobs/${id}`) {
				deletedReports.add(id);
				return new Response(null, { status: 204 });
			}
			if (get && path.endsWith("/export")) {
				const report = demoVmafReport(timestamp);
				if (url.searchParams.get("format") === "csv")
					return new Response(
						`Illustrative demo scores; not measured results\nheight,bitrate,mean\n${report.results.map((result) => `${result.renditionRef.height},${result.renditionRef.bitrate},${result.pooled.mean}`).join("\n")}\n`,
						{ headers: { "content-type": "text/csv" } },
					);
				return json({ illustrative: true, ...report });
			}
		}

		const resource = path.match(
			/^\/api\/(encoding-jobs|live-channels)(?:\/([^/]+))?(?:\/(.*))?$/,
		);
		if (resource) {
			const kind = resource[1] === "encoding-jobs" ? "vod" : "live";
			const id = resource[2];
			const suffix = resource[3];
			if (!id && get) {
				const delivery =
					kind === "live"
						? liveDeliveryFilter(url.searchParams.get("delivery"))
						: undefined;
				const criteria = delivery && deliveryTerms(delivery);
				let items = state.entries
					.filter((entry) => entry.kind === kind)
					.filter(({ plan }) => {
						if (!criteria) return true;
						const parsed = liveChannelPlanSchema.safeParse(plan);
						if (!parsed.success) return false;
						return criteria.terms[criteria.match](({ field, entry }) =>
							parsed.data[field].some((row) =>
								Object.entries(entry).every(
									([key, value]) => Reflect.get(row, key) === value,
								),
							),
						);
					})
					.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
					.map((entry) =>
						record(
							entry,
							timestamp,
							kind === "live" ? feeders.activeCount(entry.id) : 0,
						),
					);
				const status = url.searchParams.get("status");
				const query = url.searchParams.get("q")?.toLowerCase();
				if (status) items = items.filter((item) => item.status === status);
				if (query)
					items = items.filter((item) =>
						String(item.name).toLowerCase().includes(query),
					);
				return page(items);
			}
			if (!id && method === "POST") {
				const input = await body(request);
				if (
					kind === "live" &&
					input.schedule !== undefined &&
					input.schedule !== null
				)
					return error(
						501,
						"Live schedules are not simulated in the browser demo. Turn off Schedule actions to create a demo channel. No channel was created and no cloud request was sent.",
					);
				return json(
					create(
						kind,
						input.plan,
						request.headers.get("Idempotency-Key") ?? undefined,
					),
					201,
				);
			}
			if (!id) return error(405);
			const entry = find(id, kind);
			const row = record(
				entry,
				timestamp,
				kind === "live" ? feeders.activeCount(id) : 0,
			);
			if (!suffix && get) return json(row);
			if (!suffix && method === "DELETE") {
				if (
					["QUEUED", "RUNNING", "PROVISIONING", "STOPPING"].includes(
						String(row.status),
					)
				)
					return error(409, "Stop this simulated record before deleting it.");
				state.entries = state.entries.filter((item) => item !== entry);
				if (kind === "live") {
					for (const run of [
						currentDemoRun(entry),
						...(entry.archivedRuns ?? []),
					])
						heartbeatSnapshots.delete(run.id);
					feeders.deleteChannel(id);
				}
				persist();
				return new Response(null, { status: 204 });
			}
			if (!suffix && method === "PATCH" && kind === "live") {
				const input = await body(request);
				if ("originPlayback" in input || "previousOriginPlayback" in input) {
					const parsed = originEdit.safeParse(input);
					if (!parsed.success)
						return error(400, "Invalid origin playback URLs.");
					const previous = parsed.data.previousOriginPlayback;
					const plan = liveChannelPlanSchema.parse(entry.plan);
					if (
						plan.outputs.some((output) => output.kind === "MOQ") ||
						plan.start.aiSceneAnalysisLive
					)
						return error(
							409,
							"Origin playback URLs require a standard HLS or DASH preview.",
						);
					const current = entry.originPlayback ?? plan.originPlayback ?? {};
					if (previous.hls !== current.hls || previous.dash !== current.dash)
						return error(409, "Origin playback URLs have changed");
					const before = entry.originPlayback;
					entry.originPlayback = parsed.data.originPlayback;
					try {
						persist();
					} catch (err) {
						entry.originPlayback = before;
						throw err;
					}
					return json({ id, originPlayback: entry.originPlayback });
				}
				return error(
					501,
					"Runtime caps are not simulated in the browser demo. No limit was saved and no cloud request was sent.",
				);
			}
			if (kind === "vod") {
				if (suffix === "analysis" && get)
					return json({ enabled: false, source: null });
				if (suffix === "re-run-as-new" && method === "POST")
					return json(create("vod", entry.plan), 201);
				if (suffix === "cancel" && method === "POST") {
					entry.status = "CANCELED";
					persist();
					return json({ ok: true });
				}
			}
			if (kind === "live") {
				if (suffix === "actions" && method === "POST")
					return liveAction(id, (await body(request)).action);
				const latest = currentDemoRun(entry);
				const runs = [latest, ...(entry.archivedRuns ?? [])];
				const monitoringPath = suffix?.match(
					/^runs\/([^/]+)\/(heartbeats|health|heartbeat-receipts)$/,
				);
				if (monitoringPath && get) {
					const selected = runs.find((run) => run.id === monitoringPath[1]);
					if (!selected)
						return error(404, "This run was not found on the demo channel.");
					if (monitoringPath[2] === "heartbeats")
						return heartbeatLog(entry, selected, url, timestamp);
					if (monitoringPath[2] === "health")
						return json(
							demoHealth(
								selected === latest
									? row
									: demoRunRecord(entry, selected, timestamp),
								simulatedObservationTime(selected, timestamp),
							),
						);
					return json({ items: [], truncated: false });
				}
				if (suffix === "alerts" && get) return json({ open: [], history: [] });
				if (suffix === "runs" && get)
					return json({
						runs: runs.map((run) =>
							run === latest
								? row.currentRun
								: demoRunRecord(entry, run, timestamp).currentRun,
						),
					});
				if (suffix === "heartbeats" && get) {
					const runId = url.searchParams.get("runId");
					if (runId && !z.uuid().safeParse(runId).success)
						return error(400, "Invalid demo Heartbeat run ID.");
					const selected = runId
						? runs.find((run) => run.id === runId)
						: latest;
					return json(
						demoHeartbeatHistory(
							selected
								? simulatedObservationTime(selected, timestamp)
								: timestamp,
							selected?.createdAt,
						),
					);
				}
				if (suffix === "schedules" && get) return json([]);
				if (
					!get &&
					(suffix === "schedules" || suffix?.startsWith("schedules/"))
				)
					return error(
						501,
						"Live schedules are not simulated in the browser demo. No schedule was saved, changed, or removed and no cloud request was sent.",
					);
				if (
					[
						"dns-mappings",
						"insertable-content",
						"insertable-content/scheduled",
						"insertable-content/normalizations",
					].includes(suffix ?? "") &&
					get
				)
					return page([]);
			}
		}
		return error(501);
	}

	const demoFetch: typeof fetch = async (input, init) => {
		let request: Request;
		try {
			const inputUrl =
				input instanceof Request
					? input.url
					: input instanceof URL
						? input.href
						: input;
			const url = new URL(inputUrl, `${origin}/`);
			if (url.origin !== origin)
				return error(
					403,
					"External requests are disabled in the browser demo.",
				);
			request =
				input instanceof Request
					? new Request(input, init)
					: new Request(url, init);
			if (request.signal.aborted)
				throw new DOMException("The demo request was aborted.", "AbortError");
			if (url.pathname === "/api" || url.pathname.startsWith("/api/"))
				return await route(request, url);
			const underBase = url.pathname.startsWith(
				assetBase.endsWith("/") ? assetBase : `${assetBase}/`,
			);
			const devAsset =
				/^\/(?:@vite\/client|@react-refresh|@fs\/|src\/|node_modules\/\.vite\/)/.test(
					url.pathname,
				);
			if (
				request.method === "GET" &&
				(underBase || devAsset) &&
				/\.(?:js|mjs|ts|tsx|css|woff2?|svg|png|jpe?g|webp|avif|ico|mp4|m4s|m3u8|mpd|vtt|json)$|^\/@(?:vite\/client|react-refresh)$/.test(
					url.pathname,
				) &&
				options.assetFetch
			) {
				return options.assetFetch(request, { credentials: "omit" });
			}
			return error(
				403,
				"Only bundled site assets and simulated API requests are available in the demo.",
			);
		} catch (failure) {
			if (failure instanceof DOMException && failure.name === "AbortError")
				throw failure;
			return error(
				failure instanceof DemoRequestError ? failure.status : 400,
				failure instanceof DemoRequestError
					? failure.message
					: "The demo request could not be read. No cloud request was sent.",
			);
		}
	};
	return {
		fetch: demoFetch,
		reset() {
			state = initialState(now());
			clearTransitions();
			reconcileHeartbeats();
			templates.length = 0;
			deletedReports.clear();
			heartbeatSnapshots.clear();
			streamKeys.splice(0, streamKeys.length, ...initialKeys);
			for (const handler of demoRoutes) handler.reset();
			try {
				options.storage?.removeItem(DEMO_STORAGE_KEY);
			} catch {
				/* Reset memory even when storage is unavailable. */
			}
		},
	};
}

let installed: ReturnType<typeof createDemoTransport> | undefined;

export function installDemoTransport(): void {
	if (installed) return;
	let storage: Store | undefined;
	try {
		storage = window.sessionStorage;
	} catch {
		/* Private browsing may disable storage. */
	}
	installed = createDemoTransport({
		storage,
		origin: window.location.origin,
		assetBase: import.meta.env.BASE_URL,
		assetFetch: window.fetch.bind(window),
	});
	const transport = installed;
	window.fetch = async (...args) => {
		const response = await transport.fetch(...args);
		if (response.status === 501) {
			const body = await response
				.clone()
				.json()
				.catch(() => null);
			if (typeof body?.error === "string") {
				window.dispatchEvent(
					new CustomEvent(DEMO_LIMITATION_EVENT, { detail: body.error }),
				);
			}
		}
		return response;
	};
}

export function resetDemoData(): void {
	installed?.reset();
	try {
		const prefix = `bitovp.wizard-draft:[${JSON.stringify(DEMO_ORGANIZATION_ID)},${JSON.stringify(DEMO_USER_ID)},`;
		const storage = window.localStorage;
		for (const key of Object.keys(storage)) {
			if (key.startsWith(prefix)) storage.removeItem(key);
		}
	} catch {
		/* Reset still works when draft storage is unavailable. */
	}
}

export { DEMO_LIVE_CHANNEL_ID, DEMO_VMAF_JOB_ID, DEMO_VOD_JOB_ID };
