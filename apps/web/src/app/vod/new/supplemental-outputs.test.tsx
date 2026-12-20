import {
	compilePlan,
	encodingPlanSchema,
	encodingSupplementSchema,
} from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { expect, it } from "vitest";
import { mergeWizardDraft, projectWizardDraft } from "@/lib/wizard-draft";
import { renderLocalized } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { SupplementalOutputs } from "./supplemental-outputs";
import { LadderSection } from "./wizard-sections";

function initial() {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Caption demo";
	const primary = state.inputFiles[0];
	if (!primary) throw new Error("Missing default source");
	state.inputFiles = [
		{ ...primary, path: "movie.mp4" },
		{ ...primary, key: "subtitles", path: "movie.vtt" },
		{ ...primary, key: "captions", path: "movie.scc" },
		{ ...primary, key: "captions-srt", path: "movie.srt" },
		{ ...primary, key: "captions-ass", path: "movie.ass" },
		{ ...primary, key: "captions-ssa", path: "movie.ssa" },
	];
	state.videos = [{ codec: "H264", height: 720, bitrate: 2_000_000 }];
	return state;
}

function Harness({
	purpose = "captions",
}: {
	purpose?: ComponentProps<typeof SupplementalOutputs>["purpose"];
}) {
	const [state, setState] = useState(initial);
	return (
		<>
			<SupplementalOutputs
				purpose={purpose}
				state={state}
				onPatch={(patch) => setState((value) => ({ ...value, ...patch }))}
			/>
			<output aria-label="Draft outputs">
				{JSON.stringify(buildPlan(state).supplements ?? [])}
			</output>
		</>
	);
}

async function addCaptionOutput(
	user: ReturnType<typeof userEvent.setup>,
	name: string,
) {
	const empty = screen.queryByText("Caption conversion and output (optional)", {
		selector: "summary",
	});
	if (empty && !empty.closest("details")?.open) await user.click(empty);
	await user.click(screen.getByRole("button", { name: "Add caption output" }));
	await user.click(screen.getByRole("menuitem", { name }));
}

async function openDetails(
	user: ReturnType<typeof userEvent.setup>,
	summary: HTMLElement,
) {
	const details = summary.closest("details");
	if (!details) throw new Error("Missing settings disclosure");
	await user.click(summary);
	return within(details);
}

async function openTrackSettings(
	user: ReturnType<typeof userEvent.setup>,
	buttonName: string,
) {
	const toggle = screen.getByRole("button", { name: buttonName });
	const id = toggle.getAttribute("aria-controls");
	const panel = id && document.getElementById(id);
	if (!panel) throw new Error("Missing track settings region");
	await user.click(toggle);
	return openDetails(
		user,
		within(panel).getByText("Track language and label", {
			selector: "summary",
		}),
	);
}

it("opens the Switching Set ID on a CMAF video track and compiles its metadata", async () => {
	const user = userEvent.setup();
	function CmafLadder() {
		const [state, setState] = useState(() => {
			const initialState = initial();
			return {
				...initialState,
				videos: initialState.videos.map((video) => ({
					...video,
					muxing: { kind: "CMAF" as const },
				})),
			};
		});
		return (
			<>
				<LadderSection
					state={state}
					credentials={[]}
					onPatch={(patch) =>
						setState((current) => ({ ...current, ...patch }) as typeof current)
					}
				/>
				<output aria-label="Video metadata">
					{JSON.stringify(buildPlan(state).renditions[0]?.metadata)}
				</output>
			</>
		);
	}
	renderLocalized(<CmafLadder />);
	const settings = await openDetails(
		user,
		within(screen.getByRole("group", { name: "Video rendition 1" })).getByText(
			"Track language and label",
			{ selector: "summary" },
		),
	);
	await user.type(
		settings.getByLabelText("CMAF Switching Set ID"),
		"video_main-1",
	);
	expect(
		screen.getByRole("status", { name: "Video metadata" }),
	).toHaveTextContent('{"switchingSetId":"video_main-1"}');
});

