import {
	encodingPlanSchema,
	type LiveChannelPlan,
	LiveStreamKeyError,
	liveChannelPlanSchema,
	liveOriginPlaybackSchema,
	liveProgramScheduleSchema,
	mapDestinations,
	planLocalGpuDisabledIssue,
	providerHeartbeatEvents,
	summarizeRunHeartbeats,
} from "@bitovp/core";
import { z } from "zod";
import type {
	HeartbeatLogResponse,
	HeartbeatLogRow,
} from "@/app/api/live-channels/[id]/runs/[runId]/heartbeats/route";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import { sha256 } from "@/lib/creation-submission-digest";
import { deliveryTerms, liveDeliveryFilter } from "@/lib/live-delivery";
import { createDemoAdminRoutes } from "./admin-routes";
import { createDemoExperimentRoutes } from "./experiment-routes";
import { createDemoFeederRoutes } from "./feeder-routes";
import {
	DEMO_ACCOUNT_ID,
	DEMO_LIVE_CHANNEL_ID,
	DEMO_ORGANIZATION_ID,
	DEMO_STORAGE_ID,
	DEMO_USER_ID,
	DEMO_VMAF_JOB_ID,
	DEMO_VOD_JOB_ID,
	type DemoRecord,
	demoChannels,
	demoHealth,
	demoHeartbeatHistory,
	demoJobs,
	demoSession,
	demoUsage,
	demoVodPlan,
	heartbeatRaw,
	initialDemoRunId,
	liveRecord,
	vodRecord,
} from "./fixtures";
import { createDemoIntakeRoutes } from "./intake-routes";
import { createDemoLibraryRoutes } from "./library-routes";
import { demoMetricResponse } from "./live-metrics";
import { createDemoLiveOps } from "./live-ops-routes";
import { createDemoPresetRoutes } from "./preset-routes";
import { createDemoRuntime, type DemoArea } from "./runtime";
import { createSettingsRoutes, DEMO_TEMPLATE_ID } from "./settings-routes";
import { createDemoStartupProbes } from "./startup-probes";
import { createDemoStorageRoutes } from "./storage-routes";
import { createDemoStreamKeys } from "./stream-keys";
import { clearTabBeforeReload } from "./tab";
import { createDemoQualityRoutes, vodRequestsQc } from "./vmaf-routes";
import { createDemoVodInputRoutes } from "./vod-input-routes";
import { demoPlanStorageAvailable } from "./vod-input-samples";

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
const STORAGE_UNAVAILABLE =
	"Select a registered demo storage connection for each input and output.";
const DEMO_LIMITATION =
	"This operation is not available in the browser demo. No cloud request was sent.";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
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
	purpose: z.literal("PROBE").optional(),
	plan: z.unknown(),
	originPlayback: liveOriginPlaybackSchema.optional(),
	schedule: liveProgramScheduleSchema.optional(),
	createdAt: storedTime,
	status: z.enum(["AUTO", "FINISHED", "CANCELED", "RUNNING", "STOPPED"]),
	requestKey: z.string().min(1).max(200).optional(),
	requestDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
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

