import {
	assessBandingFrames,
	buildUsageSeries,
	compileLiveRunStepLog,
	compilePlan,
	computeBandingPooled,
	computePooled,
	computePsnrPooled,
	encodingPlanSchema,
	liveChannelPlanSchema,
	type UsageDayRow,
	VMAF_SCORING_VERSION,
} from "@bitovp/core";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "@/app/live/new/build-live-plan";
import type { VmafJobDetail, VmafResultDetail } from "@/app/qc/vmaf-shared";

export const DEMO_VOD_JOB_ID = "00000000-0000-4000-8000-000000000101";
export const DEMO_LIVE_CHANNEL_ID = "00000000-0000-4000-8000-000000000201";
// The production importer clears UUIDs starting 00000000- as sample placeholders.
export const DEMO_ACCOUNT_ID = "de000000-0000-4000-8000-000000000301";
export const DEMO_LIVE_INGEST_ID = "de000000-0000-4000-8000-000000000402";
export const DEMO_STORAGE_ID = "de000000-0000-4000-8000-000000000401";
export const DEMO_GENERIC_S3_ID = "de000000-0000-4000-8000-000000000403";
export const DEMO_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000501";
export const DEMO_USER_ID = "00000000-0000-4000-8000-000000000601";
export const DEMO_BUCKET = "demo-media";
export const DEMO_VOD_SAMPLE_KEY = "samples/big-buck-bunny-10s.mp4";
export const DEMO_VMAF_JOB_ID = "00000000-0000-4000-8000-000000000701";

export type DemoRecord = Record<string, unknown>;

export const demoSession = {
	mode: "users",
	configured: true,
	authenticated: true,
	loginKind: "disabled",
	organizationId: DEMO_ORGANIZATION_ID,
	organizationName: "Demo workspace",
	effectiveUserId: DEMO_USER_ID,
	actorUserId: DEMO_USER_ID,
	displayName: "Demo user",
	role: "ADMIN",
	platformOwner: false,
	isImpersonating: false,
	organizations: [
		{
			id: DEMO_ORGANIZATION_ID,
			name: "Demo workspace",
			slug: "demo",
			role: "ADMIN",
		},
	],
};

export function demoAccount(now = Date.now()) {
	return {
		id: DEMO_ACCOUNT_ID,
		label: "Demo account (simulated)",
		tenantOrgId: null,
		internalHevcV2: false,
		defaults: {
			encoderVersion: "STABLE",
			cloudRegion: "AWS_EU_WEST_1",
			fallbackRegions: [],
			prewarmedPoolIds: [],
		},
		createdAt: new Date(now - 30 * 86_400_000).toISOString(),
		updatedAt: new Date(now).toISOString(),
	};
}

export function demoCredentials(now = Date.now()) {
	return [
		{
			id: DEMO_STORAGE_ID,
			label: "Sample storage (simulated)",
			provider: "AWS_S3",
			config: { region: "eu-west-1" },
			hasSecret: false,
			createdAt: new Date(now - 86_400_000).toISOString(),
			updatedAt: new Date(now).toISOString(),
		},
		...(
			[
				[DEMO_GENERIC_S3_ID, "GENERIC_S3", "S3 compatible"],
				["de000000-0000-4000-8000-000000000404", "AKAMAI_MSL", "Akamai MSL"],
				["de000000-0000-4000-8000-000000000405", "MOQ", "MoQ"],
			] as const
		).map(([id, provider, label]) => ({
			id,
			label: `${label} (simulated)`,
			provider,
			config: {},
			hasSecret: false,
			createdAt: new Date(now - 86_400_000).toISOString(),
			updatedAt: new Date(now).toISOString(),
		})),
		{
			id: DEMO_LIVE_INGEST_ID,
			label: "CMAF ingest (simulated)",
			provider: "LIVE_MEDIA_INGEST",
			config: {},
			hasSecret: false,
			createdAt: new Date(now - 86_400_000).toISOString(),
			updatedAt: new Date(now).toISOString(),
		},
	];
}