it("flags malformed VOD signals and removes only the selected trigger from the plan", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness purpose="adCues" />);
	await user.click(
		screen.getByText("SCTE-35 triggers (optional)", { selector: "summary" }),
	);
	const add = screen.getByRole("button", { name: "Add SCTE-35 trigger" });
	await user.click(add);
	const label = "SCTE-35 message (Base64)";
	const message = screen.getByLabelText(label);
	expect(message).toHaveAttribute("maxlength", "5464");
	fireEvent.change(message, { target: { value: "not base64!" } });
	const error = "Enter a valid Base64 SCTE-35 message.";
	expect(screen.getByText(error)).toBeInTheDocument();
	const draft = () =>
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? "null");
	expect(encodingSupplementSchema.safeParse(draft()[0]).success).toBe(false);
	fireEvent.change(message, { target: { value: "  /DAgAAAA  " } });
	expect(screen.queryByText(error)).toBeNull();
	await user.click(add);
	const [first, second] = screen.getAllByRole("group", {
		name: "SCTE-35 trigger",
	});
	if (!first || !second) throw new Error("Expected two triggers");
	fireEvent.change(within(second).getByLabelText(label), {
		target: { value: "/DAgAQ==" },
	});
	expect(
		draft().map((item: unknown) => encodingSupplementSchema.parse(item)),
	).toEqual([
		{
			kind: "SCTE35_TRIGGER",
			key: "supplement-1",
			base64EncodedMetadata: "/DAgAAAA",
		},
		{
			kind: "SCTE35_TRIGGER",
			key: "supplement-2",
			base64EncodedMetadata: "/DAgAQ==",
		},
	]);
	await user.click(
		within(first).getByRole("button", { name: "Delete SCTE-35 trigger" }),
	);
	expect(draft()).toEqual([
		{
			kind: "SCTE35_TRIGGER",
			key: "supplement-2",
			base64EncodedMetadata: "/DAgAQ==",
		},
	]);
});

it("registers a VOD SCTE-35 trigger through the ordinary wizard and draft", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness purpose="adCues" />);
	await user.click(
		screen.getByText("SCTE-35 triggers (optional)", { selector: "summary" }),
	);
	await user.click(screen.getByRole("button", { name: "Add SCTE-35 trigger" }));
	const item = within(screen.getByRole("group", { name: "SCTE-35 trigger" }));
	const encoded = [
		"/DAn",
		"AAAAAAAA",
		"AP/wBQb+",
		"AylO0AAR",
		"Ag9DVUVJ",
		"AAAAAX+H",
		"CQA0AAGx",
		"rykz",
	].join("");
	await user.type(item.getByLabelText("SCTE-35 message (Base64)"), encoded);
	expect(item.queryByLabelText("Input file")).toBeNull();
	expect(item.queryByLabelText("Output folder")).toBeNull();
	const [cue] = JSON.parse(
		screen.getByLabelText("Draft outputs").textContent ?? "[]",
	);
	expect(encodingSupplementSchema.parse(cue)).toEqual({
		kind: "SCTE35_TRIGGER",
		key: "supplement-1",
		base64EncodedMetadata: encoded,
	});
	const base = initial();
	const connection = {
		credentialId: "11111111-1111-4111-8111-111111111111",
		bucket: "cue-test",
	};
	const state: WizardState = {
		...base,
		inputFiles: base.inputFiles.map((file) => ({ ...file, ...connection })),
		output: { ...base.output, ...connection },
		supplements: [cue],
	};
	expect(
		mergeWizardDraft(initial(), projectWizardDraft("vod", state), "vod")
			.supplements,
	).toEqual([cue]);
	const ops = compilePlan(encodingPlanSchema.parse(buildPlan(state)));
	const cueIndex = ops.findIndex(
		(op) => op.kind === "CREATE_ENCODING_SUPPLEMENT",
	);
	expect(ops[cueIndex]?.payload).toEqual({ supplement: cue });
	const startIndex = ops.findIndex((op) => op.kind === "START_ENCODING");
	expect(cueIndex).toBeLessThan(startIndex);
});

