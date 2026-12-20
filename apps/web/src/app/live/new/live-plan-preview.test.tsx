import { liveChannelPlanSchema } from "@bitovp/core";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderLocalized as renderL } from "@/test/render";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { parseImportedLivePlan } from "./live-plan-import";
import {
	evaluateLivePlanDocument,
	evaluateLiveWizardState,
	LivePlanPreview,
	LivePlanSummary,
} from "./live-plan-preview";
import { newLiveState } from "./live-presets";

/** Fixture-equivalent state (live-rtmp-simple — 30 compiled ops; streams reference the input directly, no ingest stream). */
const completeState: LiveWizardState = {
	...DEFAULT_LIVE_WIZARD_STATE,
	name: "Live RTMP Channel (live-rtmp-simple)",
	accountId: "00000000-0000-4000-8000-00000000000a",
	inputKind: "RTMP",
	output: {
		publicRead: false,
		credentialId: "00000000-0000-4000-8000-000000000002",
		kind: "S3",
		bucket: "sample-output-bucket",
		basePath: "output/live-rtmp-simple",
		name: "Test S3 Output",
	},
	videos: [
		{
			codec: "H264",
			height: 1080,
			bitrate: 4_500_000,
			presetConfiguration: "LIVE_STANDARD",
		},
		{
			codec: "H264",
			height: 720,
			bitrate: 3_000_000,
			presetConfiguration: "LIVE_STANDARD",
		},
		{
			codec: "H264",
			height: 360,
			bitrate: 800_000,
			presetConfiguration: "LIVE_STANDARD",
		},
	],
	audios: [{ codec: "AAC", bitrate: 128_000, rate: 48_000 }],
	manifests: {
		hls: {
			enabled: true,
			manifestName: "",
			audioGroupId: "",
			audioLanguage: "",
			videoMuxingKind: "",
			audioMuxingKind: "",
			timeshift: 7200,
			liveEdgeOffset: 18,
			insertProgramDateTime: true,
		},
		dash: {
			enabled: true,
			manifestName: "",
			audioLanguage: "",
			representationType: "TEMPLATE",
			timeshift: 7200,
			suggestedPresentationDelay: 12_000,
			minimumUpdatePeriod: 6_000,
			availabilityStartTimeMode: "ON_FIRST_SEGMENT",
		},
	},
	start: {
		streamKey: "myStreamKey",
		liveEncodingMode: "",
		autoRestart: {
			segmentsWrittenTimeout: 60,
			scheduleExpression: "",
			restartOnEncoderError: true,
		},
		autoShutdown: { bytesReadTimeoutSeconds: 3600, streamTimeoutMinutes: 720 },
		reupload: {},
	},
};

