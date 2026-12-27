import {
	compilePlan,
	encodingPlanSchema,
	liveChannelPlanSchema,
	markWithheldPlanSources,
	validatePlan,
	withheldPlanSources,
} from "@bitovp/core";
import {
	applyVodInputFavorite,
	planToWizardState,
	tryImportPresetIntoWizard,
} from "@bitovp/core/wizard";
import { beforeEach, expect, it, vi } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "@/app/live/new/build-live-plan";
import { planToLiveWizardState } from "@/app/live/new/live-plan-to-wizard";
import {
	buildPlan,
	DEFAULT_WIZARD_QC,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "@/app/vod/new/build-plan";
import {
	addVodVideo,
	updateVodVideoHeight,
} from "@/app/vod/new/rendition-copy";
import { protectedVodCopyLayout } from "./protected-vod-copy";
import {
	draftIdentity,
	draftKey,
	mergeWizardDraft,
	projectWizardDraft,
	readWizardDraft,
	readWizardDraftRecord,
	restoreLiveWizardDraft,
	restoreVodWizardDraft,
	WIZARD_DRAFT_MAX_SIZE,
	WIZARD_DRAFT_TTL,
	writeWizardDraft,
} from "./wizard-draft";

beforeEach(() => localStorage.clear());

it("preserves implicit language tags in saved primary manifests across an upgrade and resave", () => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		manifests: {
			hls: true,
			dash: true,
			dashOptions: { representationType: "TIMELINE" },
		},
	};
	const key = "streaming-before-language-default";
	const legacy = {
		version: 3,
		savedAt: Date.now(),
		step: 2,
		kind: "vod",
		value: projectWizardDraft("vod", state),
	};
	const oldBytes = JSON.stringify(legacy);
	localStorage.setItem(key, oldBytes);
	const read = (base: WizardState) => {
		const draft = readWizardDraft(key, "vod");
		if (!draft) throw new Error("Expected saved draft");
		return restoreVodWizardDraft(base, draft);
	};
	const oldManifests = buildPlan({
		...state,
		manifests: {
			...state.manifests,
			hlsOptions: { audioLanguage: "en" },
			dashOptions: { ...state.manifests.dashOptions, audioLanguage: "ja" },
		},
	}).manifests;
	const restored = read(DEFAULT_WIZARD_STATE);
	expect(localStorage.getItem(key)).toBe(oldBytes);
	expect(buildPlan(restored).manifests).toEqual(oldManifests);
	// An old copied draft may omit the original plan's default tags too.
	expect(buildPlan(read(restored)).manifests).toEqual(oldManifests);
	writeWizardDraft(key, "vod", restored, 2);
	expect(buildPlan(read(DEFAULT_WIZARD_STATE)).manifests).toEqual(oldManifests);
	writeWizardDraft(key, "vod", state, 2);
	expect(buildPlan(read(DEFAULT_WIZARD_STATE)).manifests).toMatchObject([
		{ kind: "HLS", audioLanguage: "und" },
		{ kind: "DASH", audioLanguage: "und" },
	]);
});

it("leaves authored, automatic, extra and disabled manifests alone in legacy drafts", () => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		manifests: {
			hls: true,
			dash: true,
			hlsOptions: { audioLanguage: "fr" },
			dashOptions: { generationMode: "DEFAULT" },
			extra: [{ kind: "HLS", key: "additional" }],
		},
	};
	for (const manifests of [
		state.manifests,
		{
			hls: true,
			hlsOptions: { generationMode: "DEFAULT" as const },
			dash: false,
		},
		{ hls: false, dash: true, dashOptions: { audioLanguage: "es" } },
	]) {
		const key = "legacy-manifests";
		localStorage.setItem(
			key,
			JSON.stringify({
				version: 3,
				savedAt: Date.now(),
				step: 2,
				kind: "vod",
				value: projectWizardDraft("vod", { ...state, manifests }),
			}),
		);
		const draft = readWizardDraft(key, "vod");
		if (!draft) throw new Error("Expected old manifest draft");
		expect(
			restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft).manifests,
		).toEqual(manifests);
	}
});

it.each([
	{ encoderPsnr: undefined, flags: [true, false, undefined] },
	{ encoderPsnr: true, flags: [true, true, true] },
	{ encoderPsnr: false, flags: [undefined, undefined, undefined] },
])("restores the VOD encoder PSNR override $encoderPsnr", ({
	encoderPsnr,
	flags,
}) => {
	const state = {
		...DEFAULT_WIZARD_STATE,
		encoderPsnr,
		videos: [
			{
				height: 360,
				bitrate: 300_000,
				extras: { createQualityMetaData: true },
			},
			{
				height: 540,
				bitrate: 600_000,
				extras: { createQualityMetaData: false },
			},
			{ height: 720, bitrate: 3_000_000 },
		],
	};
	writeWizardDraft("encoder-psnr", "vod", state, 5);
	const draft = readWizardDraft("encoder-psnr", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft);
	expect(restored.encoderPsnr).toBe(encoderPsnr);
	expect(
		buildPlan(restored)
			.renditions.slice(0, 3)
			.map((rendition) =>
				"createQualityMetaData" in rendition
					? rendition.createQualityMetaData
					: undefined,
			),
	).toEqual(flags);
});

it.each([
	{ writer: "current", legacy: false, encoderPsnr: true },
	{ writer: "legacy", legacy: true, encoderPsnr: true },
	{ writer: "pre-feature", legacy: true, encoderPsnr: undefined },
])("preserves a $writer banding-only QC draft with encoder PSNR selected", ({
	legacy,
	encoderPsnr,
}) => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		name: "Banding only",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId: "00000000-0000-4000-8000-000000000001",
				bucket: "source",
				path: "sample.mp4",
				name: "Source",
			},
		],
		output: {
			...DEFAULT_WIZARD_STATE.output,
			credentialId: "00000000-0000-4000-8000-000000000002",
			bucket: "delivery",
		},
		videos: [
			{
				height: 360,
				bitrate: 300_000,
				extras: { createQualityMetaData: true },
			},
		],
		encoderPsnr,
		qc: {
			...DEFAULT_WIZARD_QC,
			banding: true,
			only: true,
			gate: {
				onFail: "MARK_ONLY",
				rules: [
					{
						metric: "CAMBI_MAX",
						scope: "PER_RENDITION",
						lte: 6.5,
						severity: "WARN",
					},
				],
			},
		},
	};
	const serialized = writeWizardDraft("banding-only", "vod", state, 5);
	if (!serialized) throw new Error("Expected a serialized draft");
	if (legacy) {
		const record = JSON.parse(serialized);
		expect(record.version).toBe(3);
		delete record.bandingSettings;
		delete record.value.qc.banding;
		delete record.value.qc.gate.rules[0].lte;
		delete record.value.qc.gate.rules[0].severity;
		localStorage.setItem("banding-only", JSON.stringify(record));
	}
	const draft = readWizardDraft("banding-only", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(
		legacy
			? {
					...state,
					encoderPsnr: undefined,
					qc: {
						...DEFAULT_WIZARD_QC,
						...state.qc,
						vmaf: true,
						gate: {
							onFail: "MARK_ONLY",
							rules: [
								{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 },
								...(state.qc?.gate?.rules ?? []),
							],
						},
					},
				}
			: {
					...DEFAULT_WIZARD_STATE,
					qc: {
						...DEFAULT_WIZARD_QC,
						vmaf: true,
						gate: {
							onFail: "MARK_ONLY",
							rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
						},
					},
				},
		draft,
	);
	expect(restored.encoderPsnr).toBe(encoderPsnr);
	expect(restored.videos[0]?.extras?.createQualityMetaData).toBe(true);
	const plan = encodingPlanSchema.parse(buildPlan(restored));
	expect(plan.qc).toMatchObject({ banding: true, vmaf: false, only: true });
	expect(plan.qc?.gate).toEqual(state.qc?.gate);
	expect(plan.manifests).toEqual([]);

	const ops = compilePlan(plan);
	expect(
		ops
			.filter((op) => op.kind.startsWith("CREATE_MUXING_"))
			.map((op) => op.step),
	).toEqual(["qc-muxing:v360"]);
	expect(
		ops.find((op) => op.step === "stream:v360")?.payload,
	).not.toHaveProperty("createQualityMetaData");
	expect(ops.some((op) => op.kind === "CREATE_ENCODING_SUPPLEMENT")).toBe(
		false,
	);
});

it.each([
	{ backend: "LOCAL", localMode: "CPU" },
	{ backend: "CLOUD", profileId: "gcp-qc" },
] as const)("restores delivery when a legacy draft turned off $backend QC", (execution) => {
	const serialized = writeWizardDraft(
		"disabled-cloud-qc",
		"vod",
		{
			...DEFAULT_WIZARD_STATE,
			qc: {
				...DEFAULT_WIZARD_QC,
				only: true,
				execution,
			},
		},
		5,
	);
	if (!serialized) throw new Error("Expected a serialized draft");
	const record = JSON.parse(serialized);
	delete record.bandingSettings;
	localStorage.setItem("disabled-cloud-qc", JSON.stringify(record));

	const draft = readWizardDraft("disabled-cloud-qc", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft);
	expect(restored.qc?.banding).toBeUndefined();
	const plan = buildPlan(restored);
	expect(plan.qc).toBeUndefined();
	expect(plan.manifests).toHaveLength(1);
});

it.each([
	undefined,
	false,
])("allows a current draft to turn off preset banding with %s", (banding) => {
	const base: WizardState = {
		...DEFAULT_WIZARD_STATE,
		qc: { ...DEFAULT_WIZARD_QC, banding: true, only: true },
	};
	writeWizardDraft(
		"disabled-banding",
		"vod",
		{ ...base, qc: { ...base.qc, banding } },
		5,
	);
	const draft = readWizardDraft("disabled-banding", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(base, draft);
	expect(restored.qc?.banding).toBe(banding);
	expect(buildPlan(restored).qc).toBeUndefined();
});

it.each([
	"vod",
	"live",
] as const)("preserves plain %s track labels with punctuation and drops unsafe values", (kind) => {
	const name = "English #2 (Director’s cut?)";
	const state = {
		audios: [
			{
				bitrate: 128_000,
				trackMetadata: { label: name, language: "en-GB", labelLanguage: "" },
			},
			{
				bitrate: 192_000,
				trackMetadata: {
					label: "https://media.invalid/file?token=SYNTHETIC_SECRET",
				},
			},
			{
				bitrate: 96_000,
				trackMetadata: { label: "media/file?token=SYNTHETIC_RELATIVE" },
			},
			{
				bitrate: 64_000,
				trackMetadata: { label: "user:secret@media.invalid#tag" },
			},
		],
		subtitles: [
			{
				source: "sub",
				label: name,
				trackMetadata: { label: name, language: "en-GB" },
			},
		],
	};
	const serialized = writeWizardDraft("track-labels", kind, state, 1);
	expect(serialized).not.toMatch(
		/SYNTHETIC_SECRET|SYNTHETIC_RELATIVE|user:secret/,
	);
	const draft = readWizardDraft("track-labels", kind);
	if (!draft) throw new Error("Missing track label draft");
	const restored = mergeWizardDraft(
		{
			audios: [] as typeof state.audios,
			subtitles: [] as typeof state.subtitles,
		},
		draft.value,
		kind,
	);
	expect(restored.audios.map((audio) => audio.trackMetadata)).toEqual([
		{ label: name, language: "en-GB" },
		undefined,
		undefined,
		undefined,
	]);
	if (kind === "vod")
		expect(restored.subtitles[0]).toMatchObject({
			label: name,
			trackMetadata: { label: name, language: "en-GB" },
		});
});

it.each([
	"vod",
	"live",
] as const)("withholds path-shaped %s labels with opaque private queries", (kind) => {
	const opaqueLabels = [
		"media/episode.mp4?OPAQUE_QUERY",
		"episode.m3u8?OPAQUE_LEAF",
		"/captions/episode?OPAQUE_ROOT",
		"captions/?OPAQUE_DIRECTORY",
		"/?OPAQUE_ROOT_QUERY",
		"media/captions#OPAQUE_FRAGMENT",
		"/ captions?OPAQUE_SPACED_SLASH",
		"\\ captions#OPAQUE_SPACED_BACKSLASH",
		"episode.3gp?OPAQUE_DIGIT_EXTENSION",
		"episode.3gp? OPAQUE_SPACED_QUERY",
		"episode.字幕#OPAQUE_UNICODE_EXTENSION",
		"episode.字幕# OPAQUE_SPACED_FRAGMENT",
		"episode.%E5%AD%97?OPAQUE_ENCODED_EXTENSION",
		"episode?OPAQUE_BARE_QUERY",
		"episode#OPAQUE_BARE_FRAGMENT",
		"episode??OPAQUE_SECOND_QUERY",
		"episode?#OPAQUE_QUERY_THEN_FRAGMENT",
		"episode?)OPAQUE_AFTER_PUNCTUATION",
		"episode##OPAQUE_SECOND_FRAGMENT",
		"episode#!OPAQUE_PUNCTUATED_FRAGMENT",
		"#2)tag=OPAQUE_AFTER_TRACK_NUMBER",
		"English #2)OPAQUE_AFTER_CLOSED_TRACK_NUMBER",
		"#۲）OPAQUE_AFTER_LOCALIZED_TRACK_NUMBER",
		"English #2 episode?OPAQUE_AFTER_TRACK_NUMBER",
	];
	const state = {
		audios: opaqueLabels.map((label) => ({
			bitrate: 128_000,
			trackMetadata: { label },
		})),
		subtitles: opaqueLabels.map((label) => ({
			source: "captions",
			label,
			trackMetadata: { label },
		})),
	};
	const saved = writeWizardDraft("opaque-labels", kind, state, 1);
	expect(saved).toBeDefined();
	expect(saved).not.toContain("OPAQUE_");
	const draft = readWizardDraft("opaque-labels", kind);
	expect(draft).toBeDefined();
	expect(draft?.value.audios).toEqual(
		opaqueLabels.map(() => ({ bitrate: 128_000 })),
	);
	if (kind === "vod") {
		expect(draft?.value.subtitles).toEqual(
			opaqueLabels.map(() => ({ source: "captions" })),
		);
	}
});

it.each([
	"vod",
	"live",
] as const)("preserves joiners while rejecting unsafe controls in %s track labels", (kind) => {
	const safe = [
		"English 👩\u200d💻",
		"فارسی\u200c #2",
		"فارسی\u200c #۲",
		"日本語 (#２) コメンタリー",
		"News / Weather?",
		"English? Commentary",
		"Director’s cut?)",
		"Really??",
		'English "What?" Commentary',
		"L".repeat(201),
	];
	const refused = [
		"Hidden\u202e text",
		"Hidden\u2066 text",
		"In line\u0000 text",
	];
	const audios = [...safe, ...refused].map((label) => ({
		bitrate: 128_000,
		trackMetadata: { label },
	}));
	writeWizardDraft("joiner-labels", kind, { audios }, 1);
	const draft = readWizardDraft("joiner-labels", kind);
	expect(draft?.value.audios).toEqual([
		...safe.map((label) => ({ bitrate: 128_000, trackMetadata: { label } })),
		...refused.map(() => ({ bitrate: 128_000 })),
	]);
});

it("restores ordered timed ID3 edits while withholding unsafe text and encoded data", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const video = state.videos[0];
	if (!video) throw new Error("Expected a video rendition");
	const title = {
		format: "PLAIN_TEXT",
		key: "title",
		positionMode: "TIME",
		time: 0,
		frameId: "TIT2",
		text: "Opening scene",
	} as const;
	const frame = {
		format: "FRAME_ID",
		key: "marker",
		positionMode: "FRAME",
		frame: 15,
		frameId: "TXXX",
		bytes: "Zml4dHVyZQ==",
	} as const;
	const privateText = {
		...title,
		key: "private",
		text: "https://media.invalid/path?token=PRIVATE_TOKEN",
	};
	video.muxing = {
		kind: "PROGRESSIVE_TS",
		filename: "programme.ts",
		id3Tags: [frame, title, privateText],
	};
	const serialized = writeWizardDraft("timed-id3", "vod", state, 2);
	expect(serialized).toBeDefined();
	expect(serialized).not.toMatch(/PRIVATE_TOKEN|Zml4dHVyZQ==/);
	const draft = readWizardDraft("timed-id3", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, draft);
	expect(restored.videos[0]?.muxing?.id3Tags).toEqual([
		{ ...frame, bytes: "" },
		title,
		{ ...privateText, text: "" },
	]);
});