it("offers CEA embedding only on renditions accepted by the plan validator", async () => {
	const user = userEvent.setup();
	const state = initial();
	const h262 = { codec: "H262", height: 1080, bitrate: 50_000_000 } as const;
	const onPatch = () => {};
	const { rerender } = renderLocalized(
		<SupplementalOutputs
			purpose="captions"
			state={{ ...state, videos: [h262] }}
			onPatch={onPatch}
		/>,
	);
	const empty = screen.queryByText("Caption conversion and output (optional)", {
		selector: "summary",
	});
	if (empty && !empty.closest("details")?.open) await user.click(empty);
	await user.click(screen.getByRole("button", { name: "Add caption output" }));
	expect(
		screen.getByRole("menuitem", { name: "Embed SCC as CEA-608/708" }),
	).toHaveAttribute("aria-disabled", "true");
	expect(
		screen.getByRole("menuitem", { name: "Embed SRT as CEA-608/708" }),
	).toHaveAttribute("aria-disabled", "true");
	rerender(
		<SupplementalOutputs
			purpose="captions"
			state={{
				...state,
				videos: [h262, ...state.videos],
				supplements: [
					{
						kind: "CEA_SCC",
						key: "scc",
						inputFile: "captions",
						renditionKey: "",
					},
				],
			}}
			onPatch={onPatch}
		/>,
	);
	expect(
		screen.getByRole("menuitem", { name: "Embed SCC as CEA-608/708" }),
	).not.toHaveAttribute("aria-disabled");
	await user.keyboard("{Escape}");
	const target = within(
		screen.getByRole("group", { name: "Embed SCC as CEA-608/708" }),
	).getByLabelText("Video rendition");
	expect(
		within(target).getByRole("option", { name: "v720" }),
	).toBeInTheDocument();
	expect(within(target).queryByRole("option", { name: "v1080" })).toBeNull();
});

it("embeds SCC and SRT into the selected video rendition", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	for (const [kind, label, file] of [
		["CEA_SCC", "Embed SCC as CEA-608/708", "captions"],
		["CEA_SRT", "Embed SRT as CEA-608/708", "captions-srt"],
	] as const) {
		await addCaptionOutput(user, label);
		const item = within(screen.getByRole("group", { name: label }));
		await user.selectOptions(item.getByLabelText("Input file"), file);
		await user.selectOptions(item.getByLabelText("Video rendition"), "v720");
		await user.click(item.getByText("Caption settings"));
		expect(item.queryByLabelText("Output folder")).toBeNull();
		if (kind === "CEA_SCC")
			await user.selectOptions(
				item.getByLabelText("SCC timecode format"),
				"DROP_FRAME",
			);
		else {
			await user.selectOptions(item.getByLabelText("CEA channel"), "CC3");
			await user.selectOptions(
				item.getByLabelText("Character encoding"),
				"UTF_16",
			);
		}
	}
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? ""),
	).toEqual([
		{
			kind: "CEA_SCC",
			key: "supplement-1",
			renditionKey: "v720",
			inputKey: "main",
			inputPath: "movie.scc",
			smpteTimecodeFlavor: "DROP_FRAME",
		},
		{
			kind: "CEA_SRT",
			key: "supplement-2",
			renditionKey: "v720",
			inputKey: "main",
			inputPath: "movie.srt",
			characterEncoding: "UTF_16",
			ccChannel: "CC3",
		},
	]);
});

it("burns an ASS/SSA file into the selected rendition without a sidecar", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	await addCaptionOutput(user, "Burn in ASS/SSA subtitles");
	const item = within(
		screen.getByRole("group", { name: "Burn in ASS/SSA subtitles" }),
	);
	const source = item.getByLabelText("Input file");
	expect(
		within(source).getByRole("option", { name: "movie.ass" }),
	).toBeEnabled();
	expect(
		within(source).queryByRole("option", { name: "movie.srt" }),
	).toBeNull();
	await user.selectOptions(source, "captions-ssa");
	await user.selectOptions(item.getByLabelText("Video rendition"), "v720");
	await user.click(item.getByText("Caption settings"));
	await user.selectOptions(item.getByLabelText("Character encoding"), "UTF_16");
	expect(item.queryByLabelText("Output folder")).toBeNull();
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? "null"),
	).toEqual([
		{
			kind: "BURN_IN_ASSA",
			key: "supplement-1",
			renditionKey: "v720",
			inputKey: "main",
			inputPath: "movie.ssa",
			characterEncoding: "UTF_16",
		},
	]);
});

function LadderHarness() {
	const [state, setState] = useState<WizardState>(() => {
		const base = initial();
		const credentialId = "11111111-1111-4111-8111-111111111111";
		return {
			...base,
			manifests: { hls: true, dash: true },
			inputFiles: base.inputFiles.map((file) => ({
				...file,
				credentialId,
				bucket: "sample",
			})),
			output: { ...base.output, credentialId, bucket: "output" },
			audios: [
				{ bitrate: 128000, rate: 48000 },
				{ bitrate: 192000, rate: 48000 },
			],
			sources: {
				fileStreams: [{ key: "captions-track", inputFile: "subtitles" }],
			},
			subtitles: [
				{
					source: "captions-track",
					groupId: "subtitles",
					uri: "subtitles.m3u8",
				},
			],
		};
	});
	return (
		<>
			<LadderSection
				state={state}
				credentials={[]}
				onPatch={(patch) => setState((value) => ({ ...value, ...patch }))}
			/>
			<output aria-label="Encoding plan">
				{JSON.stringify(buildPlan(state))}
			</output>
		</>
	);
}

