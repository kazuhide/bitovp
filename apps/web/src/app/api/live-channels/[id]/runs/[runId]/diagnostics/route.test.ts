import BitmovinApi, { MessageType, Status, Task } from "@bitmovin/api-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	role: "ADMIN" as "ADMIN" | "OPERATOR" | "VIEWER",
	isImpersonating: false,
	run: vi.fn(),
	provenance: vi.fn(),
	account: vi.fn(),
	audit: vi.fn(),
	summary: vi.fn(),
	ladder: vi.fn(),
	encoding: vi.fn(),
	task: vi.fn(),
	events: vi.fn(),
	streams: vi.fn(),
	srt: vi.fn(),
	srtInput: vi.fn(),
	final: vi.fn(),
	hdStart: vi.fn(),
	channelStart: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: {
			role: mocks.role,
			isImpersonating: mocks.isImpersonating,
			organizationId: "00000000-0000-4000-8000-000000000001",
		},
		prisma: {
			liveChannelRun: { findFirst: mocks.run },
			auditLog: { findMany: mocks.provenance },
		},
	}),
}));
vi.mock("@/lib/server/bitmovin", () => ({
	bitmovinClientForAccount: mocks.account,
}));
vi.mock("@/lib/server/audit", () => ({ writeAuditLog: mocks.audit }));

import { GET as finalGET } from "../final-heartbeat/route";
import { GET } from "./route";

const CHANNEL = "00000000-0000-4000-8000-000000000001";
const RUN = "00000000-0000-4000-8000-000000000002";
const ENCODING = "00000000-0000-4000-8000-000000000003";
const ACCOUNT = "00000000-0000-4000-8000-000000000004";
const INPUT = "00000000-0000-4000-8000-000000000005";
const time = "2026-10-01T00:00:00.000Z";
const context = () => ({
	params: Promise.resolve({ id: CHANNEL, runId: RUN }),
});
const request = (query = "") =>
	new Request(
		`http://test/api/live-channels/${CHANNEL}/runs/${RUN}/diagnostics${query}`,
		{ headers: { "x-bitovp-actor": "tester" } },
	);

beforeEach(() => {
	mocks.role = "ADMIN";
	mocks.isImpersonating = false;
	vi.resetAllMocks();
	mocks.run.mockResolvedValue({
		id: RUN,
		status: "RUNNING",
		endedAt: null,
		bitmovinEncodingId: ENCODING,
	});
	mocks.provenance.mockResolvedValue([{ bitmovinAccountId: ACCOUNT }]);
	mocks.account.mockResolvedValue({
		encoding: {
			statistics: {
				encodings: {
					get: mocks.ladder,
					liveStatistics: {
						get: mocks.summary,
						events: { list: mocks.events },
						streams: { list: mocks.streams },
						srt: { list: mocks.srt, listBySrtInputId: mocks.srtInput },
					},
				},
			},
			encodings: {
				get: mocks.encoding,
				status: mocks.task,
				live: {
					heartbeatFinal: { get: mocks.final },
					hd: { getStartRequest: mocks.hdStart },
					channel: { getStartRequest: mocks.channelStart },
				},
			},
		},
	});
	mocks.summary.mockResolvedValue({
		status: "CONNECTED",
		events: [{ details: { message: "secret" } }],
		statistics: [{ password: "secret" }],
		orgId: "private",
	});
	mocks.encoding.mockResolvedValue({});
	mocks.task.mockResolvedValue({ status: "RUNNING", messages: [] });
	for (const list of [mocks.events, mocks.streams, mocks.srt, mocks.srtInput])
		list.mockResolvedValue({ items: [], totalCount: 0 });
	mocks.final.mockResolvedValue({
		url: "https://provider.example/heartbeat?signature=secret",
	});
});

