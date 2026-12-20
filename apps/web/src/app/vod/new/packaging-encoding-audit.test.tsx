import { compilePlan, encodingPlanSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { renderWithQuery } from "@/test/render";
import {
	audioKeys,
	buildPlan,
	DEFAULT_WIZARD_QC,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { MuxingsSection, revealMuxingIssue } from "./muxings-section";
import { evaluateWizardState } from "./plan-preview";
import { SpritesSection } from "./sprites-section";
import { ThumbnailsSection } from "./thumbnails-section";
import { EncodingOptionsSection, ManifestSection } from "./wizard-sections";

function render(node: React.ReactElement) {
	return renderWithQuery(
		<FeatureFlagsProvider flags={{ qcVmaf: true }}>
			{node}
		</FeatureFlagsProvider>,
	);
}

describe("packaging and encoding audit regressions", () => {
	it("opens the correct output in a saved ladder with duplicate muxing keys", () => {
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			videos: [540, 360].map((height) => ({
				height,
				bitrate: 500_000,
				extraMuxings: [
					{
						key: "v360-leg1",
						kind: "MP4",
						filename: `video-${height}.mp4`,
						fragmentDuration: 0,
					},
				],
			})),
		};
		const evaluation = evaluateWizardState(state);
		if (evaluation.ok) throw new Error("Expected the invalid durations");
		const issues = evaluation.inputIssues?.flatMap(({ muxing }) =>
			muxing?.field[0] === "fragmentDuration" ? [muxing] : [],
		);
		expect(issues?.map((target) => target.displayKey)).toEqual([
			"v360-leg1 · v540",
			"v360-leg1 · v360",
		]);
		const target = issues?.[1];
		if (!target) throw new Error("Expected the second output issue");
		const editor = createRef<HTMLDivElement>();
		render(
			<MuxingsSection
				state={state}
				credentials={[]}
				editorRef={editor}
				onPatch={vi.fn()}
			/>,
		);
		revealMuxingIssue(editor.current, target);
		const rows = screen.getAllByRole("region", { name: "v360-leg1" });
		expect(
			rows.map((row) =>
				within(row)
					.getByLabelText("Fragment duration (ms)")
					.closest("details")
					?.hasAttribute("open"),
			),
		).toEqual([false, true]);
	});

	it("locates the invalid container when several outputs for the same rendition share a key", () => {
		const primary = {
			kind: "MP4" as const,
			key: "v360-leg1",
			filename: "primary.mp4",
			fragmentDuration: 200,
		};
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			videos: [
				{
					height: 360,
					bitrate: 500_000,
					muxing: primary,
					extraMuxings: [
						{ ...primary, filename: "extra.mp4", fragmentDuration: 0 },
					],
				},
			],
		};
		const evaluation = evaluateWizardState(state);
		const target =
			!evaluation.ok &&
			evaluation.inputIssues?.find(
				({ muxing }) => muxing?.field[0] === "fragmentDuration",
			)?.muxing;
		if (!target) throw new Error("Expected the extra container issue");
		const editor = createRef<HTMLDivElement>();
		render(
			<MuxingsSection
				state={state}
				credentials={[]}
				editorRef={editor}
				onPatch={vi.fn()}
			/>,
		);
		revealMuxingIssue(editor.current, target);
		const durations = screen.getAllByLabelText("Fragment duration (ms)");
		expect(durations).toHaveLength(2);
		expect(durations[0]).not.toBeVisible();
		expect(durations[1]).toBeVisible();
		expect(durations[1]).toHaveValue(0);
	});

	it("skips a carried audio output when locating a same-key standalone container", () => {
		const audio = DEFAULT_WIZARD_STATE.audios[0];
		if (!audio) throw new Error("Expected a default audio rendition");
		const streamKey = audioKeys([audio])[0];
		const primary = {
			key: "audio-output",
			kind: "MP4" as const,
			filename: "audio.mp4",
		};
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			videos: [
				{
					height: 360,
					bitrate: 500_000,
					muxing: { kind: "TS", muxedAudioKeys: streamKey ? [streamKey] : [] },
				},
			],
			audios: [
				{
					...audio,
					muxing: { ...primary, ownContainer: false },
					extraMuxings: [{ ...primary, fragmentDuration: 0 }],
				},
			],
		};
		const evaluation = evaluateWizardState(state);
		const target =
			!evaluation.ok &&
			evaluation.inputIssues?.find(
				({ muxing }) => muxing?.field[0] === "fragmentDuration",
			)?.muxing;
		if (!target) throw new Error("Expected the audio container issue");
		const editor = createRef<HTMLDivElement>();
		render(
			<MuxingsSection
				state={state}
				credentials={[]}
				editorRef={editor}
				onPatch={vi.fn()}
			/>,
		);
		revealMuxingIssue(editor.current, target);
		expect(screen.getByLabelText("Fragment duration (ms)")).toBeVisible();
	});

	it("updates the selected muxing resource while preserving sibling and carried settings", () => {
		const onPatch = vi.fn();
		const credentialId = "11111111-1111-4111-8111-111111111111";
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			name: "Per-resource packaging",
			manifests: { hls: false, dash: false },
			inputFiles: DEFAULT_WIZARD_STATE.inputFiles.map((file) => ({
				...file,
				credentialId,
				bucket: "input-bucket",
				path: "source.mp4",
			})),
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId,
				bucket: "output-bucket",
			},
			videos: [
				{
					height: 360,
					bitrate: 600_000,
					muxing: {
						kind: "FMP4",
						segmentLength: 6,
						initSegmentName: "saved-init.mp4",
						minimumSegmentLength: 1.125,
						writeDurationPerSample: false,
					},
					extraMuxings: [
						{
							key: "ts",
							kind: "TS",
							segmentLength: 8,
							muxedAudioKeys: ["a64"],
						},
						{ key: "file", kind: "MP4", filename: "preview.mp4" },
					],
				},
			],
			audios: [
				{
					bitrate: 128_000,
					rate: 48_000,
					muxing: { kind: "FMP4", segmentLength: 5.5 },
				},
				{
					bitrate: 64_000,
					rate: 48_000,
					muxing: { kind: "FMP4", ownContainer: false, segmentLength: 7 },
				},
			],
		};
		render(<MuxingsSection state={state} credentials={[]} onPatch={onPatch} />);
		expect(
			screen.queryByRole("region", { name: "Shared packaging settings" }),
		).toBeNull();
		const primary = within(screen.getByRole("region", { name: "v360" }));
		const length = primary.getByLabelText("Segment length (s)");
		expect(length).toBeVisible();
		expect(length).toHaveValue(6);
		const details = primary.getByText("Output details", {
			selector: "summary",
		});
		expect(details.parentElement).not.toHaveAttribute("open");
		fireEvent.click(details);
		expect(primary.getByLabelText("Init segment")).toHaveValue(
			"saved-init.mp4",
		);
		expect(
			primary.getByLabelText("Minimum segment length (seconds)"),
		).toHaveValue(1.125);

		expect(
			within(screen.getByRole("region", { name: "file" })).queryByLabelText(
				"Segment length (s)",
			),
		).toBeNull();
		expect(
			within(screen.getByRole("region", { name: "a64" })).queryByLabelText(
				"Segment length (s)",
			),
		).toBeNull();
		fireEvent.change(length, { target: { value: "4.25" } });
		expect(onPatch).toHaveBeenCalledTimes(1);
		const next: WizardState = { ...state, ...onPatch.mock.calls[0]?.[0] };
		expect(next.audios[1]?.muxing).toMatchObject({
			ownContainer: false,
			segmentLength: 7,
		});

		const operations = compilePlan(encodingPlanSchema.parse(buildPlan(next)));
		const muxing = (key: string) =>
			operations.find((op) => op.step === `muxing:${key}`);
		expect(muxing("v360")?.payload).toMatchObject({
			segmentLength: 4.25,
			minimumSegmentLength: 1.125,
			initSegmentName: "saved-init.mp4",
			writeDurationPerSample: false,
		});
		expect(muxing("ts")?.payload).toMatchObject({ segmentLength: 8 });
		expect(muxing("file")?.payload).toMatchObject({ filename: "preview.mp4" });
		expect(muxing("file")?.payload).not.toHaveProperty("segmentLength");
		expect(muxing("a128")?.payload).toMatchObject({ segmentLength: 5.5 });
		expect(muxing("a64")).toBeUndefined();
	});

	it("exposes a standalone fallback when no video output carries the audio", () => {
		const key = audioKeys(DEFAULT_WIZARD_STATE.audios)[0] ?? "a64";
		render(
			<MuxingsSection
				credentials={[]}
				state={{
					...DEFAULT_WIZARD_STATE,
					audios: DEFAULT_WIZARD_STATE.audios.map((audio) => ({
						...audio,
						muxing: { ownContainer: false, segmentLength: 3.5 },
					})),
					drm: [{ kind: "CENC", muxingKey: key, credentialId: "", kid: "" }],
				}}
				onPatch={vi.fn()}
			/>,
		);
		const audio = within(screen.getByRole("region", { name: key }));
		expect(audio.getByLabelText("Segment length (s)")).toBeVisible();
		expect(audio.getByLabelText("Segment length (s)")).toHaveValue(3.5);
		expect(
			screen.getAllByRole("button", { name: "Remove encryption" }),
		).toHaveLength(1);
	});

	it("keeps HLS and DASH options in separate, named cards", () => {
		render(
			<ManifestSection
				state={{
					...DEFAULT_WIZARD_STATE,
					timing: "JUST_IN_TIME",
					manifests: { hls: true, dash: true },
				}}
				onPatch={vi.fn()}
			/>,
		);
		for (const [name, expected] of [
			["HLS (stream.m3u8)", "HLS options"],
			["DASH (stream.mpd)", "DASH options"],
		] as const) {
			const card = within(screen.getByRole("region", { name }));
			expect(card.getByLabelText("Start placement")).toBeVisible();
			expect(card.getByText(expected, { selector: "summary" })).toBeVisible();
		}
	});

	it.each([
		"TEXT",
		"CHUNKED_TEXT",
	] as const)("offers %s timestamp offset only for WebVTT", (kind) => {
		const onPatch = vi.fn();
		render(
			<MuxingsSection
				state={{
					...DEFAULT_WIZARD_STATE,
					subtitles: [
						{ source: "english-vtt", muxing: { kind } },
						{
							source: "japanese-ttml",
							codec: "IMSC",
							muxing: { kind: "TEXT" },
						},
					],
				}}
				credentials={[]}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByText("WebVTT details"));
		fireEvent.change(screen.getByLabelText("Start offset (s)"), {
			target: { value: "10.5" },
		});
		expect(onPatch).toHaveBeenLastCalledWith({
			subtitles: [
				expect.objectContaining({ muxing: { kind, startOffset: 10.5 } }),
				expect.objectContaining({ muxing: { kind: "TEXT" } }),
			],
		});
		if (kind === "CHUNKED_TEXT") {
			fireEvent.change(
				screen.getByLabelText("Segment naming template", {
					selector: "[id^=wz-mx-s-]",
				}),
				{
					target: { value: "subtitle_%number%.vtt" },
				},
			);
			expect(onPatch).toHaveBeenLastCalledWith({
				subtitles: [
					expect.objectContaining({
						muxing: { kind, segmentNamingTemplate: "subtitle_%number%.vtt" },
					}),
					expect.objectContaining({ muxing: { kind: "TEXT" } }),
				],
			});
		}
	});

	it("offers SPEKE on the default fMP4 container without requiring an explicit kind", async () => {
		const onPatch = vi.fn();
		render(
			<MuxingsSection
				state={{ ...DEFAULT_WIZARD_STATE, audios: [] }}
				credentials={[]}
				onPatch={onPatch}
			/>,
		);
		fireEvent.keyDown(screen.getByText("Add encryption"), { key: "ArrowDown" });
		await userEvent.click(screen.getByRole("menuitem", { name: "SPEKE" }));
		expect(onPatch).toHaveBeenCalledWith({
			drm: [expect.objectContaining({ kind: "SPEKE", muxingKey: "v360" })],
		});
	});
	it.each([
		"MP4",
		"TS",
		"WEBM",
		"PROGRESSIVE_TS",
		"PROGRESSIVE_WEBM",
	] as const)("offers SPEKE on %s", async (kind) => {
		const state = {
			...DEFAULT_WIZARD_STATE,
			videos: DEFAULT_WIZARD_STATE.videos.map((v) => ({
				...v,
				muxing: { kind },
			})),
			audios: [],
		};
		const patch = vi.fn();
		render(<MuxingsSection state={state} credentials={[]} onPatch={patch} />);
		fireEvent.keyDown(screen.getByText("Add encryption"), { key: "ArrowDown" });
		await userEvent.click(screen.getByRole("menuitem", { name: "SPEKE" }));
		expect(patch).toHaveBeenCalledWith({
			drm: [expect.objectContaining({ kind: "SPEKE", muxingKey: "v360" })],
		});
	});
	it("does not describe WebM Opus audio as an HLS audio group", () => {
		render(
			<MuxingsSection
				state={{
					...DEFAULT_WIZARD_STATE,
					videos: [],
					audios: [{ codec: "OPUS", bitrate: 64000, rate: 48000 }],
				}}
				credentials={[]}
				onPatch={vi.fn()}
			/>,
		);
		expect(screen.queryByText(/EXT-X-MEDIA/)).toBeNull();
	});
	it.each([
		"thumbnail",
		"sprite",
	] as const)("shows and repairs a missing %s stream instead of showing another selection", (kind) => {
		const onPatch = vi.fn();
		const state = {
			...DEFAULT_WIZARD_STATE,
			thumbnails: [
				{
					key: "thumb1",
					streamKey: "removed-video",
					height: 360,
					positions: [0],
				},
			],
			sprites: [
				{
					key: "sprite1",
					streamKey: "removed-video",
					distance: 10,
					height: 90,
					filename: "sprite.jpg",
				},
			],
		};
		render(
			kind === "thumbnail" ? (
				<ThumbnailsSection state={state} onPatch={onPatch} />
			) : (
				<SpritesSection state={state} onPatch={onPatch} />
			),
		);
		const select = screen.getByLabelText("Stream");
		expect(select).toHaveValue("removed-video");
		expect(
			screen.getByRole("option", { name: /removed-video/ }),
		).toHaveTextContent(/missing/);
		fireEvent.change(select, { target: { value: "v360" } });
		expect(
			onPatch.mock.calls[0]?.[0][
				kind === "thumbnail" ? "thumbnails" : "sprites"
			][0].streamKey,
		).toBe("v360");
	});
	it("allocates an unused manifest key after deleting an earlier row", async () => {
		const user = userEvent.setup();
		const onPatch = vi.fn();
		render(
			<ManifestSection
				state={{
					...DEFAULT_WIZARD_STATE,
					manifests: {
						hls: false,
						dash: false,
						extra: [{ kind: "HLS", key: "hls2" }],
					},
				}}
				onPatch={onPatch}
			/>,
		);
		expect(screen.queryByRole("textbox", { name: "Key" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add manifest" }));
		await user.click(screen.getByRole("menuitem", { name: "HLS" }));
		const rows = onPatch.mock.calls[0]?.[0].manifests.extra;
		expect(new Set(rows.map((row: { key: string }) => row.key)).size).toBe(
			rows.length,
		);
	});
	it("keeps imported or stale preview placement editable under post-encoding", () => {
		const onPatch = vi.fn();
		render(
			<ManifestSection
				state={{
					...DEFAULT_WIZARD_STATE,
					timing: "POST_ENCODING",
					manifests: {
						hls: true,
						dash: false,
						hlsOptions: { jitPlacement: "PREVIEW" },
					},
				}}
				onPatch={onPatch}
			/>,
		);
		expect(
			screen
				.getByText(/Generation timing .*After encoding/, {
					selector: "summary",
				})
				.closest("details"),
		).toHaveAttribute("open");
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Previews require generation at encoding start.",
		);
		const placement = screen.getByLabelText("Start placement");
		expect(placement).toHaveValue("PREVIEW");
		fireEvent.change(placement, { target: { value: "" } });
		expect(onPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				manifests: expect.objectContaining({
					hlsOptions: { jitPlacement: undefined },
				}),
			}),
		);
	});
	it("exposes DRM attached to an audio container that is now suppressed", () => {
		const key = audioKeys(DEFAULT_WIZARD_STATE.audios)[0] ?? "a64";
		const onPatch = vi.fn();
		render(
			<MuxingsSection
				credentials={[]}
				state={{
					...DEFAULT_WIZARD_STATE,
					videos: DEFAULT_WIZARD_STATE.videos.map((video) => ({
						...video,
						muxing: { kind: "TS", muxedAudioKeys: [key] },
					})),
					audios: DEFAULT_WIZARD_STATE.audios.map((a) => ({
						...a,
						muxing: { ownContainer: false },
					})),
					drm: [{ kind: "CENC", muxingKey: key, credentialId: "", kid: "" }],
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Remove encryption" }));
		expect(onPatch).toHaveBeenCalledWith({ drm: [] });
	});
	it("suspends AISA controls under QC-only and preserves their authored values", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...DEFAULT_WIZARD_STATE,
					qc: { ...DEFAULT_WIZARD_QC, vmaf: true, only: true },
					startOptions: {
						aiSceneAnalysis: { filename: "saved.json", path: "analysis" },
					},
				}}
				onPatch={onPatch}
			/>,
		);
		expect(document.querySelector("#wz-ai-enable")).toBeDisabled();
		expect(document.querySelector("#wz-ai-filename")).toBeDisabled();
		expect(document.querySelector("#wz-ai-filename")).toHaveValue("saved.json");
		expect(onPatch).not.toHaveBeenCalled();
	});
});