it("uses one track label and language for the encoded stream, HLS and DASH", async () => {
	const user = userEvent.setup();
	renderLocalized(<LadderHarness />);
	for (const [track, label, language] of [
		[1, "Japanese", "ja"],
		[2, "English commentary", "en-US"],
	] as const) {
		const settings = await openTrackSettings(
			user,
			`Advanced, Audio ${track} settings`,
		);
		await user.type(settings.getByLabelText("Display label"), label);
		await user.type(settings.getByLabelText("Language"), language);
		await user.type(settings.getByLabelText("Language of the label"), "en");
	}
	const plan = encodingPlanSchema.parse(
		JSON.parse(
			screen.getByRole("status", { name: "Encoding plan" }).textContent ?? "",
		),
	);
	const ops = compilePlan(plan);
	expect(
		ops
			.filter(
				({ kind, payload }) => kind === "CREATE_STREAM" && payload.metadata,
			)
			.map(({ payload }) => payload.metadata),
	).toEqual([
		{ label: "Japanese", language: "ja", labelLanguage: "en" },
		{ label: "English commentary", language: "en-US", labelLanguage: "en" },
	]);
	expect(
		ops
			.filter(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA")
			.map(({ payload }) => [payload.name, payload.language]),
	).toEqual([
		["Japanese", "ja"],
		["English commentary", "en-US"],
	]);
	expect(
		ops.find(({ kind }) => kind === "CREATE_HLS_STREAM_INFO")?.payload,
	).toMatchObject({ audio: "audio", subtitles: "subtitles" });
	const audioSets = ops.filter(
		({ kind }) => kind === "CREATE_DASH_ADAPTATION_SET_AUDIO",
	);
	expect(audioSets.map(({ payload }) => payload)).toEqual([
		{ lang: "ja", labels: [{ value: "Japanese", lang: "en" }] },
		{ lang: "en-US", labels: [{ value: "English commentary", lang: "en" }] },
	]);
	expect(
		ops
			.filter(
				({ kind, step }) =>
					kind === "CREATE_DASH_REPRESENTATION_FMP4" && step.includes(":a"),
			)
			.map(({ refs }) => refs.adaptationSetId),
	).toEqual(audioSets.map(({ step }) => step));
});

it("shows format-specific WebVTT options and sends them to the caption codec", async () => {
	const user = userEvent.setup();
	renderLocalized(<LadderHarness />);
	const captions = await openDetails(
		user,
		screen.getByText("Caption settings", { selector: "summary" }),
	);
	await user.selectOptions(
		captions.getByLabelText("Cue identifiers"),
		"OMIT_IDENTIFIERS",
	);
	await user.selectOptions(
		captions.getByLabelText("Write zero hours in timestamps"),
		"true",
	);
	await user.selectOptions(
		captions.getByLabelText("Omit cue regions"),
		"false",
	);
	await user.selectOptions(
		captions.getByLabelText("Caption styling"),
		"DROP_STYLING",
	);
	const plan = encodingPlanSchema.parse(
		JSON.parse(
			screen.getByRole("status", { name: "Encoding plan" }).textContent ?? "",
		),
	);
	expect(
		compilePlan(plan).find(({ kind }) => kind === "CREATE_CODEC_WEBVTT")
			?.payload,
	).toEqual({
		cueIdentifierPolicy: "OMIT_IDENTIFIERS",
		appendOptionalZeroHour: true,
		ignoreRegion: false,
		styling: { mode: "DROP_STYLING" },
	});
});

it("adds a segmented WebVTT sidecar from Sources with a folder and access choice", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	await addCaptionOutput(user, "WebVTT sidecar");
	const item = within(screen.getByRole("group", { name: "WebVTT sidecar" }));
	expect(item.getByRole("option", { name: "movie.vtt" })).toBeInTheDocument();
	expect(item.queryByRole("option", { name: "movie.mp4" })).toBeNull();
	await user.selectOptions(item.getByLabelText("Input file"), "subtitles");
	await user.type(item.getByLabelText("Segment length (seconds)"), "4.5");
	await user.selectOptions(
		item.getByLabelText("If copying fails"),
		"CONTINUE_ON_ERROR",
	);
	await user.type(item.getByLabelText("Output folder"), "captions/chunks/");
	await user.selectOptions(item.getByLabelText("Output access"), "PRIVATE");
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? ""),
	).toEqual([
		{
			kind: "WEBVTT_SIDECAR",
			key: "supplement-1",
			inputKey: "main",
			inputPath: "movie.vtt",
			destination: {
				outputKey: "origin",
				path: "captions/chunks/",
				acl: "PRIVATE",
			},
			segmentation: { segmentLength: 4.5 },
			errorMode: "CONTINUE_ON_ERROR",
		},
	]);
	await user.click(item.getByRole("button", { name: /WebVTT sidecar/ }));
	expect(screen.getByLabelText("Draft outputs")).toHaveTextContent("[]");
});

