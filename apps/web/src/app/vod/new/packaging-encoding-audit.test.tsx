import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { MuxingsSection } from "./muxings-section";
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
	it("applies a shared segment length to every eligible video and audio output", () => {
		const onPatch = vi.fn();
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			videos: [
				{
					height: 360,
					bitrate: 600000,
					extraMuxings: [
						{
							key: "ts",
							kind: "TS",
							segmentLength: 6,
							muxedAudioKeys: ["a64"],
						},
						{ key: "file", kind: "MP4", filename: "preview.mp4" },
					],
				},
			],
			audios: [
				{ bitrate: 128000, rate: 48000 },
				{
					bitrate: 80000,
					rate: 48000,
					muxing: { kind: "FMP4", ownContainer: false },
				},
				{
					bitrate: 64000,
					rate: 48000,
					muxing: { kind: "FMP4", ownContainer: false, segmentLength: 6 },
				},
			],
		};
		render(<MuxingsSection state={state} credentials={[]} onPatch={onPatch} />);
		const shared = within(
			screen.getByRole("region", { name: "Shared packaging settings" }),
		);
		const apply = shared.getByRole("button", {
			name: "Apply to segmented outputs",
		});
		expect(apply).toBeDisabled();
		fireEvent.change(shared.getByLabelText("Shared segment length (s)"), {
			target: { value: "4" },
		});
		fireEvent.click(apply);
		expect(onPatch).toHaveBeenCalledExactlyOnceWith({
			videos: [
				expect.objectContaining({
					muxing: { segmentLength: 4 },
					extraMuxings: [
						{
							key: "ts",
							kind: "TS",
							segmentLength: 4,
							muxedAudioKeys: ["a64"],
						},
						{ key: "file", kind: "MP4", filename: "preview.mp4" },
					],
				}),
			],
			audios: [
				expect.objectContaining({ muxing: { segmentLength: 4 } }),
				expect.objectContaining({
					muxing: { kind: "FMP4", ownContainer: false, segmentLength: 4 },
				}),
				expect.objectContaining({
					muxing: { kind: "FMP4", ownContainer: false, segmentLength: 6 },
				}),
			],
		});
		const plan = buildPlan({ ...state, ...onPatch.mock.calls[0]?.[0] });
		expect(
			plan.muxings.find((muxing) => muxing.streamKey === "a80"),
		).toMatchObject({ segmentLength: 4 });
		expect(plan.muxings.some((muxing) => muxing.streamKey === "a64")).toBe(
			false,
		);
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
		await user.click(
			screen.getByRole("menuitem", { name: "HLS", exact: true }),
		);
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
	fireEvent.click(screen.getByText("Quality control (VMAF)"));
	expect(document.querySelector("#wz-qc-vmaf")).toBeNull();
	expect(screen.getByRole("alert")).toHaveTextContent(
		"Quality control requires an H.264, HEVC, VP9 or AV1 output.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Remove the QC block" }));
	expect(onPatch).toHaveBeenCalledWith({ qc: undefined });
});