describe("evaluateLiveWizardState", () => {
	it("accepts AUTO imports with either provider without changing the document", () => {
		const raw = buildLiveChannelPlan({
			...completeState,
			cloudRegion: "AUTO",
			output: { ...completeState.output, kind: "GENERIC_S3" },
		});
		const before = JSON.stringify(raw);
		for (const provider of ["AKAMAI_OBJECT_STORAGE", "AWS_S3"] as const) {
			const evaluation = evaluateLivePlanDocument(raw, undefined, {
				credentialProviders: new Map([
					[completeState.output.credentialId, provider],
				]),
			});
			if (!evaluation.ok) throw Error("parseable fixture");
			expect(evaluation.issues.some((i) => i.level === "error")).toBe(false);
			expect(evaluation.ops.length > 0).toBe(true);
		}
		expect(JSON.stringify(raw)).toBe(before);
	});
	it("compiles AWS storage and region without deployment restrictions", () => {
		const evaluation = evaluateLiveWizardState(completeState);
		if (!evaluation.ok) throw Error("parseable fixture");
		expect(evaluation.issues.some((i) => i.level === "error")).toBe(false);
		expect(evaluation.ops.length).toBeGreaterThan(0);
	});
	it("reports incomplete for the empty default state without crashing", () => {
		const evaluation = evaluateLiveWizardState(DEFAULT_LIVE_WIZARD_STATE);
		expect(evaluation.ok).toBe(false);
	});

	it("compiles the fixture-equivalent state to the ledgered 30 operations", () => {
		const evaluation = evaluateLiveWizardState(completeState);
		if (!evaluation.ok) {
			throw new Error("expected a valid plan");
		}
		expect(evaluation.issues).toEqual([]);
		expect(evaluation.ops).toHaveLength(30);
		expect(evaluation.ops[0]?.kind).toBe("CREATE_INPUT_RTMP");
		expect(evaluation.ops.at(-1)?.kind).toBe("AWAIT_LIVE_RUNNING");
	});

	it("surfaces the C8 over-budget error inline and compiles nothing (never clamps)", () => {
		const evaluation = evaluateLiveWizardState({
			...completeState,
			manifests: {
				...completeState.manifests,
				hls: { ...completeState.manifests.hls, timeshift: 400_000 },
			},
		});
		if (!evaluation.ok) {
			throw new Error("expected a parseable plan");
		}
		const c8 = evaluation.issues.filter((i) => i.code === "C8");
		expect(c8.some((i) => i.level === "error")).toBe(true);
		expect(evaluation.ops).toEqual([]);
		renderL(<LivePlanPreview evaluation={evaluation} />);
		expect(screen.getByText("blocked")).toBeInTheDocument();
		expect(screen.getAllByText(/\[C8\]/).length).toBeGreaterThan(0);
	});

	it("warns (not errors) on VOD presets via the LIVE_PRESET_VOD rail", () => {
		const evaluation = evaluateLiveWizardState({
			...completeState,
			videos: [
				{
					codec: "H264",
					height: 720,
					bitrate: 3_000_000,
					presetConfiguration: "VOD_HIGH_QUALITY",
				},
			],
		});
		if (!evaluation.ok) {
			throw new Error("expected a valid plan");
		}
		expect(
			evaluation.issues.some(
				(i) => i.code === "LIVE_PRESET_VOD" && i.level === "warning",
			),
		).toBe(true);
		expect(evaluation.ops.length).toBeGreaterThan(0);
	});

	it("evaluates half-filled state without throwing (zod-safe partials)", () => {
		const evaluation = evaluateLiveWizardState({
			...DEFAULT_LIVE_WIZARD_STATE,
			name: "half",
			inputKind: "SRT",
			srt: {
				...DEFAULT_LIVE_WIZARD_STATE.srt,
				mode: "CALLER",
				host: "",
				callerPort: undefined,
				backups: [
					{
						mode: "CALLER",
						host: "",
						port: undefined,
						credentialId: "",
						keyLength: 128,
					},
				],
			},
			videos: [{ codec: "H265", height: null, bitrate: null }],
			audios: [],
			segmentLength: 0,
			manifests: {
				hls: { ...DEFAULT_LIVE_WIZARD_STATE.manifests.hls, enabled: false },
				dash: { ...DEFAULT_LIVE_WIZARD_STATE.manifests.dash, enabled: false },
			},
			start: { ...DEFAULT_LIVE_WIZARD_STATE.start, streamKey: "" },
		});
		expect(evaluation.ok).toBe(false);
		if (evaluation.ok) {
			throw new Error("expected a zod-incomplete evaluation");
		}
		expect(evaluation.zodMessage.length).toBeGreaterThan(0);
		renderL(<LivePlanPreview evaluation={evaluation} />);
		expect(screen.getByText("In progress")).toBeInTheDocument();
	});
});