it("authors SCC position and explicit false formatting controls independently of the video", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	await addCaptionOutput(user, "Convert SCC to WebVTT");
	const item = within(
		screen.getByRole("group", { name: "Convert SCC to WebVTT" }),
	);
	await user.selectOptions(item.getByLabelText("Input file"), "captions");
	await user.selectOptions(
		item.getByLabelText("Caption positioning"),
		"SIMPLE",
	);
	await user.selectOptions(item.getByLabelText("Remove blinking"), "false");
	await user.selectOptions(item.getByLabelText("Remove color"), "true");
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? ""),
	).toMatchObject([
		{
			kind: "SCC_CONVERSION",
			inputPath: "movie.scc",
			filename: "captions.vtt",
			webVttSettings: {
				positionMode: "SIMPLE",
				removeColor: true,
				removeFlash: false,
			},
		},
	]);
});

it("offers BIF aspect mode only when both thumbnail dimensions are present", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness purpose="thumbnails" />);
	const summary = screen.getByText("BIF thumbnails (optional)", {
		selector: "summary",
	});
	expect(summary.closest("details")).not.toHaveAttribute("open");
	await user.click(summary);
	await user.click(screen.getByRole("button", { name: "Add BIF thumbnails" }));
	const item = within(screen.getByRole("group", { name: "BIF thumbnails" }));
	await user.selectOptions(item.getByLabelText("Video rendition"), "v720");
	expect(item.queryByLabelText("Aspect mode")).toBeNull();
	await user.type(item.getByLabelText("Height (px)"), "180");
	await user.selectOptions(item.getByLabelText("Aspect mode"), "PAD");
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? ""),
	).toMatchObject([
		{
			kind: "BIF",
			renditionKey: "v720",
			width: 320,
			height: 180,
			aspectMode: "PAD",
		},
	]);
	await user.clear(item.getByLabelText("Height (px)"));
	expect(item.queryByLabelText("Aspect mode")).toBeNull();
	expect(
		JSON.parse(screen.getByLabelText("Draft outputs").textContent ?? "")[0],
	).not.toHaveProperty("aspectMode");
});

it("restores additional output drafts with typed options and excludes private locator text", () => {
	const base = initial();
	const draft = projectWizardDraft("vod", {
		...base,
		supplements: [
			{
				kind: "WEBVTT_SIDECAR",
				key: "sub",
				inputFile: "subtitles",
				path: "captions/chunks",
				acl: null,
				segmentation: { segmentLength: 4.5, unexpected: "token" },
				errorMode: "CONTINUE_ON_ERROR",
			},
			{
				kind: "SIDECAR",
				key: "other",
				inputFile: "subtitles",
				path: "https://example.test/private?token=SECRET",
			},
			{
				kind: "SIDECAR",
				key: "root",
				inputFile: "subtitles",
				path: "",
			},
		],
	});
	expect(JSON.stringify(draft)).not.toMatch(/token|SECRET/);
	const restored = mergeWizardDraft(base, draft, "vod");
	expect(restored.supplements?.[0]).toEqual({
		kind: "WEBVTT_SIDECAR",
		key: "sub",
		inputFile: "subtitles",
		path: "captions/chunks",
		acl: null,
		segmentation: { segmentLength: 4.5 },
		errorMode: "CONTINUE_ON_ERROR",
	});
	const [, unavailable, root] = buildPlan(restored).supplements ?? [];
	expect(encodingSupplementSchema.safeParse(unavailable).success).toBe(false);
	expect(encodingSupplementSchema.parse(root)).toMatchObject({
		destination: { path: "" },
	});
});