export function demoVodPlan() {
	return encodingPlanSchema.parse(
		buildPlan({
			...structuredClone(DEFAULT_WIZARD_STATE),
			name: "Big Buck Bunny · H.264 adaptive streaming",
			accountId: DEMO_ACCOUNT_ID,
			cloudRegion: "AWS_EU_WEST_1",
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					credentialId: DEMO_STORAGE_ID,
					bucket: DEMO_BUCKET,
					path: DEMO_VOD_SAMPLE_KEY,
					name: "Big Buck Bunny sample",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: DEMO_STORAGE_ID,
				bucket: DEMO_BUCKET,
				basePath: "encodings/big-buck-bunny/",
			},
			videos: [
				{ height: 1080, bitrate: 4_500_000 },
				{ height: 720, bitrate: 2_400_000 },
				{ height: 360, bitrate: 800_000 },
			],
			audios: [{ bitrate: 128_000, rate: 48_000 }],
			manifests: { hls: true, dash: true },
		}),
	);
}

export function demoLivePlan() {
	return liveChannelPlanSchema.parse(
		buildLiveChannelPlan({
			...structuredClone(DEFAULT_LIVE_WIZARD_STATE),
			name: "Live studio · monitoring example",
			redundantRtmp: {
				...DEFAULT_LIVE_WIZARD_STATE.redundantRtmp,
				pointsMode: "DYNAMIC",
				ingestPoints: [
					{ applicationName: "live", streamKey: "demo-stream-key" },
					{ applicationName: "backup", streamKey: "demo-backup-key" },
				],
			},
			scte35AdMarkers: true,
			start: {
				...DEFAULT_LIVE_WIZARD_STATE.start,
				streamKey: "demo",
				adInsertion: { enableEsamMediaPointInsertion: true },
			},
			accountId: DEMO_ACCOUNT_ID,
			cloudRegion: "AWS_EU_WEST_1",
			encoderVersion: "STABLE",
			segmentLength: 2,
			output: {
				...DEFAULT_LIVE_WIZARD_STATE.output,
				credentialId: DEMO_STORAGE_ID,
				bucket: DEMO_BUCKET,
				basePath: "live/studio/",
			},
			videos: [
				{
					codec: "H264",
					width: 1920,
					height: 1080,
					bitrate: 4_500_000,
					presetConfiguration: "LIVE_STANDARD",
					h264: { rate: 30 },
				},
				{
					codec: "H264",
					width: 1280,
					height: 720,
					bitrate: 2_400_000,
					presetConfiguration: "LIVE_STANDARD",
					h264: { rate: 30 },
				},
			],
		}),
	);
}

function completedSteps(
	operations: ReturnType<typeof compilePlan>,
	now: number,
	runStart?: number,
) {
	const timestamp = (offset: number) => {
		const at = now + offset;
		return new Date(
			runStart === undefined ? at : Math.max(runStart, Math.min(now, at)),
		).toISOString();
	};
	return operations.map((operation, index) => ({
		...operation,
		status: "DONE",
		resourceId: `demo-resource-${index + 1}`,
		startedAt: timestamp(-45_000 + index * 500),
		finishedAt: timestamp(-44_800 + index * 500),
		request: operation.payload,
		response: { id: `demo-resource-${index + 1}`, status: "FINISHED" },
	}));
}

export function vodRecord(
	id: string,
	rawPlan: unknown,
	now: number,
	status = "FINISHED",
): DemoRecord {
	const plan = encodingPlanSchema.parse(rawPlan);
	const stepLog = completedSteps(compilePlan(plan), now);
	return {
		id,
		name: plan.name,
		labels: ["demo", "Big Buck Bunny"],
		status,
		region: plan.bitmovin.cloudRegion,
		bitmovinAccountId: DEMO_ACCOUNT_ID,
		bitmovinEncodingId: null,
		doneSteps:
			status === "FINISHED" ? stepLog.length : Math.floor(stepLog.length / 2),
		totalSteps: stepLog.length,
		cancelRequested: false,
		error: null,
		createdAt: new Date(now - 60_000).toISOString(),
		updatedAt: new Date(now).toISOString(),
		finishedAt: status === "FINISHED" ? new Date(now).toISOString() : null,
		encodingTimes: {
			queuedAt: new Date(now - 60_000).toISOString(),
			runningAt: new Date(now - 45_000).toISOString(),
		},
		plan,
		stepLog,
		snapshots: {},
		qcVerdict: null,
		playbackLinks: [],
		credentialRefs: {
			[DEMO_STORAGE_ID]: {
				label: "Sample storage (simulated)",
				provider: "AWS_S3",
			},
		},
	};
}

