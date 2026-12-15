import { compileLiveChannel, liveChannelPlanSchema } from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import fixture from "../../../../packages/core/src/live/__fixtures__/live-srt-listener.plan.json";
import zixi from "../../../../packages/core/src/live/__fixtures__/live-zixi.plan.json";
import { providerResourcesFromStepLog } from "../verify/runner-live";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());
it.each([
	[undefined, "CHUNKED_TEXT", true],
	[undefined, "FMP4", false],
	["TTML", "CHUNKED_TEXT", false],
	["TTML", "FMP4", true],
	["TTML", "CMAF", true],
] as const)("executes Live %s subtitles in %s through the installed SDK using generated resource IDs", async (inputFormat, packaging, hls) => {
	const track = {
		key: "ja",
		inputFormat,
		position: 2,
		inputPath: "/",
		language: "ja",
		label: "日本語",
		packaging,
		segmentLength: 6,
		destination: { outputKey: "origin", path: "out/subtitles/ja" },
	};
	const p = liveChannelPlanSchema.parse({
		...fixture,
		bitmovin: { ...fixture.bitmovin, encoderVersion: "2.295.0" },
		dvbSubtitles: [track],
	});
	const operations = compileLiveChannel(p).filter(
		(o) => o.step.startsWith("dvb:") || o.step.includes(":dvb:"),
	);
	const requests: { path: string; body: Record<string, unknown> }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			if (init.method !== "POST") throw Error("unexpected fixture method");
			requests.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json({
				status: "SUCCESS",
				data: { result: { id: `receipt-${requests.length}` } },
			});
		}),
	);
	const sdk = createBitmovinSdkOps({ apiKey: "offline-only" }, async () => {});
	const ids = new Map([
		["encoding", "enc"],
		["live-input:main", "transport"],
		["output:origin", "store"],
		["manifest:hls", "hls-id"],
		["manifest:dash", "dash-id"],
		["manifest:dash:period", "period-id"],
	]);
	for (const op of operations) {
		const result = await executeStep(op, {
			sdk,
			ids,
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 100, sleep: async () => {} },
		});
		if (!result.resourceId) throw Error("Missing created resource");
		ids.set(op.step, result.resourceId);
	}
	const journal = operations.map((op) => ({
		...op,
		resourceId: ids.get(op.step),
		status: "DONE",
	}));
	expect(providerResourcesFromStepLog(journal).streamIds).toEqual({
		"dvb:ja": "receipt-3",
	});

	expect(requests[0]).toMatchObject({
		path: "/v1/encoding/encodings/enc/input-streams/subtitles/dvb-subtitle",
		body: {
			type: "DVB_SUBTITLE",
			inputId: "transport",
			position: 2,
			inputPath: "/",
			selectionMode: "POSITION_ABSOLUTE",
		},
	});
	if (inputFormat === "TTML")
		expect(requests[1]).toEqual({
			path: "/v1/encoding/configurations/subtitles/imsc",
			body: { type: "IMSC", styling: { mode: "DROP_STYLING" } },
		});
	else
		expect(requests[1]?.path).toBe(
			"/v1/encoding/configurations/subtitles/webvtt",
		);
	expect(requests[2]).toMatchObject({
		path: "/v1/encoding/encodings/enc/streams",
		body: {
			codecConfigId: "receipt-2",
			inputStreams: [{ inputStreamId: "receipt-1" }],
		},
	});
	const name = packaging.toLowerCase().replace("_", "-");
	expect(requests[3]).toMatchObject({
		path: `/v1/encoding/encodings/enc/muxings/${name}`,
		body: {
			segmentLength: 6,
			segmentNaming:
				packaging === "CHUNKED_TEXT"
					? inputFormat === "TTML"
						? "segment_%number%.ttml"
						: "segment_%number%.vtt"
					: "segment_%number%.m4s",
			streams: [{ streamId: "receipt-3" }],
			outputs: [{ outputId: "store", outputPath: "out/subtitles/ja" }],
		},
	});
	expect(requests[3]?.body.initSegmentName).toBe(
		packaging === "CHUNKED_TEXT" ? undefined : "init.mp4",
	);
	const sub = requests.find((r) => r.path.includes("/adaptationsets/subtitle"));
	expect(sub?.body).toMatchObject({ lang: "ja" });
	const rep = requests.find((r) => r.path.includes("/representations/"));
	expect(rep?.path).toContain(
		`/periods/period-id/adaptationsets/${ids.get("manifest:dash:dvb:ja:set")}/representations/${name}`,
	);
	expect(rep?.body).toMatchObject({ muxingId: "receipt-4", encodingId: "enc" });
	const media = requests.find((r) => r.path.includes("/media/subtitles"));
	if (hls)
		expect(media?.body).toMatchObject({
			muxingId: "receipt-4",
			streamId: "receipt-3",
			groupId: "subtitles",
			language: "ja",
			uri: "subtitles_ja.m3u8",
		});
	else expect(media).toBeUndefined();
});

it("creates and attaches Zixi DVB burn-in through the installed SDK before start", async () => {
	const plan = liveChannelPlanSchema.parse({
		...zixi,
		dvbBurnIns: [{ renditionKey: "v720", position: 5 }],
	});
	const operations = compileLiveChannel(plan).filter((op) =>
		op.step.includes("dvb-burn-in"),
	);
	const requests: { path: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			requests.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json({
				status: "SUCCESS",
				data: { result: { id: `resource-${requests.length}` } },
			});
		}),
	);
	const sdk = createBitmovinSdkOps({ apiKey: "offline-only" }, async () => {});
	const ids = new Map([
		["encoding", "encoding"],
		["live-input:main", "zixi-transport"],
		["stream:v720", "video-rendition"],
	]);
	for (const op of operations) {
		const result = await executeStep(op, {
			sdk,
			ids,
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		});
		if (!result.resourceId) throw new Error("Missing DVB burn-in resource");
		ids.set(op.step, result.resourceId);
	}
	expect(requests).toEqual([
		{
			path: "/v1/encoding/encodings/encoding/input-streams/ingest",
			body: {
				type: "INGEST",
				inputId: "zixi-transport",
				inputPath: "/",
				selectionMode: "POSITION_ABSOLUTE",
				position: 5,
			},
		},
		{
			path: "/v1/encoding/encodings/encoding/streams/video-rendition/burn-in-subtitles/dvbsub",
			body: { inputStreamId: "resource-1" },
		},
	]);
});