describe("run-bound observed ladder", () => {
	function observeLadderWire(body: Record<string, unknown>) {
		const api = mocks.account.getMockImplementation()?.();
		mocks.account.mockImplementationOnce(
			async (_ctx, _id, _signal, observe) => {
				mocks.ladder.mockImplementationOnce(async () => {
					await observe(
						`https://api.bitmovin.com/v1/encoding/statistics/encodings/${ENCODING}`,
						Response.json({ data: { result: body } }),
					);
					// The real SDK erases omission at this boundary.
					return { ...body, streams: body.streams ?? [] };
				});
				return api;
			},
		);
	}

	it("shows the video and audio that encoded on an errored run through a single bound read", async () => {
		mocks.role = "OPERATOR";
		mocks.run.mockResolvedValue({
			id: RUN,
			status: "ERROR",
			endedAt: new Date(time),
			bitmovinEncodingId: ENCODING,
		});
		observeLadderWire({
			encodingId: ENCODING,
			streams: [
				{
					streamId: INPUT,
					codec: "H264",
					width: 1280,
					height: 720,
					bitrate: 2_500_000,
					encodedBytes: 440_000_000,
					codecConfigId: "do-not-expose",
				},
				{
					streamId: "00000000-0000-4000-8000-000000000006",
					codec: "AAC",
					bitrate: 128_000,
					encodedSeconds: 1828,
					input: "do-not-expose",
				},
				{
					streamId: "00000000-0000-4000-8000-000000000007",
					codec: "H265",
					encodedBytes: 0,
					encodedSeconds: 0,
				},
			],
			organizationId: "do-not-expose",
		});
		const res = await GET(request("?kind=ladder"), context());
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		const result = await res.json();
		expect(result).toMatchObject({
			kind: "ladder",
			runId: RUN,
			encodingId: ENCODING,
		});
		expect(result.data).toEqual([
			{ streamId: INPUT, codec: "H264", height: 720, bitrate: 2_500_000 },
			{
				streamId: "00000000-0000-4000-8000-000000000006",
				codec: "AAC",
				bitrate: 128_000,
			},
		]);
		expect(mocks.run).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: RUN, liveChannelId: CHANNEL } }),
		);
		expect(mocks.account).toHaveBeenCalledWith(
			expect.anything(),
			ACCOUNT,
			expect.any(AbortSignal),
			expect.any(Function),
		);
		expect(mocks.ladder).toHaveBeenCalledExactlyOnceWith(ENCODING);
		expect(mocks.streams).not.toHaveBeenCalled();
		expect(mocks.encoding).not.toHaveBeenCalled();
		expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain(
			"do-not-expose",
		);
	});

	it.each([
		["omitted", {}, null],
		["explicitly empty", { streams: [] }, []],
		[
			"missing evidence of encoded media",
			{ streams: [{ streamId: INPUT, codec: "H264" }] },
			null,
		],
	])("keeps %s output statistics distinct", async (_case, wire, data) => {
		observeLadderWire({ encodingId: ENCODING, ...wire });
		const res = await GET(request("?kind=ladder"), context());
		expect(res.status).toBe(200);
		expect((await res.json()).data).toEqual(data);
	});

	it("rejects statistics for an encoding other than the bound run", async () => {
		observeLadderWire({ encodingId: INPUT, streams: [] });
		const res = await GET(request("?kind=ladder"), context());
		expect(res.status).toBe(502);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(INPUT);
	});
});