describe("LivePlanPreview", () => {
	it.each([
		"RTMP",
		"REDUNDANT_RTMP",
	] as const)("cannot submit a copied %s preview until every masked publishing key is supplied", async (inputKind) => {
		const user = userEvent.setup();
		const dynamic = inputKind === "REDUNDANT_RTMP";
		const points = [
			{ applicationName: "liveA", streamKey: "primaryFeed" },
			{ applicationName: "liveB", streamKey: "backupFeed" },
		];
		const evaluation = evaluateLiveWizardState({
			...completeState,
			inputKind,
			redundantRtmp: {
				...completeState.redundantRtmp,
				pointsMode: "DYNAMIC",
				ingestPoints: points,
				staticIngestPoints: [],
			},
		});
		if (!evaluation.ok) throw Error(evaluation.zodMessage);
		expect(evaluation.ops.length).toBeGreaterThan(0);
		const before = JSON.stringify(evaluation);
		renderL(<LivePlanPreview evaluation={evaluation} />);
		await user.click(screen.getByRole("button", { name: "Copy preview" }));
		const text = await navigator.clipboard.readText();
		expect(text).toBe(screen.getByTestId("live-plan-json").textContent);
		expect(text).not.toContain(completeState.start.streamKey);
		for (const { streamKey } of points) expect(text).not.toContain(streamKey);

		const copy = JSON.parse(text);
		expect(copy.muxings).toEqual(evaluation.plan.muxings);
		const blocked = () => {
			expect(liveChannelPlanSchema.safeParse(copy).success).toBe(false);
			expect(parseImportedLivePlan(JSON.stringify(copy))).toMatchObject({
				ok: true,
				imported: { evaluation: { ok: false } },
			});
			expect(evaluateLivePlanDocument(copy).ok).toBe(false);
		};
		blocked();
		expect(copy.start.streamKey).toBeNull();
		copy.start.streamKey = completeState.start.streamKey;
		if (dynamic) {
			for (const [index, point] of points.entries()) {
				blocked();
				expect(copy.liveInput.ingestPoints[index].streamKey).toBeNull();
				copy.liveInput.ingestPoints[index].streamKey = point.streamKey;
			}
		}
		expect(evaluateLivePlanDocument(copy)).toEqual(evaluation);
		expect(JSON.stringify(evaluation)).toBe(before);
	});
	it("displays the verified reservation name for each channel even when its UUID was uppercase", () => {
		const state = newLiveState("redundant-rtmps-dvr", "live/sample");
		state.accountId = completeState.accountId;
		state.output.credentialId = completeState.output.credentialId;
		state.output.bucket = "events";
		const id = "11111111-1111-4111-8111-1111111111aa";
		state.redundantRtmp.staticIngestPoints[0] = {
			name: "primary",
			streamKeyType: "ASSIGN",
			streamKeyId: id.toUpperCase(),
		};
		const evaluation = evaluateLiveWizardState(state);
		if (!evaluation.ok) throw Error(evaluation.zodMessage);
		renderL(
			<LivePlanSummary
				plan={evaluation.plan}
				ops={evaluation.ops}
				reservationNames={{ [id]: "West station" }}
			/>,
		);
		expect(screen.getByText(/primary · West station · Reuse/)).toBeVisible();
		expect(screen.getByText(/backup · Update the sender/)).toBeVisible();
		expect(document.body.textContent).not.toContain("autoprimary");
		expect(document.body.textContent).not.toContain(state.output.credentialId);
	});
	it("displays the Live JSON preview by default with the operation count", () => {
		renderL(
			<LivePlanPreview evaluation={evaluateLiveWizardState(completeState)} />,
		);
		expect(screen.getByText("30 operations")).toBeInTheDocument();
		expect(screen.getByTestId("live-plan-json").textContent).toContain(
			'"name": "Live RTMP Channel (live-rtmp-simple)"',
		);
		expect(
			screen.getByRole("button", { name: "Copy preview" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Template YAML" }),
		).not.toBeInTheDocument();
	});

	it("switches to the ordered operations and back to JSON", async () => {
		const user = userEvent.setup();
		renderL(
			<LivePlanPreview evaluation={evaluateLiveWizardState(completeState)} />,
		);
		await user.click(screen.getByRole("button", { name: "Operations" }));
		const ops = screen.getByTestId("live-plan-ops");
		expect(ops.textContent).toContain("live-input:main");
		expect(ops.textContent).toContain("START_LIVE_ENCODING");
		await user.click(screen.getByRole("button", { name: "Plan JSON" }));
		expect(screen.getByTestId("live-plan-json").textContent).toContain(
			'"name": "Live RTMP Channel (live-rtmp-simple)"',
		);
	});
});

it.each([
	["ja", "AC3", /音声に関連する診断/, /マニフェストから参照/],
	[
		"en",
		"EAC3",
		/Related audio diagnostics/,
		/referenced by a playable manifest/,
	],
] as const)("summarizes retired audio once and keeps unrelated failures visible (%s)", async (locale, codec, summary, remedy) => {
	const raw = buildLiveChannelPlan(completeState);
	const audio = raw.renditions.find((r) => r.codec === "AAC");
	if (!audio) throw Error("missing fixture audio");
	Object.assign(audio, { codec });
	const evaluation = evaluateLivePlanDocument(raw);
	if (!evaluation.ok) throw Error(evaluation.zodMessage);
	expect(evaluation.ops).toEqual([]);
	expect(evaluation.issues.map((i) => i.code)).toEqual(
		expect.arrayContaining([
			"PLAN_RETIRED_AUDIO_CODEC",
			"LIVE_CODEC_UNSUPPORTED",
			"LIVE_MUXING_CODEC_MISMATCH",
			"LIVE_MUXING_UNREFERENCED",
		]),
	);
	evaluation.issues.push({
		code: "LIVE_MUXING_UNREFERENCED",
		level: "error",
		path: "muxings[0]",
		message: "Independent video issue",
	});
	renderL(<LivePlanPreview evaluation={evaluation} />, locale);
	expect(
		screen.getByText("Independent video issue", { exact: false }),
	).toBeVisible();
	const disclosure = screen.getByText(summary);
	expect(disclosure.closest("details")).not.toHaveAttribute("open");
	expect(
		screen.getAllByText(/AC3 .*Dolby Digital.*EAC3 .*Dolby Digital Plus/),
	).toHaveLength(1);
	expect(
		screen.queryByText(/is not live-encodable|is selected by no playable/),
	).toBeNull();
	expect(screen.getByText(remedy)).toBeVisible();
	expect(disclosure.closest("details")).not.toHaveTextContent(
		"LIVE_MUXING_UNREFERENCED",
	);
	await userEvent.click(disclosure);
	expect(disclosure.closest("details")).toHaveAttribute("open");
	expect(disclosure.closest("details")).toHaveTextContent(
		"LIVE_MUXING_CODEC_MISMATCH",
	);
	expect(disclosure.closest("details")).not.toHaveTextContent(
		"Independent video issue",
	);
});

it("keeps an unreferenced TS video visible while its additional audio is retired", () => {
	const raw = buildLiveChannelPlan(completeState);
	const video = raw.muxings.find((m) => m.kind === "FMP4");
	const audio = raw.renditions.find((r) => r.codec === "AAC");
	if (!video?.destination || !audio) throw Error("missing fixture streams");
	raw.liveManifests = raw.liveManifests.filter((m) => m.kind === "DASH");
	const tsPath = `muxings[${raw.muxings.length}]`;
	raw.muxings.push({
		kind: "TS",
		key: "additional-ts",
		streamKey: video.streamKey,
		additionalStreamKeys: [audio.key],
		segmentNaming: "segment_%number%.ts",
		segmentLength: 2,
		destination: {
			outputKey: video.destination.outputKey,
			path: "output/live-rtmp-simple/extra-ts",
		},
	});
	for (const codec of ["AAC", "AC3"]) {
		Object.assign(audio, { codec });
		const evaluation = evaluateLivePlanDocument(raw);
		if (!evaluation.ok) throw Error(evaluation.zodMessage);
		expect(evaluation.issues).toContainEqual(
			expect.objectContaining({
				code: "LIVE_MUXING_UNREFERENCED",
				path: tsPath,
				level: "error",
			}),
		);
		if (codec === "AAC") continue;
		renderL(<LivePlanPreview evaluation={evaluation} />, "ja");
		const disclosure = screen
			.getByText(/音声に関連する診断/)
			.closest("details");
		expect(disclosure).not.toHaveAttribute("open");
		expect(disclosure).not.toHaveTextContent(tsPath);
		const visible = screen
			.getAllByRole("alert")
			.find(
				(a) =>
					a.textContent?.includes("LIVE_MUXING_UNREFERENCED") &&
					a.textContent.includes(tsPath),
			);
		expect(visible).toBeVisible();
		expect(visible).toHaveTextContent("マニフェスト");
		expect(
			screen.getByText(
				/LIVE_MUXING_CODEC_MISMATCH.*additionalStreamKeys.*fMP4.*AAC/,
			),
		).toBeVisible();
	}
});

it("leaves a video codec error visible when an earlier retired track shares its key", () => {
	const raw = buildLiveChannelPlan(completeState);
	const audio = raw.renditions.find((r) => r.codec === "AAC");
	const video = raw.renditions.find((r) => r.codec === "H264");
	const mux = raw.muxings.find((m) => m.kind === "FMP4");
	if (!audio || !video || !mux?.destination)
		throw Error("missing fixture streams");
	Object.assign(audio, { codec: "AC3" });
	raw.renditions.push({
		key: audio.key,
		codec: "H265",
		ingestKey: video.ingestKey,
		height: 480,
		bitrate: 800000,
	});
	raw.muxings.push({
		kind: "TS",
		key: "ambiguous-ts",
		streamKey: audio.key,
		segmentNaming: "segment_%number%.ts",
		segmentLength: 2,
		destination: {
			outputKey: mux.destination.outputKey,
			path: "output/live-rtmp-simple/ambiguous-ts",
		},
	});
	const evaluation = evaluateLivePlanDocument(raw);
	if (!evaluation.ok) throw Error(evaluation.zodMessage);
	const original = evaluation.issues.find(
		(issue) =>
			issue.code === "LIVE_MUXING_CODEC_MISMATCH" &&
			issue.message.includes("H265 rendition"),
	);
	if (!original) throw Error("missing video codec mismatch");
	renderL(<LivePlanPreview evaluation={evaluation} />);
	expect(screen.getByText(original.message, { exact: false })).toBeVisible();
});

it.each([
	"recording-only",
	"mirror-1",
])("lists every target once when the recording goes to %s", (recordingKey) => {
	const state = newLiveState("live-archive-mp4", "live/show");
	state.accountId = completeState.accountId;
	state.output.credentialId = completeState.output.credentialId;
	state.output.bucket = "origin";
	const output = (bucket: string) => ({ ...state.output, bucket });
	state.mirror = output("mirror-1");
	state.additionalMirrors = [{ key: "mirror-2", output: output("mirror-2") }];
	if (!state.archive) throw Error("Missing recording");
	if (recordingKey === "recording-only")
		state.archive.output = output(recordingKey);
	state.archive.muxing.destination.outputKey = recordingKey;
	const evaluation = evaluateLiveWizardState(state);
	if (!evaluation.ok) throw Error(evaluation.zodMessage);
	expect(evaluation.issues.filter((i) => i.level === "error")).toEqual([]);
	renderL(<LivePlanSummary plan={evaluation.plan} ops={evaluation.ops} />);
	for (const bucket of ["origin", "mirror-1", "mirror-2"]) {
		for (const mux of evaluation.plan.muxings) {
			if (mux.kind !== "MP4" && mux.destination)
				expect(
					screen.getByText(`${bucket} · ${mux.destination.path}`),
				).toBeVisible();
		}
		for (const manifest of evaluation.plan.liveManifests)
			expect(
				screen.getByText(
					`${bucket} · ${manifest.destination.path}/${manifest.manifestName}`,
				),
			).toBeVisible();
	}
	const file = `${state.archive.muxing.destination.path}/archive.mp4`;
	for (const target of new Set([recordingKey, "mirror-1", "mirror-2"]))
		expect(screen.getByText(`${target} · ${file}`)).toBeVisible();
	expect(screen.queryByText(`origin · ${file}`)).toBeNull();
});
