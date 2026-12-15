import {
	compileLiveChannel,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import { mergeWizardDraft, projectWizardDraft } from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { LiveDvbSubtitlesSection } from "./dvb-subtitles-section";
import { createLiveEncryptionModel } from "./encryption-section";
import { LiveLadderSection } from "./ladder-section";
import { LivePlanDiagnostics } from "./live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import { LiveManifestListSection } from "./manifest-list-section";
import { manifestLegs } from "./manifests-section";

function normal() {
	const s = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	s.name = "DVB fixture";
	s.inputKind = "SRT";
	s.accountId = "db840363-aed0-44a8-99fe-a6218b904fc1";
	s.start.streamKey = "fixtureLive";
	s.output.credentialId = "0dfc5709-ab1b-4b6c-9936-da5aa9522da2";
	s.output.bucket = "fixture";
	s.output.basePath = "event";
	s.srt.mode = "LISTENER";
	s.manifests.dash.enabled = true;
	return s;
}

it("selects IMSC delivery per DVB TTML track and restores its manifest lists", () => {
	const initial = normal();
	initial.encoderVersion = "2.295.0";
	initial.dvbSubtitles = [
		{
			key: "ja",
			label: "Japanese",
			language: "ja",
			position: 2,
			packaging: "CHUNKED_TEXT",
			segmentLength: 3,
		},
	];
	function Form() {
		const [state, setState] = useState(initial);
		return (
			<>
				<LiveDvbSubtitlesSection
					state={state}
					onPatch={(p) => setState({ ...state, ...p })}
				/>
				<output data-testid="draft">{JSON.stringify(state)}</output>
			</>
		);
	}
	renderWithQuery(<Form />);
	const input = screen.getByLabelText("Subtitle input");
	expect(input).toHaveValue("BITMAP");
	fireEvent.change(input, { target: { value: "TTML" } });
	expect(screen.getByText(/2\.295\.0.*styling is removed/)).toBeVisible();
	const delivery = screen.getByLabelText("IMSC delivery");
	expect(delivery).toHaveValue("FMP4");
	for (const packaging of ["FMP4", "CHUNKED_TEXT", "CMAF"]) {
		fireEvent.change(delivery, { target: { value: packaging } });
		const state = JSON.parse(
			screen.getByTestId("draft").textContent ?? "",
		) as LiveWizardState;
		const restored = mergeWizardDraft(
			initial,
			projectWizardDraft("live", state),
			"live",
		);
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
		expect(plan.dvbSubtitles?.[0]).toMatchObject({
			inputFormat: "TTML",
			packaging,
		});
		expect(
			validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const imported = tryImportLiveChannelIntoWizard(plan);
		if (!imported.ok) throw Error(imported.reasonKey);
		expect(
			liveChannelPlanSchema.parse(buildLiveChannelPlan(imported.state)),
		).toEqual(plan);
		for (const kind of ["HLS", "DASH"] as const) {
			expect(
				manifestLegs(imported.state, kind).some(
					(leg) => leg.segmentLengthSec === 3,
				),
			).toBe(kind === "DASH" || packaging !== "CHUNKED_TEXT");
		}
	}
	fireEvent.change(input, { target: { value: "BITMAP" } });
	expect(screen.getByLabelText("WebVTT delivery")).toHaveValue("CHUNKED_TEXT");
	expect(screen.queryByRole("option", { name: /CMAF/ })).toBeNull();
});

it("creates two editable tracks, preserves their destinations and selection through draft and preset restoration", () => {
	const initial = normal();
	function Form() {
		const [state, setState] = useState(initial);
		return (
			<>
				<LiveDvbSubtitlesSection
					state={state}
					onPatch={(p) => setState({ ...state, ...p })}
				/>
				<output data-testid="draft">{JSON.stringify(state)}</output>
			</>
		);
	}
	renderWithQuery(<Form />);
	const add = screen.getByRole("button", { name: "Add DVB subtitle track" });
	fireEvent.click(add);
	fireEvent.change(screen.getByLabelText("Language tag"), {
		target: { value: "ja" },
	});
	fireEvent.change(screen.getByLabelText("Subtitle name"), {
		target: { value: "日本語" },
	});
	fireEvent.change(screen.getByLabelText("Segment length (s)"), {
		target: { value: "4.5" },
	});
	fireEvent.click(add);
	const second = within(screen.getByRole("group", { name: "DVB subtitles" }));
	fireEvent.change(second.getByLabelText("Language tag"), {
		target: { value: "en" },
	});
	fireEvent.change(second.getByLabelText("Subtitle name"), {
		target: { value: "English" },
	});
	fireEvent.change(second.getByLabelText("WebVTT delivery"), {
		target: { value: "FMP4" },
	});
	fireEvent.change(second.getByLabelText("Segment length (s)"), {
		target: { value: "3" },
	});
	const saved = JSON.parse(
		screen.getByTestId("draft").textContent ?? "",
	) as LiveWizardState;
	const restored = mergeWizardDraft(
		initial,
		projectWizardDraft("live", saved),
		"live",
	);
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
	expect(validateLiveChannel(plan).filter((i) => i.level === "error")).toEqual(
		[],
	);
	expect(plan.dvbSubtitles).toEqual([
		expect.objectContaining({
			language: "ja",
			position: 2,
			packaging: "CHUNKED_TEXT",
			segmentLength: 4.5,
			destination: expect.objectContaining({ path: "event/subtitles/dvb-1" }),
		}),
		expect.objectContaining({
			language: "en",
			position: 3,
			packaging: "FMP4",
			segmentLength: 3,
			destination: expect.objectContaining({ path: "event/subtitles/dvb-2" }),
		}),
	]);
	const opened = tryImportLiveChannelIntoWizard(plan);
	if (!opened.ok) throw Error(opened.reasonKey);
	expect(
		liveChannelPlanSchema.parse(buildLiveChannelPlan(opened.state)),
	).toEqual(plan);
	const publicPlan = liveChannelPlanSchema.parse(
		buildLiveChannelPlan({
			...opened.state,
			output: { ...opened.state.output, publicRead: true },
		}),
	);
	expect(
		publicPlan.dvbSubtitles?.every(
			(track) => track.destination.acl === "PUBLIC_READ",
		),
	).toBe(true);
	const copy = tryImportLiveChannelIntoWizard(publicPlan);
	if (!copy.ok) throw Error(copy.reasonKey);
	const privateCopy = liveChannelPlanSchema.parse(
		buildLiveChannelPlan({
			...copy.state,
			output: { ...copy.state.output, publicRead: false },
		}),
	);
	expect(
		privateCopy.dvbSubtitles?.map((track) => track.destination.acl),
	).toEqual([undefined, undefined]);

	expect(
		compileLiveChannel(plan).filter(
			(o) => o.kind === "CREATE_DVB_SUBTITLE_INPUT_STREAM",
		),
	).toHaveLength(2);
	fireEvent.click(
		within(screen.getByRole("group", { name: "日本語" })).getByRole("button", {
			name: "Remove subtitle track",
		}),
	);
	expect(screen.getByLabelText("Subtitle name")).toHaveValue("English");
});
it.each([
	"event",
	"",
])("moves copied DVB files and keeps a custom relative subtitle folder (%j)", (basePath) => {
	const source = normal();
	source.output.basePath = basePath;
	source.dvbSubtitles = [
		{
			key: "captions",
			position: 2,
			language: "ja",
			label: "Japanese",
			packaging: "CHUNKED_TEXT",
		},
	];
	const original = liveChannelPlanSchema.parse(buildLiveChannelPlan(source));
	const track = original.dvbSubtitles?.[0];
	if (!track) throw new Error("missing subtitle fixture");
	track.destination.path = basePath ? basePath + "/text/ja" : "text/ja";
	const copied = tryImportLiveChannelIntoWizard(original);
	if (!copied.ok) throw new Error(copied.reasonKey);
	const edited = {
		...copied.state,
		output: { ...copied.state.output, basePath: "copy/news" },
	};
	const restored = mergeWizardDraft(
		copied.state,
		projectWizardDraft("live", edited),
		"live",
	);
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
	expect(plan.dvbSubtitles?.[0]?.destination.path).toBe("copy/news/text/ja");
	expect(
		compileLiveChannel(plan).find((op) => op.step === "dvb:captions:muxing")
			?.payload?.outputPath,
	).toBe("copy/news/text/ja");
	expect(track.destination.path).toBe(basePath ? "event/text/ja" : "text/ja");
	if (basePath) {
		track.destination.path = "event-other/text/ja";
		const outside = tryImportLiveChannelIntoWizard(original);
		if (!outside.ok) throw Error(outside.reasonKey);
		expect(
			buildLiveChannelPlan({
				...outside.state,
				output: { ...outside.state.output, basePath: "other-event" },
			}).dvbSubtitles?.[0]?.destination.path,
		).toBe("other-event/subtitles/captions");
	}
});
it("reserves every original DVB directory while editing a copy, including removed tracks", () => {
	const state = normal();
	state.dvbSubtitles = [
		{
			key: "alpha",
			position: 2,
			language: "ja",
			label: "Japanese",
			packaging: "CHUNKED_TEXT",
		},
		{
			key: "beta",
			position: 3,
			language: "en",
			label: "English",
			packaging: "CHUNKED_TEXT",
		},
	];
	const original = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const [alpha, beta] = original.dvbSubtitles ?? [];
	if (!alpha || !beta) throw Error("missing track");
	alpha.destination.path = "event/text/ja";
	beta.destination.path = "event/copy/text/ja/";
	const imported = tryImportLiveChannelIntoWizard(original);
	if (!imported.ok) throw Error(imported.reasonKey);
	for (const tracks of [
		imported.state.dvbSubtitles,
		imported.state.dvbSubtitles?.slice(0, 1),
	]) {
		const copy = {
			...imported.state,
			dvbSubtitles: tracks,
			output: { ...imported.state.output, basePath: "event/copy" },
		};
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(copy));
		const destinations = (plan.dvbSubtitles ?? []).map(
			(r) => r.destination.path,
		);
		expect(new Set(destinations).size).toBe(destinations.length);
		expect(destinations).not.toContain("event/copy/text/ja");
		expect(
			validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		const differentBucket = buildLiveChannelPlan({
			...copy,
			output: { ...copy.output, bucket: "different" },
		});
		expect(differentBucket.dvbSubtitles?.[0]?.destination.path).toBe(
			"event/copy/text/ja",
		);
	}
});
it("opens Packaging and Manifests when a copied external subtitle directory is already occupied", () => {
	const state = normal();
	state.dvbSubtitles = [
		{
			key: "captions",
			position: 2,
			language: "ja",
			label: "Japanese",
			packaging: "CHUNKED_TEXT",
		},
	];
	const original = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const track = original.dvbSubtitles?.[0];
	if (!track) throw Error("missing track");
	track.destination.path = "copy/subtitles/captions";
	const imported = tryImportLiveChannelIntoWizard(original);
	if (!imported.ok) throw Error(imported.reasonKey);
	const copy = {
		...imported.state,
		output: { ...imported.state.output, basePath: "copy" },
	};
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(copy));
	expect(plan.dvbSubtitles?.[0]?.destination.path).not.toBe(
		track.destination.path,
	);
	expect(createLiveEncryptionModel(copy, () => {}).clear).toBeDefined();
	renderWithQuery(<LiveManifestListSection state={copy} onPatch={() => {}} />);
	expect(screen.getByRole("button", { name: /Add HLS/i })).toBeVisible();
});
it("keeps a subtitle and its clear manifests on their explicit file-storage mirror", () => {
	const state = normal();
	state.mirror = { ...state.output, bucket: "mirror" };
	state.dvbSubtitles = [
		{
			key: "cc",
			position: 2,
			language: "ja",
			label: "Japanese",
			packaging: "CHUNKED_TEXT",
		},
	];
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	for (const item of [...(plan.dvbSubtitles ?? []), ...plan.liveManifests])
		item.destination.outputKey = "mirror-1";
	expect(
		validateLiveChannel(plan).filter((issue) => issue.level === "error"),
	).toEqual([]);
	const imported = tryImportLiveChannelIntoWizard(plan);
	if (!imported.ok) throw Error(imported.reasonKey);
	const reopened = liveChannelPlanSchema.parse(
		buildLiveChannelPlan(imported.state),
	);
	expect(reopened).toEqual(plan);
	expect(
		compileLiveChannel(reopened).find((op) => op.step === "dvb:cc:muxing")?.refs
			.outputId,
	).toBe("output:mirror-1");
});
it.each([
	"PRIVATE",
	undefined,
] as const)("preserves a distinct subtitle ACL (%j) when copying public media", (acl) => {
	const source = normal();
	source.output.publicRead = true;
	source.dvbSubtitles = [
		{
			key: "cc",
			position: 2,
			language: "en",
			label: "English",
			packaging: "CHUNKED_TEXT",
		},
	];
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(source));
	const track = plan.dvbSubtitles?.[0];
	if (!track) throw Error("missing caption");
	track.destination.acl = acl;
	const opened = tryImportLiveChannelIntoWizard(plan);
	if (!opened.ok) throw Error(opened.reasonKey);
	const copy = liveChannelPlanSchema.parse(
		buildLiveChannelPlan({
			...opened.state,
			output: { ...opened.state.output, basePath: "second" },
		}),
	);
	expect(copy.dvbSubtitles?.[0]?.destination).toMatchObject({
		path: "second/subtitles/cc",
	});
	expect(copy.dvbSubtitles?.[0]?.destination.acl).toBe(acl);
	expect(copy.muxings[0]?.destination?.acl).toBe("PUBLIC_READ");
});
it("keeps defaults silent for RTMP and explains an incompatible transport after a change", () => {
	const state = normal();
	state.inputKind = "RTMP";
	const { rerender } = renderWithQuery(
		<LiveDvbSubtitlesSection state={state} onPatch={() => {}} />,
	);
	expect(
		screen.queryByRole("button", { name: "Add DVB subtitle track" }),
	).toBeNull();
	rerender(
		<LiveDvbSubtitlesSection
			state={{
				...state,
				dvbSubtitles: [
					{
						key: "retained",
						label: "日本語",
						language: "ja",
						position: 2,
						packaging: "CHUNKED_TEXT",
					},
				],
			}}
			onPatch={() => {}}
		/>,
	);
	expect(
		screen.getByRole("button", { name: "Add DVB subtitle track" }),
	).toBeDisabled();
	expect(screen.getByText(/Use an SRT/)).toBeVisible();
});