// A restart refreshes the ingest session, not the airing's runtime cap.
// Only the first airing waits for simulated provisioning.
function firstRunningAt(run: DemoRun) {
	return Math.min(
		run.runningSince,
		run.createdAt + (run.seq === 1 ? SIMULATED_START_MS : 0),
	);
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

function simulatedVodStatus(entry: Entry, now: number) {
	if (entry.status !== "AUTO") return entry.status;
	const elapsed = now - entry.createdAt;
	if (elapsed < SIMULATED_START_MS) return "QUEUED";
	return elapsed < SIMULATED_VOD_FINISH_MS ? "RUNNING" : "FINISHED";
}

function record(entry: Entry, now: number, activeFeeders = 0): DemoRecord {
	if (entry.kind === "vod") {
		const status = simulatedVodStatus(entry, now);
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
	const run = currentDemoRun(entry);
	const row = demoRunRecord(entry, run, now);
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
	if (health.runningSince)
		health.runningSince = new Date(firstRunningAt(run)).toISOString();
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
	function seedTemplates(): DemoRecord[] {
		return [
			{
				id: DEMO_TEMPLATE_ID,
				name: "Watch · H.264 ABR",
				kind: "FULL_PLAN",
				body: encodingPlanSchema.parse(
					mapDestinations(demoVodPlan(), (dest) => ({
						...dest,
						acl: "PRIVATE",
					})),
				),
				revision: 2,
				createdAt: new Date(now()).toISOString(),
				updatedAt: new Date(now()).toISOString(),
			},
		];
	}

	const heartbeatSnapshots = new Map<string, HeartbeatSnapshot>();
	const activityListeners = new Set<
		ReadableStreamDefaultController<Uint8Array>
	>();
	const transitionTimers = new Set<ReturnType<typeof setTimeout>>();
	let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
	let liveTimer: ReturnType<typeof setTimeout> | undefined;
	let liveWakeAt: number | undefined;
	const encoder = new TextEncoder();

	function clearTransitions() {
		for (const timer of transitionTimers) clearTimeout(timer);
		transitionTimers.clear();
		clearTimeout(liveTimer);
		liveWakeAt = undefined;
	}

	function publishActivity(
		area: DemoArea,
		channelId?: string,
		kind: "channel" | "heartbeat" | "schedule" = "channel",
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

	const runtime = createDemoRuntime({
		now,
		storage: options.storage,
		publish: publishActivity,
	});
	const templates = runtime.read("templates", seedTemplates());
	function createDemoVod(name: string, plan = demoVodPlan()) {
		return create("vod", { ...plan, name }).id;
	}
	function vodStatus(id: string) {
		const entry = state.entries.find(
			(item) => item.kind === "vod" && item.id === id,
		);
		return entry ? simulatedVodStatus(entry, now()) : undefined;
	}
	const finishedVod = (id: string) => vodStatus(id) === "FINISHED";
	const demoRouteOptions = { json, readBody: body, now, runtime, finishedVod };
	const streamKeys = createDemoStreamKeys(demoRouteOptions);
	const quality = createDemoQualityRoutes(demoRouteOptions);
	const feeders = createDemoFeederRoutes({
		...demoRouteOptions,
		assignedKeys: streamKeys.list,
		findChannel: (id) => {
			const entry = state.entries.find(
				(item) => item.kind === "live" && item.id === id,
			);
			return entry ? record(entry, now()) : undefined;
		},
	});
	const liveOps = createDemoLiveOps({
		...demoRouteOptions,
		createDemoVod,
		capture: quality.capture,
		hasSession: feeders.hasSession,
		feed: feeders.scheduledFeed,
		persistChannel: persist,
		transition: (id, action, at) => liveAction(id, { action }, at).ok,
	});
	function projectedRecord(entry: Entry, timestamp: number) {
		if (entry.kind !== "live") return record(entry, timestamp);
		return liveOps.decorate(
			record(entry, timestamp, feeders.activeCount(entry.id)),
		);
	}
	function prepareStreamKeys(entry: Entry) {
		const encodingId = String(record(entry, now()).bitmovinEncodingId);
		const commit = streamKeys.prepareAssignment(encodingId, entry.plan);
		if (commit === null)
			throw new DemoRequestError(409, "The demo holds up to 100 stream keys.");
		return commit;
	}
	const settings = createSettingsRoutes({
		...demoRouteOptions,
		vodStatus,
		createDemoVod,
		templates,
	});
	const startup = createDemoStartupProbes({
		...demoRouteOptions,
		addProbes(batch) {
			if (state.entries.length + batch.length > MAX_RECORDS) return false;
			const next = { ...state, entries: [...batch, ...state.entries] };
			if (JSON.stringify(next).length > MAX_STORED_CHARACTERS) return false;
			state = next;
			persist();
			return true;
		},
	});
	const demoRoutes = [
		settings,
		startup,
		createDemoAdminRoutes({
			...demoRouteOptions,
			credentialInUse: (id: string) =>
				startup.credentialInUse(id) ||
				state.entries.some((entry) =>
					JSON.stringify(entry.plan).includes(JSON.stringify(id)),
				),
		}),
		createDemoStorageRoutes({ ...demoRouteOptions, containsSecret }),
		createDemoIntakeRoutes({
			...demoRouteOptions,
			containsSecret,
			templates,
			createVod: (plan, key) => create("vod", plan, key).id,
			vodStatus,
		}),
		createDemoPresetRoutes({
			...demoRouteOptions,
			containsSecret,
			templates,
			inUse: settings.presetInUse,
			presetCompatible: settings.presetCompatible,
			onPresetChange: settings.onPresetChange,
		}),
		createDemoExperimentRoutes({ ...demoRouteOptions, containsSecret }),
		streamKeys,
		feeders,
		quality,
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

	function liveAction(id: string, input: DemoRecord, timestamp = now()) {
		const { action } = input;
		const entry = find(id, "live");
		const latest = currentDemoRun(entry);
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
				return liveOps.action(record(entry, timestamp), input) ?? error(501);
		}
		if (action !== "stop") {
			if (!demoPlanStorageAvailable(runtime, entry.plan as LiveChannelPlan))
				return error(422, STORAGE_UNAVAILABLE);
			updated.generation = Math.min(1000, (entry.generation ?? 0) + 1);
		}
		delete updated.runCreatedAt;
		delete updated.runEndedAt;
		const assignKeys =
			action === "start" ? prepareStreamKeys(updated) : undefined;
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
		if (evicted) {
			heartbeatSnapshots.delete(evicted);
			liveOps.prune(id, evicted);
		}
		if (action === "stop")
			streamKeys.release(String(record(entry, timestamp).bitmovinEncodingId));
		else assignKeys?.();
		feeders.stopChannel(id, timestamp);
		publishActivity("live", id);
		reconcileHeartbeats();
		return json({ ok: true, id, simulated: true });
	}

	// A suspended or reloaded tab catches up in chronological order. Re-read
	// after each action: it may create a new run with its own deadline or free
	// the key required by another channel. Ties release before assigning.
	function reconcileLiveClock() {
		const cutoff = now();
		for (;;) {
			const [due] = state.entries
				.flatMap((entry) => {
					if (entry.kind !== "live") return [];
					const run = currentDemoRun(entry);
					const plan = entry.plan as LiveChannelPlan;
					const deadline = liveOps.deadline(
						entry.id,
						run,
						firstRunningAt(run),
						plan.start.autoShutdown?.streamTimeoutMinutes,
					);
					return deadline ? [deadline] : [];
				})
				.sort(
					(a, b) =>
						a.at - b.at ||
						Number(a.item?.action === "START") -
							Number(b.item?.action === "START"),
				);
			if (!due || due.at > cutoff) {
				const next = activityListeners.size ? due?.at : undefined;
				if (next === liveWakeAt) return;
				clearTimeout(liveTimer);
				liveWakeAt = next;
				if (next !== undefined)
					liveTimer = setTimeout(
						() => {
							liveWakeAt = undefined;
							reconcileLiveClock();
						},
						Math.min(2_147_483_647, next - now()),
					);
				return;
			}
			const entry = find(due.id, "live");
			liveOps.fire(due, record(entry, due.at), entry.schedule);
			if (due.item) publishActivity("live", due.id, "schedule");
		}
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

	function create(
		operation: Entry["kind"] | "re-run-as-new",
		raw: unknown,
		requestKey?: string,
		schedule?: Entry["schedule"],
		requestDigest?: string,
	) {
		const kind = operation === "re-run-as-new" ? "vod" : operation;
		const plan = parsePlan(kind, raw);
		if (
			kind === "vod" &&
			"qc" in plan &&
			planLocalGpuDisabledIssue(plan, runtime.gpu())
		)
			throw new DemoRequestError(409, "LOCAL_GPU_DISABLED");
		if (requestKey) {
			const prior = state.entries.find(
				(entry) => entry.requestKey === requestKey && entry.kind === kind,
			);
			if (prior) {
				if (
					JSON.stringify(prior.plan) !== JSON.stringify(plan) ||
					JSON.stringify(prior.schedule) !== JSON.stringify(schedule)
				)
					throw new DemoRequestError(
						409,
						"This demo request key already belongs to another plan.",
					);
				return { id: prior.id };
			}
		}
		if (!demoPlanStorageAvailable(runtime, plan))
			throw new DemoRequestError(
				operation === "re-run-as-new" ? 400 : 422,
				STORAGE_UNAVAILABLE,
			);
		// An existing receipt is still readable. Refuse new QC work without
		// changing the submitted plan, including Watch and work order plans.
		if (
			kind === "vod" &&
			!runtime.qcVmaf() &&
			("qc" in plan || "intakeQc" in plan) &&
			vodRequestsQc(plan)
		)
			throw new DemoRequestError(
				operation === "re-run-as-new" ? 400 : 422,
				"QC/VMAF is turned off. Enable it in Settings or remove the plan's qc or intakeQc settings.",
			);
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
			...(requestKey ? { requestKey, requestDigest } : {}),
			...(schedule ? { schedule } : {}),
		};
		const next = { ...state, entries: [entry, ...state.entries] };
		if (JSON.stringify(next).length > MAX_STORED_CHARACTERS)
			throw new DemoRequestError(
				413,
				"The demo's local data limit was reached. Reset it to continue.",
			);
		const saveProgram = schedule
			? liveOps.prepareProgram(schedule, plan, entry.createdAt)
			: undefined;
		if (typeof saveProgram === "string")
			throw new DemoRequestError(422, saveProgram);
		const assignKeys = kind === "live" ? prepareStreamKeys(entry) : undefined;
		state = next;
		persist();
		if (kind === "live") {
			assignKeys?.();
			saveProgram?.(entry.id, currentDemoRun(entry).id);
		}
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
		if (get && path === "/api/live-channels/moq-readiness")
			return json({
				status: "publisher-only",
				issues: ["subscriber-url-missing"],
			});
		if (get && path === "/api/live/inputs")
			return json({
				items: [{ id: DEMO_STORAGE_ID, name: "Demo input", type: "S3" }],
				totalCount: 1,
				truncated: false,
			});
		if (get && path === "/api/auth/session") return json(demoSession);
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
		if (get && path === "/api/live/rtmp-inputs") {
			const account = url.searchParams.get("bitmovinAccountId");
			const inputs =
				account === DEMO_ACCOUNT_ID
					? [
							{ id: "ee120001-a013-4460-b512-d495fbad0111", name: "Studio A" },
							{ id: "ee120002-a013-4460-b512-d495fbad0222", name: "Studio B" },
						]
					: account
						? [{ id: "ee120003-a013-4460-b512-d495fbad0333", name: "Studio C" }]
						: [];
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const limit = Number(url.searchParams.get("limit") ?? 100);
			return json({
				totalCount: inputs.length,
				offset,
				limit,
				items: inputs.slice(offset, offset + limit),
			});
		}
		if (get && path === "/api/infrastructure/infrastructures")
			return json({ items: [], skipped: [] });
		if (
			get &&
			[
				"/api/infrastructure/static-ips",
				"/api/infrastructure/prewarmed-pools",

				"/api/live/stream-keys",
			].includes(path)
		)
			return page([]);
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
				const probes =
					kind === "live"
						? (url.searchParams.get("probes") ?? "exclude")
						: "exclude";
				if (!["exclude", "include", "only"].includes(probes))
					return error(400, "Invalid demo probe filter.");
				let items = state.entries
					.filter((entry) => entry.kind === kind)
					.filter(
						(entry) =>
							probes === "include" ||
							(entry.purpose === "PROBE") === (probes === "only"),
					)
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
					.map((entry) => projectedRecord(entry, timestamp));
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
				const requestKey = request.headers.get("Idempotency-Key") ?? undefined;
				if (kind === "live" && "mode" in input) {
					// Like the real read-only POST, even a malformed lookup must
					// never fall through to create, assign a key or arm a schedule.
					if (
						!requestKey ||
						input.mode !== "inspectLiveCreation" ||
						Object.keys(input).length !== 2 ||
						typeof input.requestDigest !== "string" ||
						!/^[a-f0-9]{64}$/.test(input.requestDigest)
					)
						return error(400);
					const existing = state.entries.find(
						(entry) => entry.kind === "live" && entry.requestKey === requestKey,
					);
					if (!existing)
						return json(
							{
								error: "Creation not confirmed",
								details: { code: "CREATE_REQUEST_NOT_FOUND" },
							},
							404,
						);
					if (existing.requestDigest !== input.requestDigest)
						return json(
							{
								error: "Receipt mismatch",
								details: { code: "CREATE_REQUEST_CONFLICT" },
							},
							409,
						);
					return json({ id: existing.id });
				}
				const schedule =
					kind === "live" && input.schedule != null
						? liveOps.parseProgram(input.schedule)
						: undefined;
				if (schedule instanceof Response) return schedule;
				return json(
					create(
						kind,
						input.plan,
						requestKey,
						schedule,
						kind === "live" && requestKey
							? await sha256(canonicalCreateRequestJson(input))
							: undefined,
					),
					201,
				);
			}
			if (!id) return error(405);
			const entry = find(id, kind);
			const raw = record(
				entry,
				timestamp,
				kind === "live" ? feeders.activeCount(id) : 0,
			);
			const row = kind === "live" ? liveOps.decorate(raw) : raw;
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
					liveOps.deleteChannel(id);
					streamKeys.release(String(row.bitmovinEncodingId));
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
				return liveOps.patch(raw, input);
			}
			if (kind === "vod") {
				if (suffix === "analysis" && get)
					return json({ enabled: false, source: null });
				if (suffix === "re-run-as-new" && method === "POST")
					return json(create("re-run-as-new", entry.plan), 201);
				if (suffix === "cancel" && method === "POST") {
					entry.status = "CANCELED";
					persist();
					return json({ ok: true });
				}
			}
			if (kind === "live") {
				if (suffix === "actions" && method === "POST")
					return liveAction(id, await body(request));
				const latest = currentDemoRun(entry);
				const runs = [latest, ...(entry.archivedRuns ?? [])];
				const monitoringPath = suffix?.match(
					/^runs\/([^/]+)\/(heartbeats|health|heartbeat-receipts|metrics)$/,
				);
				if (
					monitoringPath &&
					(get || (method === "HEAD" && monitoringPath[2] === "metrics"))
				) {
					const selected = runs.find((run) => run.id === monitoringPath[1]);
					if (!selected)
						return error(404, "This run was not found on the demo channel.");
					if (monitoringPath[2] === "metrics")
						return demoMetricResponse(
							request,
							url,
							selected === latest
								? row
								: demoRunRecord(entry, selected, timestamp),
							timestamp,
						);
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
					return json({
						run: {
							id: selected.id,
							status:
								selected.endedAt === undefined
									? simulatedLiveStatus(entry, timestamp)
									: "STOPPED",
						},
						rows: [],
					});
				}
				if (suffix === "alerts" && get) return json({ open: [], history: [] });
				if (suffix === "runs" && get)
					return json({
						runs: runs.map((run) =>
							run === latest
								? row.currentRun
								: liveOps.decorate(demoRunRecord(entry, run, timestamp))
										.currentRun,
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
				if (suffix === "dns-mappings" && get) return page([]);
				if (suffix) {
					const result = await liveOps.route(raw, suffix, request, url);
					if (result) return result;
				}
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
			if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
				reconcileLiveClock();
				const response = await route(request, url);
				if (request.method !== "GET" || url.pathname === "/api/activity")
					reconcileLiveClock();
				return response;
			}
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
				/\.(?:js|mjs|ts|tsx|css|woff2?|svg|png|jpe?g|webp|avif|ico|json)$|^\/@(?:vite\/client|react-refresh)$/.test(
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
			if (failure instanceof LiveStreamKeyError)
				return json(
					{ error: failure.message, details: { code: failure.code } },
					failure.status,
				);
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
		runtime,
		reset() {
			state = initialState(now());
			clearTransitions();
			reconcileHeartbeats();
			templates.splice(0, templates.length, ...seedTemplates());
			heartbeatSnapshots.clear();

			for (const handler of demoRoutes) handler.reset();
			runtime.reset();
			try {
				options.storage?.removeItem(DEMO_STORAGE_KEY);
			} catch {
				/* Reset memory even when storage is unavailable. */
			}
		},
	};
}

let installed: ReturnType<typeof createDemoTransport> | undefined;

export function installDemoTransport() {
	if (installed) return installed.runtime;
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
	return installed.runtime;
}

export function resetDemoData(): void {
	clearTabBeforeReload();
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

export function restartDemo() {
	resetDemoData();
	window.location.hash = "#/demo";
	window.location.reload();
}