it("shows only output omission for an XDCAM package with conditional picture", () => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		videos: [
			{
				codec: "H262",
				height: 1080,
				bitrate: 50_000_000,
				conditions: {
					attribute: "INPUTSTREAM",
					operator: "EQUAL",
					value: "true",
				},
				muxing: { kind: "MXF", muxedAudioKeys: ["a1152"] },
			},
		],
		audios: [
			{ codec: "PCM", bitrate: 1_152_000, muxing: { ownContainer: false } },
		],
	};
	render(<MuxingsSection state={state} credentials={[]} onPatch={vi.fn()} />);
	fireEvent.click(screen.getByText("Conditional tracks"));
	expect(
		screen.queryByRole("option", { name: "Omit only that track" }),
	).not.toBeInTheDocument();
	expect(
		screen.getByRole("option", { name: "Omit the entire output" }),
	).toBeVisible();
});

it("blocks XDCAM-only QC in the form and lets an operator remove carried settings", () => {
	const onPatch = vi.fn();
	render(
		<EncodingOptionsSection
			state={{
				...DEFAULT_WIZARD_STATE,
				videos: [
					{
						height: 1080,
						bitrate: 50_000_000,
						codec: "H262",
						muxing: { kind: "MXF" },
					},
				],
				qc: { ...DEFAULT_WIZARD_QC, vmaf: true },
			}}
			onPatch={onPatch}
		/>,
	);
	fireEvent.click(
		screen.getByText(/^Quality control\b/, { selector: "summary" }),
	);
	expect(document.querySelector("#wz-qc-vmaf")).toBeNull();
	expect(screen.getByRole("alert")).toHaveTextContent(
		"Quality control requires an H.264, HEVC, VP9 or AV1 output.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Remove the QC block" }));
	expect(onPatch).toHaveBeenCalledWith({ qc: undefined });
});
