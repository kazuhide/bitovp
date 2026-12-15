import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import { AudioSync } from "./audio-sync";
import { audioSyncEvidence, silenceOverlaps } from "./audio-sync-data";

const selected = { ordinal: 1, stream: 3, loudness: null };
const video = {
	index: 0,
	attachedPicture: false,
	startMs: 1400,
	durationMs: 54000,
};
const audio = {
	index: 3,
	isDolbyE: false,
	skipAudioAnalysis: false,
	startMs: 1358,
	durationMs: 54063,
};
const probe = {
	container: { startMs: 1358, durationMs: 54063 },
	video: [{ ...video, index: 2, attachedPicture: true }, video],
	audio: [{ ...audio, index: 1, startMs: 1700 }, audio],
};
const measured = {
	track: { stream: 3, isDolbyE: false },
	observedEndMs: 54063,
	overall: { sampleCount: 2595024 },
	openSilenceAtMs: null,
	silence: [{ startMs: 19999, endMs: 23387 }],
};
const summary = {
	completed: true,
	durationMs: 54063,
	processErrors: { count: 0 },
	decodeErrors: { count: 0 },
	progress: { ended: true },
	truncated: {
		stderrLines: 0,
		progressLines: 0,
		phaseLines: 0,
		intervals: 0,
		intervalEdges: 0,
		samples: 0,
		filterInstances: 0,
	},
	audio: [
		{ ...measured, track: { stream: 1, isDolbyE: false }, silence: [] },
		measured,
	],
};
const job = {
	id: "sync",
	status: "FINISHED" as const,
	objectKey: "review.mov",
	signalSummary: summary,
	structuralProbe: probe,
};
const cue = {
	number: 5,
	from: 23000,
	to: 25400,
	overlap: false,
	overrun: false,
	text: "Sample",
};
const props = {
	job,
	track: selected,
	cursor: 0,
	timelineMs: 54063,
	subtitles: { cues: [cue] },
	seek: vi.fn(),
};

it("compares one non-cover video with the selected stream, preserving unknown endpoints", () => {
	expect(audioSyncEvidence(probe, summary, selected)?.delta).toEqual({
		startMs: -42,
		endMs: 21,
	});
	const noEnd = { ...probe, video: [{ ...video, durationMs: null }] };
	expect(audioSyncEvidence(noEnd, summary, selected)?.delta).toEqual({
		startMs: -42,
		endMs: null,
	});
	for (const rows of [
		[video, { ...video, index: 8 }],
		[video, { ...video, attachedPicture: true }],
		[{ ...video, index: 1 }],
		[{ ...video, startMs: null }],
		[],
	]) {
		expect(
			audioSyncEvidence({ ...probe, video: rows }, summary, selected)?.delta,
		).toBeNull();
	}
});

it("requires an unambiguous eligible stream at this exact ordinal", () => {
	expect(
		audioSyncEvidence(probe, summary, { ...selected, ordinal: 0 }),
	).toBeNull();
	expect(
		audioSyncEvidence(
			probe,
			{ ...summary, audio: [measured, measured] },
			selected,
		),
	).toBeNull();
	for (const row of [
		{ ...audio, index: 9 },
		{ ...audio, isDolbyE: true },
		{ ...audio, skipAudioAnalysis: true },
	]) {
		expect(
			audioSyncEvidence(
				{ ...probe, audio: [probe.audio[0], row] },
				summary,
				selected,
			),
		).toBeNull();
	}
});

it("does not turn incomplete, targeted or malformed silence measurements into a clean result", () => {
	for (const partial of [
		{ completed: false },
		{ progress: { ended: false } },
		{ processErrors: { count: 1 } },
		{ decodeErrors: { count: 1 } },
		{ truncated: { ...summary.truncated, intervals: 1 } },
		{ truncated: { ...summary.truncated, stderrLines: 1 } },
		...[
			{ overall: null },
			{ observedEndMs: null },
			{ openSilenceAtMs: 900 },
			{ silence: [{ startMs: 10, endMs: 10 }] },
			{ silence: [{ startMs: 5, endMs: 60000 }] },
		].map((change) => ({
			audio: [summary.audio[0], { ...measured, ...change }],
		})),
	]) {
		const result = audioSyncEvidence(
			probe,
			{ ...summary, ...partial },
			selected,
		);
		expect(result?.silence).toBeNull();
		expect(result?.delta?.startMs).toBe(-42);
	}
});