it.each([
	false,
	true,
])("restores copied timed ID3 membership with all tags removed: %s", (clearAll) => {
	const source = structuredClone(DEFAULT_WIZARD_STATE);
	const video = source.videos[0];
	if (!video) throw new Error("Expected a video rendition");
	const credentialId = "11111111-1111-4111-8111-111111111111";
	source.name = "Timed metadata";
	Object.assign(source.inputFiles[0] ?? {}, {
		credentialId,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(source.output, { credentialId, bucket: "delivery" });
	source.manifests = { hls: false, dash: false };
	const raw = {
		format: "RAW",
		key: "original",
		positionMode: "TIME",
		time: 0,
		bytes: "SUQzAwAAAAAAAA==",
	} as const;
	const unusedRaw = { ...raw, key: "unused", time: 1, bytes: "UVJSUw==" };
	video.muxing = {
		kind: "PROGRESSIVE_TS",
		filename: "programme.ts",
		id3Tags: [unusedRaw, raw],
	};
	const base = planToWizardState(encodingPlanSchema.parse(buildPlan(source)));
	const edited = structuredClone(base);
	const muxing = edited.videos[0]?.muxing;
	if (!muxing) throw new Error("Expected a copied Progressive TS muxing");
	muxing.filename = "renamed.ts";
	muxing.path = "revised";
	// A saved tag can identify a packet, but can never supply its own bytes.
	muxing.id3Tags = clearAll ? undefined : [{ ...raw, bytes: "MTIzNA==" }];
	const serialized = writeWizardDraft("copied-timed-id3", "vod", edited, 2);
	expect(serialized).toBeDefined();
	expect(serialized).not.toMatch(/SUQzAwAAAAAAAA==|UVJSUw==|MTIzNA==/);
	const draft = readWizardDraft("copied-timed-id3", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(base, draft);
	expect(restored.videos[0]?.muxing?.id3Tags).toEqual(
		clearAll ? undefined : [raw],
	);
	expect(base.videos[0]?.muxing?.id3Tags).toEqual([unusedRaw, raw]);
});

it("restores copied RAW ID3 packets after a rendition takes an old key", () => {
	const source = structuredClone(DEFAULT_WIZARD_STATE);
	const credentialId = "11111111-1111-4111-8111-111111111111";
	source.name = "Timed metadata";
	Object.assign(source.inputFiles[0] ?? {}, {
		credentialId,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(source.output, { credentialId, bucket: "delivery" });
	source.manifests = { hls: false, dash: false };
	const lowTag = {
		format: "RAW",
		key: "packet",
		positionMode: "TIME",
		time: 0,
		bytes: "SUQzAwAAAAAAAA==",
	} as const;
	const highTag = { ...lowTag, time: 1, bytes: "UVJSUw==" };
	source.videos = [
		{
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind: "PROGRESSIVE_TS",
				filename: "low.ts",
				id3Tags: [lowTag],
			},
		},
		{
			height: 540,
			bitrate: 1_000_000,
			muxing: {
				kind: "PROGRESSIVE_TS",
				filename: "high.ts",
				id3Tags: [highTag],
			},
		},
	];
	const base = planToWizardState(encodingPlanSchema.parse(buildPlan(source)));
	const copied = { ...base, ...addVodVideo(base, 0) };
	const resized = { ...copied, ...updateVodVideoHeight(copied, 0, 720) };
	const edited = { ...resized, ...updateVodVideoHeight(resized, 1, 360) };
	expect(edited.videos.map((row) => row.muxing?.key)).toEqual([
		"v720",
		"v360",
		"v360-2",
	]);
	const serialized = writeWizardDraft("resized-timed-id3", "vod", edited, 2);
	expect(serialized).toBeDefined();
	expect(serialized).not.toMatch(/SUQzAwAAAAAAAA==|UVJSUw==/);
	const draft = readWizardDraft("resized-timed-id3", "vod");
	if (!draft) throw new Error("Expected a saved draft");
	const restored = restoreVodWizardDraft(base, draft);
	expect(restored.videos.map((row) => row.muxing?.id3Tags)).toEqual([
		[lowTag],
		[highTag],
		[lowTag],
	]);
});

it.each([
	"vod",
	"live",
] as const)("restores color and Dolby audio settings for a %s draft", (kind) => {
	const base =
		kind === "vod" ? DEFAULT_WIZARD_STATE : DEFAULT_LIVE_WIZARD_STATE;
	const colorConfig = {
		chromaLocation: "LEFT",
		colorRange: "JPEG",
		inputColorRange: "MPEG",
		inputColorSpace: "BT_709",
		inputColorPrimaries: "BT_2020",
		inputColorTransfer: "SMPTE_2084",
		copyColorRangeFlag: false,
	};
	const dolbyDigitalMetadata = {
		evolutionFrameworkControl: "ENABLED",
		loudnessControl: {
			mode: "PASSTHROUGH",
			dialnorm: -26,
			peakLimit: -2.5,
			dialogueIntelligence: "DISABLED",
		},
		preprocessing: {
			dynamicRangeCompression: { lineMode: "NONE", rfMode: "SPEECH" },
			threeDbAttenuation: "ENABLED",
		},
		bitstreamInfo: { surroundMode: "DISABLED" },
		downmixing: { preferredMode: "LO_RO" },
	};
	const edited = {
		...base,
		videos: [{ ...base.videos[0], h265: { colorConfig } }],
		audios: [{ ...base.audios[0], codec: "DD", dolbyDigitalMetadata }],
	};
	const restored = mergeWizardDraft(
		base,
		projectWizardDraft(kind, edited),
		kind,
	);
	expect(restored.videos[0]?.h265?.colorConfig).toEqual(colorConfig);
	expect(restored.audios[0]?.dolbyDigitalMetadata).toEqual(
		dolbyDigitalMetadata,
	);
});

it("saves public live origin playback URLs and discards signed URLs from browser drafts", () => {
	const originPlayback = {
		hls: "https://view.example.com/manifest",
		dash: "https://view.example.com/live.mpd",
	};
	expect(projectWizardDraft("live", { originPlayback }).originPlayback).toEqual(
		originPlayback,
	);
	const draft = projectWizardDraft("live", {
		originPlayback: { hls: "https://view.example.com/manifest?token=secret" },
	});
	expect(draft.originPlayback).toBeUndefined();
	expect(JSON.stringify(draft)).not.toContain("secret");
	const invalid =
		"https://publish.example.com/ingest/publishing-secret-0123456789abcdef";
	for (const [badProtocol, goodProtocol] of [
		["hls", "dash"],
		["dash", "hls"],
	] as const) {
		for (const bad of [
			invalid,
			"https://origin.example/live/publishing-secret%252Eisml",
			"https://",
		]) {
			const mixed = { ...originPlayback, [badProtocol]: bad };
			const valid = { [goodProtocol]: originPlayback[goodProtocol] };
			writeWizardDraft(
				"origin",
				"live",
				{ originPlayback: mixed },
				2,
				localStorage,
				100,
			);
			expect(
				JSON.parse(localStorage.getItem("origin") ?? "{}").value.originPlayback,
			).toEqual(valid);
			// Previously saved drafts are scrubbed in place while retaining their age.
			localStorage.setItem(
				"origin",
				JSON.stringify({
					version: 2,
					savedAt: 100,
					step: 2,
					kind: "live",
					value: { originPlayback: mixed },
				}),
			);
			const restored = readWizardDraft("origin", "live", localStorage, 101);
			expect(restored?.value.originPlayback).toEqual(valid);
			expect(JSON.parse(localStorage.getItem("origin") ?? "{}")).toMatchObject({
				savedAt: 100,
				value: { originPlayback: valid },
			});
			expect(localStorage.getItem("origin")).not.toContain(
				bad === "https://" ? '"https://"' : "secret",
			);
		}
	}
});

it("keeps the selected decode error policy in the VOD draft", () => {
	expect(
		projectWizardDraft("vod", {
			...DEFAULT_WIZARD_STATE,
			decodingErrorMode: "DUPLICATE_FRAMES",
		}),
	).toMatchObject({ decodingErrorMode: "DUPLICATE_FRAMES" });
	expect(
		projectWizardDraft("vod", {
			...DEFAULT_WIZARD_STATE,
			decodingErrorMode: "UNKNOWN",
		})?.decodingErrorMode,
	).toBeUndefined();
});

it("keeps newly editable options from a saved plan when an older draft omitted them", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const video = base.videos[0];
	if (!video) throw new Error("Expected a video rendition");
	video.h265 = {
		colorConfig: { colorRange: "JPEG", inputColorSpace: "BT_709" },
	};
	const older = projectWizardDraft("vod", {
		...base,
		videos: [
			{ ...video, h265: { colorConfig: { copyColorSpaceFlag: false } } },
		],
	});
	localStorage.setItem(
		"older-post-controls",
		JSON.stringify({
			version: 3,
			renditionSettings: "complete",
			vodInputOrder: "authored",
			savedAt: 100,
			step: 1,
			kind: "vod",
			value: older,
		}),
	);
	const draft = readWizardDraft(
		"older-post-controls",
		"vod",
		localStorage,
		101,
	);
	if (!draft) throw new Error("Expected the older snapshot");
	const restored = restoreVodWizardDraft(base, draft);
	expect(restored.videos[0]?.h265?.colorConfig).toEqual({
		colorRange: "JPEG",
		inputColorSpace: "BT_709",
		copyColorSpaceFlag: false,
	});
	writeWizardDraft("current-post-controls", "vod", older, 1, localStorage, 100);
	const current = readWizardDraft(
		"current-post-controls",
		"vod",
		localStorage,
		101,
	);
	if (!current) throw new Error("Expected the new snapshot");
	expect(
		restoreVodWizardDraft(base, current).videos[0]?.h265?.colorConfig,
	).toEqual({ copyColorSpaceFlag: false });
});

it("keeps authored filter labels while omitting private locators and overlay text from a draft", () => {
	const draft = projectWizardDraft("vod", {
		...DEFAULT_WIZARD_STATE,
		filters: [
			{
				key: "text",
				kind: "TEXT",
				text: "Programme title",
				name: "Opening title",
				description: "First scene",
			},
			{
				key: "scale",
				kind: "SCALE",
				name: "HD scale",
				description: "https://example.invalid/asset?token=example",
			},
		],
	});
	expect(draft.filters).toEqual([
		{
			key: "text",
			kind: "TEXT",
			name: "Opening title",
			description: "First scene",
		},
		{ key: "scale", kind: "SCALE", name: "HD scale" },
	]);
});

it.each([
	["S3", "///reels/take.mxf", "///reels/take.mxf"],
	["GCS", "////reels/take.mxf", "////reels/take.mxf"],
	["HTTPS", "///reels/take.mxf", ""],
	["S3", "///name@fixture.invalid/movie", ""],
	["S3", "///name:pass@fixture.invalid/movie", ""],
	["S3", "///reels/take.mxf?ticket=fixture", ""],
] as const)("round-trips only unsigned repeated-slash object keys (%s %s)", (kind, path, expected) => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const media = base.inputFiles[0];
	if (!media) throw new Error("missing input");
	base.inputFiles = [
		{ ...media, kind, path, bucket: "archive", credentialId: "storage" },
	];
	writeWizardDraft(
		"unsigned",
		"vod",
		{ ...base, name: "edited" },
		1,
		localStorage,
		100,
	);
	const draft = readWizardDraft("unsigned", "vod", localStorage, 101);
	if (!draft) throw new Error("missing draft");
	const restored = mergeWizardDraft(
		base,
		draft.value,
		"vod",
		draft.vodInputOrder,
	);
	expect(restored.inputFiles[0]?.path).toBe(expected);
	expect(restored.name).toBe("edited");
	expect(
		buildPlan(restored).ingest?.find((track) => track.key === "video")
			?.inputPath,
	).toBe(expected);
});

it("never saves or restores a protocol-relative HDR credential, including an older draft envelope", () => {
	const secret =
		"//fixture:FIXTURE_DRAFT_CREDENTIAL@fixture.invalid/sidecar.json";
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				inputKey: "main",
				videoInputPath: "dir/source.mxf",
				metadataInputPath: secret,
			},
		],
	};
	writeWizardDraft("hdr-old", "vod", { ...state, sources }, 2);
	const stored = localStorage.getItem("hdr-old");
	if (!stored) throw new Error("Expected an autosaved draft");
	expect(stored).not.toContain("FIXTURE_DRAFT_CREDENTIAL");
	const legacy = JSON.parse(stored);
	legacy.value.sources = sources;
	localStorage.setItem("hdr-old", JSON.stringify(legacy));
	expect(JSON.stringify(readWizardDraft("hdr-old", "vod"))).not.toContain(
		"FIXTURE_DRAFT_CREDENTIAL",
	);
	expect(localStorage.getItem("hdr-old")).not.toContain(
		"FIXTURE_DRAFT_CREDENTIAL",
	);
	expect(localStorage.getItem("hdr-old")).toContain("dir/source.mxf");
});
it.each([
	"//account:TEST_ONLY@fixture.invalid/picture",
	"https:/account:TEST_ONLY@fixture.invalid/picture",
])("cleans legacy picture rows on read while preserving spaces in unrelated keys", (path) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const first = state.inputFiles[0];
	if (!first) throw new Error("missing file");
	const picture = {
		...first,
		key: "picture",
		path,
	};
	state.inputFiles = [
		picture,
		{ ...first, key: "other", path: "clips/Scene A.mxf" },
	];
	state.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: "picture",
				metadataInputPath: " ",
				selectionMode: "AUTO",
			},
		],
	};
	writeWizardDraft("current", "vod", state, 2);
	expect(localStorage.getItem("current")).not.toContain("TEST_ONLY");
	localStorage.setItem(
		"retained",
		JSON.stringify({
			version: 1,
			kind: "vod",
			savedAt: Date.now(),
			step: 2,
			value: state,
		}),
	);
	const restored = readWizardDraft("retained", "vod");
	expect(restored?.value.inputFiles).toMatchObject([
		{ path: "" },
		{ path: "clips/Scene A.mxf" },
	]);
	expect(localStorage.getItem("retained")).not.toContain("TEST_ONLY");
	expect(localStorage.getItem("retained")).toContain("clips/Scene A.mxf");
});
it.each([
	"cut:",
	"show:shot.mxf",
	"s3:scene",
	"s3:/media/scene",
	"s3:/media/scene@take",
	"s3:/media:take@v2",
	"s3:/media&key=take",
	"s3:take 2@",
])("retains unrelated object paths and names containing a partial HDR path %s", (partial) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const media = state.inputFiles[0];
	if (!media) throw new Error("missing media");
	const other = `archive/${partial}scene.mxf`;
	state.name = partial;
	state.inputFiles = [
		{ ...media, key: "master", path: "source.mxf" },
		{ ...media, key: "other", path: other },
	];
	state.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: "master",
				metadataInputPath: partial,
				selectionMode: "AUTO",
			},
		],
	};
	writeWizardDraft("typed", "vod", state, 2);
	expect(readWizardDraft("typed", "vod")?.value).toMatchObject({
		name: partial,
		inputFiles: [{ path: "source.mxf" }, { path: other }],
		sources: { hdr10PlusStreams: [{ metadataInputPath: "" }] },
	});
	localStorage.setItem(
		"old",
		JSON.stringify({
			version: 1,
			kind: "vod",
			savedAt: Date.now(),
			step: 2,
			value: state,
		}),
	);
	expect(readWizardDraft("old", "vod")?.value.inputFiles).toMatchObject([
		{ path: "source.mxf" },
		{ path: other },
	]);
	expect(localStorage.getItem("old")).toContain(other);
});
it("restores an edited MoQ copy without erasing a namespace excluded from local storage", () => {
	const source: LiveWizardState = {
		...DEFAULT_LIVE_WIZARD_STATE,
		output: {
			...DEFAULT_LIVE_WIZARD_STATE.output,
			kind: "MOQ",
			moq: {
				key: "relay",
				draftVersion: "DRAFT_16",
				trackNamespace: ["sports#2", "secondary"],
			},
		},
	};
	const saved = projectWizardDraft("live", {
		...source,
		name: "Edited live copy",
	});
	expect(JSON.stringify(saved)).not.toContain("sports#2");
	const restored = mergeWizardDraft(source, saved, "live");
	expect(restored.name).toBe("Edited live copy");
	expect(restored.output.moq).toEqual(source.output.moq);
});

