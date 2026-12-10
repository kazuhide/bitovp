const SHOW_HLS = "layout-fixture/live/stream.m3u8";

export function withMonitoringData(
	data,
	{ channelApi, runApi, output, baseURL, plan },
) {
	const { run, channel, health } = data;
	const at = Date.parse(run.createdAt);
	const encodingId = run.bitmovinEncodingId;
	const iso = (offset) => new Date(at + offset).toISOString();
	const raw = (offset) => ({
		timestamp: iso(offset),
		ingest: {
			status: "CONNECTED",
			healthy: true,
			droppedPacketsVideo: 0,
			droppedPacketsAudio: 0,
			corruptPacketsVideo: 0,
			corruptPacketsAudio: 0,
			streams: [
				{
					mediaType: "VIDEO",
					incomingBitrate: 375_000,
					rate: 30,
					keyFrameIntervalAvg: 2000,
				},
				{ mediaType: "AUDIO", incomingBitrate: 16_000, rate: 48_000 },
			],
		},
		output: { segments: { totalProcessingStatsMs: { mean: 240 } } },
	});
	const rows = [21_000, 51_000].map((offset, index) => ({
		id: `00000000-0000-4000-8000-10000000000${index}`,
		at: iso(offset),
		raw: raw(offset),
		deltas: {},
	}));
	const latestPoll = rows.at(-1);
	const events = [
		{
			key: "first-connect",
			time: iso(7_000),
			eventType: "FIRST_CONNECT",
			message: "Encoder connected to the fixture source",
		},
	];
	const receipts = [22_000, 52_000].map((offset, index) => ({
		id: `00000000-0000-4000-8000-20000000000${index}`,
		receivedAt: iso(offset + 30),
		sampledAt: iso(offset),
		value: raw(offset),
	}));
	run.lastHeartbeat = latestPoll;
	run.lastHeartbeatAt = latestPoll.at;
	channel.lastHeartbeat = latestPoll;
	channel.heartbeatReception = {
		state: "available",
		runId: run.id,
		configuredIntervalS: 20,
		latest: {
			receivedAt: receipts[1].receivedAt,
			sampledAt: receipts[1].sampledAt,
			raw: receipts[1].value,
		},
		previousReceivedAt: receipts[0].receivedAt,
	};
	if (output === "hls") {
		channel.plan = plan;
		channel.playbackLinks = [
			{
				key: "hls",
				kind: "HLS",
				label: "HLS",
				url: new URL(SHOW_HLS, baseURL).href,
				path: SHOW_HLS,
				via: "publicBaseUrls",
			},
		];
		channel.stepLog = run.stepLog = [
			{
				step: "manifest:hls",
				kind: "CREATE_MANIFEST_HLS",
				status: "DONE",
				refs: {},
				payload: { manifestName: "stream.m3u8" },
			},
		];
		run.originObservation = {
			lastFetchAtMs: at + 52_000,
			verifiedPlaylistReads: true,
			playlists: { hls: { segmentCount: 2, hasObservedProgress: true } },
			lastVerdicts: {
				hls: { stale: false, endlist: false, edgeDelaySeconds: 3 },
			},
		};
		health.outputObservable = true;
	}
	const runLog = {
		id: run.id,
		seq: run.seq,
		status: run.status,
		createdAt: run.createdAt,
		endedAt: run.endedAt,
		summary: null,
	};
	const diagnostics = {
		runId: run.id,
		encodingId,
		fetchedAt: iso(57_000),
		kind: "summary",
		data: { status: run.status === "RUNNING" ? "CONNECTED" : "FINISHED" },
	};
	return [
		["/api/credentials", []],
		[
			`${channelApi}/resources`,
			{ resources: [], canManage: false, canRemove: false },
		],
		[
			`${runApi}/resources`,
			{ resources: [], canManage: false, canRemove: false },
		],
		[
			`${channelApi}/heartbeats`,
			{ windowMinutes: 2, points: [], source: "push" },
		],
		[`${runApi}/heartbeats`, { run: runLog, rows, latestEvents: events }],
		[
			`${runApi}/heartbeat-receipts`,
			{ run: { id: run.id, status: run.status }, rows: receipts.reverse() },
		],
		[`${runApi}/diagnostics`, diagnostics],
	];
}