it("sets DVB burn-in on a Zixi H.264 rendition and preserves it in drafts and copies", async () => {
	const initial: LiveWizardState = {
		...normal(),
		inputKind: "ZIXI",
		zixi: {
			name: "",
			host: "zixi.example.test",
			port: 2088,
			stream: "program",
			credentialId: "00000000-0000-4000-8000-000000000004",
			latency: 1500,
			decryptionType: "AES_128",
		},
	};
	function Form() {
		const [state, setState] = useState(initial);
		return (
			<>
				<LiveLadderSection
					state={state}
					onPatch={(patch) => setState({ ...state, ...patch })}
				/>
				<output data-testid="draft">{JSON.stringify(state)}</output>
			</>
		);
	}
	renderWithQuery(<Form />);
	fireEvent.click(screen.getByText("Advanced (H264)", { exact: true }));
	fireEvent.click(await screen.findByText("DVB subtitle burn-in"));
	fireEvent.change(screen.getByLabelText("Input stream position"), {
		target: { value: "5" },
	});
	const saved = JSON.parse(
		screen.getByTestId("draft").textContent ?? "null",
	) as LiveWizardState;
	const restored = mergeWizardDraft(
		initial,
		projectWizardDraft("live", saved),
		"live",
	);
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
	expect(
		validateLiveChannel(plan).filter((issue) => issue.level === "error"),
	).toEqual([]);
	expect(plan.dvbBurnIns).toEqual([
		{ renditionKey: plan.renditions[0]?.key, position: 5 },
	]);
	expect(plan).not.toHaveProperty("dvbSubtitles");
	const copied = tryImportLiveChannelIntoWizard(plan);
	if (!copied.ok)
		throw new Error("DVB burn-in could not reopen in the Live wizard");
	expect(buildLiveChannelPlan(copied.state).dvbBurnIns).toEqual(
		plan.dvbBurnIns,
	);
});