it("restores a fixed output logo with its image-only source and rendition attachments", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	base.inputFiles[0] = {
		key: "main",
		inputKey: "main",
		kind: "S3",
		credentialId: "44444444-4444-4444-8444-444444444444",
		bucket: "media",
		path: "main.mp4",
	};
	let id = 0;
	const original = applyVodInputFavorite(
		base,
		{
			id: "55555555-5555-4555-8555-555555555555",
			credentialId: base.inputFiles[0].credentialId,
			bucket: "media",
			objectKey: "images/logo.png",
			label: "Logo",
			kind: "IMAGE",
			availability: "AVAILABLE",
			inputKind: "S3",
		},
		() => `key${++id}`,
	).state;
	writeWizardDraft("logo", "vod", original, 1);
	const saved = readWizardDraft("logo", "vod");
	if (!saved) throw new Error("Logo draft was not saved");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, saved.value, "vod");
	expect(restored.inputFiles).toEqual(original.inputFiles);
	expect(restored.filters).toEqual(original.filters);
	expect(restored.videos.map((video) => video.extras?.filters)).toEqual(
		original.videos.map((video) => video.extras?.filters),
	);
	expect(buildPlan(restored).filters).toEqual(buildPlan(original).filters);
	expect(
		buildPlan(restored).renditions.map((rendition) => rendition.filters),
	).toEqual(
		buildPlan(original).renditions.map((rendition) => rendition.filters),
	);
});

it("restores authored broadcast filter parameters and their video and audio attachment positions", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.filters = [
		{
			key: "watermark",
			kind: "ENHANCED_WATERMARK",
			inputKey: "main",
			imagePath: "logos/logo.png",
			left: 0,
			width: 4.5,
			opacity: 0,
		},
		{ key: "field", kind: "ENHANCED_DEINTERLACE", mode: "FIELD" },
		{ key: "rate", kind: "CONFORM", targetFps: 24000 / 1001 },
		{
			key: "interlace",
			kind: "INTERLACE",
			mode: "TOP",
			verticalLowPassFilteringMode: "LOW_PASS",
		},
		{
			key: "mix",
			kind: "AUDIO_MIX",
			channelLayout: "MONO",
			audioMixChannels: [
				{
					channelNumber: 0,
					sourceChannels: [
						{ type: "FRONT_RIGHT", gain: -0.5 },
						{ type: "FRONT_LEFT", gain: 0 },
					],
				},
			],
		},
		{
			key: "levels",
			kind: "DOLBY_LOUDNESS",
			speechDetectionThreshold: 0,
			maximumTruePeakLevel: -2,
			targetLoudness: -23,
		},
	];
	const attachments = (keys: string[]) =>
		keys.map((filterKey, position) => ({ filterKey, position }));
	state.videos = state.videos.map((video) => ({
		...video,
		extras: {
			filters: attachments(["field", "rate", "interlace", "watermark"]),
		},
	}));
	state.audios = state.audios.map((audio) => ({
		...audio,
		extras: { filters: attachments(["mix", "levels"]) },
	}));
	const draft = projectWizardDraft("vod", state);
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, draft, "vod");
	expect(restored.filters).toEqual(state.filters);
	expect(buildPlan(restored).renditions.map((row) => row.filters)).toEqual(
		buildPlan(state).renditions.map((row) => row.filters),
	);
});

it("keeps partially edited mix and ordinary deinterlace settings without caching enhanced watermark credentials", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.filters = [
		{
			key: "secret",
			kind: "ENHANCED_WATERMARK",
			inputKey: "main",
			imagePath: "user:password@host/logo.png",
		},
		{ key: "din" },
		{
			key: "mix",
			kind: "AUDIO_MIX",
			channelLayout: "STEREO",
			audioMixChannels: [
				{
					channelNumber: 0,
					sourceChannels: [
						{ type: "CHANNEL_NUMBER", channelNumber: 0, gain: 0 },
					],
				},
			],
		},
	];
	const audio = state.audios[0];
	if (!audio) throw new Error("Missing audio");
	audio.extras = { filters: [{ filterKey: "mix", position: 1 }] };
	const value = projectWizardDraft("vod", state);
	expect(JSON.stringify(value)).not.toContain("password");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, value, "vod");
	expect(restored.filters).toEqual([
		{ ...state.filters[0], imagePath: "" },
		...state.filters.slice(1),
	]);
	expect(restored.audios[0]?.extras?.filters).toEqual(
		state.audios[0]?.extras?.filters,
	);
});

it("keeps an attached partial enhanced logo and excludes credentials after leading whitespace or slashes", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const video = state.videos[0];
	if (!video) throw new Error("Missing video");
	video.extras = { filters: [{ filterKey: "logo", position: 1 }] };
	for (const imagePath of [
		"/",
		" alice:secret@host/logo",
		"/alice:secret@host/logo",
		"/ alice:secret@host/logo",
		"//alice:secret@host/logo",
		"/alice:secret phrase@host/logo",
		" alice name:secret phrase@host/logo",
		"letter".repeat(180),
		`https://example.invalid/logo?secret=${"s".repeat(1100)}`,
	]) {
		state.filters = [
			{
				kind: "ENHANCED_WATERMARK",
				key: "logo",
				inputKey: "main",
				imagePath,
				left: 2,
				top: 0,
			},
		];
		writeWizardDraft("watermark-edit", "vod", state, 2);
		expect(localStorage.getItem("watermark-edit")).not.toContain("secret");
		const saved = readWizardDraft("watermark-edit", "vod");
		if (!saved) throw new Error("Expected draft");
		const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, saved.value, "vod");
		expect(restored.filters).toMatchObject([
			{
				kind: "ENHANCED_WATERMARK",
				key: "logo",
				imagePath: imagePath === "/" ? "/" : "",
				left: 2,
			},
		]);
		expect(restored.videos[0]?.extras?.filters).toEqual(video.extras.filters);
	}
});
it.each([
	"WATERMARK",
	"ENHANCED_WATERMARK",
] as const)("keeps labeled object keys and the attachment requiring re-entry for unsafe %s image values", (kind) => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const video = base.videos[0];
	if (!video) throw new Error("Missing video");
	base.name = "Review: cut @ Studio";
	const imageInput = DEFAULT_WIZARD_STATE.inputFiles[0];
	if (!imageInput) throw new Error("Missing default image storage");
	video.extras = { filters: [{ filterKey: "logo", position: 0 }] };
	for (const [imagePath, expected] of [
		["Promo 10:30 @ final.png", "Promo 10:30 @ final.png"],
		[
			"Artwork: July @ Opening Credits/logo.png",
			"Artwork: July @ Opening Credits/logo.png",
		],
		[
			"/Artwork: July @ Opening Credits/logo.png",
			"/Artwork: July @ Opening Credits/logo.png",
		],
		[
			"/ Artwork: July @ Opening Credits/logo.png",
			"/ Artwork: July @ Opening Credits/logo.png",
		],
		["Logo: 2026 @2x.png", "Logo: 2026 @2x.png"],
		["Logo: 2026 @2x.png-v2", "Logo: 2026 @2x.png-v2"],
		["operator:PRIVATE FIXTURE @", ""],
		["Logo: winter @thumbnail.webp", "Logo: winter @thumbnail.webp"],
		["user: secret @host", ""],
		["operator: example @cdn.png.invalid", ""],
		["operator: PRIVATE_FIXTURE @cdn.png-v2", ""],
		["operator: example @ cdn.png.invalid", ""],
		["user: secret @ host/logo.png", ""],
		["user: secret @ host", ""],
		["user: secret @", ""],
		[`operator: example @cdn.png${"-x".repeat(150)} `, ""],
		["user:secret phrase@host/image.png", ""],
		["/user: secret @host/logo.png", ""],
		["//user:secret@host/key", ""],
		["storage+://private.example/secret.png", ""],
		["a".repeat(1025), ""],
	] as const) {
		base.filters = [
			{ kind, key: "logo", inputKey: "main", imagePath, left: 0, top: 0 },
		];
		base.inputFiles = [
			{
				...imageInput,
				key: "main",
				purpose: "FILTER_IMAGE",
				path: imagePath,
			},
		];
		writeWizardDraft("image", "vod", base, 1);
		expect(localStorage.getItem("image")).not.toContain("secret");
		const saved = readWizardDraft("image", "vod");
		if (!saved) throw new Error("Missing draft");
		const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, saved);
		expect(restored.name).toBe(base.name);
		expect(restored.inputFiles[0]?.path).toBe(expected);
		expect(restored.filters).toEqual([
			{ ...base.filters[0], imagePath: expected },
		]);
		expect(restored.videos[0]?.extras?.filters).toEqual(video.extras.filters);
	}
});
it("keeps sparse input rows and an artwork row selected as audio", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const [media] = state.inputFiles;
	if (!media) throw new Error("Missing input");
	state.inputFiles = [
		{ ...media, path: "reels/full.mov" },
		{
			...media,
			key: "music",
			purpose: "FILTER_IMAGE",
			path: "Review: cut @ Studio.mov",
		},
	];
	state.audioInputFile = "music";
	const draft = projectWizardDraft("vod", {
		...state,
		inputFiles: [...state.inputFiles, { key: "unused", kind: "S3" }],
	});
	expect(draft.inputFiles).toMatchObject([
		{ key: media.key, path: "reels/full.mov" },
		{ key: "music", path: "Review: cut @ Studio.mov" },
		{ key: "unused" },
	]);
});

it("discards pasted login text in Live source hosts while retaining job titles", () => {
	const hostname = "operator:sample password @ edge.v2";
	const state = {
		...DEFAULT_LIVE_WIZARD_STATE,
		name: "Review: cut @ Studio.v2",
		srt: {
			...DEFAULT_LIVE_WIZARD_STATE.srt,
			host: hostname,
			backups: [{ host: hostname, path: "source" }],
		},
		zixi: { ...DEFAULT_LIVE_WIZARD_STATE.zixi, host: hostname },
	};
	expect(projectWizardDraft("live", state)).toMatchObject({
		name: state.name,
		srt: { host: "", backups: [{ host: "", path: "source" }] },
		zixi: { host: "" },
	});
});

it("keeps the replacement entered on reopen when the draft omitted its prior URL", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const [primary] = base.inputFiles;
	if (!primary) throw new Error("Missing input");
	const input = {
		...primary,
		kind: "HTTPS" as const,
		bucket: "media.invalid",
		path: "media/new.mov?ticket=NEW_FIXTURE",
	};
	base.inputFiles = [input, { ...primary, key: "other", path: "file.mov" }];
	const saved = {
		step: 2,
		value: projectWizardDraft("vod", {
			...base,
			name: "Keep the editorial change",
			inputFiles: [
				{ ...input, path: "media/old.mov?ticket=OLD_FIXTURE" },
				{ ...primary, key: "other", path: "" },
			],
		}),
	};
	expect(JSON.stringify(saved.value)).not.toContain("OLD_FIXTURE");
	const restored = restoreVodWizardDraft(base, saved, {
		inputFiles: new Map([[input.key, input]]),
		protectedInputKeys: new Set([input.inputKey]),
		hdr10PlusMetadataKeys: new Set(),
	});
	expect(restored.name).toBe("Keep the editorial change");
	expect(restored.inputFiles.map((row) => row.path)).toEqual([input.path, ""]);
});

it("repairs a blank subtitle only when its original storage identity remains unchanged", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const primary = base.inputFiles[0];
	const video = base.videos[0];
	if (!primary || !video) throw new Error("Missing video fixture");
	const source = {
		kind: "HTTPS" as const,
		inputKey: "captions",
		credentialId: "",
		bucket: "media.invalid",
	};
	const first = { ...source, key: "captions", path: "subtitles/first.srt" };
	const second = {
		...source,
		key: "captions-2",
		path: "subtitles/old.srt?ticket=OLD_FIXTURE",
	};
	const third = { ...source, key: "captions-3", path: "subtitles/third.srt" };
	const rendition = (
		key: string,
		inputFile: string,
	): WizardState["videos"][number] => ({
		...video,
		extras: { key, burnInSrt: { inputFile, characterEncoding: "UTF_8" } },
	});
	const saved = projectWizardDraft("vod", {
		...base,
		inputFiles: [primary, first, second, third],
		videos: [
			rendition("first", first.key),
			rendition("second", second.key),
			rendition("third", third.key),
		],
	});
	expect(saved.inputFiles).toMatchObject([
		{},
		{ path: first.path },
		{ path: "" },
		{ path: third.path },
	]);
	const replacement = { ...second, path: first.path };
	base.inputFiles = [primary, first, replacement, third];
	base.videos = [
		rendition("first", first.key),
		rendition("second", second.key),
		rendition("third", third.key),
	];
	const restored = restoreVodWizardDraft(
		base,
		{ step: 2, value: saved },
		{
			inputFiles: new Map([[second.key, replacement]]),
			protectedInputKeys: new Set([second.inputKey]),
			hdr10PlusMetadataKeys: new Set(),
		},
	);
	const restoredSecondFile = restored.videos[1]?.extras?.burnInSrt?.inputFile;
	expect(
		restored.inputFiles.find((file) => file.key === restoredSecondFile)?.path,
	).toBe(first.path);
	const mismatched = restoreVodWizardDraft(
		base,
		{ step: 2, value: saved },
		{
			inputFiles: new Map([
				[second.key, { ...replacement, bucket: "different.example" }],
			]),
			protectedInputKeys: new Set([second.inputKey]),
			hdr10PlusMetadataKeys: new Set(),
		},
	);
	expect(
		mismatched.inputFiles.find((file) => file.key === second.key)?.path,
	).toBe("");
});

it.each([
	["generated", ["v1080", "v720", "v540"]],
	["same resolution", ["v1080_2000k_h264", "v1080_2000k_h265", "v1080_1000k"]],
	["explicit", ["analysis", "preview", "program"]],
] as const)("restores protected copy burn-in paths with %s rendition keys", (mode, keys) => {
	const original = structuredClone(DEFAULT_WIZARD_STATE);
	const [main] = original.inputFiles;
	if (!main) throw new Error("Missing primary file");
	const credentialId = "1f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	original.name = "Caption copy";
	original.accountId = "0f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	original.output = { ...original.output, credentialId, bucket: "output" };
	original.inputFiles = [
		{ ...main, credentialId, bucket: "media", path: "picture.mp4" },
		...keys.map((key, index) => ({
			key: `captions-${index}`,
			inputKey: "captions",
			kind: "HTTPS" as const,
			credentialId: "",
			bucket: "media.example",
			path: `subtitles/${key}.srt?ticket=PRIVATE_FIXTURE`,
		})),
	];
	original.videos = [1080, 720, 540].map((height, index) => ({
		height: mode === "same resolution" ? 1080 : height,
		bitrate: index === 2 ? 1_000_000 : 2_000_000,
		codec: index === 1 ? "H265" : "H264",
		extras: {
			...(mode === "explicit" && { key: keys[index] }),
			burnInSrt: { inputFile: `captions-${index}`, characterEncoding: "UTF_8" },
		},
	}));
	const plan = encodingPlanSchema.parse(buildPlan(original));
	const previous = planToWizardState(
		plan as unknown as Record<string, unknown>,
	);
	expect(previous.videos.map((row) => row.extras?.key)).toEqual(
		mode === "explicit" ? keys : [undefined, undefined, undefined],
	);
	const savedOrder = [...keys].reverse();
	writeWizardDraft(
		"copied-captions",
		"vod",
		{
			...previous,
			name: "Edited caption copy",
			videos: [...previous.videos].reverse(),
		},
		3,
	);
	const stored = localStorage.getItem("copied-captions");
	if (!stored) throw new Error("Expected an autosaved draft");
	expect(stored).not.toContain("PRIVATE_FIXTURE");
	// Older saves already have the height, bitrate and codec, but no
	// explicit key on renditions whose plan used the standard defaults.
	const legacy = JSON.parse(stored);
	legacy.version = 1;
	delete legacy.vodInputOrder;
	delete legacy.renditionSettings;
	localStorage.setItem("copied-captions", JSON.stringify(legacy));
	const draft = readWizardDraft("copied-captions", "vod");
	if (!draft) throw new Error("Expected the older draft to open");

	const protectedPlan = markWithheldPlanSources(plan, {
		...plan,
		renditions: plan.renditions.map((row) =>
			"burnInSrt" in row && row.burnInSrt
				? { ...row, burnInSrt: { ...row.burnInSrt, inputPath: "" } }
				: row,
		),
	});
	const sources = withheldPlanSources(protectedPlan);
	expect(sources?.labels).toEqual(keys.map((key) => `${key}:burnInSrt`));
	const shared = "subtitles/shared.srt";
	const distinct = "subtitles/distinct.srt";
	const replacementPlan = sources?.fill([shared, shared, distinct]);
	if (!sources || !replacementPlan) throw new Error("Expected a resolved copy");
	const base = planToWizardState(
		encodingPlanSchema.parse(replacementPlan) as unknown as Record<
			string,
			unknown
		>,
	);
	expect(
		base.inputFiles
			.filter((file) => file.inputKey === "captions")
			.map((file) => file.path),
	).toEqual([shared, distinct]);
	const layout = protectedVodCopyLayout(protectedPlan, replacementPlan, base);
	if (!layout) throw new Error("Could not recover the original file slots");
	expect(
		layout.state.inputFiles
			.filter((file) => file.inputKey === "captions")
			.map((file) => file.path),
	).toEqual([shared, shared, distinct]);
	const restored = restoreVodWizardDraft(
		layout.state,
		draft,
		layout.replacements,
	);
	const built = encodingPlanSchema.parse(buildPlan(restored));
	expect(restored.name).toBe("Edited caption copy");
	expect(restored.videos.map((row) => row.extras?.key)).toEqual(
		mode === "explicit" ? savedOrder : [undefined, undefined, undefined],
	);
	expect(
		built.renditions.flatMap((row) =>
			"burnInSrt" in row && row.burnInSrt
				? [[row.key, row.burnInSrt.inputPath, row.burnInSrt.characterEncoding]]
				: [],
		),
	).toEqual(
		savedOrder.map((key) => [
			key,
			key === keys[2] ? distinct : shared,
			"UTF_8",
		]),
	);
	if (mode === "same resolution") {
		const ambiguous = projectWizardDraft("vod", {
			...previous,
			videos: previous.videos.map((row, index) =>
				index === 1 ? { ...row, codec: "H264" } : row,
			),
		});
		const edited = restoreVodWizardDraft(
			layout.state,
			{ step: 3, value: ambiguous },
			layout.replacements,
		);
		expect(
			edited.videos.map(
				(video) =>
					edited.inputFiles.find(
						(file) => file.key === video.extras?.burnInSrt?.inputFile,
					)?.path,
			),
		).toEqual([shared, shared, distinct]);
	}
});