export function demoJobs(now = Date.now()): DemoRecord[] {
	const main = demoVodPlan();
	return [
		vodRecord(DEMO_VOD_JOB_ID, main, now - 18 * 60_000),
		vodRecord(
			"00000000-0000-4000-8000-000000000102",
			{ ...main, name: "Big Buck Bunny · delivery review" },
			now - 65 * 60_000,
		),
		vodRecord(
			"00000000-0000-4000-8000-000000000103",
			{ ...main, name: "Big Buck Bunny · ladder experiment" },
			now - 130 * 60_000,
		),
	];
}

export function heartbeatRaw(now: number, connected = true, runStart = now) {
	const timestamp = new Date(now).toISOString();
	return {
		timestamp,
		status: "RUNNING",
		ingest: {
			status: connected ? "CONNECTED" : "DISCONNECTED",
			healthy: connected,
			streams: [
				{
					streamId: "0",
					mediaType: "VIDEO",
					codec: "H264",
					bitrate: 5_800_000,
					incomingBitrate: 725_000,
					rate: 30,
					width: 1920,
					height: 1080,
					keyFrameIntervalAvg: 2000,
					keyFrameIntervalMax: 2001,
					keyFrameIntervalAvgLastMinute: 2000,
					keyFrameIntervalMaxLastMinute: 2001,
				},
				{
					streamId: "1",
					mediaType: "AUDIO",
					codec: "AAC",
					bitrate: 128_000,
					incomingBitrate: 16_000,
					sampleRate: 48_000,
				},
			],
			droppedPacketsVideo: 2,
			droppedPacketsAudio: 0,
			corruptPacketsVideo: 0,
			corruptPacketsAudio: 0,
		},
		events: [
			{
				time: new Date(runStart).toISOString(),
				details: {
					eventType: "INPUT_CONNECTED",
					message: "Simulated input connected",
				},
			},
		],
		output: {
			manifests: {
				hls: [
					{ manifestUpdates: [{ manifestUpdateWallClockTime: timestamp }] },
				],
			},
		},
	};
}

export function initialDemoRunId(channelId: string) {
	return channelId === DEMO_LIVE_CHANNEL_ID
		? "00000000-0000-4000-8000-000000000211"
		: channelId;
}

