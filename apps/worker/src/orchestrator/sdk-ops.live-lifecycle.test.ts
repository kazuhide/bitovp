import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuditRecorder, createBitmovinSdkOps } from "./sdk-ops";

const encodingId = "00000000-0000-4000-8000-000000000001";
const lifecyclePath = `/encoding/encodings/${encodingId}/live`;
const binding = {
	apiKey: "fixture-only",
	tenantOrgId: "fixture-tenant",
	bitmovinAccountId: "fixture-account",
};

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function providerResult(result: unknown) {
	return Response.json({ status: "SUCCESS", data: { result } });
}

type Action = "stopLiveEncoding" | "restartLiveEncoding";

function expectTransportRequest(
	request: [string, RequestInit] | undefined,
	method: "GET" | "POST",
	suffix: string,
) {
	expect(request?.[0]).toBe(
		`https://api.bitmovin.com/v1${lifecyclePath}/${suffix}`,
	);
	expect(request?.[1].method).toBe(method);
	expect(request?.[1].body).toBeUndefined();
	expect(new Headers(request?.[1].headers).get("X-Tenant-Org-Id")).toBe(
		binding.tenantOrgId,
	);
}

async function runAcceptedAction(action: Action, suffix: "stop" | "restart") {
	const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
		async () => providerResult({ id: encodingId }),
	);
	vi.stubGlobal("fetch", send);
	const audit = vi.fn<AuditRecorder>();
	const sdk = createBitmovinSdkOps(binding, audit);
	await expect(sdk[action](encodingId)).resolves.toBeUndefined();
	expect(send).toHaveBeenCalledOnce();
	expectTransportRequest(send.mock.calls[0], "POST", suffix);
	expect(send.mock.calls[0]?.[1].redirect).toBe("manual");
	expect(audit).toHaveBeenCalledOnce();
	expect(audit.mock.calls[0]?.[0]).toMatchObject({
		method: "POST",
		path: `${lifecyclePath}/${suffix}`,
		response: { id: encodingId },
	});
}

describe("owned Live lifecycle operations through the installed SDK", () => {
	it("sends an exact Live STOP POST once", async () => {
		await runAcceptedAction("stopLiveEncoding", "stop");
	});

	it("sends an exact Live RESTART POST once", async () => {
		await runAcceptedAction("restartLiveEncoding", "restart");
	});

	it.each([
		["stopLiveEncoding", "stop"],
		["restartLiveEncoding", "restart"],
	] as const)("never resends %s after losing the provider response", async (action, suffix) => {
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
			async () => {
				throw new TypeError("connection closed after dispatch");
			},
		);
		vi.stubGlobal("fetch", send);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const sdk = createBitmovinSdkOps(binding, async () => undefined);
		await expect(sdk[action](encodingId)).rejects.toThrow();
		expect(send).toHaveBeenCalledOnce();
		expectTransportRequest(send.mock.calls[0], "POST", suffix);
		expect(warn).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "all manifests by default",
			parameters: {},
			body: {},
		},
		{
			name: "all manifests with an explicitly empty selection and archive shift on",
			parameters: {
				manifestIds: [],
				residualPeriodInSeconds: 600,
				shiftProgressiveMuxingStartPosition: true,
			},
			body: {
				residualPeriodInSeconds: 600,
				shiftProgressiveMuxingStartPosition: true,
			},
		},
		{
			name: "UTC cut with HLS sequence restart",
			parameters: {
				cutoffDateTime: "2026-12-15T12:34:56Z",
				resetMediaSequence: true,
			},
			body: {
				cutoffDateTime: "2026-12-15T12:34:56.000Z",
				resetMediaSequence: true,
			},
		},
		{
			name: "selected manifests with archive shift off",
			parameters: {
				manifestIds: ["hls-1", "dash-1"],
				offsetInSeconds: 30,
				shiftProgressiveMuxingStartPosition: false,
			},
			body: {
				offsetInSeconds: 30,
				manifestIds: ["hls-1", "dash-1"],
				shiftProgressiveMuxingStartPosition: false,
			},
		},
	])("sends exact Live DVR reset requests through the installed SDK for $name", async ({
		parameters,
		body,
	}) => {
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
			async () => providerResult({ id: encodingId }),
		);
		vi.stubGlobal("fetch", send);
		const audit = vi.fn<AuditRecorder>();
		const sdk = createBitmovinSdkOps(binding, audit);
		await expect(
			sdk.resetLiveManifestTimeshift(encodingId, parameters),
		).resolves.toBeUndefined();

		const path = `${lifecyclePath}/reset-live-manifest-timeshift`;
		expect(send).toHaveBeenCalledOnce();
		const [url, request] = send.mock.calls[0] ?? [];
		expect(url).toBe(`https://api.bitmovin.com/v1${path}`);
		expect(request?.method).toBe("POST");
		expect(new Headers(request?.headers).get("X-Tenant-Org-Id")).toBe(
			binding.tenantOrgId,
		);
		expect(JSON.parse(String(request?.body))).toEqual(body);
		expect(audit).toHaveBeenCalledOnce();
		expect(audit.mock.calls[0]?.[0]).toMatchObject({ method: "POST", path });
		expect(
			JSON.parse(JSON.stringify(audit.mock.calls[0]?.[0].request)),
		).toEqual(body);
	});

	it("reads the scoped current Live heartbeat through the installed SDK", async () => {
		const timestamp = "2026-11-18T01:02:03.000Z";
		const output = {
			segments: {
				uploadOutliers: ["a", "b"].map((dir) => ({
					segmentNumber: 23,
					encodingReferenceMuxingId: encodingId,
					durationMs: 1250,
					uploadStartTime: timestamp,
					segmentOutputPath: dir + "/seg_23.m4s",
				})),
			},
		};
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
			async () =>
				providerResult({
					timestamp,
					ingest: { status: "CONNECTED", droppedPacketsVideo: 0 },
					output,
					events: [],
				}),
		);
		vi.stubGlobal("fetch", send);
		const audit = vi.fn<AuditRecorder>();
		const sdk = createBitmovinSdkOps(binding, audit);
		expect(await sdk.getLiveHeartbeat(encodingId)).toMatchObject({
			timestamp,
			ingest: { status: "CONNECTED", droppedPacketsVideo: 0 },
			output,
			events: [],
		});
		expect(send).toHaveBeenCalledOnce();
		expectTransportRequest(send.mock.calls[0], "GET", "heartbeat");
		expect(audit).not.toHaveBeenCalled();
	});
});