it("retains both parts of the HDR10+ replacement when restoring a draft without its old picture", () => {
	const earlier = structuredClone(DEFAULT_WIZARD_STATE);
	earlier.name = "HDR10+ copy";
	const [main] = earlier.inputFiles;
	if (!main) throw new Error("Missing primary file");
	const credentialId = "11111111-1111-4111-8111-111111111111";
	const picture = {
		...main,
		credentialId,
		bucket: "input",
		path: "/clips:day@camera/take.mxf",
	};
	earlier.inputFiles = [picture];
	earlier.output = { ...earlier.output, credentialId, bucket: "output" };
	earlier.sources = {
		hdr10PlusStreams: [
			{
				key: "picture",
				videoInputFile: main.key,
				metadataInputPath: "earlier/take.json",
				selectionMode: "AUTO",
			},
		],
	};
	earlier.videos = earlier.videos.map((video) => ({
		...video,
		codec: "H265",
		h265: { dynamicRangeFormat: "HDR10", profile: "MAIN10" },
		extras: { ...video.extras, source: "picture" },
	}));
	const plan = buildPlan(earlier);
	encodingPlanSchema.parse(plan);
	const old = tryImportPresetIntoWizard(plan);
	if (!old.ok) throw new Error(old.reasonKey);
	const value = projectWizardDraft("vod", old.state);
	expect(value.inputFiles).toMatchObject([{ path: "" }]);
	const projection = markWithheldPlanSources(plan, {
		...plan,
		ingest: plan.ingest?.map((track) =>
			track.inputPath === picture.path ? { ...track, inputPath: "" } : track,
		),
		hdr10PlusStreams: plan.hdr10PlusStreams?.map((row) => ({
			...row,
			videoInputPath: "",
		})),
	});
	const sources = withheldPlanSources(projection);
	expect(sources?.labels).toMatchObject([
		expect.any(String),
		"picture:metadata",
	]);
	const filled = sources?.fill(["fresh/take.mxf", "fresh/take.json"]);
	if (!filled) throw new Error("Missing replacement picture and metadata");
	const fresh = tryImportPresetIntoWizard(filled);
	if (!fresh.ok) throw new Error(fresh.reasonKey);
	const layout = protectedVodCopyLayout(projection, filled, fresh.state);
	if (!layout) throw new Error("Could not recover the original picture slot");
	const restored = restoreVodWizardDraft(
		layout.state,
		{ step: 2, value },
		layout.replacements,
	);
	expect(buildPlan(restored).hdr10PlusStreams).toMatchObject([
		{ videoInputPath: "fresh/take.mxf", metadataInputPath: "fresh/take.json" },
	]);
});

it("retains gains and attachment while a numbered Audio Mix source is awaiting its position", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const audio = base.audios[0];
	if (!audio) throw new Error("Missing audio");
	base.filters = [
		{
			key: "mix",
			kind: "AUDIO_MIX",
			channelLayout: "MONO",
			audioMixChannels: [
				{
					channelNumber: 0,
					sourceChannels: [{ type: "CHANNEL_NUMBER", gain: 0 }],
				},
			],
		},
	];
	audio.extras = { filters: [{ filterKey: "mix", position: 1 }] };
	const restored = mergeWizardDraft(
		DEFAULT_WIZARD_STATE,
		projectWizardDraft("vod", base),
		"vod",
	);
	expect(restored.filters).toEqual(base.filters);
	expect(restored.audios[0]?.extras?.filters).toEqual(audio.extras.filters);
});
it("restores filter definitions without inheriting suppressed properties from a different preset row", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	base.filters = [
		{ key: "overlay", kind: "TEXT", text: "private title", x: "0", y: "0" },
		{ key: "rate", kind: "CONFORM", targetFps: 24 },
	];
	const value = projectWizardDraft("vod", { ...base, name: "Edited" });
	expect(JSON.stringify(value)).not.toContain("private title");
	const restored = mergeWizardDraft(base, value, "vod");
	expect(restored.filters?.find((item) => item.key === "overlay")).toEqual(
		base.filters[0],
	);
	expect(restored.filters?.find((item) => item.key === "rate")).toEqual(
		base.filters[1],
	);
});

it("redacts image URLs and unknown filter JSON while keeping the logo attached for re-entry", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const value = projectWizardDraft("vod", {
		...state,
		inputFiles: [{ ...state.inputFiles[0], purpose: "SECRET_UNKNOWN" }],
		filters: [
			{
				key: "unsafe",
				kind: "WATERMARK",
				inputKey: "main",
				imagePath: "https://host/image.png?token=SECRET_URL",
			},
			{ key: "text", kind: "TEXT", text: "SECRET_OPTIONS", x: "0", y: "0" },
		],
		videos: state.videos.map((video) => ({
			...video,
			extras: {
				filters: [{ filterKey: "unsafe", position: 0 }],
				jsonOptions: "SECRET_JSON",
			},
		})),
	});
	expect(JSON.stringify(value)).not.toMatch(/SECRET|token=|https:\/\//);
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, value, "vod");
	expect(restored.filters).toContainEqual({
		key: "unsafe",
		kind: "WATERMARK",
		inputKey: "main",
		imagePath: "",
	});
	expect(
		restored.videos.every(
			(video) => video.extras?.filters?.[0]?.filterKey === "unsafe",
		),
	).toBe(true);
});

it("keeps a sparse legacy VOD draft on its implicit STABLE version", () => {
	expect(
		mergeWizardDraft(DEFAULT_WIZARD_STATE, { name: "Legacy draft" }, "vod")
			.encoderVersion,
	).toBe("STABLE");
	expect(DEFAULT_WIZARD_STATE.encoderVersion).toBe("2.294.0");
	expect(
		mergeWizardDraft(DEFAULT_LIVE_WIZARD_STATE, { name: "Live draft" }, "live")
			.encoderVersion,
	).toBe("BETA");
});

it.each([
	"STABLE",
	"BETA",
	"2.287.0",
	"2.291.0",
	"2.292.0",
	"custom-version",
])("retains explicit saved VOD encoder %s and per-encoding overrides", (encoderVersion) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.encoderVersion = encoderVersion;
	state.sources = {
		...state.sources,
		encodings: [
			{ key: "first", name: "First", encoderVersion: "2.291.0" },
			{ key: "second", name: "Second", encoderVersion: "STABLE" },
		],
	};
	writeWizardDraft("encoder-version", "vod", state, 2);
	const draft = readWizardDraft("encoder-version", "vod");
	if (!draft) throw new Error("Missing encoder version draft");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, draft.value, "vod");
	expect(restored.encoderVersion).toBe(encoderVersion);
	expect(restored.sources?.encodings).toEqual(state.sources.encodings);
});

it("restores Live video/audio input positions and paths through persisted browser drafts", () => {
	const state: LiveWizardState = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	const video = state.videos[0],
		audio = state.audios[0];
	if (!video || !audio) throw new Error("Missing default rendition");
	state.videos.push({
		...video,
		width: 640,
		height: 360,
		bitrate: 1000000,
	});
	state.videos = state.videos.map((row, index) => ({
		...row,
		input: { position: index === 0 ? 0 : 2, inputPath: "video-alternate" },
	}));
	state.audios = state.audios.map((row) => ({
		...row,
		input: { position: 0, inputPath: "audio-alternate" },
	}));
	state.audios.push({
		...audio,
		bitrate: 96000,
		input: { position: 2, inputPath: "audio-second" },
	});
	writeWizardDraft("live-inputs", "live", state, 2);
	const saved = readWizardDraft("live-inputs", "live");
	if (!saved) throw new Error("Missing saved draft");
	const restored = mergeWizardDraft(
		DEFAULT_LIVE_WIZARD_STATE,
		saved.value,
		"live",
	);
	expect(restored.videos.map((row) => row.input)).toEqual(
		state.videos.map((row) => row.input),
	);
	expect(restored.audios.map((row) => row.input)).toEqual(
		state.audios.map((row) => row.input),
	);
	expect(buildLiveChannelPlan(restored)).toEqual(buildLiveChannelPlan(state));
});

it("preserves shared imported Live selections and their resource order after a draft reload", () => {
	const source: LiveWizardState = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	const video = source.videos[0],
		audio = source.audios[0];
	if (!video || !audio) throw new Error("Missing default rendition");
	source.name = "Shared input draft";
	source.output.credentialId = "11111111-1111-4111-8111-111111111111";
	source.output.bucket = "bucket";
	source.videos.push({
		...video,
		width: 640,
		height: 360,
		bitrate: 1000000,
	});
	source.audios.push({ ...audio, bitrate: 96000 });
	source.videos = source.videos.map((row) => ({
		...row,
		input: {
			key: "shared-video",
			selectionMode: "VIDEO_RELATIVE",
			position: 2,
			inputPath: "video-alternate",
		},
	}));
	source.audios = source.audios.map((row) => ({
		...row,
		input: {
			key: "shared-audio",
			selectionMode: "AUTO",
			inputPath: "audio-alternate",
		},
	}));
	source.ingestOrder = ["shared-audio", "shared-video"];
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(source));
	expect(plan.ingest).toEqual([
		{
			key: "shared-audio",
			selectionMode: "AUTO",
			inputPath: "audio-alternate",
		},
		{
			key: "shared-video",
			selectionMode: "VIDEO_RELATIVE",
			position: 2,
			inputPath: "video-alternate",
		},
	]);
	const imported = planToLiveWizardState(plan);
	writeWizardDraft("shared-live-inputs", "live", imported, 2);
	const saved = readWizardDraft("shared-live-inputs", "live");
	if (!saved) throw new Error("Missing saved draft");
	const restored = mergeWizardDraft(
		DEFAULT_LIVE_WIZARD_STATE,
		saved.value,
		"live",
	);
	expect(liveChannelPlanSchema.parse(buildLiveChannelPlan(restored))).toEqual(
		plan,
	);
	expect(restored.ingestOrder).toEqual(["shared-audio", "shared-video"]);
});

it.each([
	undefined,
	{},
])("clears copied Live input selections and ordering when the saved state is blank (%j)", (input) => {
	const source: LiveWizardState = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	source.videos = source.videos.map((row) => ({
		...row,
		input: { key: "shared-video", position: 2, inputPath: "video-alternate" },
	}));
	source.audios = source.audios.map((row) => ({
		...row,
		input: { key: "shared-audio", position: 0, inputPath: "audio-alternate" },
	}));
	source.ingestOrder = ["shared-audio", "shared-video"];
	const cleared: LiveWizardState = {
		...structuredClone(DEFAULT_LIVE_WIZARD_STATE),
		videos: source.videos.map(({ input: _input, ...row }) => ({
			...row,
			input,
		})),
		audios: source.audios.map(({ input: _input, ...row }) => ({
			...row,
			input,
		})),
	};
	writeWizardDraft("cleared-live-inputs", "live", cleared, 2);
	const saved = readWizardDraft("cleared-live-inputs", "live");
	if (!saved) throw new Error("Missing saved draft");
	const restored = mergeWizardDraft(source, saved.value, "live");
	expect(restored.ingestOrder).toBeUndefined();
	expect(buildLiveChannelPlan(restored)).toEqual(buildLiveChannelPlan(cleared));
	expect(
		buildLiveChannelPlan(restored).ingest.map(
			(selection) => selection.position,
		),
	).toEqual([0, 1]);
});

it("allowlists only Live input selection fields and excludes nested credentials and URLs", () => {
	const value = {
		...DEFAULT_LIVE_WIZARD_STATE,
		videos: [
			{
				...DEFAULT_LIVE_WIZARD_STATE.videos[0],
				input: {
					key: "safe-selection",
					position: 0,
					inputPath: "alternate",
					credentialId: "SECRET_CREDENTIAL",
					secret: "SECRET_VALUE",
					url: "https://user:SECRET_AUTH@host/path",
				},
			},
		],
		audios: [
			{
				...DEFAULT_LIVE_WIZARD_STATE.audios[0],
				input: {
					inputPath: "https://user:SECRET_URL@host/path?token=SECRET_TOKEN",
					password: "SECRET_PASSWORD",
				},
			},
		],
	};
	writeWizardDraft("safe-live-inputs", "live", value, 2);
	const saved = readWizardDraft("safe-live-inputs", "live");
	expect(saved?.value.videos).toMatchObject([
		{ input: { key: "safe-selection", position: 0, inputPath: "alternate" } },
	]);
	expect(localStorage.getItem("safe-live-inputs")).not.toMatch(
		/SECRET|"url"|"secret"|"password"/,
	);
	expect(projectWizardDraft("vod", value).videos).not.toEqual(
		expect.arrayContaining([
			expect.objectContaining({ input: expect.anything() }),
		]),
	);
});
it.each([
	{ backend: "CLOUD", profileId: "gcp-qc", budgetUsd: 12 },
	{ backend: "CLOUD", profileId: "gcp-qc", budgetUsd: 0 },
	{ backend: "LOCAL" },
	{ backend: "LOCAL", localMode: "CPU" },
	{ backend: "LOCAL", localMode: "AUTO" },
])("preserves VOD VMAF execution and excludes provider secrets in drafts", (execution) => {
	const state = {
		...DEFAULT_WIZARD_STATE,
		qc: {
			vmaf: true,
			psnr: false,
			model: "vmaf_v0.6.1",
			execution: { ...execution, executionProfile: { secret: "do-not-save" } },
		},
	};
	writeWizardDraft("vmaf-execution", "vod", state, 2);
	const draft = readWizardDraft("vmaf-execution", "vod");
	if (!draft) throw new Error("Missing saved draft");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, draft.value, "vod");
	expect(restored.qc).toHaveProperty("execution", execution);
	expect(buildPlan(restored).qc?.execution).toEqual(execution);
	expect(JSON.stringify(draft.value)).not.toContain("do-not-save");
	const cleared = mergeWizardDraft(
		restored,
		projectWizardDraft("vod", DEFAULT_WIZARD_STATE),
		"vod",
	);
	expect(cleared.qc).toBeUndefined();
});
it.each([
	"h264",
	"h265",
	"vp9",
	"av1",
] as const)("restores and clears the %s Per-Title minimum bitrate ratio in browser drafts", (codec) => {
	const state: WizardState = {
		...structuredClone(DEFAULT_WIZARD_STATE),
		startOptions: {
			perTitle: {
				[codec]: { minBitrateStepSize: 1.5, maxBitrateStepSize: 4 },
			},
		},
	};
	writeWizardDraft("ratio", "vod", state, 2);
	const draft = readWizardDraft("ratio", "vod");
	if (!draft) throw new Error("Missing saved draft");
	const restored = mergeWizardDraft(
		structuredClone(DEFAULT_WIZARD_STATE),
		draft.value,
		"vod",
	);
	expect(restored.startOptions?.perTitle?.[codec]).toEqual({
		minBitrateStepSize: 1.5,
		maxBitrateStepSize: 4,
	});
	expect(buildPlan(restored).perTitle?.[`${codec}Configuration`]).toEqual({
		minBitrateStepSize: 1.5,
		maxBitrateStepSize: 4,
	});
	const cleared = {
		...state,
		startOptions: { perTitle: { [codec]: { maxBitrateStepSize: 4 } } },
	};
	const afterClear = mergeWizardDraft(
		state,
		projectWizardDraft("vod", cleared),
		"vod",
	);
	expect(afterClear.startOptions?.perTitle?.[codec]).toEqual({
		maxBitrateStepSize: 4,
	});
	expect(buildPlan(afterClear).perTitle?.[`${codec}Configuration`]).toEqual({
		maxBitrateStepSize: 4,
	});
});