export function liveRecord(
	id: string,
	rawPlan: unknown,
	now: number,
	status = "RUNNING",
	run?: { id: string; seq: number; createdAt: number; runningSince: number },
): DemoRecord {
	const start = run?.createdAt ?? now - 18 * 60_000;
	const runId = run?.id ?? initialDemoRunId(id);
	const seq = run?.seq ?? 1;
	const plan = liveChannelPlanSchema.parse(rawPlan);
	const { entries, outputPrefix } = compileLiveRunStepLog(plan, { seq, runId });
	const stepLog = completedSteps(entries, now, start);
	const running = status === "RUNNING";
	const at = new Date(now).toISOString();
	const started = new Date(start).toISOString();
	const runningAt = run?.runningSince ?? start;
	const runningSince =
		runningAt <= now ? new Date(runningAt).toISOString() : null;
	const endedAt = status === "STOPPED" ? at : null;
	const providerStatus = endedAt ? "FINISHED" : status;
	const previousAt =
		now - 20_000 >= start ? new Date(now - 20_000).toISOString() : null;
	const encodingId = `demo-encoding-${seq === 1 ? id : runId}`;
	const raw = heartbeatRaw(now, running, start);
	const sample = {
		at,
		raw,
		deltas: {
			droppedPacketsVideo: 0,
			droppedPacketsAudio: 0,
			corruptPacketsVideo: 0,
			corruptPacketsAudio: 0,
		},
	};
	return {
		id,
		name: plan.name,
		status,
		error: null,
		bitmovinEncodingId: encodingId,
		bitmovinAccountId: DEMO_ACCOUNT_ID,
		createdAt: started,
		updatedAt: at,
		serverNow: at,
		plan,
		stepLog,
		streamKey: "demo-stream-key",
		encoderIp: "203.0.113.10",
		programStartAt: null,
		programEndAt: null,
		maxRunMinutes: null,
		lastHeartbeat: sample,
		liveToVod: null,
		playbackLinks: [],
		technicalDetailsAllowed: false,
		nextSchedule: null,
		health: {
			heartbeat: { at, raw: { ingest: raw.ingest } },
			openAlerts: 0,
			activeFeeders: 0,
			erroredFeeders: 0,
			origin: {
				observed: running ? 2 : 0,
				stale: 0,
				endlist: 0,
				unavailableReason: null,
			},
			runningSince,
			endedAt,
			maxRunMinutes: null,
			provider: {
				providerStatus,
				providerStatusObservedAt: at,
				providerUnknownSince: null,
				providerTerminalAt: endedAt,
			},
		},
		heartbeatReception: {
			state: "available",
			runId,
			configuredIntervalS: 20,
			registration: {
				mode: "PER_ENCODING",
				requestedEncoderVersion: "STABLE",
				resolvedEncoderVersion: "STABLE",
				status: "ACTIVE",
			},
			latest: { receivedAt: at, sampledAt: at, raw },
			previous: previousAt
				? {
						receivedAt: previousAt,
						sampledAt: previousAt,
						raw: heartbeatRaw(Date.parse(previousAt), running, start),
					}
				: null,
			previousReceivedAt: previousAt,
		},
		currentRun: {
			id: runId,
			seq,
			status,
			cancelRequested: false,
			bitmovinEncodingId: encodingId,
			encoderIp: "203.0.113.10",
			streamKey: "demo-stream-key",
			outputPrefix,
			runningSince,
			endedAt,
			programStartAt: null,
			programEndAt: null,
			error: null,
			lastHeartbeat: sample,
			lastHeartbeatAt: at,
			stepLog,
			liveToVod: null,
			originObservation: null,
			createdAt: started,
			queueSeconds: 14,
			providerStatus,
			providerStatusObservedAt: at,
			providerUnknownSince: null,
			providerTerminalAt: endedAt,
		},
	};
}

export function demoChannels(now = Date.now()): DemoRecord[] {
	const plan = demoLivePlan();
	return [
		liveRecord(DEMO_LIVE_CHANNEL_ID, plan, now),
		liveRecord(
			"00000000-0000-4000-8000-000000000202",
			{ ...plan, name: "Event channel · previous broadcast" },
			now - 3_600_000,
			"STOPPED",
		),
	];
}

export function demoHealth(row: DemoRecord, now: number) {
	const run = row.currentRun as DemoRecord;
	const active = row.status === "RUNNING";
	const from = Date.parse(String(run.createdAt));
	const duration = now - from;
	const intervals = Math.min(36, Math.floor(duration));
	const points = Array.from({ length: intervals + 1 }, (_, index) => ({
		atMs:
			intervals > 0 ? from + Math.round((duration * index) / intervals) : now,
		ingest: active && index !== 12,
		encoder: active,
		output: active && index !== 12,
	}));
	const lanes = active ? [{ fromMs: from, toMs: now }] : [];
	return {
		points,
		latest: points.at(-1),
		lanes: { ingest: lanes, encoder: lanes, output: lanes },
		run: {
			id: run.id,
			seq: run.seq,
			status: row.status,
			createdAt: run.createdAt,
			queueSeconds: 14,
		},
		truncated: false,
		outputObservable: true,
		timeline: {
			window: { startMs: from, ...(run.endedAt ? { endMs: now } : {}) },
			events: [
				{ kind: "START_REQUESTED", atMs: from, source: "run" },
				{ kind: "ENCODER_RUNNING", atMs: from + 14_000, source: "run" },
				{ kind: "INPUT_CONNECTED", atMs: from + 18_000, source: "heartbeat" },
				{ kind: "OUTPUT_ACTIVE", atMs: from + 20_000, source: "heartbeat" },
			].filter((event) => event.atMs <= now),
		},
		laneSources: { push: true, pushTruncated: false },
	};
}

