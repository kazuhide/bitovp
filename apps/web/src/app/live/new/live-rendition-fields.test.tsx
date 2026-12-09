import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import {
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { LiveLadderSection } from "./ladder-section";
import { LivePackagingSection } from "./packaging-section";

function Harness({
	initial = structuredClone(DEFAULT_LIVE_WIZARD_STATE),
}: {
	initial?: LiveWizardState;
}) {
	const [state, setState] = useState(initial);
	return (
		<>
			<LiveLadderSection
				state={state}
				onPatch={(patch) => setState((current) => ({ ...current, ...patch }))}
			/>
			<LivePackagingSection
				state={state}
				credentials={[]}
				onPatch={(patch) => setState((current) => ({ ...current, ...patch }))}
			/>
			<output data-testid="state">{JSON.stringify(state)}</output>
		</>
	);
}

function current(): LiveWizardState {
	return JSON.parse(screen.getByTestId("state").textContent ?? "{}");
}

function field(id: string): HTMLElement {
	const element = document.getElementById(id);
	if (!element) throw new Error(`Missing ${id}`);
	return element;
}

describe("Live rendition optional fields", () => {
	it("edits named audio and video configurations independently in the ladder", async () => {
		const initial = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
		initial.videos = initial.videos.map((video) => ({
			...video,
			name: "H.264 720p",
		}));
		initial.audios = [
			{ codec: "AAC", bitrate: 128_000, rate: 48_000, name: "AAC 128k" },
		];
		renderLocalized(<Harness initial={initial} />, "en");
		const name = field("lw-a-0-name");
		const summary = name.closest("details")?.querySelector("summary");
		if (!summary) throw new Error("Missing audio advanced settings");
		fireEvent.click(summary);
		expect(name).toBeVisible();
		expect(name).toHaveValue("AAC 128k");
		fireEvent.change(name, { target: { value: "Stereo" } });
		expect(current().audios[0]?.name).toBe("Stereo");
		fireEvent.click(screen.getByText("Advanced (H264)", { exact: true }));
		const videoName = await screen.findByDisplayValue("H.264 720p");
		expect(videoName).toHaveAccessibleName("Codec configuration name");
		fireEvent.change(videoName, { target: { value: "HD video" } });
		expect(current().videos[0]?.name).toBe("HD video");
		expect(current().audios[0]?.name).toBe("Stereo");
		fireEvent.change(name, { target: { value: "" } });
		expect(current().audios[0]?.name).toBeUndefined();
	});

	it.each([
		"en",
		"ja",
	] as const)("keeps paths in Packaging and opens naming and source fields from their rows in %s", async (locale) => {
		renderLocalized(<Harness />, locale);
		expect(document.getElementById("lw-v-0-input-position")).toBeNull();
		const audioPosition = field("lw-a-0-input-position");
		expect(audioPosition.closest("details")).not.toHaveAttribute("open");
		expect(audioPosition).not.toBeVisible();
		const videoSummary = screen.getByText(
			locale === "ja" ? "詳細設定(H264)" : "Advanced (H264)",
			{ exact: true },
		);
		fireEvent.click(videoSummary);
		await waitFor(() =>
			expect(document.getElementById("lw-v-0-input-position")).toBeVisible(),
		);
		for (const prefix of ["lw-v-0", "lw-a-0"]) {
			const input = field(`${prefix}-input-position`);
			expect(input).toHaveValue(null);
			expect(field(`${prefix}-media-path`)).toBeVisible();
			const template = field(`${prefix}-media-segmentNamingTemplate`);
			expect(template).not.toBeVisible();
			const details = template.closest("details");
			const summary = details?.querySelector("summary");
			if (!summary) throw new Error("Missing muxing details control");
			fireEvent.click(summary);
			expect(template).toBeVisible();
		}
		expect(current().videos[0]?.input).toBeUndefined();
		expect(current().audios[0]?.muxing).toBeUndefined();
	});

	it("edits and clears input selection without an internal resource-key control", () => {
		renderLocalized(<Harness />);
		fireEvent.change(field("lw-a-0-input-position"), {
			target: { value: "0" },
		});
		fireEvent.change(field("lw-a-0-input-path"), {
			target: { value: "/audio" },
		});
		expect(current().audios[0]?.input).toEqual({
			position: 0,
			inputPath: "/audio",
		});
		fireEvent.change(field("lw-a-0-input-position"), { target: { value: "" } });
		fireEvent.change(field("lw-a-0-input-path"), { target: { value: "" } });
		expect(current().audios[0]?.input).toBeUndefined();
		expect(screen.queryByLabelText(/ingest.*key/i)).toBeNull();
	});

	it("authors media-relative or automatic selection for direct Live inputs", () => {
		renderLocalized(<Harness />);
		const mode = field("lw-a-0-input-selection-mode");
		expect(mode).toHaveValue("");
		expect(
			Array.from((mode as HTMLSelectElement).options, (option) => option.value),
		).toEqual(["", "AUTO", "POSITION_ABSOLUTE", "AUDIO_RELATIVE"]);
		fireEvent.change(field("lw-a-0-input-position"), {
			target: { value: "4" },
		});
		fireEvent.change(mode, { target: { value: "AUDIO_RELATIVE" } });
		expect(field("lw-a-0-input-position")).toHaveValue(null);
		expect(field("lw-a-0-input-position")).toHaveAttribute("placeholder", "0");
		fireEvent.change(field("lw-a-0-input-position"), {
			target: { value: "1" },
		});
		expect(current().audios[0]?.input).toEqual({
			selectionMode: "AUDIO_RELATIVE",
			position: 1,
		});
		fireEvent.change(mode, { target: { value: "AUTO" } });
		expect(document.getElementById("lw-a-0-input-position")).toBeNull();
		expect(current().audios[0]?.input).toEqual({ selectionMode: "AUTO" });
		fireEvent.change(mode, { target: { value: "" } });
		expect(field("lw-a-0-input-position")).toHaveAttribute("placeholder", "1");
		expect(current().audios[0]?.input).toBeUndefined();
	});

	it("makes literal and template naming mutually exclusive and clearing restores defaults", () => {
		renderLocalized(<Harness />);
		fireEvent.change(field("lw-v-0-media-segmentNamingTemplate"), {
			target: { value: "seg_{rand_chars:8}_%number%.m4s" },
		});
		expect(field("lw-v-0-media-segmentNaming")).toBeDisabled();
		fireEvent.change(field("lw-v-0-media-segmentNamingTemplate"), {
			target: { value: "" },
		});
		expect(field("lw-v-0-media-segmentNaming")).not.toBeDisabled();
		expect(current().videos[0]?.muxing).toBeUndefined();
	});

	it.each([
		"video",
		"audio",
	] as const)("copies %s source tracks and naming while allocating a separate custom media folder", (kind) => {
		const initial = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
		const source = kind === "video" ? initial.videos[0] : initial.audios[0];
		if (!source) throw new Error("Missing video");
		source.input = { position: 2, inputPath: "/input" };
		source.muxing = { path: "custom/picture", segmentNaming: "v_%number%.m4s" };
		renderLocalized(<Harness initial={initial} />);
		fireEvent.click(
			screen.getByRole("button", {
				name: kind === "video" ? /Add video/i : /Add audio/i,
			}),
		);
		const values = kind === "video" ? current().videos : current().audios;
		expect(values[1]?.input).toEqual(source.input);
		expect(values[1]?.muxing?.segmentNaming).toBe(source.muxing.segmentNaming);
		expect(values[1]?.muxing?.path).not.toBe(source.muxing.path);
		fireEvent.click(
			screen.getByRole("button", {
				name:
					kind === "video"
						? /Remove video rendition 1/i
						: /Remove audio rendition 1/i,
			}),
		);
		expect(
			(kind === "video" ? current().videos : current().audios)[0]?.input,
		).toEqual(source.input);
	});

	it("keeps MSL storage settings unavailable while input selection remains editable", async () => {
		const initial = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
		initial.output.kind = "AKAMAI_MSL";
		renderLocalized(<Harness initial={initial} />);
		expect(document.getElementById("lw-v-0-media-path")).toBeNull();
		fireEvent.change(field("lw-v-0-segmentLength"), {
			target: { value: "4" },
		});
		expect(field("lw-v-0-segmentLength")).toHaveValue(4);
		expect(current().videos[0]?.muxing?.segmentLength).toBe(4);
		expect(current().audios[0]?.muxing?.segmentLength).toBeUndefined();
		fireEvent.click(screen.getByText("Advanced (H264)", { exact: true }));
		const position = await screen.findByLabelText("Input track position", {
			selector: "#lw-v-0-input-position",
		});
		expect(position).toBeVisible();
		expect(position).toBeEnabled();
	});
});