it("restores automatic copy ownership through the real draft projection and merge", () => {
	for (const height of [1080, null]) {
		const base: WizardState = {
			...structuredClone(DEFAULT_WIZARD_STATE),
			videos: [
				{
					height: 1080,
					bitrate: 4_000_000,
					extraMuxings: [{ kind: "TS", key: "alternate" }],
				},
			],
		};
		const copied = { ...base, ...addVodVideo(base, 0) };
		const state = { ...copied, ...updateVodVideoHeight(copied, 1, height) };
		writeWizardDraft("height-key", "vod", state, 2);
		const draft = readWizardDraft("height-key", "vod");
		if (!draft) throw new Error("Missing saved draft");
		const restored = mergeWizardDraft(
			structuredClone(DEFAULT_WIZARD_STATE),
			draft.value,
			"vod",
		);
		expect(restored.videos[1]?.autoKey).toBe(
			height === null ? "video2" : "v1080-2",
		);
		expect(restored.videos[1]?.muxing).toMatchObject({
			autoPath: restored.videos[1]?.muxing?.path,
		});
		expect(restored.videos[1]?.extraMuxings?.[0]).toMatchObject({
			autoPath: restored.videos[1]?.extraMuxings?.[0]?.path,
		});
		const edited = { ...restored, ...updateVodVideoHeight(restored, 1, 900) };
		expect(edited.videos[1]?.extras?.key).toBe("v900");
		expect(edited.videos[1]?.muxing?.key).toBe("v900");
		expect(
			buildPlan(edited).muxings.find((row) => row.key === "v900")?.destination
				?.path,
		).toBe("video/v900");
		expect(edited.videos[1]?.extraMuxings?.[0]?.path).toBe("video/v900/ts-2");
		expect(JSON.stringify(buildPlan(edited))).not.toContain("autoKey");
		expect(JSON.stringify(buildPlan(edited))).not.toContain("autoPath");
	}
});

it("separates confirmed users, organizations, kinds and creation revisions", () => {
	const session = {
		mode: "users",
		configured: true,
		authenticated: true,
		loginKind: "password-form",
		effectiveUserId: "user-a",
		organizationId: "org-a",
		role: "OPERATOR",
	} as const;
	expect(draftIdentity(session)).toEqual(["org-a", "user-a"]);
	for (const partial of [
		{ authenticated: false },
		{ isImpersonating: true },
		{ effectiveUserId: undefined },
		{ organizationId: undefined },
		{ role: "VIEWER" },
	])
		expect(
			draftIdentity({ ...session, ...partial } as typeof session),
		).toBeNull();
	const keys = [
		draftKey(["org-a", "user-a"], "vod", "new"),
		draftKey(["org-b", "user-a"], "vod", "new"),
		draftKey(["org-a", "user-b"], "vod", "new"),
		draftKey(["org-a", "user-a"], "live", "new"),
		draftKey(["org-a", "user-a"], "vod", "edit:a:revisionA"),
		draftKey(["org-a", "user-a"], "vod", "edit:a:revisionB"),
	];
	expect(new Set(keys).size).toBe(keys.length);
});
it("stores a typed partial form and step, expiring it after seven days", () => {
	writeWizardDraft(
		"draft",
		"vod",
		{ ...DEFAULT_WIZARD_STATE, name: "unfinished" },
		3,
		localStorage,
		100,
	);
	expect(readWizardDraft("draft", "vod", localStorage, 101)).toMatchObject({
		step: 3,
		value: { name: "unfinished" },
	});
	expect(
		readWizardDraft("draft", "vod", localStorage, 100 + WIZARD_DRAFT_TTL),
	).toBeNull();
	expect(localStorage.getItem("draft")).toBeNull();
});
it("persists the ninth Live step without remapping it on reload", () => {
	writeWizardDraft(
		"live-review",
		"live",
		{ name: "Ready to review", segmentLength: 6 },
		8,
		localStorage,
		100,
	);
	expect(readWizardDraft("live-review", "live", localStorage, 101)).toEqual({
		step: 8,
		value: {
			name: "Ready to review",
			segmentLength: 6,
			mirrorSet: { firstKey: null, order: [], rows: [] },
		},
	});
	expect(
		JSON.parse(localStorage.getItem("live-review") ?? "null"),
	).toMatchObject({
		version: 4,
		kind: "live",
		step: 8,
	});
});
it.each([
	[0, 0],
	[1, 1],
	[2, 2],
	[3, 3],
	[4, 6],
	[5, 5],
	[6, 7],
	[7, 8],
])("maps legacy Live step %i to step %i without changing the settings", (previous, current) => {
	const value = { name: "Saved channel", segmentLength: 6 };
	localStorage.setItem(
		"legacy-live",
		JSON.stringify({
			version: 1,
			kind: "live",
			savedAt: 100,
			step: previous,
			value,
		}),
	);
	expect(readWizardDraft("legacy-live", "live", localStorage, 101)).toEqual({
		step: current,
		value,
		legacyAdvancedOptions: true,
	});
});
it.each([
	"vod",
	"live",
] as const)("restores pre-capability %s renditions by identity and honors an explicit clear from a current draft", (kind) => {
	const base =
		kind === "vod"
			? structuredClone(DEFAULT_WIZARD_STATE)
			: structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	const condition = {
		attribute: "LANGUAGE",
		operator: "EQUAL",
		value: "jpn",
	} as const;
	const first = base.audios[0];
	if (!first) throw Error("missing audio");
	base.audios = [
		{
			...first,
			codec: "HE_AAC_V2",
			signaling: "EXPLICIT_PS",
			conditions: condition,
			extras: { key: "program" },
		},
		{ ...first, codec: "AAC", extras: { key: "ambience" } },
	];
	const changed = {
		...base,
		name: "Saved edit",
		audios: [...base.audios].reverse(),
	};
	const value = projectWizardDraft(kind, changed);
	for (const row of value.audios as Record<string, unknown>[]) {
		delete row.conditions;
		delete row.signaling;
	}
	localStorage.setItem(
		"old-renditions",
		JSON.stringify({
			version: kind === "live" ? 2 : 1,
			kind,
			step: 1,
			savedAt: 100,
			value,
		}),
	);
	const saved = readWizardDraft("old-renditions", kind, localStorage, 101);
	if (!saved) throw Error("missing draft");
	const restore = (draft: typeof saved) =>
		kind === "vod"
			? restoreVodWizardDraft(base as WizardState, draft)
			: restoreLiveWizardDraft(base as LiveWizardState, draft);
	const previous = restore(saved);
	expect(previous.name).toBe("Saved edit");
	expect(
		previous.audios.map((row) => [
			row.extras?.key,
			row.conditions,
			row.signaling,
		]),
	).toEqual([
		["ambience", undefined, undefined],
		["program", condition, "EXPLICIT_PS"],
	]);
	const compiled =
		kind === "live"
			? buildLiveChannelPlan(previous as LiveWizardState)
			: buildPlan(previous as WizardState);
	expect(
		compiled.renditions.find((row) => row.key === "program"),
	).toMatchObject({ conditions: condition, signaling: "EXPLICIT_PS" });
	// A user could also have renamed or replaced the original row. Its conditions cannot be
	// safely mapped to that different ID, so retain the original ladder and the metadata edit.
	const renamed = (value.audios as { extras: { key: string } }[])[1];
	if (!renamed) throw Error("missing saved row");
	renamed.extras.key = "uncertain";
	const ambiguous = restore({ ...saved, value });
	expect(ambiguous.name).toBe("Saved edit");
	expect(ambiguous.audios).toEqual(base.audios);
	const cleared = structuredClone(changed);
	for (const audio of cleared.audios) {
		delete audio.conditions;
		delete audio.signaling;
	}
	writeWizardDraft("new-renditions", kind, cleared, 1, localStorage, 100);
	const modern = readWizardDraft("new-renditions", kind, localStorage, 101);
	if (!modern) throw Error("missing saved draft");
	expect(
		restore(modern).audios.every((row) => !row.conditions && !row.signaling),
	).toBe(true);
});
it("offers only metadata from v1 drafts of filtered presets and preserves the complete mux and filter graph", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const audio = base.audios[0];
	const video = base.videos[0];
	if (!audio || !video) throw new Error("Missing A/V ladder");
	base.filters = [
		{ kind: "AUDIO_VOLUME", key: "level", volume: 50, unit: "PERCENT" },
		{ kind: "DENOISE_HQDN3D", key: "denoise" },
		{
			kind: "WATERMARK",
			key: "logo",
			inputKey: "main",
			imagePath: "logo.png",
			left: 0,
			top: 0,
		},
	];
	audio.extras = {
		key: "sound",
		filters: [{ filterKey: "level", position: 0 }],
	};
	video.extras = {
		filters: [
			{ filterKey: "denoise", position: 0 },
			{ filterKey: "logo", position: 1 },
		],
	};
	video.muxing = { kind: "MP4", muxedAudioKeys: ["sound"] };
	for (const edit of [
		"metadata",
		"detach",
		"replace",
		"move",
		"carry",
	] as const) {
		const original = structuredClone(base);
		if (edit === "carry")
			original.audios.push({ ...audio, extras: { key: "alternate" } });
		const edited = structuredClone(original);
		edited.name = "Edited title";
		edited.labels = ["Local edit"];
		edited.filters = (original.filters ?? []).filter(
			(f) => f.kind === "WATERMARK",
		);
		const editedAudio = edited.audios[0];
		const editedVideo = edited.videos[0];
		if (!editedAudio || !editedVideo) throw new Error("Incomplete fixture");
		editedAudio.extras = {
			key: edit === "replace" || edit === "carry" ? "changed" : "sound",
		};
		editedVideo.extras = {
			filters: [{ filterKey: "logo", position: edit === "move" ? 0 : 1 }],
		};
		if (edit === "carry")
			editedVideo.muxing = { kind: "MP4", muxedAudioKeys: ["changed"] };
		if (edit === "replace") editedAudio.bitrate *= 2;
		localStorage.setItem(
			"old",
			JSON.stringify({
				version: 1,
				kind: "vod",
				savedAt: 100,
				step: 2,
				value: projectWizardDraft("vod", edited),
			}),
		);
		const saved = readWizardDraft("old", "vod", localStorage, 101);
		if (!saved) throw new Error("Missing draft");
		const restored = restoreVodWizardDraft(original, saved);
		expect(restored, edit).toEqual({
			...original,
			name: edited.name,
			labels: edited.labels,
		});
		const muxings = buildPlan(restored).muxings;
		expect(muxings, edit).toEqual(buildPlan(original).muxings);
		expect(muxings.find((mux) => mux.kind === "MP4")).toMatchObject({
			additionalStreamKeys: ["sound"],
		});
		// Current writers can represent detaches, replacements, moves and carry edits.
		writeWizardDraft("new", "vod", edited, 2, localStorage, 100);
		const current = readWizardDraft("new", "vod", localStorage, 101);
		if (!current) throw new Error("Missing new draft");
		expect(restoreVodWizardDraft(original, current).filters).toEqual(
			edited.filters,
		);
	}
});
it("restores all represented settings from an old draft when its source preset has only ordinary watermarks", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	base.filters = [
		{
			kind: "WATERMARK",
			key: "logo",
			inputKey: "main",
			imagePath: "logo.png",
			left: 0,
			top: 0,
		},
	];
	const changed = structuredClone(base);
	if (!changed.audios[0]) throw new Error("Missing audio");
	changed.audios[0].bitrate = 160000;
	const restored = restoreVodWizardDraft(base, {
		step: 2,
		legacyVodFilters: true,
		value: projectWizardDraft("vod", changed),
	});
	expect(restored.audios[0]?.bitrate).toBe(160000);
});
it("keeps the eight-step VOD draft format and rejects out-of-range steps", () => {
	writeWizardDraft(
		"vod-review",
		"vod",
		{ name: "Saved job" },
		7,
		localStorage,
		100,
	);
	expect(readWizardDraft("vod-review", "vod", localStorage, 101)).toEqual({
		step: 7,
		value: { name: "Saved job" },
	});
	expect(JSON.parse(localStorage.getItem("vod-review") ?? "null").version).toBe(
		3,
	);
	writeWizardDraft("invalid-vod-step", "vod", {}, 8, localStorage, 100);
	expect(localStorage.getItem("invalid-vod-step")).toBeNull();
	for (const [kind, version, step] of [
		["live", 1, 8],
		["live", 2, 9],
		["vod", 2, 8],
	] as const) {
		localStorage.setItem(
			"invalid-step",
			JSON.stringify({ version, kind, step, savedAt: 100, value: {} }),
		);
		expect(readWizardDraft("invalid-step", kind, localStorage, 101)).toBeNull();
		expect(localStorage.getItem("invalid-step")).toBeNull();
	}
});
it("never persists nested secrets, auth URLs or arbitrary imported/options JSON", () => {
	const value = {
		...DEFAULT_LIVE_WIZARD_STATE,
		password: "SECRET_PASSWORD",
		raw: { key: "SECRET_RAW" },
		start: {
			...DEFAULT_LIVE_WIZARD_STATE.start,
			streamKey: "SECRET_STREAM",
			esam: {
				poisEndpoint: "https://u:SECRET_AUTH@host/path?token=SECRET_TOKEN",
			},
		},
		hlsIn: {
			...DEFAULT_LIVE_WIZARD_STATE.hlsIn,
			url: "https://host/file?token=SECRET_URL",
		},
		redundantRtmp: {
			...DEFAULT_LIVE_WIZARD_STATE.redundantRtmp,
			ingestPoints: [{ applicationName: "live", streamKey: "SECRET_POINT" }],
		},
		srt: {
			...DEFAULT_LIVE_WIZARD_STATE.srt,
			credentialId: "ref",
			passphrase: "SECRET_SRT",
		},
		videos: [
			{
				...DEFAULT_LIVE_WIZARD_STATE.videos[0],
				jsonOptions: { key: "SECRET_JSON" },
			},
		],
	};
	writeWizardDraft("draft", "live", value, 2);
	expect(localStorage.getItem("draft")).not.toMatch(
		/SECRET|"streamKey"|poisEndpoint|jsonOptions|"url"/,
	);
	expect(projectWizardDraft("live", value)).toMatchObject({
		srt: { credentialId: "ref" },
	});
	writeWizardDraft(
		"vod",
		"vod",
		{
			...DEFAULT_WIZARD_STATE,
			drm: [{ key: "SECRET_DRM" }],
			inputFiles: [
				{
					...DEFAULT_WIZARD_STATE.inputFiles[0],
					bucket: "u:SECRET@host",
					path: "/file?token=SECRET",
				},
			],
		},
		0,
	);
	expect(localStorage.getItem("vod")).not.toContain("SECRET");
});

