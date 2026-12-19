import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CompiledOperation,
	compileLiveChannel,
	compilePlan,
	curlForStep,
	encodingPlanSchema,
	liveChannelPlanSchema,
	REDACTED,
	redactSecrets,
	validateLiveChannel,
	validatePlan,
} from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditedOperationCases } from "../../../../scripts/api-coverage-test-cases";
import { type ExecutorContext, executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

const load = (family: "plan" | "live", name: string) =>
	JSON.parse(
		readFileSync(
			join(
				__dirname,
				`../../../../packages/core/src/${family}/__fixtures__/${name}.plan.json`,
			),
			"utf8",
		),
	);

/** Exercise compiler, executor and installed SDK; native fetch is never called. */
async function captureStart(
	operations: CompiledOperation[],
	resolveCredential?: ExecutorContext["resolveCredential"],
) {
	const start = operations.find(
		(operation) =>
			operation.kind === "START_ENCODING" ||
			operation.kind === "START_LIVE_ENCODING",
	);
	if (!start) throw new Error("Missing compiled START");
	const ids = new Map(
		operations.map((operation, index) => [
			operation.step,
			`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		]),
	);
	const encodingId = ids.get(start.refs.encodingId as string);
	if (!encodingId) throw new Error("Missing synthetic encoding reference");
	const requests: { method: string; path: string; body: unknown }[] = [];
	const livePath =
		start.kind !== "START_LIVE_ENCODING"
			? ""
			: start.payload.encodingOption === "CHANNEL"
				? "live/channel/"
				: start.payload.encodingOption === "HD"
					? "live/hd/"
					: "live/";
	const startPath = `/v1/encoding/encodings/${encodingId}/${livePath}start`;
	vi.stubGlobal(
		"fetch",
		async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const method = init?.method ?? "GET";
			expect(url.origin).toBe("https://api.bitmovin.com");
			expect(new Headers(init?.headers).get("X-Api-Key")).toBe(
				"synthetic-only",
			);
			expect(method).toBe("POST");
			expect(url.pathname).toBe(startPath);
			requests.push({
				method,
				path: url.pathname,
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			return new Response(
				JSON.stringify({ data: { result: { status: "CREATED" } } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		},
	);
	const result = await executeStep(start, {
		sdk: createBitmovinSdkOps({ apiKey: "synthetic-only" }, async () => {}),
		ids,
		resolveCredential:
			resolveCredential ??
			(async () => {
				throw new Error("START must not resolve a credential in this fixture");
			}),
		poll: { intervalMs: 1, timeoutMs: 1, sleep: vi.fn() },
	});
	expect(requests.map((request) => request.method)).toEqual(["POST"]);
	return {
		body: requests[0]?.body,
		path: requests[0]?.path,
		ids,
		entry: {
			...start,
			status: "DONE" as const,
			request: redactSecrets(result.request),
		},
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("compiled START through the installed SDK transport", () => {
	it.each([
		["h264Configuration", "pertitle-h264-fmp4-ts-dash-hls-on-aws"],
		["h265Configuration", "pertitle-h265-fmp4-dash-hls-on-aws"],
		["vp9Configuration", "pertitle-vp9-webm-fmp4-dash-on-aws"],
		["av1Configuration", "pertitle-av1-fmp4-dash-on-aws"],
	] as const)("preserves the %s Per-Title configuration on the wire", async (codec, name) => {
		const raw = load("plan", name);
		const plan = encodingPlanSchema.parse({
			...raw,
			perTitle: {
				[codec]: {
					...raw.perTitle[codec],
					minBitrateStepSize: 1.1,
					complexityFactor: 1.2,
					resolutionScaleFactor: 0.2,
					autoRepresentations: { adoptConfigurationThreshold: 0.6 },
					...(codec === "h264Configuration" || codec === "h265Configuration"
						? {
								codecMinBitrateFactor: 0.8,
								codecMaxBitrateFactor: 1.2,
								codecBufsizeFactor: 2,
							}
						: {}),
				},
			},
		});
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const { body } = await captureStart(compilePlan(plan));
		expect(body).toMatchObject({ perTitle: plan.perTitle });
	});

	it("preserves per-title QP and HEVCv2 rate controls on the wire", async () => {
		const base = encodingPlanSchema.parse(
			load("plan", "pertitle-h265-fmp4-dash-hls-on-aws"),
		);
		const config = base.perTitle?.h265Configuration;
		if (!config) throw new Error("Missing HEVC Per-Title fixture");
		const {
			targetQualityCrf: _crf,
			codecBufsizeFactor: _buffer,
			...hevcControls
		} = config;
		const plan = encodingPlanSchema.parse({
			...base,
			internal: { hevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } },
			perTitle: {
				h265V2Configuration: {
					...hevcControls,
					targetQualityQp: 20,
					minBitrateStepSize: 1.1,
					complexityFactor: 1.2,
					resolutionScaleFactor: 0.2,
					autoRepresentations: { adoptConfigurationThreshold: 0.6 },
					codecMinBitrateFactor: 0.8,
					codecMaxBitrateFactor: 1.2,
				},
			},
		});
		const { body } = await captureStart(compilePlan(plan));
		expect(body).toMatchObject({ perTitle: plan.perTitle });
	});

	it.each(
		auditedOperationCases(
			import.meta.url,
			"worker-vod-start",
			["JUST_IN_TIME", "POST_ENCODING"] as const,
			() => ["POST /encoding/encodings/{encoding_id}/start"],
		),
	)("preserves VOD START options with %s manifests", async (timing) => {
		const plan = encodingPlanSchema.parse(
			load("plan", "fixed-bitrate-hls-on-aws"),
		);
		plan.generation = {
			timing,
			encodingMode: "TWO_PASS",
			audioVideoSyncMode: "RESYNC_AT_START",
			handleVariableInputFps: false,
		};
		for (const rendition of plan.renditions)
			if ("presetConfiguration" in rendition)
				rendition.presetConfiguration = null;
		const pools = ["00000000-0000-4000-8000-000000000001"];
		plan.bitmovin.schedulingPriority = 0;
		plan.bitmovin.prewarmedEncoderPoolIds = pools;
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const { body, ids } = await captureStart(compilePlan(plan));
		expect(body).toEqual({
			encodingMode: "TWO_PASS",
			tweaks: { audioVideoSyncMode: "RESYNC_AT_START" },
			handleVariableInputFps: false,
			scheduling: { priority: 0, prewarmedEncoderPoolIds: pools },
			...(timing === "JUST_IN_TIME"
				? {
						manifestGenerator: "V2",
						vodHlsManifests: plan.manifests.map((manifest) => ({
							manifestId: ids.get(`manifest:${manifest.key}`),
						})),
					}
				: {}),
		});
	});

	it("preserves AI output destinations, languages and explicit false controls", async () => {
		const plan = encodingPlanSchema.parse(
			load("plan", "ai-scene-analysis-pertitle"),
		);
		const ai = plan.aiSceneAnalysis;
		if (!ai) throw new Error("Missing AI fixture");
		ai.automaticAdPlacement = {
			allSceneBoundaries: { isEnabled: false, insertCueTags: false },
		};
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const { body, ids } = await captureStart(compilePlan(plan));
		expect(body).toMatchObject({
			perTitle: plan.perTitle,
			aiSceneAnalysis: {
				features: {
					assetDescription: {
						filename: ai.assetDescription.filename,
						outputs: [
							{
								outputId: ids.get("output:origin"),
								outputPath: ai.assetDescription.destination.path,
								acl: [{ permission: "PUBLIC_READ" }],
							},
						],
					},
					automaticAdPlacement: ai.automaticAdPlacement,
					outputLanguageCodes: { outputLanguageCodes: ["ja", "ko"] },
				},
			},
		});
	});

	it.each([
		"av1-fmp4-dash-hls",
		"pertitle-h264-mp4-smooth-drm-on-aws",
	] as const)("resolves delivery and preview manifest references for %s", async (fixture) => {
		const plan = encodingPlanSchema.parse(load("plan", fixture));
		plan.generation.timing = "JUST_IN_TIME";
		if (fixture === "pertitle-h264-mp4-smooth-drm-on-aws") {
			delete plan.perTitle;
			for (const rendition of plan.renditions) {
				if (rendition.codec !== "H264") continue;
				rendition.mode = "STANDARD";
				rendition.bitrate ??= 2_000_000;
				delete rendition.perTitleSettings;
			}
		}
		for (const manifest of plan.manifests)
			if (manifest.kind !== "SMOOTH") manifest.jitPlacement = "VOD_AND_PREVIEW";
		expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
			[],
		);
		const { body, ids } = await captureStart(compilePlan(plan));
		const references = (kind: "HLS" | "DASH" | "SMOOTH") =>
			plan.manifests
				.filter((manifest) => manifest.kind === kind)
				.map(({ key }) => ({
					manifestId: ids.get(`manifest:${key}`),
				}));
		if (fixture === "av1-fmp4-dash-hls") {
			expect(body).toMatchObject({
				vodHlsManifests: references("HLS"),
				vodDashManifests: references("DASH"),
				previewHlsManifests: references("HLS"),
				previewDashManifests: references("DASH"),
			});
		} else {
			expect(body).toMatchObject({ vodSmoothManifests: references("SMOOTH") });
		}
	});

	it("reads the 24/7 channel start request by its encoding ID through the installed SDK", async () => {
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			requests.push(`${init.method} ${new URL(url).pathname}`);
			return Response.json({
				status: "SUCCESS",
				data: {
					result: {
						manifestGenerator: "V2",
						autoShutdownConfiguration: { streamTimeoutMinutes: 10 },
					},
				},
			});
		});
		const sdk = createBitmovinSdkOps(
			{ apiKey: "synthetic-only" },
			async () => {},
		);
		expect(
			await sdk.getLiveStartRequest("owned-encoding", "CHANNEL"),
		).toMatchObject({
			manifestGenerator: "V2",
			autoShutdownConfiguration: { streamTimeoutMinutes: 10 },
		});
		expect(requests).toEqual([
			"GET /v1/encoding/encodings/owned-encoding/live/channel/start",
		]);
	});

	it.each([
		"CUSTOM",
		"HD",
		"CHANNEL",
	] as const)("reconstructs a persisted %s Live start cURL from the SDK request snapshot", async (encodingOption) => {
		const plan = liveChannelPlanSchema.parse(load("live", "live-rtmp-simple"));
		plan.start.encodingOption = encodingOption;
		for (const rendition of plan.renditions)
			if (rendition.codec === "H264")
				rendition.rate = encodingOption === "HD" ? 30 : 60;
		plan.start.reupload = {
			dashManifestInterval: null,
			muxingInitFileInterval: 30,
		};
		plan.adMarkers = { scte35: true, hlsDisablePreannouncing: false };
		for (const manifest of plan.liveManifests) {
			manifest.liveEdgeOffset = 0;
			if (manifest.kind === "HLS") {
				manifest.insertProgramDateTime = true;
				manifest.programDateTimeSettings = {
					source: "SYSTEM_CLOCK",
					placement: { mode: "SECONDS_INTERVAL", interval: 12 },
				};
			} else {
				manifest.suggestedPresentationDelay = 1500;
				manifest.minimumUpdatePeriod = 2250;
			}
		}
		const { body, path, entry } = await captureStart(compileLiveChannel(plan));
		expect(entry.payload.encodingOption).toBe(encodingOption);
		expect(entry.refs.encodingId).toBe("encoding");
		const before = structuredClone(entry);
		const curl = curlForStep(entry);
		if (!curl.ok) throw new Error(curl.code);
		expect(curl.command).toContain(`https://api.bitmovin.com${path}`);
		expect(curl.command).not.toContain(plan.start.streamKey);
		expect(
			JSON.parse(curl.command.split("--data '")[1]?.slice(0, -1) ?? ""),
		).toEqual(redactSecrets(body));
		expect(curl.command).toContain(REDACTED);
		expect(entry).toEqual(before);
	});

	it.each([
		["MANIFEST", true, false],
		["SEGMENTS", false, true],
		[undefined, undefined, undefined],
	] as const)("keeps HLS input source %s, relay passthrough %s and fMP4 signaling %s independent", async (adMarkersSource, scte35Passthrough, scte35) => {
		const credentialId = "00000000-0000-4000-8000-000000000007";
		const url = "https://origin.example.test/primary.m3u8";
		const publishingPoint =
			"https://relay.example.test/live.isml?token=synthetic";
		const plan = liveChannelPlanSchema.parse({
			...load("live", "live-rtmp-simple"),
			liveInput: { kind: "HLS", key: "main", url, adMarkersSource },
			outputs: [
				{
					kind: "LIVE_MEDIA_INGEST",
					key: "origin",
					credentialId,
					scte35Passthrough,
				},
			],
			liveManifests: [],
			adMarkers: scte35 === undefined ? undefined : { scte35 },
		});
		expect(
			validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const ops = compileLiveChannel(plan);
		const ids = new Map(ops.map((op, i) => [op.step, `synthetic-${i}`]));
		const calls: { path: string; body: Record<string, unknown> }[] = [];
		vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			calls.push({
				path: new URL(input).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json({ data: { result: { id: "created" } } });
		});
		const audit = vi.fn(async () => {});
		const sdk = createBitmovinSdkOps({ apiKey: "synthetic-only" }, audit);
		for (const op of ops) {
			if (
				![
					"CREATE_INPUT_HLS_LIVE",
					"CREATE_OUTPUT_LIVE_MEDIA_INGEST",
					"CREATE_MUXING_FMP4",
				].includes(op.kind)
			)
				continue;
			await executeStep(op, {
				ids,
				sdk,
				resolveCredential: async (id) => {
					expect(id).toBe(credentialId);
					return {
						provider: "LIVE_MEDIA_INGEST",
						config: {},
						secret: { publishingPoint },
					};
				},
				poll: { intervalMs: 1, timeoutMs: 50, sleep: vi.fn() },
			});
		}
		const input = calls.find((c) => c.path === "/v1/encoding/inputs/hls")?.body;
		const relay = calls.find(
			(c) => c.path === "/v1/encoding/outputs/live-media-ingest",
		)?.body;
		expect(input).toMatchObject({ url });
		expect(relay).toMatchObject({ publishingPoint });
		expect(JSON.stringify(audit.mock.calls)).not.toContain(publishingPoint);
		if (adMarkersSource) expect(input?.adMarkersSource).toBe(adMarkersSource);
		else expect(input).not.toHaveProperty("adMarkersSource");
		if (scte35Passthrough === undefined)
			expect(relay).not.toHaveProperty("scte35Passthrough");
		else expect(relay?.scte35Passthrough).toBe(scte35Passthrough);
		const muxings = calls.filter((c) => c.path.endsWith("/muxings/fmp4"));
		expect(muxings).toHaveLength(plan.muxings.length);
		for (const { body } of muxings) {
			if (scte35) expect(body.signalScte35AsEmsg).toBe(true);
			else expect(body).not.toHaveProperty("signalScte35AsEmsg");
		}
	});

	it.each([
		"off",
		"defaults",
		"explicit",
	] as const)("maps SCTE-35 %s markers independently of unauthenticated ESAM through the installed SDK", async (mode) => {
		const raw = load("live", "live-rtmp-simple");
		const esam = {
			poisEndpoint: "https://pois.example.test/events",
			adAvailOffset: 0,
		};
		const adInsertion = { enableEsamMediaPointInsertion: false };
		const hlsMarkerTypes = [
			"EXT_OATCLS_SCTE35",
			"EXT_X_SPLICEPOINT_SCTE35",
			"EXT_X_SCTE35",
		];
		const plan = liveChannelPlanSchema.parse({
			...raw,
			start: { ...raw.start, esam, adInsertion },
			adMarkers: {
				scte35: mode !== "off",
				...(mode === "defaults"
					? {}
					: { hlsMarkerTypes, hlsDisablePreannouncing: false }),
			},
		});
		expect(
			validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const { body, ids } = await captureStart(compileLiveChannel(plan));
		expect(body).toMatchObject({
			adInsertionSettings: adInsertion,
			hlsManifests: [{ manifestId: ids.get("manifest:hls") }],
			dashManifests: [{ manifestId: ids.get("manifest:dash") }],
		});
		expect(body).toHaveProperty("esamSettings", esam);
		if (mode === "off") {
			expect(body).not.toHaveProperty("hlsManifests.0.adMarkerSettings");
			expect(body).not.toHaveProperty("dashManifests.0.adMarkerSettings");
			return;
		}
		expect(body).toHaveProperty(
			"hlsManifests.0.adMarkerSettings",
			mode === "defaults"
				? { enabledMarkerTypes: ["EXT_X_DATERANGE"] }
				: { enabledMarkerTypes: hlsMarkerTypes, disablePreannouncing: false },
		);
		expect(body).toHaveProperty("dashManifests.0.adMarkerSettings", {
			periodOption: "SINGLE_PERIOD",
			eventStreamSignalling: "XML_BIN",
		});
	});

	it("preserves Live manifest units, explicit null, zero and false through START", async () => {
		const plan = liveChannelPlanSchema.parse(load("live", "live-rtmp-simple"));
		plan.start.encodingOption = "CUSTOM";
		plan.start.liveEncodingMode = "SINGLE_PASS";
		plan.start.reupload = {
			dashManifestInterval: null,
			muxingInitFileInterval: 30,
		};
		plan.start.autoRestart = {
			restartOnEncoderError: false,
			segmentsWrittenTimeout: 60,
		};
		plan.start.autoShutdown = { streamTimeoutMinutes: 5 };
		for (const manifest of plan.liveManifests) {
			manifest.liveEdgeOffset = 0;
			if (manifest.kind === "HLS") manifest.insertProgramDateTime = false;
			else {
				manifest.suggestedPresentationDelay = 1500;
				manifest.minimumUpdatePeriod = 2000;
			}
		}
		expect(
			validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const { body, ids } = await captureStart(compileLiveChannel(plan));
		expect(body).toMatchObject({
			streamKey: plan.start.streamKey,
			liveEncodingMode: "SINGLE_PASS",
			manifestGenerator: "V2",
			reuploadSettings: {
				dashManifestInterval: null,
				muxingInitFileInterval: 30,
			},
			autoRestartConfiguration: {
				restartOnEncoderError: false,
				segmentsWrittenTimeout: 60,
			},
			autoShutdownConfiguration: { streamTimeoutMinutes: 5 },
			hlsManifests: expect.arrayContaining([
				expect.objectContaining({
					liveEdgeOffset: 0,
					insertProgramDateTime: false,
				}),
			]),
			dashManifests: plan.liveManifests
				.filter((manifest) => manifest.kind === "DASH")
				.map((manifest) => ({
					manifestId: ids.get(`manifest:${manifest.key}`),
					timeshift: manifest.timeshift,
					liveEdgeOffset: 0,
					suggestedPresentationDelay: 1.5,
					minimumUpdatePeriod: 2,
				})),
		});
	});

	it.each([
		"CUSTOM",
		"HD",
		"CHANNEL",
	] as const)("serializes authored %s Live timeouts, signaling and cache controls", async (encodingOption) => {
		const plan = liveChannelPlanSchema.parse(load("live", "live-rtmp-simple"));
		plan.start.encodingOption = encodingOption;
		for (const rendition of plan.renditions)
			if (rendition.codec === "H264")
				rendition.rate = encodingOption === "HD" ? 30 : 60;
		plan.start.liveEncodingMode = "SINGLE_PASS";
		const autoRestart = {
			segmentsWrittenTimeout: 60,
			bytesWrittenTimeout: 61,
			framesWrittenTimeout: 62,
			hlsManifestsUpdateTimeout: 63,
			dashManifestsUpdateTimeout: 64,
			scheduleExpression: "0 5 * * 1",
			restartOnEncoderError: false,
		};
		const autoShutdown = {
			bytesReadTimeoutSeconds: 45,
			streamTimeoutMinutes: 30,
			waitingForFirstConnectTimeoutMinutes: 20,
		};
		const esam = {
			poisEndpoint: "https://pois.example.com/esam",
			acquisitionPointIdentity: "studio-1",
			zoneIdentity: "zone-1",
			adAvailOffset: -600,
		};
		const poisCredentialId = "00000000-0000-4000-8000-000000000005";
		const poisEndpointCredentials = {
			username: "fixture-pois",
			password: "synthetic-only",
		};
		vi.stubEnv("SECRET_EGRESS_ALLOWED_HOSTS", "pois.example.com");
		const cacheControl = {
			hls: {
				multiVariantPlaylist: { cacheControl: "max-age=1" },
				variantPlaylist: { cacheControl: "max-age=2" },
			},
			dash: {
				timelineManifest: { cacheControl: "max-age=3" },
				templateManifest: { cacheControl: "max-age=4" },
			},
			segments: {
				initSegment: { cacheControl: "max-age=5" },
				mediaSegment: { cacheControl: "max-age=6" },
			},
		};
		const adInsertion = {
			enableEsamMediaPointInsertion: true,
			clockSynchronizationMode: "SYSTEM_CLOCK",
		} as const;
		Object.assign(plan.start, {
			autoRestart,
			autoShutdown,
			esam: { ...esam, poisCredentialId },
			cacheControl,
			adInsertion,
		});
		plan.adMarkers = {
			scte35: true,
			hlsMarkerTypes: ["EXT_X_CUE_OUT_IN"],
			hlsDisablePreannouncing: true,
			dashPeriodOption: "MULTI_PERIOD",
			dashEventStreamSignalling: "XML",
		};
		const hls = plan.liveManifests.find((manifest) => manifest.kind === "HLS");
		const dash = plan.liveManifests.find(
			(manifest) => manifest.kind === "DASH",
		);
		if (!hls || !dash) throw new Error("Missing HLS and DASH fixtures");
		Object.assign(hls, {
			timeshift: 90,
			liveEdgeOffset: 8,
			insertProgramDateTime: true,
			programDateTimeSettings: {
				source: "SYSTEM_CLOCK",
				placement: { mode: "SECONDS_INTERVAL", interval: 12 },
			},
		});
		Object.assign(dash, {
			timeshift: 120,
			liveEdgeOffset: 6,
			suggestedPresentationDelay: 1_500,
			minimumUpdatePeriod: 2_500,
			availabilityStartTimeMode: "ON_FIRST_SEGMENT",
		});
		const validated = liveChannelPlanSchema.parse(plan);
		expect(
			validateLiveChannel(validated).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const operations = compileLiveChannel(validated);
		expect(
			operations.find(({ kind }) => kind === "START_LIVE_ENCODING")?.payload
				.encodingOption,
		).toBe(encodingOption);
		const { body, ids, entry } = await captureStart(operations, async (id) => {
			expect(id).toBe(poisCredentialId);
			return {
				provider: "POIS_ENDPOINT",
				config: {},
				secret: poisEndpointCredentials,
			};
		});
		expect(curlForStep(entry)).toEqual({
			ok: false,
			code: "VAULT_FIELDS_OMITTED",
			kind: "START_LIVE_ENCODING",
		});
		expect(body).not.toHaveProperty("encodingOption");
		expect(body).toMatchObject({
			streamKey: plan.start.streamKey,
			liveEncodingMode: "SINGLE_PASS",
			manifestGenerator: "V2",
			autoRestartConfiguration: autoRestart,
			autoShutdownConfiguration: autoShutdown,
			esamSettings: { ...esam, poisEndpointCredentials },
			cacheControlSettings: cacheControl,
			adInsertionSettings: adInsertion,
			hlsManifests: [
				{
					manifestId: ids.get(`manifest:${hls.key}`),
					timeshift: 90,
					liveEdgeOffset: 8,
					insertProgramDateTime: true,
					programDateTimeSettings: {
						programDateTimeSource: "SYSTEM_CLOCK",
						programDateTimePlacement: {
							programDateTimePlacementMode: "SECONDS_INTERVAL",
							interval: 12,
						},
					},
					adMarkerSettings: {
						enabledMarkerTypes: ["EXT_X_CUE_OUT_IN"],
						disablePreannouncing: true,
					},
				},
			],
			dashManifests: [
				{
					manifestId: ids.get(`manifest:${dash.key}`),
					timeshift: 120,
					liveEdgeOffset: 6,
					suggestedPresentationDelay: 1.5,
					minimumUpdatePeriod: 2.5,
					availabilityStartTimeMode: "ON_FIRST_SEGMENT",
					adMarkerSettings: {
						periodOption: "MULTI_PERIOD",
						eventStreamSignalling: "XML",
					},
				},
			],
		});
	});

	it.each(
		auditedOperationCases(
			import.meta.url,
			"worker-live-start",
			["CUSTOM", "HD", "CHANNEL"] as const,
			(variant) => [
				`POST /encoding/encodings/{encoding_id}/live/${variant === "CHANNEL" ? "channel/" : variant === "HD" ? "hd/" : ""}start`,
			],
		),
	)("keeps concurrent %s Live reupload controls independent", async (encodingOption) => {
		const bodies = new Map<string, Record<string, unknown>>();
		vi.stubGlobal(
			"fetch",
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = new URL(String(input));
				expect(url.origin).toBe("https://api.bitmovin.com");
				expect(init?.method).toBe("POST");
				expect(new Headers(init?.headers).get("X-Api-Key")).toBe(
					"synthetic-only",
				);
				const match =
					/^\/v1\/encoding\/encodings\/(nulls|interval|default)\/live\/((?:hd|channel)\/)?start$/.exec(
						url.pathname,
					);
				if (!match) throw new Error("Unexpected synthetic START target");
				expect(match[2]).toBe(
					encodingOption === "CHANNEL"
						? "channel/"
						: encodingOption === "HD"
							? "hd/"
							: undefined,
				);
				bodies.set(match[1] as string, JSON.parse(String(init?.body)));
				await Promise.resolve();
				return new Response(JSON.stringify({ data: { result: {} } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		);
		const sdk = createBitmovinSdkOps(
			{ apiKey: "synthetic-only" },
			async () => {},
		);
		await Promise.all([
			sdk.startLiveEncoding("nulls", {
				encodingOption,
				streamKey: "testStream",
				reuploadSettings: {
					dashManifestInterval: null,
					muxingInitFileInterval: null,
				},
			}),
			sdk.startLiveEncoding("interval", {
				encodingOption,
				streamKey: "testStream",
				reuploadSettings: { dashManifestInterval: 60 },
			}),
			sdk.startLiveEncoding("default", {
				encodingOption,
				streamKey: "testStream",
			}),
		]);
		expect(bodies.size).toBe(3);
		expect(bodies.get("nulls")?.reuploadSettings).toEqual({
			dashManifestInterval: null,
			muxingInitFileInterval: null,
		});
		expect(bodies.get("interval")?.reuploadSettings).toEqual({
			dashManifestInterval: 60,
		});
		expect(bodies.get("default")).not.toHaveProperty("reuploadSettings");
	});
});