it("explains the TTML version and DASH requirements in Japanese", () => {
	const state = normal();
	state.encoderVersion = "2.294.0";
	state.manifests.dash.enabled = false;
	state.dvbSubtitles = [
		{
			key: "ja",
			position: 2,
			label: "日本語",
			language: "ja",
			inputFormat: "TTML",
			packaging: "CHUNKED_TEXT",
		},
	];
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const issues = validateLiveChannel(plan);
	renderWithQuery(
		<LivePlanDiagnostics evaluation={{ ok: true, plan, issues, ops: [] }} />,
		"ja",
	);
	expect(screen.getByText(/2\.295\.0 以降/)).toBeVisible();
	expect(screen.getByText(/分割 TTML.*DASH/)).toBeVisible();
});

it.each([
	["ja", /CMAF 字幕には DVB TTML/, /fMP4 の WebVTT には暗号化なしの DASH/],
	[
		"en",
		/CMAF subtitles require DVB TTML/,
		/Choose unencrypted DASH for fMP4 WebVTT/,
	],
] as const)("shows distinct input and manifest remedies for an imported bitmap CMAF track in %s", (locale, input, manifest) => {
	const state = normal();
	state.encoderVersion = "2.295.0";
	state.manifests.dash.enabled = false;
	state.dvbSubtitles = [
		{
			key: "ja",
			position: 2,
			label: "日本語",
			language: "ja",
			inputFormat: "BITMAP",
			packaging: "CMAF",
		},
	];
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const issues = validateLiveChannel(plan);
	renderWithQuery(
		<LivePlanDiagnostics evaluation={{ ok: true, plan, issues, ops: [] }} />,
		locale,
	);
	expect(screen.getByText(input)).toBeVisible();
	expect(screen.getByText(manifest)).toBeVisible();
});