it("retains VOD DRM bindings in a draft without retaining a key or license URL", () => {
	const credentialId = "00000000-0000-4000-8000-000000000010";
	const vaultKey = "01".repeat(16);
	const vaultSeed = "ABCD".repeat(10);
	const licenseToken = "fixture-private-license-token";
	const aes = {
		kind: "AES",
		method: "SAMPLE_AES",
		muxingKey: "v360",
		credentialId,
		keyFileUri: "event.key",
		iv: "02".repeat(16),
		acl: null,
	};
	const packedAes = {
		...aes,
		method: "AES_128",
		muxingKey: "a128",
		keyFileUri: "packed-audio.key",
		path: "secure/audio",
	};
	const playready = {
		kind: "PLAYREADY",
		muxingKey: "v720",
		credentialId,
		keySource: "KEY_SEED",
		method: "MPEG_CENC",
		kid: "03".repeat(16),
		pssh: "dGVzdA==",
		wrmHeaderCustomAttributes:
			'<Tenant xmlns="https://metadata.example.test/wrm">demo &#8211; test</Tenant>',
	};
	const cenc = {
		kind: "CENC",
		muxingKey: "v960",
		credentialId,
		kid: "05".repeat(16),
		playReadyPssh: "dGVzdA==",
		playReadyWrmHeaderCustomAttributes:
			'<pr:Tenant xmlns:pr="https://metadata.example.test/wrm#v2" name="A &amp; B">&#x3042;</pr:Tenant>',
	};
	const { wrmHeaderCustomAttributes: _privateXml, ...privateHeader } = {
		...playready,
		muxingKey: "v1080",
		wrmHeaderCustomAttributes:
			'<Tenant href="https://licenses.example.test/path&#63;token=fixture-header-token"/>',
	};
	const clearkey = {
		kind: "CLEARKEY",
		credentialId,
		muxingKey: "v540",
		kid: "04".repeat(16),
		path: "secure/video",
		acl: "PRIVATE",
	};
	const value = {
		...DEFAULT_WIZARD_STATE,
		audios: [
			{
				codec: "AAC",
				bitrate: 128_000,
				muxing: { kind: "PACKED_AUDIO", segmentLength: 4, startOffset: 1 },
			},
		],
		manifests: {
			hls: true,
			dash: false,
			hlsOptions: { audioMuxingKind: "PACKED_AUDIO", drmKind: "AES" },
		},
		drm: [
			{ ...aes, key: vaultKey, secret: { key: vaultKey } },
			{ ...packedAes, key: vaultKey, secret: { key: vaultKey } },
			{
				...playready,
				keySeed: vaultSeed,
				laUrl: `https://licenses.example.test/?token=${licenseToken}`,
			},
			cenc,
			{ ...privateHeader, wrmHeaderCustomAttributes: _privateXml },
			{ ...clearkey, key: vaultKey },
		],
	};
	const saved = writeWizardDraft("vod-drm", "vod", value, 0);
	expect(saved).toBeDefined();
	expect(saved).not.toContain(vaultKey);
	expect(saved).not.toContain(vaultSeed);
	expect(saved).not.toContain(licenseToken);
	expect(saved).not.toContain("fixture-header-token");
	expect(readWizardDraft("vod-drm", "vod")?.value).toMatchObject({
		audios: value.audios,
		manifests: value.manifests,
		drm: [aes, packedAes, playready, cenc, privateHeader, clearkey],
	});
});

it.each([
	"PLAYREADY",
	"CENC",
] as const)("keeps public %s namespaces and drops credential-bearing namespace fragments", (kind) => {
	const wrapped =
		kind === "CENC"
			? "playReadyWrmHeaderCustomAttributes"
			: "wrmHeaderCustomAttributes";
	const valid = [
		'<p:Tenant xmlns:p="https://metadata.example.test/wrm#"/>',
		'<p:Tenant xmlns:p="urn:metadata:wrm#v2.1">&#8211;</p:Tenant>',
		'<Tenant xmlns="https://metadata.example.test/wrm#playready-v2"/>',
		'<Tenant xmlns="https://metadata.example.test/wrm#2.0"/>',
		'<p:Tenant xmlns:p="urn:metadata:wrm#%32.0"/>',
	];
	const rejected = [
		'<Tenant xmlns="https://metadata.example.test/wrm#access_token=fixture-private-fragment"/>',
		'<Tenant xmlns="https://metadata.example.test/wrm&#35;access_token&#61;fixture-private-fragment"/>',
		'<p:Tenant xmlns:p="urn:metadata:wrm#access_token%3Dfixture-private-fragment"/>',
		'<Tenant xmlns="https://metadata.example.test/wrm#2%3Dfixture-private-fragment"/>',
	];
	const storageKey = `playready-namespace-${kind}`;
	const row = {
		kind,
		credentialId: "00000000-0000-4000-8000-000000000010",
		kid: "05".repeat(16),
		muxingKey: "v360",
		...(kind === "PLAYREADY" ? { method: "MPEG_CENC" } : {}),
		...(kind === "CENC" ? { playReadyPssh: "dGVzdA==" } : {}),
	};
	try {
		writeWizardDraft(
			storageKey,
			"vod",
			{
				...DEFAULT_WIZARD_STATE,
				drm: [...valid, ...rejected].map((xml) => ({ ...row, [wrapped]: xml })),
			},
			0,
		);
		expect(localStorage.getItem(storageKey)).not.toContain(
			"fixture-private-fragment",
		);
		const rows = readWizardDraft(storageKey, "vod")?.value.drm;
		expect(Array.isArray(rows) && rows.map((entry) => entry[wrapped])).toEqual([
			...valid,
			...rejected.map(() => undefined),
		]);
	} finally {
		localStorage.removeItem(storageKey);
	}
});

it("retains a labeled public contact in PlayReady XML and excludes credential-shaped values", () => {
	const row = {
		kind: "PLAYREADY",
		muxingKey: "v360",
		credentialId: "00000000-0000-4000-8000-000000000010",
		method: "MPEG_CENC",
		kid: "05".repeat(16),
	};
	const publicXml =
		'<Tenant xmlns="https://metadata.example.test/wrm">demo</Tenant><Contact>Support: support@example.test</Contact>';
	const privateXml = [
		"<Contact>Support: operator:fixture-contact-secret@example.test</Contact>",
		'<Contact href="Support: fixture-contact-secret@example.test"/>',
	];
	writeWizardDraft(
		"playready-public-contact",
		"vod",
		{
			...DEFAULT_WIZARD_STATE,
			drm: [publicXml, ...privateXml].map((wrmHeaderCustomAttributes) => ({
				...row,
				wrmHeaderCustomAttributes,
			})),
		},
		0,
	);
	expect(localStorage.getItem("playready-public-contact")).not.toContain(
		"fixture-contact-secret",
	);
	expect(readWizardDraft("playready-public-contact", "vod")?.value.drm).toEqual(
		[{ ...row, wrmHeaderCustomAttributes: publicXml }, row, row],
	);
});

it.each([
	["dGVzdA=="],
	[undefined],
] as const)("restores CENC PlayReady custom attributes only when its draft retains PSSH (%s)", (playReadyPssh) => {
	const credentialId = "00000000-0000-4000-8000-000000000010";
	const base: WizardState = {
		...DEFAULT_WIZARD_STATE,
		name: "PlayReady draft fixture",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId,
				name: "Source",
				bucket: "source",
				path: "clip.mp4",
			},
		],
		output: {
			...DEFAULT_WIZARD_STATE.output,
			credentialId,
			bucket: "delivery",
			basePath: "job",
		},
		videos: [{ height: 360, bitrate: 300_000, muxing: { kind: "FMP4" } }],
		audios: [],
		manifests: { hls: false, dash: false },
	};
	const xml =
		'<Tenant xmlns="https://metadata.example.test/wrm#v2">demo</Tenant>';
	const state: WizardState = {
		...base,
		drm: [
			{
				kind: "CENC",
				muxingKey: "v360",
				credentialId,
				kid: "05".repeat(16),
				playReadyLaUrl:
					"https://licenses.example.test/wrm?token=fixture-license-token",
				playReadyWrmHeaderCustomAttributes: xml,
				playReadyPssh,
			},
		],
	};
	const issues = (wizard: WizardState) =>
		validatePlan(encodingPlanSchema.parse(buildPlan(wizard))).filter(
			({ level }) => level === "error",
		);
	expect(issues(state)).toEqual([]);
	writeWizardDraft("cenc-license-only", "vod", state, 0);
	const saved = localStorage.getItem("cenc-license-only");
	expect(saved).not.toContain("fixture-license-token");
	const draft = readWizardDraft("cenc-license-only", "vod");
	if (!draft) throw new Error("Missing PlayReady CENC draft");
	const restored = restoreVodWizardDraft(base, draft);
	expect(issues(restored)).toEqual([]);
	const drm = encodingPlanSchema.parse(buildPlan(restored)).drm[0];
	if (drm?.kind !== "CENC") throw new Error("Missing CENC after restore");
	expect(drm.playReady).toEqual(
		playReadyPssh
			? {
					pssh: playReadyPssh,
					additionalInformation: { wrmHeaderCustomAttributes: xml },
				}
			: undefined,
	);
});

it("rejects invalid versions, oversized records and handles unavailable storage", () => {
	localStorage.setItem("draft", JSON.stringify({ version: 99 }));
	expect(readWizardDraft("draft", "vod")).toBeNull();
	localStorage.setItem("draft", "x".repeat(WIZARD_DRAFT_MAX_SIZE + 1));
	expect(readWizardDraft("draft", "vod")).toBeNull();
	const broken = {
		getItem: vi.fn(() => {
			throw new Error("denied");
		}),
		setItem: vi.fn(() => {
			throw new Error("quota");
		}),
		removeItem: vi.fn(),
	};
	expect(() =>
		writeWizardDraft("draft", "vod", DEFAULT_WIZARD_STATE, 0, broken),
	).not.toThrow();
	expect(readWizardDraft("draft", "vod", broken)).toBeNull();
});
it("preserves numeric codec settings and explicit per-title nulls", () => {
	const state = {
		...DEFAULT_WIZARD_STATE,
		videos: [
			{
				...DEFAULT_WIZARD_STATE.videos[0],
				h264: { presetConfiguration: null, subMe: "FULL" },
				h265: { subMe: 3 },
			},
		],
	};
	writeWizardDraft("codec", "vod", state, 2);
	expect(readWizardDraft("codec", "vod")?.value.videos).toMatchObject([
		{ h264: { presetConfiguration: null, subMe: "FULL" }, h265: { subMe: 3 } },
	]);
});
it("clears optional safe leaves from copied state while retaining required fields and excluded secrets", () => {
	const source = {
		...DEFAULT_LIVE_WIZARD_STATE,
		start: {
			...DEFAULT_LIVE_WIZARD_STATE.start,
			streamKey: "fresh-secret",
			autoRestart: {
				...DEFAULT_LIVE_WIZARD_STATE.start.autoRestart,
				segmentsWrittenTimeout: 30,
			},
			autoShutdown: { streamTimeoutMinutes: 5 },
			reupload: { dashManifestInterval: 60 },
		},
		manifests: {
			...DEFAULT_LIVE_WIZARD_STATE.manifests,
			hls: { ...DEFAULT_LIVE_WIZARD_STATE.manifests.hls, timeshift: 30 },
		},
	};
	const saved = projectWizardDraft("live", {
		...source,
		start: {
			...source.start,
			autoRestart: DEFAULT_LIVE_WIZARD_STATE.start.autoRestart,
			autoShutdown: {},
			reupload: {},
		},
		manifests: DEFAULT_LIVE_WIZARD_STATE.manifests,
	});
	const restored = mergeWizardDraft(
		source,
		JSON.parse(JSON.stringify(saved)),
		"live",
	);
	expect(restored.start.autoShutdown).toEqual({});
	expect(restored.start.reupload).toEqual({});
	expect(restored.start.autoRestart).toEqual(
		DEFAULT_LIVE_WIZARD_STATE.start.autoRestart,
	);
	expect(restored.manifests.hls.timeshift).toBeUndefined();
	expect(restored.start.streamKey).toBe("fresh-secret");
	expect(restored.output).toEqual(source.output);
});
it("persists ad marker carrier options, including false, and clears copied overrides", () => {
	const adMarkerOptions = {
		hlsMarkerTypes: ["EXT_X_CUE_OUT_IN", "EXT_X_SCTE35"],
		hlsDisablePreannouncing: false,
		dashPeriodOption: "MULTI_PERIOD",
		dashEventStreamSignalling: "XML",
	};
	const source = {
		...DEFAULT_LIVE_WIZARD_STATE,
		scte35AdMarkers: true,
		adMarkerOptions,
	};
	writeWizardDraft("markers", "live", source, 4);
	expect(readWizardDraft("markers", "live")?.value).toMatchObject({
		adMarkerOptions,
	});
	const cleared = mergeWizardDraft(
		source,
		projectWizardDraft("live", {
			...source,
			adMarkerOptions: { hlsDisablePreannouncing: false },
		}),
		"live",
	);
	expect(cleared.adMarkerOptions).toEqual({ hlsDisablePreannouncing: false });
	expect(
		mergeWizardDraft(
			source,
			projectWizardDraft("live", DEFAULT_LIVE_WIZARD_STATE),
			"live",
		).adMarkerOptions,
	).toBeUndefined();
});
it("restores safe advanced settings without silently disabling BCF, delivery, QC or live archive", () => {
	const advanced = {
		...DEFAULT_WIZARD_STATE,
		internal: { hevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } },
		delivery: { specId: "delivery", onDeviation: "REFUSE" },
		qc: {
			vmaf: true,
			psnr: true,
			model: "vmaf_v0.6.1",
			gate: {
				onFail: "BLOCK_MANIFESTS",
				rules: [{ metric: "VMAF_MEAN", scope: "PER_RENDITION", gte: 85 }],
			},
		},
		subtitles: [{ codec: "WEBVTT", source: "subtitle", language: "en" }],
		thumbnails: [
			{ key: "thumb", streamKey: "video", height: 100, positions: [1, 2] },
		],
	};
	writeWizardDraft("advanced", "vod", advanced, 7);
	const restored = mergeWizardDraft(
		DEFAULT_WIZARD_STATE,
		readWizardDraft("advanced", "vod")?.value ?? {},
		"vod",
	);
	expect(restored).toMatchObject(advanced);
	const live = {
		...DEFAULT_LIVE_WIZARD_STATE,
		archive: {
			muxing: {
				key: "archive",
				kind: "MP4",
				streamKey: "video",
				additionalStreamKeys: ["audio"],
				filename: "archive.mp4",
				destination: { outputKey: "origin", path: "archive", acl: "PRIVATE" },
			},
		},
	};
	writeWizardDraft("archive", "live", live, 3);
	expect(
		mergeWizardDraft(
			DEFAULT_LIVE_WIZARD_STATE,
			readWizardDraft("archive", "live")?.value ?? {},
			"live",
		),
	).toMatchObject({ archive: live.archive });
	const disabledVod = mergeWizardDraft(
		advanced,
		projectWizardDraft("vod", DEFAULT_WIZARD_STATE),
		"vod",
	);
	expect(disabledVod.internal).toBeUndefined();
	expect(disabledVod.delivery).toBeUndefined();
	expect(disabledVod.qc).toBeUndefined();
	expect(
		mergeWizardDraft(
			live,
			projectWizardDraft("live", DEFAULT_LIVE_WIZARD_STATE),
			"live",
		).archive,
	).toBeUndefined();
	// Absent or malformed required saved leaves retain usable fresh fields.
	const malformed = mergeWizardDraft(
		DEFAULT_LIVE_WIZARD_STATE,
		projectWizardDraft("live", {
			name: {},
			output: "bad",
			videos: "bad",
			start: "bad",
		}),
		"live",
	);
	expect(malformed.output).toEqual(DEFAULT_LIVE_WIZARD_STATE.output);
	expect(malformed.videos).toEqual(DEFAULT_LIVE_WIZARD_STATE.videos);
	expect(malformed.start).toEqual(DEFAULT_LIVE_WIZARD_STATE.start);
	expect(mergeWizardDraft(DEFAULT_WIZARD_STATE, {}, "vod")).toEqual({
		...DEFAULT_WIZARD_STATE,
		encoderVersion: "STABLE",
	});
	expect(buildPlan(mergeWizardDraft(DEFAULT_WIZARD_STATE, {}, "vod"))).toEqual(
		buildPlan({ ...DEFAULT_WIZARD_STATE, encoderVersion: "STABLE" }),
	);
	expect(
		buildLiveChannelPlan(
			mergeWizardDraft(DEFAULT_LIVE_WIZARD_STATE, {}, "live"),
		),
	).toEqual(buildLiveChannelPlan(DEFAULT_LIVE_WIZARD_STATE));
	const email = { ...DEFAULT_WIZARD_STATE, name: "test@example" };
	expect(
		mergeWizardDraft(
			DEFAULT_WIZARD_STATE,
			projectWizardDraft("vod", email),
			"vod",
		).name,
	).toBe("test@example");
});