export function demoHeartbeatHistory(
	now: number,
	runStart: number | undefined,
) {
	const count =
		runStart === undefined
			? 0
			: Math.min(37, Math.floor((now - runStart) / 30_000) + 1);
	return {
		windowMinutes: 120,
		source: "push",
		points: Array.from({ length: count }, (_, index) => ({
			at: new Date(now - (count - 1 - index) * 30_000).toISOString(),
			ingestStatus: index === 12 ? "DISCONNECTED" : "CONNECTED",
			droppedPacketsVideo: index === 12 ? 2 : 0,
			droppedPacketsAudio: 0,
			corruptPacketsVideo: 0,
			corruptPacketsAudio: 0,
			incomingBitrate: (5_800_000 + Math.sin(index) * 150_000) / 8,
			fps: 30,
			bitrate: 5_800_000,
		})),
	};
}

export function demoUsage(from: string, to: string, now = Date.now()) {
	const start = Date.parse(`${from}T00:00:00.000Z`);
	const end = Date.parse(`${to}T00:00:00.000Z`);
	const count = Math.min(
		366,
		Math.max(0, Math.floor((end - start) / 86_400_000) + 1),
	);
	const rows: UsageDayRow[] = [];
	for (let index = 0; index < count; index += 1) {
		const date = new Date(start + index * 86_400_000)
			.toISOString()
			.slice(0, 10);
		for (const kind of ["VOD", "LIVE"] as const) {
			const minutes = Math.round(
				(kind === "VOD" ? 140 : 80) + Math.sin(index * 0.7) * 35,
			);
			rows.push({
				bitmovinAccountId: DEMO_ACCOUNT_ID,
				date,
				kind,
				bytesEncoded: minutes * 8_000_000,
				timeEncodedS: minutes * 60,
				bytesEgress: minutes * 5_000_000,
				billableMinutes: minutes,
				breakdown: {
					buckets: {
						SD: minutes * 0.2,
						HD: minutes * 0.8,
						UHD: 0,
						AUDIO: 0,
						UNKNOWN: 0,
					},
					liveHdUnits: kind === "LIVE" ? 1 : 0,
					transmuxingMinutes: 0,
					featureMinutes: 0,
					streams: [
						{
							codec: "H264",
							resolution: "HD",
							encodedSeconds: minutes * 60,
							billableMinutes: minutes,
						},
					],
					features: [],
					egress: [
						{
							category: "OUTPUT",
							outputType: "S3",
							region: "eu-west-1",
							bytes: minutes * 5_000_000,
						},
					],
				},
			});
		}
	}
	return buildUsageSeries({
		from,
		to,
		rows,
		accounts: [{ id: DEMO_ACCOUNT_ID, label: "Demo account (simulated)" }],
		accountIds: [DEMO_ACCOUNT_ID],
		cursors: ["VOD", "LIVE"].map((kind) => ({
			bitmovinAccountId: DEMO_ACCOUNT_ID,
			kind: kind as "VOD" | "LIVE",
			sweptThrough: to,
			sweptAt: new Date(now),
		})),
	});
}

export const DEMO_QUALITY_RENDITIONS = [
	{ id: "demo-quality-0", height: 1080, bitrate: 4_500_000, base: 96 },
	{ id: "demo-quality-1", height: 720, bitrate: 2_400_000, base: 91 },
	{ id: "demo-quality-2", height: 360, bitrate: 800_000, base: 78 },
] as const;

