import { encodingSupplementSchema } from "@bitovp/core";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { mergeWizardDraft, projectWizardDraft } from "@/lib/wizard-draft";
import { renderLocalized } from "@/test/render";
import { buildPlan, DEFAULT_WIZARD_STATE } from "./build-plan";
import { SupplementalOutputs } from "./supplemental-outputs";

function initial() {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Caption demo";
	const primary = state.inputFiles[0];
	if (!primary) throw new Error("Missing default source");
	state.inputFiles = [
		{ ...primary, path: "movie.mp4" },
		{ ...primary, key: "subtitles", path: "movie.vtt" },
		{ ...primary, key: "captions", path: "movie.scc" },
	];
	state.videos = [{ codec: "H264", height: 720, bitrate: 2_000_000 }];
	return state;
}

function Harness() {
	const [state, setState] = useState(initial);
	return (
		<>
			<SupplementalOutputs
				state={state}
				onPatch={(patch) => setState((value) => ({ ...value, ...patch }))}
			/>
			<output aria-label="Draft outputs">
				{JSON.stringify(buildPlan(state).supplements ?? [])}
			</output>
		</>
	);
}

it("adds a segmented WebVTT sidecar from Sources with a folder and access choice", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	const section = screen.getByText("Additional outputs");
	expect(section.closest("details")).not.toHaveAttribute("open");
	await user.click(section);
	expect(section.closest("details")).toHaveAttribute("open");
	await user.click(screen.getByRole("button", { name: "Add output" }));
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
	await user.selectOptions(item.getByLabelText("File access"), "PRIVATE");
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
	await user.click(screen.getByText("Additional outputs"));
	await user.selectOptions(
		screen.getByLabelText("Output type"),
		"SCC_CONVERSION",
	);
	await user.click(screen.getByRole("button", { name: "Add output" }));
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
	renderLocalized(<Harness />);
	await user.click(screen.getByText("Additional outputs"));
	await user.selectOptions(screen.getByLabelText("Output type"), "BIF");
	await user.click(screen.getByRole("button", { name: "Add output" }));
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