it("replaces the whole HEVCv2 profile when restoring over a different saved mode", () => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		encoderVersion: "3.0.0",
		videos: [{ codec: "H265V2", height: 720, bitrate: 1000000 }],
		internal: { hevcV2: { useEncoderDefault: true } },
	};
	const legacy = {
		...state,
		internal: { hevcV2: { bcfVersion: "v2.325.0-462-test" } },
	};
	for (const [base, current] of [
		[legacy, state],
		[state, legacy],
		[DEFAULT_WIZARD_STATE, state],
	] as const) {
		writeWizardDraft("hevcv2-profile", "vod", current, 2);
		const draft = readWizardDraft("hevcv2-profile", "vod");
		if (!draft) throw new Error("Missing HEVCv2 profile draft");
		const restored = restoreVodWizardDraft(base, draft);
		expect(restored.internal).toEqual(current.internal);
		expect(buildPlan(restored).internal).toEqual(current.internal);
	}
});
it("does not inherit an override from the base when the stored HEVCv2 profile is invalid", () => {
	const base: WizardState = {
		...DEFAULT_WIZARD_STATE,
		encoderVersion: "3.0.0",
		internal: { hevcV2: { bcfVersion: "v2.325.0-462-test" } },
		videos: [{ codec: "H265V2", height: 720, bitrate: 1000000 }],
	};
	for (const hevcV2 of [
		{},
		{ useEncoderDefault: false },
		{ useEncoderDefault: true, bcfVersion: "v2.325.0" },
	]) {
		const restored = mergeWizardDraft(
			base,
			projectWizardDraft("vod", { ...base, internal: { hevcV2 } }),
			"vod",
		);
		expect(restored.internal).toBeUndefined();
		expect(() => buildPlan(restored)).toThrow(/HEVCv2/);
	}
});

it("preserves and clears native HEVCv2 quality controls through browser draft storage", () => {
	const h265 = {
		motionCompensatedTemporalFiltering: "OFF" as const,
		rateControlModeConfig: {
			type: "PERCEPTUAL_QUALITY_MODE" as const,
			perceptualEncodingMode: "OFF" as const,
			perceptualStrength: 0,
			perceptualPenaltyStrength: 1,
			perceptualPenaltyKnee: 0.5,
			perceptualTemporalStrength: 0.2,
			pixelPerDegree: 60,
		},
	};
	const state: WizardState = {
		...structuredClone(DEFAULT_WIZARD_STATE),
		internal: { hevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } },
		videos: [{ codec: "H265V2", height: 720, bitrate: 1000000, h265 }],
	};
	writeWizardDraft("native-quality", "vod", state, 2);
	const draft = readWizardDraft("native-quality", "vod");
	if (!draft) throw new Error("Missing native HEVCv2 quality draft");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, draft.value, "vod");
	expect(restored.videos[0]?.h265).toEqual(h265);
	expect(buildPlan(restored).renditions[0]).toMatchObject(h265);
	const cleared = mergeWizardDraft(
		restored,
		projectWizardDraft("vod", {
			...state,
			videos: [{ ...state.videos[0], h265: {} }],
		}),
		"vod",
	);
	expect(buildPlan(cleared).renditions[0]).not.toHaveProperty(
		"motionCompensatedTemporalFiltering",
	);
	expect(buildPlan(cleared).renditions[0]).not.toHaveProperty(
		"rateControlModeConfig",
	);
});

it("preserves safe manifest details and drops malformed nested detail groups", () => {
	const draft = projectWizardDraft("vod", {
		name: "Draft",
		manifests: {
			hls: true,
			dash: true,
			hlsOptions: {
				detailed: {
					channelsAttributeForAudio: "ALWAYS",
					audioMedia: { isDefault: false, startSegmentNumber: 0 },
					streams: {
						forceFrameRateAttribute: false,
						audioGroups: {
							droppingMode: "AUDIO",
							groups: [{ name: "audio", priority: 0 }],
						},
					},
					additionalMedia: [
						{
							type: "VTT",
							vttUrl: "https://secret.example/?token=credential",
							uri: "subs.m3u8",
							name: "Subtitles",
							groupId: "subtitles",
						},
					],
					mediaCustomTags: [
						{ positionMode: "TIME", time: 0, data: "#TOKEN:credential" },
					],
				},
			},
			dashOptions: {
				detailed: {
					minBufferTime: 3,
					period: { start: 0, duration: 10 },
					representations: [{ muxingKey: "v720", startSegmentNumber: 0 }],
				},
			},
		},
	});
	expect(draft).toMatchObject({
		name: "Draft",
		manifests: {
			hlsOptions: {
				detailed: {
					channelsAttributeForAudio: "ALWAYS",
					audioMedia: { isDefault: false, startSegmentNumber: 0 },
					streams: { forceFrameRateAttribute: false },
				},
			},
			dashOptions: {
				detailed: { minBufferTime: 3, period: { start: 0, duration: 10 } },
			},
		},
	});
	expect(JSON.stringify(draft)).not.toContain("credential");
	const malformed = projectWizardDraft("vod", {
		name: "Keep",
		manifests: {
			hls: true,
			hlsOptions: {
				masterVersion: "HLS_V6",
				detailed: { streams: { audioGroups: {} } },
			},
			dashOptions: {
				detailed: { representations: [{}] },
				defaultPeriods: [
					{
						encodingKeys: ["default"],
						adaptationSets: [{ type: "AND", conditions: [{}] }],
					},
				],
			},
		},
	});
	expect(malformed).toMatchObject({
		name: "Keep",
		manifests: { hlsOptions: { masterVersion: "HLS_V6" } },
	});
	expect(
		(
			malformed.manifests as {
				hlsOptions: { detailed?: unknown };
				dashOptions: { detailed?: unknown; defaultPeriods?: unknown };
			}
		).hlsOptions.detailed,
	).toBeUndefined();
	expect(
		(
			malformed.manifests as {
				dashOptions: { detailed?: unknown; defaultPeriods?: unknown };
			}
		).dashOptions,
	).toMatchObject({ detailed: undefined, defaultPeriods: undefined });
});

it("restores a copied HDR picture and the original audio master from audio-first legacy rows", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const primary = base.inputFiles[0];
	if (!primary) throw new Error("missing file");
	base.inputFiles = [
		{
			...primary,
			key: "picture",
			path: "picture.mxf",
			inputDeclarationIndex: 1,
		},
		{ ...primary, key: "sound", path: "program.wav", inputDeclarationIndex: 0 },
	];
	base.audioInputFile = "sound";
	base.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: "picture",
				metadataInputPath: "picture.json",
				selectionMode: "AUTO",
			},
		],
	};
	const legacy = projectWizardDraft("vod", base);
	legacy.inputFiles = [base.inputFiles[1], base.inputFiles[0]].map((file) => {
		if (!file) throw new Error("missing");
		const { inputDeclarationIndex: _index, ...rest } = file;
		return rest;
	});
	delete legacy.audioInputFile;
	const restored = mergeWizardDraft(base, legacy, "vod");
	expect(
		restored.inputFiles.map((f) => [f.path, f.inputDeclarationIndex]),
	).toEqual([
		["picture.mxf", 1],
		["program.wav", 0],
	]);
	expect(restored.audioInputFile).toBe("sound");
	const compiled = buildPlan(restored);
	expect(compiled.ingest).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				selectionMode: "AUDIO_RELATIVE",
				inputPath: "program.wav",
			}),
			expect.objectContaining({
				selectionMode: "VIDEO_RELATIVE",
				inputPath: "picture.mxf",
			}),
		]),
	);
});

it.each([
	"replaced-picture",
	"recycled-key",
	"recycled-key-first",
	"same-object",
	"authored-order",
	"removed-hdr",
] as const)("retains edited picture and audio semantics for a copied HDR draft (%s)", (edit) => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const input = base.inputFiles[0];
	if (!input) throw new Error("missing input");
	const file = (key: string, path: string) => ({ ...input, key, path });
	const sound = file("sound", "program.wav"),
		primary = file("picture", "master.mxf"),
		alternate = file("alternate", "secondary.mxf");
	base.inputFiles = [primary, sound, alternate];
	base.audioInputFile = sound.key;
	base.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: primary.key,
				metadataInputPath: "meta.json",
				selectionMode: "AUTO",
			},
		],
	};
	const saved = structuredClone(base);
	const recycled = {
		...primary,
		credentialId: "new-storage",
		bucket: "other-bucket",
	};
	const replaced =
		edit === "replaced-picture" || edit.startsWith("recycled-key");
	if (replaced) {
		saved.inputFiles =
			edit === "recycled-key-first"
				? [recycled, sound, alternate]
				: edit === "recycled-key"
					? [sound, alternate, recycled]
					: [sound, alternate];
		const stream = saved.sources?.hdr10PlusStreams?.[0];
		if (!stream) throw new Error("missing HDR stream");
		stream.videoInputFile = alternate.key;
	} else saved.inputFiles = [alternate, primary, sound];
	if (edit === "removed-hdr") delete saved.sources;
	delete saved.audioInputFile;
	writeWizardDraft("copy-order", "vod", saved, 1, localStorage, 100);
	if (edit === "same-object" || replaced) {
		const value = projectWizardDraft("vod", saved);
		localStorage.setItem(
			"copy-order",
			JSON.stringify({ kind: "vod", version: 1, savedAt: 100, step: 1, value }),
		);
	}
	const draft = readWizardDraft("copy-order", "vod", localStorage, 101);
	if (!draft) throw new Error("missing saved draft");
	const restored = restoreVodWizardDraft(base, draft);
	const picture = edit === "same-object" ? primary : alternate;
	expect(restored.inputFiles[0]?.key).toBe(picture.key);
	expect(restored.audioInputFile).toBe(
		replaced && edit !== "recycled-key-first" ? sound.key : undefined,
	);
	const compiled = buildPlan(restored);
	expect(
		compiled.ingest?.find((row) => row.selectionMode === "VIDEO_RELATIVE")
			?.inputPath,
	).toBe(picture.path);
	expect(
		compiled.ingest?.find((row) => row.selectionMode === "AUDIO_RELATIVE")
			?.inputPath,
	).toBe(replaced && edit !== "recycled-key-first" ? sound.path : picture.path);
});

it.each([
	"ordinary",
	"audio",
] as const)("keeps an edited %s master through Copy and restored legacy input rows", (editedRole) => {
	const authored = structuredClone(DEFAULT_WIZARD_STATE);
	const file = authored.inputFiles[0];
	const rendition = authored.videos[0];
	if (!file || !rendition)
		throw new Error("missing default input or rendition");
	const fileAt = (key: string, path: string) => ({
		...file,
		key,
		inputKey: key,
		path,
	});
	const ordinary = fileAt("footage", "camera.mxf");
	const sound = fileAt("sound", "program.wav");
	const hdr = fileAt("pair", "hdr.mxf");
	authored.inputFiles = [ordinary, sound, hdr];
	authored.audioInputFile = sound.key;
	authored.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr10plus1",
				videoInputFile: hdr.key,
				metadataInputPath: "hdr.json",
				selectionMode: "AUTO",
			},
		],
	};
	authored.videos = [
		{ ...rendition, codec: "H265", extras: { source: "hdr10plus1" } },
		{ ...rendition, height: 720 },
	];
	const native = buildPlan(authored);
	// Older copies used the provider declarations: the WAV led the saved rows.
	native.inputs = [...native.inputs].sort(
		(a, b) => Number(b.key === "sound") - Number(a.key === "sound"),
	);
	const base = planToWizardState(native as unknown as Record<string, unknown>);
	const fix = editedRole === "ordinary" ? "camera.mxf" : "program.wav";
	const saved = projectWizardDraft("vod", base);
	expect(saved).not.toHaveProperty("copiedPictureSource");
	saved.inputFiles = [...base.inputFiles]
		.sort(
			(a, b) =>
				Number(b.path === "program.wav") - Number(a.path === "program.wav"),
		)
		.map((f) => {
			const { inputDeclarationIndex: _rank, ...rest } = f;
			return { ...rest, path: f.path === fix ? `new/${f.path}` : f.path };
		});
	delete saved.audioInputFile;
	const restored = buildPlan(mergeWizardDraft(base, saved, "vod"));
	expect(restored.ingest?.find((x) => x.key === "video")?.inputPath).toBe(
		editedRole === "ordinary" ? "new/camera.mxf" : "camera.mxf",
	);
	expect(restored.ingest?.find((x) => x.key === "audio")?.inputPath).toBe(
		editedRole === "audio" ? "new/program.wav" : "program.wav",
	);
	expect(restored.hdr10PlusStreams?.[0]?.videoInputPath).toBe("hdr.mxf");
});

it.each([
	"direct",
	"wrapped",
	"cleared-binding",
	"kept-binding",
] as const)("keeps the first saved audio object after adding an implicit AAC rendition to a named HDR copy (%s)", (mode) => {
	const authored = structuredClone(DEFAULT_WIZARD_STATE);
	const media = authored.inputFiles[0];
	const video = authored.videos[0],
		audio = authored.audios[0];
	if (!media || !video || !audio) throw new Error("missing base files");
	const picture = { ...media, key: "pic", inputKey: "pic", path: "master.mxf" };
	const sound = {
		...media,
		key: "sound",
		inputKey: "sound",
		path: "program.wav",
	};
	authored.inputFiles = [sound, picture];
	authored.sources = {
		tracks: [
			{
				key: "narration",
				inputFile: sound.key,
				selectionMode: "AUDIO_RELATIVE",
				position: 0,
			},
		],
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: picture.key,
				metadataInputPath: "sidecar.json",
				selectionMode: "AUTO",
			},
		],
	};
	authored.videos = [{ ...video, codec: "H265", extras: { source: "hdr" } }];
	authored.audios = [{ ...audio, extras: { source: "narration" } }];
	const previous = {
		...media,
		key: "previous-audio",
		inputKey: "previous-audio",
		path: "previous.wav",
	};
	const separate = mode === "cleared-binding" || mode === "kept-binding";
	if (separate) {
		authored.inputFiles.push(previous);
		authored.audioInputFile = previous.key;
		authored.audios.push({ ...audio, bitrate: 256000 });
	}
	const base = planToWizardState(
		buildPlan(authored) as unknown as Record<string, unknown>,
	);
	const files = [...base.inputFiles].sort(
		(a, b) => Number(b.path === sound.path) - Number(a.path === sound.path),
	);
	expect(files[0]?.path).toBe(sound.path);
	expect(
		base.inputFiles.find((row) => row.key === base.audioInputFile)?.path,
	).toBe(separate ? previous.path : undefined);
	const saved = projectWizardDraft("vod", {
		...base,
		audioInputFile: mode === "kept-binding" ? base.audioInputFile : undefined,
		inputFiles: files,
		sources: {
			...base.sources,
			...(mode === "wrapped" && {
				trimmingStreams: [
					{
						kind: "TIME_BASED",
						key: "trim-sound",
						sourceKey: "audio",
						offset: 0,
						duration: 5,
					},
				],
			}),
		},
		audios: [
			...base.audios,
			{
				...audio,
				bitrate: 320000,
				...(mode === "wrapped" && { extras: { source: "trim-sound" } }),
			},
		],
	});
	const built = buildPlan(mergeWizardDraft(base, saved, "vod"));
	expect(built.hdr10PlusStreams?.[0]?.videoInputPath).toBe(picture.path);
	expect(built.ingest?.find((track) => track.key === "audio")?.inputPath).toBe(
		mode === "kept-binding" ? previous.path : sound.path,
	);
});

it.each([
	"rebound",
	"removed-and-recycled",
	"removed-picture-retained",
	"rebound-picture-retained",
	"edited-picture",
	"new-ordinary-row",
	"wrapped-ordinary",
] as const)("restores edited HDR Copy media bindings (%s)", (edit) => {
	const authored = structuredClone(DEFAULT_WIZARD_STATE);
	const file = authored.inputFiles[0];
	const rendition = authored.videos[0];
	if (!file || !rendition) throw new Error("missing source or rendition");
	file.path = "original.mxf";
	authored.videos = [
		{ ...rendition, codec: "H265", extras: { source: "hdr" } },
	];
	authored.sources = {
		hdr10PlusStreams: [
			{
				key: "hdr",
				videoInputFile: file.key,
				metadataInputPath: "original.json",
				selectionMode: "AUTO",
			},
		],
	};
	const base = planToWizardState(
		buildPlan(authored) as unknown as Record<string, unknown>,
	);
	const original = base.inputFiles[0];
	const hdr = base.sources?.hdr10PlusStreams?.[0];
	if (!original || !hdr) throw new Error("missing copied HDR binding");
	expect(base.audioInputFile).toBeUndefined();
	const replacement = {
		...original,
		key: "replacement",
		path: "replacement.mxf",
	};
	const recycled = edit === "removed-and-recycled";
	const removed = recycled || edit === "removed-picture-retained";
	const hasOrdinary = edit !== "rebound";
	const ordinary =
		edit === "edited-picture" || edit === "wrapped-ordinary"
			? { ...original, path: "edited.mxf" }
			: edit === "new-ordinary-row"
				? { ...original, key: "ordinary", path: "ordinary.mxf" }
				: original;
	const wrapped = edit === "wrapped-ordinary";
	const selected = wrapped
		? { ...hdr, key: "video" }
		: removed
			? { ...hdr, key: "replacementHdr" }
			: hdr;
	const saved = projectWizardDraft("vod", {
		...base,
		inputFiles: recycled
			? [replacement, { ...original, path: "unrelated.mxf" }]
			: [ordinary, replacement],
		sources: {
			...base.sources,
			...(wrapped
				? {
						trimmingStreams: [
							{
								key: "trim-primary",
								kind: "TIME_BASED" as const,
								sourceKey: "video-input-1",
								offset: 0,
								duration: 3,
							},
						],
					}
				: {}),
			hdr10PlusStreams: [
				{
					...selected,
					videoInputFile: replacement.key,
					metadataInputPath: "replacement.json",
				},
			],
		},
		...(hasOrdinary
			? {
					videos: [
						{ ...rendition, codec: "H265", extras: { source: selected.key } },
						{
							...rendition,
							height: 720,
							...(wrapped && { extras: { source: "trim-primary" } }),
						},
					],
				}
			: {}),
	});
	const plan = buildPlan(mergeWizardDraft(base, saved, "vod"));
	expect(plan.hdr10PlusStreams?.[0]).toMatchObject({
		videoInputPath: "replacement.mxf",
		metadataInputPath: "replacement.json",
	});
	if (hasOrdinary) {
		expect(
			plan.ingest?.find(
				(entry) => entry.key === (wrapped ? "video-input-1" : "video"),
			)?.inputPath,
		).toBe(recycled ? "replacement.mxf" : ordinary.path);
	} else {
		expect(plan.ingest?.find((entry) => entry.key === "audio")?.inputPath).toBe(
			"original.mxf",
		);
	}
});