/** Illustrative scores for exploring the report UI, not measured results. */
export function demoVmafReport(now = Date.now(), variation = 0, fps = 24) {
	const model = "vmaf_v0.6.1";
	const frameCount = 10 * fps;
	const reference = { width: 1920, height: 1080, fps };
	const thresholds = { warningThreshold: 5, failureThreshold: 10 };
	const preview = { unavailableReason: "MISSING_PROVENANCE" } as const;
	const results = DEMO_QUALITY_RENDITIONS.map(
		({ id, height, bitrate, base }, index) => {
			// The same high-motion passage has a larger impact on lower bitrates.
			const frames = Array.from({ length: frameCount }, (_, frameNum) => {
				const motion = Math.max(
					0,
					1 - Math.abs((frameNum * 24) / fps - 138) / 25,
				);
				const loss = (index + 1) * (9 * motion + 2 * Math.sin(frameNum / 15));
				return {
					frameNum,
					vmaf: base - variation - loss + Math.sin(frameNum / 3),
					psnr:
						42 - variation / 3 - index * 5 - loss / 4 + Math.cos(frameNum / 9),
				};
			});
			const pooled = computePooled(frames);
			// Mirror the API histogram using all frames, without the Node stream reader.
			const { min, max, mean } = pooled;
			const binWidth = (max - min) / 64;
			const bins = Array.from({ length: 64 }, (_, i) => ({
				score: min + (i + 0.5) * binWidth,
				count: 0,
			}));
			for (const { vmaf } of frames) {
				const bin =
					bins[Math.min(bins.length - 1, Math.floor((vmaf - min) / binWidth))];
				if (!bin) throw new Error("Invalid illustrative VMAF score");
				bin.count++;
			}

			// CAMBI follows output presentation time, independent of VMAF scores.
			const bands = Array.from({ length: frameCount }, (_, frameNum) => {
				const timestampSeconds = frameNum / fps;
				const fade = Math.max(0, 1 - Math.abs(timestampSeconds - 7) / 1.5);
				return {
					frameNum,
					timestampSeconds,
					// Use the next timestamp as an exact, exclusive interval end.
					durationSeconds: (frameNum + 1) / fps - timestampSeconds,
					cambi:
						(index + 1) *
						(1 +
							variation / 8 +
							3 * fade +
							0.4 * Math.sin(timestampSeconds * 4)),
				};
			});
			const banding = computeBandingPooled(bands);
			return {
				id,
				renditionRef: { label: `${height}p`, height, bitrate },
				localExecution: {
					version: 1,
					requestedDecode: "cpu",
					decode: {
						reference: { backend: "cpu" },
						distorted: { backend: "cpu" },
					},
					scoring: { backend: "cpu", implementation: "libvmaf", model },
					attempts: 1,
				},
				pooled: {
					...pooled,
					psnr: computePsnrPooled(frames.map((frame) => frame.psnr)),
					banding,
				},
				frames: frames.map((frame) => ({
					...frame,
					...(frame.frameNum === pooled.worstFrame.frameNum
						? { worst: true as const }
						: {}),
				})),
				frameCount,
				// These rows share a ten-second sample. The stills can move together,
				// but illustrative scores cannot establish a measured ranking.
				comparison: {
					version: 2,
					reference,
					clock: { fps, startSeconds: 0, frameCount },
					pairs: Object.fromEntries(
						DEMO_QUALITY_RENDITIONS.filter((peer) => peer.id !== id).map(
							(peer) => [
								peer.id,
								{ sync: true, rank: false, reason: "SCORING" } as const,
							],
						),
					),
				},
				distribution: { frameCount, min, max, mean, binWidth, bins },
				preview,
				bandingPreview: preview,
				bandingExecution: {
					version: 1,
					metric: "CAMBI_NR",
					backend: "cpu",
					implementation: "libvmaf",
					decisionSource: "CPU_REFERENCE",
					coverage: {
						complete: true,
						frameCount,
						durationSeconds: banding.durationSeconds,
					},
				},
				bandingFrames: bands.map((frame) =>
					frame.cambi === banding.max
						? { ...frame, worst: true as const }
						: frame,
				),
				bandingFrameCount: bands.length,
				bandingAssessment: {
					...thresholds,
					...assessBandingFrames(bands, thresholds),
				},
			} satisfies VmafResultDetail;
		},
	);
	return {
		id: DEMO_VMAF_JOB_ID,
		encodingJobId: DEMO_VOD_JOB_ID,
		encodingName: "Illustrative quality report · Big Buck Bunny",
		mode: "VOD",
		model,
		banding: true,
		execution: { backend: "LOCAL", localMode: "CPU" },
		scoringVersion: VMAF_SCORING_VERSION,
		subsample: null,
		status: "FINISHED",
		error: null,
		totalUnits: results.length,
		doneUnits: results.length,
		cores: 4,
		threads: 2,
		concurrency: 2,
		createdAt: new Date(now - 12 * 60_000).toISOString(),
		updatedAt: new Date(now - 11 * 60_000).toISOString(),
		reference,
		results,
	} satisfies VmafJobDetail;
}