it("sums the union per cue and uses the first intersection, excluding touching endpoints", () => {
	const gaps = [
		{ startMs: 20, endMs: 30 },
		{ startMs: 10, endMs: 16 },
		{ startMs: 14, endMs: 17 },
	];
	const cues = (
		[
			[8, 10],
			[10, 35],
			[14, 25],
			[17, 20],
			[30, 34],
			[16, 17],
		] as const
	).map(([from, to], i) => ({ number: i + 1, from, to }));
	expect(silenceOverlaps(cues, gaps)).toEqual([
		{ number: 2, at: 10, ms: 17 },
		{ number: 3, at: 14, ms: 8 },
		{ number: 6, at: 16, ms: 1 },
	]);
});

it("can inspect a full track with overlapping cues and thousands of intervals", () => {
	const gaps = Array.from({ length: 3200 }, (_, i) => ({
		startMs: 3 * i,
		endMs: 3 * i + 2,
	}));
	const cues = Array.from({ length: 10000 }, (_, i) => ({
		number: i + 1,
		from: 0,
		to: 10000 + i,
	}));
	const result = silenceOverlaps(cues, gaps);
	expect(result).toHaveLength(10000);
	expect(result.at(-1)).toEqual({ number: 10000, at: 0, ms: 6400 });
});

it("jumps on the presentation timeline and changes both readings when switching tracks", async () => {
	const user = userEvent.setup();
	const seek = vi.fn();
	const { rerender } = renderLocalized(<AudioSync {...props} seek={seek} />);
	const expand = screen.getByRole("button", { name: "Audio sync" });
	expect(expand).toHaveAttribute("aria-expanded", "false");
	expect(expand).toHaveAccessibleDescription("Audio 3 Start -42 ms End +21 ms");
	await user.click(expand);
	expect(screen.getByText("Audio earlier")).toBeVisible();
	expect(screen.getByText("Audio later")).toBeVisible();
	expect(screen.getByText("387 ms")).toBeVisible();
	await user.click(
		screen.getByRole("button", { name: "Jump to cue #5 at 00:00:23.000" }),
	);
	expect(seek).toHaveBeenCalledWith(23000);
	rerender(
		<AudioSync {...props} track={{ ordinal: 0, stream: 1, loudness: null }} />,
	);
	expect(screen.getByText(/No cue overlaps/u)).toBeVisible();
	expect(screen.queryByText("387 ms")).toBeNull();
	expect(screen.getByText("+300 ms")).toBeVisible();
	rerender(<AudioSync {...props} job={{ ...job, objectKey: null }} />);
	expect(screen.queryByRole("button", { name: "Audio sync" })).toBeNull();
});

it("supports keyboard inspection, a Japanese label and bounded seeking", async () => {
	const user = userEvent.setup();
	renderLocalized(<AudioSync {...props} timelineMs={23000} />, "ja");
	await user.tab();
	await user.keyboard("{Enter}");
	expect(
		screen.getByRole("button", {
			name: "字幕 #5 と無音区間が重なる 00:00:23.000 に移動",
		}),
	).toBeDisabled();
});

it("pages over the matching cues, resets after removal and withholds incomplete results", async () => {
	const user = userEvent.setup();
	const subtitles = {
		cues: Array.from({ length: 5 }, (_, i) => ({
			...cue,
			from: 19000 + i * 500,
			number: i + 1,
		})),
	};
	const { rerender } = renderLocalized(
		<AudioSync {...props} subtitles={subtitles} cursor={19999} />,
	);
	await user.click(screen.getByRole("button", { name: "Audio sync" }));
	const jump = screen.getByRole("button", {
		name: "Jump to cue #1 at 00:00:19.999",
	});
	expect(jump).toHaveAttribute("aria-current", "time");
	expect(jump).toHaveAccessibleDescription("3388 ms");
	expect(screen.getAllByRole("button", { current: "time" })).toHaveLength(1);
	expect(screen.getByText("5 cues")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Next overlap" }));
	expect(screen.getByRole("button", { name: "Next overlap" })).toBeDisabled();
	expect(screen.getByText("#4")).toBeVisible();
	expect(screen.queryByText("#1")).toBeNull();
	rerender(<AudioSync {...props} subtitles={null} />);
	expect(screen.getByText(/Load subtitles/u)).toBeVisible();
	rerender(<AudioSync {...props} subtitles={subtitles} />);
	expect(screen.getByText("#1")).toBeVisible();
	rerender(
		<AudioSync
			{...props}
			job={{ ...job, signalSummary: { ...summary, completed: false } }}
		/>,
	);
	expect(
		screen.getByText(/Silence measurements are incomplete/u),
	).toBeVisible();
	expect(screen.queryByRole("button", { name: /Jump to cue/u })).toBeNull();
	rerender(<AudioSync {...props} job={{ ...job, mode: "FAST_STRUCTURAL" }} />);
	expect(screen.queryByRole("button", { name: "Audio sync" })).toBeNull();
});