describe("run-bound task diagnostics", () => {
	it.each([
		"GET",
		"HEAD",
	])("refuses raw task %s during owner view-as before reading the run or provider", async (method) => {
		mocks.isImpersonating = true;
		const response = await GET(
			new Request(request("?kind=task&download=task").url, { method }),
			context(),
		);
		expect(response.status).toBe(403);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.provenance).not.toHaveBeenCalled();
		expect(mocks.account).not.toHaveBeenCalled();
		expect(mocks.task).not.toHaveBeenCalled();
	});
	it("denies raw task text to an operator before reading the run or provider", async () => {
		mocks.role = "OPERATOR";
		expect(
			(await GET(request("?kind=task&download=task"), context())).status,
		).toBe(403);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.task).not.toHaveBeenCalled();
	});
	it("retains sanitized task metadata for operators without exposing provider text", async () => {
		mocks.role = "OPERATOR";
		mocks.task.mockResolvedValue({
			status: "ERROR",
			messages: [{ type: "ERROR", text: "password=publisher-secret" }],
		});
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		expect(
			JSON.stringify([await response.json(), mocks.audit.mock.calls]),
		).not.toContain("publisher-secret");
	});
	it("offers bounded task text only as an explicit private download and never in audits", async () => {
		mocks.task.mockResolvedValue({
			status: "ERROR",
			messages: [
				{
					type: "ERROR",
					text: "private-task-message".repeat(1000),
					token: "discard-extra-secret",
				},
			],
		});
		const response = await GET(request("?kind=task&download=task"), context());
		expect(response.status).toBe(200);
		expect(response.headers.get("content-disposition")).toContain(
			"attachment;",
		);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		const result = await response.json();
		expect(result.data.messages[0].text).toHaveLength(16384);
		expect(result.data.messages[0].textTruncated).toBe(true);
		expect(JSON.stringify(result)).not.toContain("discard-extra-secret");
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(
			"private-task-message",
		);
	});
	it.each([
		"?kind=summary&download=task",
		"?download=task",
		"?kind=task&download=anything",
	])("rejects invalid task download scope %s", async (query) => {
		expect((await GET(request(query), context())).status).toBe(400);
		expect(mocks.task).not.toHaveBeenCalled();
	});
	it("reads the immutable run through its original account and audits only task metadata", async () => {
		mocks.task.mockResolvedValue({
			status: "ERROR",
			progress: 42,
			messages: [
				{
					type: "ERROR",
					date: new Date(time),
					text: "password=task-secret https://task-secret.example/ no_application_protocol; moqt-18",
					field: "task-secret",
					more: { code: 123, token: "task-secret" },
					links: [{ href: "https://task-secret.example/" }],
					code: 999,
				},
			],
			error: { message: "task-secret", code: 123 },
			subtasks: [{ name: "task-secret" }],
		});
		const req = request("?kind=task");
		const response = await GET(req, context());
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		const result = await response.json();
		expect(result).toMatchObject({
			kind: "task",
			runId: RUN,
			encodingId: ENCODING,
			data: {
				status: "ERROR",
				progress: 42,
				totalMessageCount: 1,
				messagesTruncated: false,
				messages: [
					{
						type: "ERROR",
						date: time,
						protocolMentions: [
							{ source: "task-message", value: "moqt-18" },
							{ source: "task-message", value: "no_application_protocol" },
						],
					},
				],
			},
		});
		expect(mocks.task).toHaveBeenCalledWith(ENCODING);
		expect(mocks.run).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: RUN, liveChannelId: CHANNEL } }),
		);
		expect(mocks.account).toHaveBeenCalledWith(expect.anything(), ACCOUNT);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				method: "GET",
				path: `/encoding/encodings/${ENCODING}/status`,
				bitmovinAccountId: ACCOUNT,
				request: expect.objectContaining({
					liveChannelId: CHANNEL,
					runId: RUN,
				}),
				response: result,
			}),
			req,
		);
		const saved = JSON.stringify([result, mocks.audit.mock.calls]);
		expect(saved).not.toContain("task-secret");
		expect(saved).not.toMatch(
			/"(?:text|field|more|links|code|error|subtasks)":/,
		);
		expect(mocks.summary).not.toHaveBeenCalled();
		expect(mocks.encoding).not.toHaveBeenCalled();
	});
	it("reports protocol mentions only, deduplicated from exact literal boundaries", async () => {
		mocks.task.mockResolvedValue({
			status: "RUNNING",
			messages: [
				{ text: "moqt-16, moqt-18; moqt-23 (no_application_protocol) moqt-18" },
				{
					text: "xmoqt-16 moqt-180 moqt-23.example moqt-16_suffix MOQT-18 no_application_protocol_extra",
				},
			],
		});
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		const { data } = await response.json();
		expect(data.messages).toEqual([
			{
				protocolMentions: [
					{ source: "task-message", value: "moqt-16" },
					{ source: "task-message", value: "moqt-18" },
					{ source: "task-message", value: "moqt-23" },
					{ source: "task-message", value: "no_application_protocol" },
				],
			},
			{ protocolMentions: [] },
		]);
		expect(JSON.stringify(data)).not.toMatch(
			/negotiated|connected|healthy|success/i,
		);
	});
	it("bounds message output at 100 and reports the provider's full returned count", async () => {
		mocks.task.mockResolvedValue({
			status: "QUEUED",
			messages: [
				...Array.from({ length: 100 }, () => ({ type: "INFO" })),
				{ type: "ERROR", text: "moqt-23 secret" },
			],
		});
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		const { data } = await response.json();
		expect(data).toMatchObject({
			status: "QUEUED",
			totalMessageCount: 101,
			messagesTruncated: true,
		});
		expect(data.messages).toHaveLength(100);
		expect(JSON.stringify([data, mocks.audit.mock.calls])).not.toContain(
			"moqt-23",
		);
	});
	it.each([
		{ messages: undefined, expectedCount: null },
		{ messages: [], expectedCount: null },
	])("treats missing and empty mapped message lists as unknown: $messages", async ({
		messages,
		expectedCount,
	}) => {
		mocks.task.mockResolvedValue({ status: "RUNNING", messages });
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			status: "RUNNING",
			totalMessageCount: expectedCount,
			messages: [],
			messagesTruncated: false,
		});
	});
	it.each([
		{
			name: "omitted messages",
			task: () => new Task({ status: Status.RUNNING }),
			expectedCount: null,
			expectedMessages: [],
		},
		{
			name: "explicit empty messages",
			task: () => new Task({ status: Status.RUNNING, messages: [] }),
			expectedCount: null,
			expectedMessages: [],
		},
		{
			name: "positive messages",
			task: () =>
				new Task({
					status: Status.RUNNING,
					messages: [
						{ type: MessageType.WARNING, date: new Date(time), text: "secret" },
					],
				}),
			expectedCount: 1,
			expectedMessages: [{ type: "WARNING", date: time, protocolMentions: [] }],
		},
	])("preserves uncertainty after the installed SDK Task maps $name", async ({
		task,
		expectedCount,
		expectedMessages,
	}) => {
		mocks.task.mockResolvedValue(task());
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.data).toEqual({
			status: "RUNNING",
			totalMessageCount: expectedCount,
			messages: expectedMessages,
			messagesTruncated: false,
		});
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ response: result }),
			expect.any(Request),
		);
	});
	it.each([
		"CREATED",
		"QUEUED",
		"RUNNING",
		"FINISHED",
		"ERROR",
		"CANCELED",
		"TRANSFER_ERROR",
	])("preserves the SDK task status %s without inferring delivery health", async (status) => {
		mocks.task.mockResolvedValue({ status, messages: [] });
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data.status).toBe(status);
	});
	it("omits invalid optional metrics and message metadata rather than forwarding arbitrary strings", async () => {
		mocks.task.mockResolvedValue({
			status: "ERROR",
			progress: Number.POSITIVE_INFINITY,
			messages: [{ type: "secret-level", date: "secret-date", text: "secret" }],
		});
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			status: "ERROR",
			totalMessageCount: 1,
			messagesTruncated: false,
			messages: [{ protocolMentions: [] }],
		});
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it.each([
		undefined,
		"CONNECTED",
		"secret-status",
	])("fails closed when provider task status is missing or outside the SDK enum: %s", async (status) => {
		mocks.task.mockResolvedValue({ status, messages: [] });
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(502);
		expect(
			JSON.stringify([await response.json(), mocks.audit.mock.calls]),
		).not.toContain("secret-status");
	});
	it("retains the run and original-account guards for task reads", async () => {
		mocks.run.mockResolvedValueOnce(null);
		expect((await GET(request("?kind=task"), context())).status).toBe(404);
		expect(mocks.task).not.toHaveBeenCalled();
		mocks.provenance.mockResolvedValue([
			{ bitmovinAccountId: ACCOUNT },
			{ bitmovinAccountId: INPUT },
		]);
		expect((await GET(request("?kind=task"), context())).status).toBe(409);
		expect(mocks.account).not.toHaveBeenCalled();
		expect(mocks.task).not.toHaveBeenCalled();
	});
	it("rejects account overrides for task reads before DB or provider access", async () => {
		const response = await GET(
			request(`?kind=task&bitmovinAccountId=${INPUT}`),
			context(),
		);
		expect(response.status).toBe(400);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.task).not.toHaveBeenCalled();
	});
	it("reports task read failures safely at the distinct status audit path", async () => {
		mocks.task.mockRejectedValue({
			httpStatusCode: 500,
			message: "https://task-secret.example/?token=task-secret",
			shortMessage: "task-secret",
		});
		const response = await GET(request("?kind=task"), context());
		expect(response.status).toBe(502);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				method: "GET",
				path: `/encoding/encodings/${ENCODING}/status`,
				bitmovinAccountId: ACCOUNT,
				statusCode: 502,
			}),
			expect.any(Request),
		);
		expect(
			JSON.stringify([await response.json(), mocks.audit.mock.calls]),
		).not.toContain("task-secret");
	});
});

