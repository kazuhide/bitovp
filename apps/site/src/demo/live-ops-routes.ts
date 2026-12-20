import {
	deriveProgramSchedule,
	type LiveAutoShutdownUpdateReceipt,
	type LiveProgramSchedule,
	LiveStreamKeyError,
	liveAutoShutdownUpdateParamsSchema,
	liveChannelPlanSchema,
	liveProgramScheduleSchema,
	liveResetTimeshiftParamsSchema,
	liveRunWindow,
	liveRunWindowPlanFrom,
	liveScte35ParamsSchema,
	liveToVodFamilySupport,
	liveToVodParamsSchema,
	programEndBeyondRunWindow,
	programScheduleWindowError,
	resolveLiveToVodTarget,
	type SlateSource,
	type StepLogEntry,
	scheduleBeyondRunWindow,
	supportsLiveResetOptions,
} from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import { z } from "zod";
import {
	CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
	esamMediaPointCreateSchema,
	type LiveScheduleDto,
	liveScheduleArmSchema,
} from "@/lib/live-runtime/schemas";
import { normalizeLiveToVodView } from "@/lib/live-to-vod-public";
import { DEMO_ACCOUNT_ID, type DemoRecord } from "./fixtures";
import {
	demoMedia,
	demoSlateMedia,
	liveSlates,
	type Slates,
} from "./live-slate-routes";
import type { DemoRouteOptions } from "./runtime";

const iso = (ms: number) => new Date(ms).toISOString();
const capSchema = z.strictObject({
	maxRunMinutes: z.number().int().min(1).max(10080).nullable(),
});
const captureSchema = z.strictObject({
	windowSeconds: z.number().int().min(10).max(600),
});
const requestKey = z.uuid();
const rtmpPoints = z.array(z.number().int().nonnegative()).min(1).max(16);
const MaxRows = 40;

type Publish = {
	id: string;
	at: number;
	families: ("HLS" | "DASH")[];
	path: string;
};
type Cue = { cueDuration: number; manifestIds?: string[] };
export type DemoLiveChanges = {
	streamUpAt?: string;
	cue?: Cue;
	hasHls: boolean;
	hlsSelected: boolean;
	normalizing: boolean;
	esamSignals?: number;
	pointIndexes?: number[];
	resets?: { at: string; archive: boolean; count: number };
	vodId?: string;
};
type RunOps = {
	steps: StepLogEntry[];
	receipts: { key: string; payload: string }[];
	slates: Slates;
	shutdown?: LiveAutoShutdownUpdateReceipt;
	cue?: Cue;
	resets?: DemoLiveChanges["resets"];
	pointIndexes?: number[];
	published?: Publish;
};
type Scheduled = LiveScheduleDto & { targetRunId?: string; derived?: true };
type Deadline = { id: string; at: number; item?: Scheduled };
type ChannelOps = {
	program?: {
		streamUpAt: string;
		programStartAt: string;
		programEndAt: string;
		runId: string;
	};
	maxRunMinutes?: number | null;
	capEditedAt?: number;
	schedules: Scheduled[];
	runs: Record<string, RunOps>;
};
type Options = DemoRouteOptions & {
	createDemoVod: (name: string) => string;
	capture: (id: string) => string;
	hasSession: (id: string) => boolean;
	persistChannel: () => void;
	transition: (id: string, action: "start" | "stop", at: number) => boolean;
	feed: (
		id: string,
		source: SlateSource,
		action: "FEEDER_START" | "FEEDER_SWITCH",
		at: number,
	) => boolean;
};

function arm(
	action: LiveScheduleDto["action"],
	fireAt: string,
	now: number,
): LiveScheduleDto {
	return {
		id: crypto.randomUUID(),
		action,
		fireAt,
		status: "ARMED",
		insertableContentId: null,
		slateDurationSeconds: null,
		firedAt: null,
		note: null,
		error: null,
		outcome: "PENDING",
		createdAt: iso(now),
	};
}