it("keeps timecode, rational FPS and safe font sizing when reopening a Text filter draft", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	base.filters = [
		{
			key: "clock",
			kind: "TEXT",
			text: "private title",
			x: "10",
			y: "10",
			fontSize: 24,
		},
	];
	const state = {
		...base,
		filters: [
			{
				key: "clock",
				kind: "TEXT",
				x: "10",
				y: "10",
				timecode: "00:01:00;02",
				rate: "30000/1001",
				fontSizeExpression: "max(12, h/24)",
			},
			{
				key: "unsafe",
				kind: "TEXT",
				text: "PRIVATE_OVERLAY",
				x: "10",
				y: "10",
				fontSizeExpression: "https://example.invalid/font?token=PRIVATE",
			},
		],
	};
	const saved = writeWizardDraft("text-timecode", "vod", state, 2);
	expect(saved).not.toMatch(/private title|PRIVATE|example.invalid/);
	const draft = readWizardDraft("text-timecode", "vod");
	if (!draft) throw new Error("Draft was not saved");
	const restored = mergeWizardDraft(base, draft.value, "vod");
	expect(restored.filters?.[0]).toMatchObject({
		timecode: "00:01:00;02",
		rate: "30000/1001",
		fontSizeExpression: "max(12, h/24)",
	});
	expect(restored.filters?.[0]).not.toHaveProperty("fontSize");
	expect(restored.filters?.[0]).not.toHaveProperty("text");
});

it("keeps documented font size expression terms and filters free text on draft write and read", () => {
	const key = "font-size-expression-draft";
	const paddedSize = `h/0x${"0".repeat(29)}10`;
	const syntheticHexPrefix = "0".repeat(16);
	const syntheticHexSuffix = "1234567890abcdef";
	const expressions = [
		[
			"conditional",
			"ifnot(between(main_w,1280,1920),24,48)",
			"ifnot(between(main_w,1280,1920),24,48)",
		],
		["decimal", "max(24,1.5e-2*H + PI^2)", "max(24,1.5e-2*H + PI^2)"],
		["sequence", "st(0,4);sqrt(ld(0))*h/24", "st(0,4);sqrt(ld(0))*h/24"],
		["exponent", "h/(2^4)", "h/(2^4)"],
		["hexadecimal", "h/0x10", "h/0x10"],
		[
			"padded-hexadecimal",
			"h / 0X000000000000000010",
			"h / 0X000000000000000010",
		],
		["shorter-than-key-width", paddedSize, paddedSize],
		["whitespace", "h * . 05", "h * . 05"],
		["ascii-whitespace", "h\t* .\v\f\n\r05", "h\t* .\v\f\n\r05"],
		["nan", "if(isnan(NaN),24,48)", "if(isnan(NaN),24,48)"],
		["locator", "if(h,https://media.invalid/font?key=PRIVATE,24)", ""],
		["protocol-relative", "//127.0.0.1/24", ""],
		["spaced-protocol-relative", "/ /127/24", ""],
		["opaque-hex", "0xabcdeffedcba0123456789abcdef0123", ""],
		["padded-key-hex", `h/0x${syntheticHexPrefix}${syntheticHexSuffix}`, ""],
		[
			"spaced-padded-key-hex",
			`max(24,h / 0 X ${syntheticHexPrefix}\t${syntheticHexSuffix})`,
			"",
		],
		["overflowing-hex", "h/0x1234567890abcdefB", ""],
		["nan-payload", "if(isnan(NaN(PRIVATE)),24,48)", ""],
		["identifier", "if(gte(h,1080),PRIVATE,24)", ""],
		["bare-text", "if then max", ""],
	] as const;
	const filters = expressions.map(([key, fontSizeExpression]) => ({
		key,
		kind: "TEXT",
		timecode: "00:01:00:00",
		fontSizeExpression,
		x: "0",
		y: "0",
	}));
	const saved = writeWizardDraft(
		key,
		"vod",
		{ ...DEFAULT_WIZARD_STATE, filters },
		2,
	);
	if (!saved) throw new Error("Expected draft serialization");
	const stored = JSON.parse(saved);
	const expected = expressions.map(([key, , fontSizeExpression]) =>
		expect.objectContaining({ key, fontSizeExpression, kind: "TEXT" }),
	);
	expect(stored.value.filters).toEqual(expected);
	localStorage.setItem(
		key,
		JSON.stringify({ ...stored, value: { ...stored.value, filters } }),
	);
	const read = readWizardDraft(key, "vod");
	expect(read?.value.filters).toEqual(expected);
});

it.each([
	"no locator",
	"legacy HDR locator",
	"unrelated HTTPS locator",
] as const)("purges a saved key-shaped TextFilter expression with %s before writing the draft back", (locator) => {
	const key = "legacy-font-size-expression";
	const savedAt = 100;
	const token = `0x${"0".repeat(16)}1234567890abcdef`;
	const oldExpression = `h/${token}`;
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	const source = state.inputFiles[0];
	if (!source) throw new Error("Expected the input fixture");
	const filters = [
		{
			kind: "TEXT",
			key: "redact",
			timecode: "00:00:00:00",
			rate: "25",
			fontSizeExpression: oldExpression,
		},
		{
			kind: "TEXT",
			key: "keep",
			timecode: "00:00:00:00",
			rate: "25",
			fontSizeExpression: "h/0x10",
		},
	];
	const legacyHdr = locator === "legacy HDR locator";
	const legacyLocator =
		"//fixture:FIXTURE_ONLY_LOCATOR@fixture.invalid/metadata.json";
	const legacyHdrSource = {
		key: "hdr",
		inputKey: source.inputKey,
		videoInputPath: "clips/Scene A.mxf",
		metadataInputPath: legacyLocator,
	};
	const value = {
		...state,
		name: "Fixture draft",
		filters,
		...(legacyHdr && { sources: { hdr10PlusStreams: [legacyHdrSource] } }),
		...(locator === "unrelated HTTPS locator" && {
			inputFiles: [
				...state.inputFiles,
				{
					...source,
					key: "other",
					kind: "HTTPS",
					path: "clips/other.mxf?fixture=unrelated",
				},
			],
		}),
	};
	const original = {
		version: legacyHdr ? 1 : 3,
		kind: "vod",
		savedAt,
		step: 2,
		...(legacyHdr
			? {}
			: {
					vodInputOrder: "authored",
					renditionSettings: "complete",
					advancedOptions: "complete",
				}),
		value,
	};
	localStorage.setItem(key, JSON.stringify(original));
	const storage = {
		getItem: (slot: string) => localStorage.getItem(slot),
		setItem: vi.fn((slot: string, bytes: string) =>
			localStorage.setItem(slot, bytes),
		),
		removeItem: (slot: string) => localStorage.removeItem(slot),
	};
	const expectedFilters = [
		{ ...filters[0], fontSizeExpression: "" },
		filters[1],
	];
	const beforeExpiry = savedAt + WIZARD_DRAFT_TTL - 1;
	const reopened = readWizardDraftRecord(key, "vod", storage, beforeExpiry);
	expect(reopened).toMatchObject({
		savedAt,
		draft: { step: 2, value: { filters: expectedFilters } },
	});
	const persisted = localStorage.getItem(key);
	expect(persisted).not.toContain(token);
	expect(reopened?.serialized).toBe(persisted);
	expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(key, persisted);
	const stored = JSON.parse(persisted ?? "null");
	expect(stored).toMatchObject({
		...original,
		value: {
			name: value.name,
			output: value.output,
			inputFiles: value.inputFiles.map(({ key, kind, bucket }) => ({
				key,
				kind,
				bucket,
			})),
			filters: expectedFilters,
			...(legacyHdr && {
				sources: {
					hdr10PlusStreams: [{ ...legacyHdrSource, metadataInputPath: "" }],
				},
			}),
		},
	});
	if (locator === "unrelated HTTPS locator")
		expect(reopened?.draft.value.inputFiles).toMatchObject([
			{ key: source.key },
			{ key: "other", path: "" },
		]);
	expect(readWizardDraftRecord(key, "vod", storage, beforeExpiry)).toEqual(
		reopened,
	);
	expect(storage.setItem).toHaveBeenCalledOnce();
	expect(
		readWizardDraftRecord(key, "vod", storage, beforeExpiry + 1),
	).toBeNull();
	expect(localStorage.getItem(key)).toBeNull();
});

it("discards an expired TextFilter draft without writing the old record back", () => {
	const key = "expired-font-size-expression";
	const savedAt = 100;
	localStorage.setItem(
		key,
		JSON.stringify({
			kind: "vod",
			version: 3,
			step: 2,
			savedAt,
			value: {
				filters: [
					{
						kind: "TEXT",
						key: "expired",
						fontSizeExpression: `h/0x${"0".repeat(16)}1234567890abcdef`,
					},
				],
			},
		}),
	);
	const setItem = vi.fn();
	expect(
		readWizardDraft(
			key,
			"vod",
			{
				getItem: (slot) => localStorage.getItem(slot),
				setItem,
				removeItem: (slot) => localStorage.removeItem(slot),
			},
			savedAt + WIZARD_DRAFT_TTL,
		),
	).toBeNull();
	expect(setItem).not.toHaveBeenCalled();
	expect(localStorage.getItem(key)).toBeNull();
});

it("restores switches from timecode and relative sizing back to text and fixed size", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const clock = {
		key: "clock",
		kind: "TEXT",
		x: "10",
		y: "10",
		timecode: "00:01:00;02",
		rate: "30000/1001",
		fontSizeExpression: "h/24",
	} as const;
	base.filters = [clock];
	const saved = projectWizardDraft("vod", {
		...base,
		filters: [
			{
				...clock,
				timecode: undefined,
				rate: undefined,
				text: "new title",
				fontSize: 20,
				fontSizeExpression: undefined,
			},
		],
	});
	const restored = mergeWizardDraft(base, saved, "vod").filters?.[0];
	expect(restored).toEqual({
		key: "clock",
		kind: "TEXT",
		x: "10",
		y: "10",
		text: "",
		fontSize: 20,
	});
});

it("restores an authored MP3 channel layout from the normal VOD audio file draft", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.audioFile = {
		mode: "MP3",
		position: 0,
		bitrate: 192000,
		filename: "audio.mp3",
		rate: 48000,
		channelLayout: "MONO",
	};
	const saved = writeWizardDraft("mp3-layout", "vod", state, 2);
	expect(saved).toContain('"channelLayout":"MONO"');
	const draft = readWizardDraft("mp3-layout", "vod");
	if (!draft) throw new Error("Draft was not saved");
	expect(
		mergeWizardDraft(DEFAULT_WIZARD_STATE, draft.value, "vod").audioFile,
	).toEqual(state.audioFile);
});

it("retains public Azure output pins in VOD drafts and restores legacy pins by credential rather than row", () => {
	const base: WizardState = {
		...DEFAULT_WIZARD_STATE,
		output: {
			...DEFAULT_WIZARD_STATE.output,
			kind: "AZURE",
			credentialId: "11111111-1111-4111-8111-111111111111",
			expectedAccountName: "primary",
		},
		additionalOutputs: ["second", "third"].map((account, index) => ({
			kind: "AZURE",
			credentialId: `22222222-2222-4222-8222-22222222222${index}`,
			bucket: "same",
			name: account,
			expectedAccountName: account,
		})),
	};
	writeWizardDraft("azure", "vod", base, 3);
	const saved = readWizardDraft("azure", "vod");
	if (!saved) throw new Error("Missing draft");
	const restored = restoreVodWizardDraft(DEFAULT_WIZARD_STATE, saved);
	expect(restored.output.expectedAccountName).toBe("primary");
	expect(
		restored.additionalOutputs.map((output) => output.expectedAccountName),
	).toEqual(["second", "third"]);
	const old = JSON.parse(localStorage.getItem("azure") ?? "null");
	delete old.value.output.expectedAccountName;
	old.value.additionalOutputs.reverse();
	for (const row of old.value.additionalOutputs) delete row.expectedAccountName;
	old.value.additionalOutputs[1].credentialId =
		"33333333-3333-4333-8333-333333333333";
	localStorage.setItem("azure", JSON.stringify(old));
	const legacy = readWizardDraft("azure", "vod");
	if (!legacy) throw new Error("Missing legacy draft");
	const loaded = restoreVodWizardDraft(base, legacy);
	expect(loaded.output.expectedAccountName).toBe("primary");
	expect(
		loaded.additionalOutputs.map((output) => output.expectedAccountName),
	).toEqual(["third", undefined]);
});

it("round-trips the HEVCv2 QP and resolution scale through saved Per-Title drafts", () => {
	const draftState = (
		targetQualityQp: number,
		resolutionScaleFactor: number,
	): WizardState => ({
		...DEFAULT_WIZARD_STATE,
		encoderVersion: "3.0.0",
		videos: [
			{
				codec: "H265V2",
				height: null,
				bitrate: null,
				extras: { mode: "PER_TITLE_TEMPLATE" },
			},
		],
		internal: { hevcV2: { useEncoderDefault: true } },
		startOptions: {
			perTitle: {
				h265: {
					targetQualityQp,
					resolutionScaleFactor,
					autoRepresentations: true,
				},
			},
		},
	});
	const saved = draftState(18, 1.25);
	writeWizardDraft("hevcv2-qp", "vod", saved, 2);
	const draft = readWizardDraft("hevcv2-qp", "vod");
	if (!draft) throw new Error("missing HEVCv2 draft");
	for (const base of [DEFAULT_WIZARD_STATE, draftState(24, 1.5)]) {
		const restored = restoreVodWizardDraft(base, draft);
		expect(restored.startOptions?.perTitle?.h265).toEqual(
			saved.startOptions?.perTitle?.h265,
		);
		const plan = buildPlan(restored);
		expect(plan.perTitle?.h265V2Configuration).toMatchObject({
			targetQualityQp: 18,
			resolutionScaleFactor: 1.25,
		});
	}
});

it("retains copied QP and scale only for drafts written before these fields were persisted", () => {
	const base: WizardState = {
		...DEFAULT_WIZARD_STATE,
		internal: { hevcV2: { bcfVersion: "v2.325.0-462-test" } },
		videos: [{ codec: "H265V2", height: 720, bitrate: 1000000 }],
		startOptions: {
			perTitle: { h265: { targetQualityQp: 18, resolutionScaleFactor: 1.25 } },
		},
	};
	const cleared = {
		...base,
		startOptions: { perTitle: { h265: { minBitrate: 200000 } } },
	};
	const key = "v2-pre-update";
	const record = JSON.parse(writeWizardDraft(key, "vod", cleared, 2) ?? "null");
	const restore = () => {
		const draft = readWizardDraft(key, "vod");
		if (!draft) throw new Error("missing draft");
		return restoreVodWizardDraft(base, draft).startOptions?.perTitle?.h265;
	};
	expect(restore()).toEqual({ minBitrate: 200000 });
	delete record.perTitleQuality;
	localStorage.setItem(key, JSON.stringify(record));
	expect(restore()).toEqual({
		minBitrate: 200000,
		targetQualityQp: 18,
		resolutionScaleFactor: 1.25,
	});
});