describe("run-bound provider diagnostics", () => {
	it("distinguishes the requested encoder tag from the provider-selected version", async () => {
		mocks.encoding.mockResolvedValue({
			encoderVersion: "BETA",
			selectedEncoderVersion: "2.299.0",
			name: "secret-name",
			customData: { url: "https://secret" },
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect(mocks.encoding).toHaveBeenCalledWith(ENCODING);
		const result = await response.json();
		expect(result.data).toEqual({
			status: "CONNECTED",
			encoderVersion: "BETA",
			selectedEncoderVersion: "2.299.0",
		});
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				path: `/encoding/encodings/${ENCODING}`,
				bitmovinAccountId: ACCOUNT,
				response: { encoderVersion: "BETA", selectedEncoderVersion: "2.299.0" },
			}),
			expect.any(Request),
		);
		expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain(
			"secret",
		);
	});
	it.each([
		undefined,
		"BETA",
		"https://secret",
		"2.299.0/private",
	])("does not turn unavailable or invalid selected version %s into the requested tag", async (selectedEncoderVersion) => {
		mocks.encoding.mockResolvedValue({
			encoderVersion: "BETA",
			selectedEncoderVersion,
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			status: "CONNECTED",
			encoderVersion: "BETA",
		});
	});
	it.each([
		404,
		500,
		undefined,
	])("retains genuine summary status when optional Encoding metadata fails (%s)", async (httpStatusCode) => {
		mocks.encoding.mockRejectedValue(
			Object.assign(new Error("https://secret-token"), { httpStatusCode }),
		);
		const req = request();
		const response = await GET(req, context());
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.data).toEqual({ status: "CONNECTED" });
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				path: `/encoding/encodings/${ENCODING}`,
				bitmovinAccountId: ACCOUNT,
				statusCode: httpStatusCode ?? 502,
				response: { error: "Unable to retrieve encoder version metadata" },
			}),
			req,
		);
		expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain(
			"secret-token",
		);
	});
	it("does not take selected version evidence from the statistics response", async () => {
		mocks.summary.mockResolvedValue({
			status: "CONNECTED",
			selectedEncoderVersion: "2.299.0",
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({ status: "CONNECTED" });
	});
	it("keeps requested and selected cloud regions as separate provider evidence", async () => {
		mocks.encoding.mockResolvedValue({
			cloudRegion: "AUTO",
			selectedCloudRegion: "AWS_AP_NORTHEAST_1",
			secret: "do-not-copy",
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			status: "CONNECTED",
			cloudRegion: "AUTO",
			selectedCloudRegion: "AWS_AP_NORTHEAST_1",
		});
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("do-not-copy");
	});
	it.each([
		undefined,
		"AUTO",
		"AWS",
		"https://secret-region",
		"AWS_AP_NORTHEAST_1/private",
	])("does not substitute the request for invalid selected region %s", async (selectedCloudRegion) => {
		mocks.encoding.mockResolvedValue({
			cloudRegion: "AWS_AP_NORTHEAST_1",
			selectedCloudRegion,
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect((await response.json()).data).toEqual({
			status: "CONNECTED",
			cloudRegion: "AWS_AP_NORTHEAST_1",
		});
	});
	it("reads an AISA run through the original account proven by its exact Analysis and Encoding pair", async () => {
		mocks.run.mockResolvedValue({
			id: RUN,
			status: "RUNNING",
			endedAt: null,
			bitmovinEncodingId: ENCODING,
			aisaAnalysisId: INPUT,
		});
		mocks.provenance.mockImplementation(async ({ where }) => {
			const matched = where.OR.some(
				(clause: Record<string, unknown>) =>
					clause.path === "/ai-scene-analysis/live-analyses" &&
					JSON.stringify(clause.AND) ===
						JSON.stringify([
							{ response: { path: ["analysisId"], equals: INPUT } },
							{ response: { path: ["encodingId"], equals: ENCODING } },
						]),
			);
			return matched ? [{ bitmovinAccountId: ACCOUNT }] : [];
		});
		const response = await GET(request(), context());
		expect(response.status).toBe(200);
		expect(mocks.summary).toHaveBeenCalledWith(ENCODING);
		expect(mocks.account).toHaveBeenCalledWith(expect.anything(), ACCOUNT);
	});
	it("reads only the original 24/7 start endpoint and withholds keys, credentials and URLs", async () => {
		const path = `/encoding/encodings/${ENCODING}/live/channel/start`;
		mocks.provenance.mockImplementation(async ({ where }) =>
			where.OR.some((row: { path: string }) => row.path === path)
				? [{ bitmovinAccountId: ACCOUNT }]
				: [],
		);
		const requests: string[] = [];
		mocks.account.mockResolvedValue(
			new BitmovinApi({
				apiKey: "synthetic",
				fetch: async (url, init) => {
					requests.push(
						`${(init as RequestInit).method} ${new URL(url).pathname}`,
					);
					return Response.json({
						status: "SUCCESS",
						data: {
							result: {
								streamKey: "secret-key",
								manifestGenerator: "V2",
								hlsManifests: [
									{
										manifestId: INPUT,
										timeshift: 300,
										url: "https://secret.invalid",
									},
								],
								esamSettings: {
									poisEndpoint: "https://secret.invalid",
									poisEndpointCredentials: { password: "secret" },
								},
							},
						},
					});
				},
			}),
		);
		const res = await GET(request("?kind=channel-start"), context());
		expect(res.status).toBe(200);
		expect(requests).toEqual([`GET /v1${path}`]);
		expect(mocks.account).toHaveBeenCalledWith(expect.anything(), ACCOUNT);
		const result = await res.json();
		expect(result).toMatchObject({
			kind: "channel-start",
			data: {
				manifestGenerator: "V2",
				hlsManifests: [{ manifestId: INPUT, timeshift: 300 }],
			},
		});
		expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain(
			"secret",
		);
		expect(mocks.audit.mock.calls[0]?.[1]?.path).toBe(path);
	});
	it("does not fall back from 24/7 diagnostics or expose a provider failure message", async () => {
		mocks.channelStart.mockRejectedValue(
			Object.assign(new Error("secret-key"), { httpStatusCode: 404 }),
		);
		const res = await GET(request("?kind=channel-start"), context());
		expect(res.status).toBe(404);
		expect(
			JSON.stringify([await res.json(), mocks.audit.mock.calls]),
		).not.toContain("secret-key");
		expect(mocks.hdStart).not.toHaveBeenCalled();
		expect(mocks.summary).not.toHaveBeenCalled();
	});
	it("reports HD start provider errors without falling back to regular start or blank data", async () => {
		mocks.hdStart.mockRejectedValue(
			Object.assign(new Error("secret-key"), { httpStatusCode: 404 }),
		);
		const res = await GET(request("?kind=hd-start"), context());
		expect(res.status).toBe(404);
		expect(
			JSON.stringify([await res.json(), mocks.audit.mock.calls]),
		).not.toContain("secret-key");
		expect(mocks.summary).not.toHaveBeenCalled();
	});
	it("reads HD start details from the original account and whitelists secrets and URLs out of response and audit", async () => {
		mocks.hdStart.mockResolvedValue({
			streamKey: "secret-key",
			manifestGenerator: "V2",
			liveEncodingMode: "STANDARD",
			hlsManifests: [
				{
					manifestId: INPUT,
					timeshift: 600,
					liveEdgeOffset: 10,
					url: "https://secret",
				},
			],
			autoShutdownConfiguration: {
				streamTimeoutMinutes: 30,
				password: "secret",
			},
			esamSettings: { poisEndpoint: "https://secret" },
			unknown: "secret",
		});
		const res = await GET(request("?kind=hd-start"), context());
		expect(res.status).toBe(200);
		expect(mocks.hdStart).toHaveBeenCalledWith(ENCODING);
		expect(mocks.account).toHaveBeenCalledWith(expect.anything(), ACCOUNT);
		const result = await res.json();
		expect(result.data).toEqual({
			manifestGenerator: "V2",
			liveEncodingMode: "STANDARD",
			hlsManifests: [{ manifestId: INPUT, timeshift: 600, liveEdgeOffset: 10 }],
			autoShutdownConfiguration: { streamTimeoutMinutes: 30 },
		});
		expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain(
			"secret",
		);
		expect(mocks.audit.mock.calls[0]?.[1]?.path).toBe(
			`/encoding/encodings/${ENCODING}/live/hd/start`,
		);
	});
	it("uses the exact run and its original audit account, snapshots only safe summary and actor request", async () => {
		const req = request();
		const res = await GET(req, context());
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(await res.json()).toMatchObject({
			kind: "summary",
			runId: RUN,
			encodingId: ENCODING,
			data: { status: "CONNECTED" },
		});
		expect(mocks.run).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: RUN, liveChannelId: CHANNEL } }),
		);
		expect(mocks.account).toHaveBeenCalledWith(expect.anything(), ACCOUNT);
		expect(mocks.summary).toHaveBeenCalledWith(ENCODING);
		expect(mocks.provenance).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					method: "POST",
					statusCode: { gte: 200, lt: 300 },
					OR: [
						{ path: `/encoding/encodings/${ENCODING}/live/start` },
						{ path: `/encoding/encodings/${ENCODING}/live/hd/start` },
						{ path: `/encoding/encodings/${ENCODING}/live/channel/start` },
						{
							path: "/encoding/encodings",
							response: { path: ["id"], equals: ENCODING },
						},
					],
				}),
			}),
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				method: "GET",
				bitmovinAccountId: ACCOUNT,
				request: expect.objectContaining({
					liveChannelId: CHANNEL,
					runId: RUN,
				}),
				response: expect.objectContaining({ data: { status: "CONNECTED" } }),
			}),
			req,
		);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it.each([
		"?offset=-1",
		"?offset=1.5",
		"?limit=101",
		"?limit=0",
		"?limit=",
		"?offset=9007199254740992",
		"?kind=other",
		"?kind=final-heartbeat",
		`?bitmovinAccountId=${ACCOUNT}`,
		`?srtInputId=${INPUT}`,
		"?kind=srt&srtInputId=invalid",
		"?kind=srt&kind=events",
	])("rejects invalid or account-override query %s before DB/provider", async (query) => {
		expect((await GET(request(query), context())).status).toBe(400);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.account).not.toHaveBeenCalled();
	});
	it("rejects invalid ids and missing or wrong-channel runs without provider calls", async () => {
		expect(
			(
				await GET(request(), {
					params: Promise.resolve({ id: CHANNEL, runId: "bad" }),
				})
			).status,
		).toBe(400);
		mocks.run.mockResolvedValue(null);
		expect((await GET(request(), context())).status).toBe(404);
		expect(mocks.account).not.toHaveBeenCalled();
	});
	it.each([
		{ rows: [] },
		{ rows: [{ bitmovinAccountId: null }] },
		{ rows: [{ bitmovinAccountId: ACCOUNT }, { bitmovinAccountId: INPUT }] },
	])("fails closed when original account evidence is missing or ambiguous: %j", async ({
		rows,
	}) => {
		mocks.provenance.mockResolvedValue(rows);
		expect((await GET(request(), context())).status).toBe(409);
		expect(mocks.account).not.toHaveBeenCalled();
	});
	it("does not borrow a current account if the historical account was removed", async () => {
		mocks.account.mockResolvedValue(null);
		expect((await GET(request(), context())).status).toBe(404);
		expect(mocks.summary).not.toHaveBeenCalled();
	});
	it("refuses a run without an encoding", async () => {
		mocks.run.mockResolvedValue({ id: RUN, bitmovinEncodingId: null });
		expect((await GET(request(), context())).status).toBe(409);
		expect(mocks.provenance).not.toHaveBeenCalled();
	});
	it("preserves event page counts/offsets while excluding messages and unknown nested fields", async () => {
		mocks.events.mockResolvedValue({
			items: [
				{
					time: new Date(time),
					details: {
						eventType: "RECONNECT",
						message: "password=secret",
						year: 2026,
						streamKey: "secret",
					},
				},
			],
			totalCount: 8,
		});
		const res = await GET(request("?kind=events&offset=3&limit=1"), context());
		expect(mocks.events).toHaveBeenCalledWith(ENCODING, {
			offset: 3,
			limit: 1,
		});
		expect(await res.json()).toMatchObject({
			kind: "events",
			offset: 3,
			limit: 1,
			totalCount: 8,
			nextOffset: 4,
			data: [{ time, details: { eventType: "RECONNECT", year: 2026 } }],
		});
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it("projects stream metrics and uses default paging", async () => {
		mocks.streams.mockResolvedValue({
			items: [
				{
					time,
					streamInfos: [
						{
							id: INPUT,
							mediaType: "VIDEO",
							codec: "H264",
							width: 1920,
							bytesReadPerSecondAvg: 12000,
							url: "secret",
							password: "secret",
						},
					],
				},
			],
			totalCount: 1,
		});
		const res = await GET(request("?kind=streams"), context());
		expect(mocks.streams).toHaveBeenCalledWith(ENCODING, {
			offset: 0,
			limit: 25,
		});
		expect(await res.json()).toMatchObject({
			kind: "streams",
			nextOffset: null,
			data: [
				{
					time,
					streamInfos: [
						{
							id: INPUT,
							mediaType: "VIDEO",
							codec: "H264",
							width: 1920,
							bytesReadPerSecondAvg: 12000,
						},
					],
				},
			],
		});
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it.each([
		false,
		true,
	])("projects SRT nested numeric metrics, input filter=%s", async (filtered) => {
		const list = filtered ? mocks.srtInput : mocks.srt;
		list.mockResolvedValue({
			items: [
				{
					id: INPUT,
					encodingId: ENCODING,
					srtInputId: INPUT,
					createdAt: new Date(time),
					srtInputSelected: true,
					orgId: "secret",
					userId: "secret",
					link: { rtt: 9, bandwidth: 10, password: "secret" },
					recv: { packetsLost: 2, bytes: "secret" },
					send: { packets: 9 },
					window: { flow: 5, token: "secret" },
				},
			],
			totalCount: 1,
		});
		const res = await GET(
			request(`?kind=srt${filtered ? `&srtInputId=${INPUT}` : ""}`),
			context(),
		);
		const args = filtered
			? [ENCODING, INPUT, { offset: 0, limit: 25 }]
			: [ENCODING, { offset: 0, limit: 25 }];
		expect(list).toHaveBeenCalledWith(...args);
		expect(await res.json()).toMatchObject({
			kind: "srt",
			data: [
				{
					createdAt: time,
					srtInputId: INPUT,
					link: { rtt: 9, bandwidth: 10 },
					recv: { packetsLost: 2 },
					send: { packets: 9 },
					window: { flow: 5 },
				},
			],
		});
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it("keeps an empty page's totalCount without inventing another cursor", async () => {
		mocks.events.mockResolvedValue({ items: [], totalCount: 10 });
		expect(
			await (await GET(request("?kind=events&offset=20"), context())).json(),
		).toMatchObject({ data: [], offset: 20, totalCount: 10, nextOffset: null });
	});
	it("refuses malformed provider pagination rather than silently losing history", async () => {
		mocks.events.mockResolvedValue({ items: [{}] });
		expect((await GET(request("?kind=events"), context())).status).toBe(502);
	});
	it.each([
		[404, 404],
		[409, 409],
		[401, 502],
		[429, 502],
		[500, 502],
	])("maps provider %s to %s without storing or exposing SDK error contents", async (upstream, expected) => {
		mocks.summary.mockRejectedValue({
			httpStatusCode: upstream,
			shortMessage: "signed?token=secret",
			message: "password=secret",
		});
		const res = await GET(request(), context());
		expect(res.status).toBe(expected);
		expect(await res.text()).not.toContain("secret");
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
});

describe("final heartbeat download capability", () => {
	beforeEach(() =>
		mocks.run.mockResolvedValue({
			id: RUN,
			status: "STOPPED",
			endedAt: new Date(time),
			bitmovinEncodingId: ENCODING,
		}),
	);
	it("reads the ended-run final heartbeat through the installed SDK and audits availability only", async () => {
		const capability =
			"https://provider.example/final-heartbeat?signature=fixture";
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
			async () =>
				Response.json({
					status: "SUCCESS",
					data: { result: { url: capability } },
				}),
		);
		mocks.account.mockResolvedValueOnce(
			new BitmovinApi({
				apiKey: "fixture-only",
				tenantOrgId: "fixture-tenant",
				fetch: send,
			}),
		);
		const res = await finalGET(request(), context());
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(await res.json()).toMatchObject({
			kind: "final-heartbeat",
			runId: RUN,
			encodingId: ENCODING,
			data: { url: capability },
		});
		expect(mocks.account.mock.calls[0]?.[1]).toBe(ACCOUNT);
		expect(send).toHaveBeenCalledOnce();
		const [target, init] = send.mock.calls[0] ?? [];
		expect(target).toBe(
			`https://api.bitmovin.com/v1/encoding/encodings/${ENCODING}/live/heartbeat-final`,
		);
		expect(init?.method).toBe("GET");
		expect(init?.body).toBeUndefined();
		expect(new Headers(init?.headers).get("X-Tenant-Org-Id")).toBe(
			"fixture-tenant",
		);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(capability);
	});

	it("returns an HTTPS URL only for an ended run and excludes it from audit storage", async () => {
		const req = request();
		const res = await finalGET(req, context());
		expect(res.status).toBe(200);
		expect(mocks.final).toHaveBeenCalledWith(ENCODING);
		expect(await res.json()).toMatchObject({
			kind: "final-heartbeat",
			runId: RUN,
			encodingId: ENCODING,
			data: { url: "https://provider.example/heartbeat?signature=secret" },
		});
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				path: `/encoding/encodings/${ENCODING}/live/heartbeat-final`,
				response: expect.objectContaining({ data: { available: true } }),
			}),
			req,
		);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("secret");
	});
	it.each([
		"CREATED",
		"PROVISIONING",
		"RUNNING",
		"STOPPING",
	])("refuses %s before the provider call", async (status) => {
		mocks.run.mockResolvedValue({
			id: RUN,
			status,
			endedAt: new Date(time),
			bitmovinEncodingId: ENCODING,
		});
		expect((await finalGET(request(), context())).status).toBe(409);
		expect(mocks.final).not.toHaveBeenCalled();
	});
	it.each([
		"http://provider.example/file",
		"https://user:password@provider.example/file",
		"javascript:alert(1)",
	])("rejects unsafe URL %s", async (url) => {
		mocks.final.mockResolvedValue({ url });
		expect((await finalGET(request(), context())).status).toBe(502);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(url);
	});
	it("rejects account overrides on the final endpoint", async () => {
		expect(
			(await finalGET(request(`?bitmovinAccountId=${ACCOUNT}`), context()))
				.status,
		).toBe(400);
		expect(mocks.final).not.toHaveBeenCalled();
	});
});