function publishRecord(runId: string, publication: Publish, stage: 0 | 1 | 2) {
	const { id, at, families, path } = publication;
	return normalizeLiveToVodView({
		projection: "PUBLIC_V1",
		status: stage === 2 ? "FINISHED" : "RUNNING",
		attemptId: id,
		liveChannelRunId: runId,
		path,
		requestedAt: iso(at),
		...(stage === 2 ? { finishedAt: iso(at + 1800) } : {}),
		families: families.map((type) => ({
			type,
			status: stage === 0 ? "PENDING" : stage === 1 ? "RUNNING" : "FINISHED",
			...(stage > 0 ? { manifestId: `demo-${id}-${type}` } : {}),
			...(stage === 2
				? {
						url: `https://media.example.invalid/${id}/vod.${type === "HLS" ? "m3u8" : "mpd"}`,
					}
				: {}),
		})),
	});
}

export function createDemoLiveOps(options: Options) {
	const { now, json, runtime, readBody } = options;
	const reject = (message: string, status = 400, code?: string) =>
		json(
			{ error: message, ...(code ? { code, details: { code } } : {}) },
			status,
		);
	const disabled = () =>
		reject("Local GPU disabled.", 409, "LOCAL_GPU_DISABLED");
	const stale = () =>
		reject("Refresh the current demo run.", 409, "LIVE_ACTION_STATE_CHANGED");
	function channel(id: string) {
		const key = `live-ops.${id}`;
		const state = runtime.read<ChannelOps>(key, { schedules: [], runs: {} });
		function save() {
			runtime.write(key, state);
			runtime.notify("live", id);
		}
		return { state, save };
	}
	function parseProgram(raw: unknown): LiveProgramSchedule | Response {
		const schedule = liveProgramScheduleSchema.safeParse(raw).data;
		if (
			!schedule ||
			programScheduleWindowError(schedule, new Date(now())) ||
			[schedule.slate, schedule.programFeed].some(
				(media) => media && !demoMedia(media.source),
			)
		)
			return reject("Invalid demo program schedule or source.");
		if (
			(schedule.programFeed &&
				!localGpuAllows("FEEDER_START", runtime.gpu())) ||
			(!schedule.programFeed &&
				schedule.slate?.source.key.endsWith(".mp4") &&
				!localGpuAllows("NORMALIZE", runtime.gpu()))
		)
			return disabled();
		return schedule;
	}
	// Match the real admission check before creating a channel or binding its keys.
	function prepareProgram(
		schedule: LiveProgramSchedule,
		plan: unknown,
		provisionAtMs: number,
	) {
		const derived = deriveProgramSchedule(schedule, { provisionAtMs });
		const window = liveRunWindow(liveRunWindowPlanFrom(plan), provisionAtMs, {
			maxRunMinutes: derived.maxRunMinutes,
		});
		const end = programEndBeyondRunWindow(
			window,
			derived.programEndAt.getTime(),
		);
		if (end) return end;
		for (const row of derived.rows) {
			const reason = scheduleBeyondRunWindow(window, {
				action: row.action,
				fireAtMs: row.fireAt.getTime(),
			});
			if (reason) return reason;
		}
		return (id: string, runId: string) =>
			setProgram(id, runId, schedule, derived);
	}
	function setProgram(
		id: string,
		runId: string,
		schedule: LiveProgramSchedule,
		derived: ReturnType<typeof deriveProgramSchedule>,
	) {
		const { state, save } = channel(id);
		const { streamUpAt, programStartAt, programEndAt } = schedule;
		state.program = { streamUpAt, programStartAt, programEndAt, runId };
		state.maxRunMinutes = derived.maxRunMinutes;
		const slate =
			!schedule.programFeed && schedule.slate
				? demoSlateMedia(schedule.slate.source.key, now())
				: undefined;
		if (slate)
			state.runs[runId] = {
				steps: [],
				receipts: [],
				slates: { media: [slate], reservations: [] },
			};
		state.schedules = derived.rows.map(({ action, fireAt }) => ({
			...arm(action, fireAt.toISOString(), now()),
			// The program belongs to the channel. A pre-air run can be replaced
			// before any of these rows is due, including its final STOP.
			derived: true,
			...(action === "SLATE_IN"
				? {
						insertableContentId: slate?.id ?? null,
						slateDurationSeconds: Math.floor(
							(Date.parse(programStartAt) - fireAt.getTime()) / 1000,
						),
					}
				: {}),
		}));
		save();
	}
	function context(
		row: DemoRecord,
		observedAt = now(),
		prepared?: ReturnType<typeof demoSlateMedia>,
	) {
		const id = String(row.id);
		const current = row.currentRun as DemoRecord;
		const runId = String(current.id);
		const { state, save } = channel(id);
		state.runs[runId] ??= {
			steps: [],
			receipts: [],
			slates: { media: [], reservations: [] },
		};
		const record = state.runs[runId];
		if (prepared && record.slates.media.length < 30)
			record.slates.media.unshift(prepared);
		const steps = row.stepLog as StepLogEntry[];
		const manifests = steps.filter(
			(step) =>
				step.status === "DONE" &&
				(step.kind === "CREATE_MANIFEST_HLS" ||
					step.kind === "CREATE_MANIFEST_DASH") &&
				step.resourceId,
		);
		const badTargets = (ids?: string[]) =>
			ids &&
			(new Set(ids).size !== ids.length ||
				ids.some((id) => !manifests.some((step) => step.resourceId === id)));
		function log(kind: StepLogEntry["kind"], payload: DemoRecord) {
			const at = iso(observedAt);
			record.steps.push({
				step: `demo:${kind}:${crypto.randomUUID()}`,
				kind,
				status: "DONE",
				payload: { at, ...payload },
				refs: {},
				startedAt: at,
				finishedAt: at,
			});
			record.steps = record.steps.slice(-MaxRows);
		}
		function once(op: string, key: unknown, data: unknown, apply: () => void) {
			if (!requestKey.safeParse(key).success)
				return reject("Invalid operation id.");
			const identity = `${op}:${key}`;
			const previous = record.receipts.find((item) => item.key === identity);
			const payload = JSON.stringify(data);
			if (previous && previous.payload !== payload)
				return reject("The request id was already used.", 409);
			if (!previous) {
				apply();
				record.receipts.push({ key: identity, payload });
				record.receipts = record.receipts.slice(-MaxRows);
				save();
			}
			return json({ ok: true, simulated: true }, 202);
		}
		function currentProgram() {
			return state.program?.runId === runId ||
				state.schedules.some(
					(item) =>
						item.derived &&
						(item.targetRunId === runId ||
							(item.status === "ARMED" && !current.endedAt)),
				)
				? state.program
				: undefined;
		}
		function decorate() {
			const program = currentProgram();
			const maxRunMinutes = state.maxRunMinutes ?? null;
			const liveToVod = record.published
				? publishRecord(
						runId,
						record.published,
						runtime.stage(record.published.at),
					)
				: null;
			const common = {
				stepLog: [...steps, ...record.steps],
				liveToVod,
				programStartAt: program?.programStartAt ?? null,
				programEndAt: program?.programEndAt ?? null,
			};
			const demoOperations: DemoLiveChanges = {
				streamUpAt: program?.streamUpAt,
				hasHls: manifests.some((step) => step.kind === "CREATE_MANIFEST_HLS"),
				hlsSelected: manifests.some(
					(step) =>
						step.kind === "CREATE_MANIFEST_HLS" &&
						(!record.cue?.manifestIds ||
							record.cue.manifestIds.includes(step.resourceId ?? "")),
				),
				normalizing: record.slates.media.some(
					(media) =>
						media.normalizationId && runtime.stage(media.createdAt) < 2,
				),
				esamSignals: record.steps
					.filter((step) => step.kind === "ESAM_MEDIA_POINT")
					.at(-1)?.payload.signalCount as number | undefined,
				cue: record.cue,
				pointIndexes: record.pointIndexes,
				resets: record.resets,
				vodId: record.published?.id,
			};
			return {
				...row,
				...common,
				demoOperations,
				currentRun: { ...current, ...common },
				streamUpAt: program?.streamUpAt ?? null,
				maxRunMinutes,
				health: {
					...(row.health as DemoRecord),
					maxRunMinutes,
					...(maxRunMinutes === null
						? { runningSince: current.runningSince }
						: {}),
				},
				liveToVodFamilies: liveToVodFamilySupport(steps),
				nextSchedule:
					state.schedules.find((item) => item.status === "ARMED") ?? null,
			};
		}
		function capStart() {
			return Date.parse(
				String(
					(row.health as DemoRecord).runningSince ??
						current.runningSince ??
						current.createdAt,
				),
			);
		}
		function patch(body: DemoRecord) {
			const input = capSchema.safeParse(body).data;
			if (!input) return reject("Invalid demo runtime cap.");
			// Canceling a stop reservation does not cancel the programme itself.
			const program = currentProgram();
			if (input.maxRunMinutes !== null && program) {
				const reason = programEndBeyondRunWindow(
					liveRunWindow(null, capStart(), input),
					Date.parse(program.programEndAt),
				);
				if (reason)
					return reject(
						reason,
						422,
						"LIVE_CHANNEL_RUNTIME_CAP_BEFORE_PROGRAM_END",
					);
			}
			options.persistChannel();
			state.capEditedAt = now();
			state.maxRunMinutes = input.maxRunMinutes;
			save();
			return json({ id, ...input });
		}
		function action(body: DemoRecord) {
			if (row.status !== "RUNNING") return stale();
			switch (body.action) {
				case "scte35": {
					const input = liveScte35ParamsSchema.safeParse(body).data;
					if (body.expectedRunId !== undefined && body.expectedRunId !== runId)
						return stale();
					if (!input || badTargets(input.manifestIds))
						return reject("Invalid demo cue or manifest.");
					return once("cue", body.requestId, input, () => {
						record.cue = input;
						log("SCTE35_CUE", input);
					});
				}
				case "update-rtmp-ingest": {
					if (body.runId !== runId) return stale();
					const points = rtmpPoints.safeParse(body.pointIndexes).data;
					const liveInput = liveChannelPlanSchema.parse(row.plan).liveInput;
					if (
						!points ||
						new Set(points).size !== points.length ||
						liveInput.kind !== "REDUNDANT_RTMP" ||
						points.some((index) => !liveInput.ingestPoints?.[index])
					)
						return reject("Select a dynamic demo ingest point.");
					return once("rtmp", body.requestId, points, () => {
						record.pointIndexes = points;
					});
				}
				case "reset-timeshift": {
					const { action: _, target, ...params } = body;
					const binding = target as DemoRecord | undefined;
					if (
						binding?.runId !== runId ||
						binding.encodingId !== row.bitmovinEncodingId ||
						binding.generation !== row.liveEffectFenceVersion
					)
						return stale();
					const input = liveResetTimeshiftParamsSchema.safeParse(params).data;
					if (
						!input ||
						badTargets(input.manifestIds) ||
						!supportsLiveResetOptions(row.plan, input) ||
						(input.shiftProgressiveMuxingStartPosition &&
							!steps.some((s) => s.kind === "CREATE_MUXING_MP4"))
					)
						return reject("Invalid demo DVR reset.");
					record.resets = {
						at: iso(now()),
						archive: !!input.shiftProgressiveMuxingStartPosition,
						count: (record.resets?.count ?? 0) + 1,
					};
					save();
					return json({ ok: true, simulated: true }, 202);
				}
			}
		}
		function manualSchedule(suffix: string, method: string, body: DemoRecord) {
			if (suffix === "schedules" && method === "GET")
				return json(state.schedules);
			if (method === "DELETE") {
				const item = state.schedules.find(
					(s) => suffix === `schedules/${s.id}`,
				);
				if (!item) return reject("Schedule not found.", 404);
				if (item.status !== "ARMED")
					return reject("This schedule is no longer armed.", 409);
				item.status = "CANCELED";
				save();
				return json({ id: item.id });
			}
			if (method !== "POST" || suffix !== "schedules") return;
			const input = liveScheduleArmSchema.safeParse(body).data;
			if (!input) return reject("Invalid demo schedule.");
			const {
				action,
				airAt,
				deadlineMarginSeconds,
				insertableContentId,
				slateDurationSeconds,
			} = input;
			const leadSeconds = 300;
			const autoLead =
				input.autoLeadTime && airAt
					? {
							source: "DEFAULT",
							leadSeconds,
							p90Seconds: null,
							n: 0,
							fireAtMs: Date.parse(airAt) - leadSeconds * 1000,
						}
					: undefined;
			const fireAt = autoLead ? iso(autoLead.fireAtMs) : input.fireAt;
			if (!fireAt || Date.parse(fireAt) <= now())
				return reject("Schedule a future time.");
			// Provider time starts at provisioning, the operator cap at the first RUNNING snapshot.
			const event = { action, fireAtMs: Date.parse(fireAt) };
			const plan = liveRunWindowPlanFrom(row.plan);
			const maxRunMinutes = state.maxRunMinutes;
			const beyond = current.endedAt
				? futureScheduleError()
				: (scheduleBeyondRunWindow(
						liveRunWindow(plan, Date.parse(String(current.createdAt)), {
							autoShutdownUpdate: record.shutdown,
						}),
						event,
					) ??
					scheduleBeyondRunWindow(
						liveRunWindow(null, capStart(), { maxRunMinutes }),
						event,
					));
			function futureScheduleError() {
				// An unbound row cannot inherit the ended run's clocks or updates.
				// Walk the sorted reservations. START during a live run is a no-op.
				let window: ReturnType<typeof liveRunWindow> | undefined;
				for (const item of state.schedules) {
					if (item.status !== "ARMED" || item.targetRunId) continue;
					const at = Date.parse(item.fireAt);
					if (at > event.fireAtMs) break;
					if (item.action === "STOP") window = undefined;
					if (
						item.action === "START" &&
						(!window || (window.endsAtMs !== null && window.endsAtMs <= at))
					) {
						window = liveRunWindow(plan, at, { maxRunMinutes });
					}
				}
				return window ? scheduleBeyondRunWindow(window, event) : null;
			}
			if (beyond) return reject(beyond, 422, "SCHEDULE_OUTSIDE_RUN_WINDOW");
			if (
				action === "SLATE_IN" &&
				(input.bitmovinAccountId !== DEMO_ACCOUNT_ID ||
					!slates.ready.some((media) => media.id === insertableContentId))
			)
				return reject("Choose a ready demo slate.");
			state.schedules = state.schedules.filter(
				(s) => s.status === "ARMED" || state.schedules.length < MaxRows,
			);
			if (state.schedules.length >= MaxRows)
				return reject("Cancel an existing schedule first.", 409);
			options.persistChannel();
			const item: Scheduled = {
				...arm(action, fireAt, now()),
				...(action !== "START" && row.status !== "STOPPED"
					? { targetRunId: runId }
					: {}),
				airAt,
				deadlineMarginSeconds,
				insertableContentId: insertableContentId ?? null,
				slateDurationSeconds: slateDurationSeconds ?? null,
			};
			state.schedules.push(item);
			state.schedules.sort(
				(a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt),
			);
			save();
			return json({ ...item, autoLead }, 201);
		}
		const slates = liveSlates(options, record.slates, (event) => {
			if (event) log("SLATE_INSERTED", event);
			save();
		});
		function route(suffix: string, method: string, body: DemoRecord, url: URL) {
			if (suffix === "schedules" || suffix.startsWith("schedules/"))
				return manualSchedule(suffix, method, body);
			if (suffix.startsWith("insertable-content"))
				return slates.route(suffix, method, body, url, row);
			if (suffix === "auto-shutdown" && method === "GET") {
				if (url.searchParams.get("runId") !== runId) return stale();
				const receipt = record.shutdown ?? null;
				const requestId = url.searchParams.get("requestId");
				return json({
					runId,
					configuration:
						receipt?.configuration ??
						liveChannelPlanSchema.parse(row.plan).start.autoShutdown ??
						null,
					receipt,
					revision: receipt?.requestId ?? null,
					request:
						receipt && requestId === receipt.requestId
							? {
									key: `manual:auto-shutdown:${id}:${requestId}`,
									state: "ACKED",
								}
							: null,
				});
			}
			if (method !== "POST") return;
			if (suffix === "live-to-vod") {
				if (row.status !== "STOPPED")
					return reject("Stop the demo channel first.", 409);
				const input = liveToVodParamsSchema.safeParse(body).data;
				if (!input) return reject("Invalid Live-to-VOD settings.");
				const { supported } = liveToVodFamilySupport(steps);
				const families = input.manifests ?? supported;
				const destination = resolveLiveToVodTarget(steps, input.path);
				if (
					!destination.ok ||
					!families.length ||
					families.some((f) => !supported.includes(f)) ||
					new Set(families).size !== families.length
				)
					return reject("Choose a compatible recorded manifest and path.", 422);
				if (record.published)
					return reject(
						"This recording already has a demo VOD job.",
						409,
						"L2V_ALREADY_RUNNING",
					);
				const vodId = options.createDemoVod(`${row.name} · Live-to-VOD`);
				record.published = {
					id: vodId,
					families,
					path: destination.target.path,
					at: now(),
				};
				save();
				return json({ id: vodId, status: "RUNNING" }, 202);
			}
			if (row.status !== "RUNNING") return stale();
			if (suffix === "capture-vmaf") {
				if (!localGpuAllows("LIVE_CAPTURE_VMAF", runtime.gpu()))
					return disabled();
				if (!runtime.qcVmaf() || !options.hasSession(id))
					return reject("A demo file input and VMAF are required.", 409);
				const input = captureSchema.safeParse(body).data;
				if (!input) return reject("Invalid capture window.");
				const jobId = options.capture(id);
				if (!jobId)
					return reject("Reset the demo to clear previous measurements.", 409);
				return json(
					{ id: jobId, ...input, status: "PENDING", mode: "LIVE" },
					201,
				);
			}
			if (suffix === "auto-shutdown") {
				const { runId: expected, requestId, ...params } = body;
				if (expected !== runId) return stale();
				const input = liveAutoShutdownUpdateParamsSchema.safeParse(params).data;
				if (!input || typeof requestId !== "string")
					return reject("Invalid shutdown timer.");
				if (
					requestId !== record.shutdown?.requestId &&
					(input.expectedRevision ?? null) !==
						(record.shutdown?.requestId ?? null)
				)
					return stale();
				return once("timer", requestId, input, () => {
					const { configuration } = input;
					const minutes = configuration.streamTimeoutMinutes;
					const receipt = {
						requestId,
						configuration,
						appliedAt: iso(now()),
						scheduledShutdownAt: minutes ? iso(now() + minutes * 60000) : null,
					};
					options.persistChannel();
					record.shutdown = receipt;
					log("LIVE_AUTO_SHUTDOWN_UPDATE", receipt);
				});
			}
			if (suffix === "esam-media-point") {
				if (body.expectedRunId !== undefined && body.expectedRunId !== runId)
					return stale();
				const point = esamMediaPointCreateSchema.safeParse(
					body.mediaPoint,
				).data;
				if (
					!point ||
					body.bitmovinAccountId !== DEMO_ACCOUNT_ID ||
					!liveChannelPlanSchema.parse(row.plan).start.adInsertion
						?.enableEsamMediaPointInsertion
				)
					return reject("Invalid or disabled ESAM media point.");
				log("ESAM_MEDIA_POINT", { signalCount: point.signals.length });
				save();
				return json(
					{ insertedAt: iso(now()), encodingId: row.bitmovinEncodingId },
					201,
				);
			}
		}
		return { route, action, patch, decorate };
	}
	function deadline(
		id: string,
		run: { id: string; createdAt: number; endedAt?: number },
		firstRunningAt: number,
		initialTimeoutMinutes?: number,
	): Deadline | undefined {
		const { state } = channel(id);
		const item = state.schedules.find((s) => s.status === "ARMED");
		const scheduledAt = item ? Date.parse(item.fireAt) : Infinity;
		if (run.endedAt === undefined) {
			const receipt = state.runs[run.id]?.shutdown;
			// Explicit timer replacements can also disarm the initial limit.
			const shutdown = receipt
				? receipt.scheduledShutdownAt
					? Date.parse(receipt.scheduledShutdownAt)
					: Infinity
				: initialTimeoutMinutes
					? run.createdAt + initialTimeoutMinutes * 60000
					: Infinity;
			const cap = state.maxRunMinutes
				? Math.max(
						firstRunningAt + state.maxRunMinutes * 60000,
						state.capEditedAt ?? 0,
					)
				: Infinity;
			const at = Math.min(cap, shutdown);
			// A fresh START can reuse the channel and its keys at the exact
			// cutoff. End this run first, just as we do for ties across channels.
			if (
				at < scheduledAt ||
				(item?.action === "START" && at === scheduledAt)
			) {
				return { id, at };
			}
		}
		return item && Number.isFinite(scheduledAt)
			? { id, at: scheduledAt, item }
			: undefined;
	}

	function fire(
		{ id, at, item }: Deadline,
		row: DemoRecord,
		program?: LiveProgramSchedule,
	) {
		if (!item) {
			options.transition(id, "stop", at);
			return;
		}
		const { action } = item;
		const current = row.currentRun as DemoRecord;
		const runId = String(current.id);
		function apply(item: Scheduled): Partial<LiveScheduleDto> {
			const failed = (error: string): Partial<LiveScheduleDto> => ({
				status: "ERROR",
				outcome: "FAILED",
				outcomeEvidenceKind: "EFFECT_FAILED",
				error,
			});
			if (item.targetRunId && item.targetRunId !== runId)
				return {
					status: "SKIPPED_STALE_GENERATION",
					outcome: "FAILED",
					outcomeEvidenceKind: "STALE_GENERATION_REFUSAL",
				};
			if (action === "START" || action === "STOP") {
				const start = action === "START";
				const noop = start
					? row.status === "RUNNING"
					: row.status === "STOPPED";
				if (!noop) {
					try {
						if (!options.transition(id, start ? "start" : "stop", at))
							return failed("LIVE_ACTION_STATE_CHANGED");
					} catch (err) {
						return failed(
							err instanceof LiveStreamKeyError
								? err.code
								: "LIVE_TRANSITION_FAILED",
						);
					}
				}
				return {
					status: noop ? "COMPLETED" : "FIRED",
					outcome: "DELIVERED",
					outcomeEvidenceKind: start ? "PROVIDER_RUNNING" : "PROVIDER_TERMINAL",
				};
			}
			if (row.status !== "RUNNING") return failed("LIVE_ACTION_STATE_CHANGED");
			if (action === "SLATE_IN") {
				// Insertable media IDs are encoding-specific. A replacement run
				// must use its own registration of the program source.
				const prepared =
					item.derived &&
					program?.slate &&
					channel(id).state.program?.runId !== runId
						? demoSlateMedia(
								program.slate.source.key,
								Date.parse(String(current.createdAt)),
							)
						: undefined;
				if (
					prepared?.normalizationId &&
					!localGpuAllows("NORMALIZE", runtime.gpu())
				)
					return failed("LOCAL_GPU_DISABLED");
				const contentId = prepared?.id ?? item.insertableContentId;
				const response = context(row, at, prepared).route(
					"insertable-content/schedule",
					"POST",
					{
						bitmovinAccountId: DEMO_ACCOUNT_ID,
						requestId: item.id,
						schedule: {
							contentId,
							durationInSeconds: item.slateDurationSeconds ?? undefined,
							runAt: iso(at),
						},
					},
					new URL("https://demo.invalid/"),
				);
				return response?.ok
					? {
							status: "FIRED",
							outcome: "SLATE_ARMED",
							outcomeEvidenceKind: "SLATE_ARMED",
							insertableContentId: contentId,
						}
					: failed("SLATE_UNAVAILABLE");
			}
			if (
				!localGpuAllows(
					action === "FEEDER_START" ? "FEEDER_START" : "FEEDER_TAKEOVER",
					runtime.gpu(),
				)
			)
				return failed("LOCAL_GPU_DISABLED");
			const source =
				action === "FEEDER_START"
					? program?.slate?.source
					: program?.programFeed?.source;
			return source && options.feed(id, source, action, at)
				? {
						status: "FIRED",
						outcome: "PROCESS_PUSHING",
						outcomeEvidenceKind: "FEEDER_PROCESS_PUSHING",
					}
				: failed("FEEDER_UNAVAILABLE");
		}
		const result = apply(item);
		// Starting a new airing can prune an old run. Keep those changes and any slate receipt.
		const { state, save } = channel(id);
		const saved = state.schedules.find((s) => s.id === item.id);
		if (!saved) return;
		if (action !== "START") saved.targetRunId ??= runId;
		Object.assign(saved, result, {
			firedAt: iso(at),
			outcomeAt: iso(at),
			outcomeEvidenceAt: iso(at),
			outcomeEvidenceVersion: CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
		});
		save();
	}

	return {
		deadline,
		fire,
		parseProgram,
		prepareProgram,
		decorate: (row: DemoRecord): DemoRecord => context(row).decorate(),
		action: (row: DemoRecord, body: DemoRecord) => context(row).action(body),
		patch: (row: DemoRecord, body: DemoRecord) => context(row).patch(body),
		deleteChannel(id: string) {
			runtime.write(`live-ops.${id}`, { runs: {}, schedules: [] });
		},
		prune(id: string, runId: string) {
			const { state, save } = channel(id);
			delete state.runs[runId];
			save();
		},
		async route(row: DemoRecord, suffix: string, request: Request, url: URL) {
			if (
				!/^(?:schedules(?:\/[^/]+)?|auto-shutdown|capture-vmaf|live-to-vod|esam-media-point|insertable-content(?:\/.*)?)$/.test(
					suffix,
				)
			)
				return;
			const input = request.method === "POST" ? await readBody(request) : {};
			return context(row).route(suffix, request.method, input, url);
		},
	};
}
