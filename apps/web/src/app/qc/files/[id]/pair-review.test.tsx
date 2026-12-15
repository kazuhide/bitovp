import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { messagesFor } from "@/lib/i18n";
import { renderLocalized, renderWithQuery } from "@/test/render";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import { blackContext, localTrack } from "./pair-review-data";
import { ReviewReason } from "./review-insights";
import { findingLabel } from "./review-label";
import { ReviewStudio } from "./review-studio";
import { reviewScenes } from "./scene-index";

const fetchReport = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => fetchReport(...args),
}));
const org = "20000000-0000-4000-8000-000000000011";
const inputId = "20000000-0000-4000-8000-000000000012";
const outputId = "20000000-0000-4000-8000-000000000013";
const sha256 =
	"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
function report(input: boolean, orgId = org) {
	const key = input ? "source.mkv" : "delivery.mp4";
	return {
		id: input ? inputId : outputId,
		direction: input ? "INTAKE" : "OUTPUT",
		referenceQcJobId: input ? null : inputId,
		verdict: "PASS",
		status: "FINISHED",
		objectKey: key,
		bucket: "qc",
		targetBytes: "3",
		findings: [],
		provenance: { target: { sha256, orgId, bucket: "qc", key } },
		profileSnapshot: { rules: { standardProfile: "STANDARD_FULL_GUARD" } },
		structuralProbe: {
			container: { durationMs: 888032, startMs: 0 },
			video: [
				{
					index: 0,
					attachedPicture: false,
					width: 1920,
					height: 818,
					codec: "h264",
					startMs: 0,
					durationMs: 888000,
				},
			],
			observedVideoTimeline: {
				frameCount: 21312,
				timeBase: { num: 1, den: input ? 1000 : 24000 },
			},
		},
		signalSummary: {
			completed: true,
			progress: { ended: true },
			processErrors: { count: 0 },
			decodeErrors: { count: 0 },
			truncated: { intervals: 0, intervalEdges: 0 },
			video: [
				{
					stream: 0,
					black: input ? [{ startMs: 0, endMs: 3625 }] : [],
					freeze: [],
					openFreezeAtMs: null,
					activeArea: { version: 1, observations: 21312 },
				},
			],
			audio: [],
		},
	} as unknown as FileQcDetail;
}
function show(
	job = report(false),
	canPreview = true,
	locale: "ja" | "en" = "ja",
) {
	renderWithQuery(
		<ReviewStudio
			job={job}
			findings={[]}
			organizationId={org}
			canPreview={canPreview}
			failedSaves={[]}
			renderDetail={() => null}
		/>,
		locale,
	);
	return userEvent.setup();
}
afterEach(() => {
	fetchReport.mockReset();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
it("opens the exact intake on demand even with no timed output finding", async () => {
	fetchReport.mockResolvedValue(report(true));
	const user = show();
	expect(fetchReport).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: "入力と出力を比較" }));
	expect(await screen.findByText("source.mkv")).toBeVisible();
	expect(fetchReport).toHaveBeenCalledWith(
		`/api/file-qc/jobs/${inputId}`,
		expect.objectContaining({ cache: "no-store" }),
	);
	expect(screen.getAllByText("21,312")).toHaveLength(2);
	expect(screen.getAllByText("検査対象外")).toHaveLength(3);
	expect(screen.getByText("1 区間")).toBeVisible();
	expect(screen.getByText("無音・低音量区間")).toBeVisible();
	expect(screen.getByRole("link", { name: "入力 QC を開く" })).toHaveAttribute(
		"href",
		`/qc/files/${inputId}`,
	);
	await user.click(screen.getByRole("button", { name: "比較を閉じる" }));
	expect(screen.queryByText("source.mkv")).toBeNull();
});
it.each([
	{ referenceQcJobId: ".." },
	{ referenceQcJobId: outputId },
	{ objectKey: null },
	{ provenance: null },
	{ mode: "FAST_STRUCTURAL" as const },
])("refuses a withheld or invalid pair %o", (change) => {
	show({ ...report(false), ...change });
	expect(screen.queryByRole("button", { name: "入力と出力を比較" })).toBeNull();
	expect(fetchReport).not.toHaveBeenCalled();
});
it("rejects a mismatched organization before showing the report and respects viewer restrictions after retry", async () => {
	fetchReport
		.mockResolvedValueOnce(report(true, outputId))
		.mockResolvedValueOnce(report(true));
	const user = show(report(false), false, "en");
	await user.click(
		screen.getByRole("button", { name: "Compare input and output" }),
	);
	const retry = await screen.findByRole("button", {
		name: "Retry input report",
	});
	expect(screen.queryByText("source.mkv")).toBeNull();
	await user.click(retry);
	expect(await screen.findByText("source.mkv")).toBeVisible();
	expect(screen.queryByText("Compare local video files")).toBeNull();
});
it("updates the comparison with output findings loaded after the first page", async () => {
	const job = { ...report(false), nextFindingCursor: inputId };
	const warning = {
		id: org,
		streamIndex: null,
		category: "VIDEO_TECH",
		severity: "WARN",
		ruleId: "OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE",
		reviewStatus: "OPEN",
		startSec: null,
		endSec: null,
	} as FileQcFindingItem;
	fetchReport.mockResolvedValue(report(true));
	const studio = (findings: FileQcFindingItem[]) => (
		<ReviewStudio
			job={job}
			findings={findings}
			organizationId={org}
			canPreview={false}
			failedSaves={[]}
			more={!findings.length ? <button type="button">more</button> : null}
			renderDetail={() => null}
		/>
	);
	const { rerender } = renderWithQuery(studio([]), "ja");
	await userEvent.setup().click(screen.getByText("入力と出力を比較"));
	await screen.findByText("source.mkv");
	expect(screen.queryByText(/枚数が同じでも/)).toBeNull();
	rerender(studio([warning]));
	expect(await screen.findByText(/枚数が同じでも/)).toBeVisible();
});

it("shows a short-track true peak even without time series", async () => {
	const source = report(true);
	fetchReport.mockResolvedValue({
		...source,
		structuralProbe: {
			...(source.structuralProbe as object),
			audio: [{ index: 1, skipAudioAnalysis: false, isDolbyE: false }],
		},
		signalSummary: {
			...(source.signalSummary as object),
			audio: [
				{
					track: { stream: 1, isDolbyE: false },
					loudnessSampleCount: 0,
					phaseSampleCount: 0,
					loudness: { integratedCentiLufs: null, truePeakCentiDbTp: -230 },
				},
			],
		},
	});
	const user = show();
	await user.click(screen.getByText("入力と出力を比較"));
	expect(await screen.findByText("-2.3 dBTP")).toBeVisible();
});

it("cancels in-flight work when closed", async () => {
	fetchReport.mockImplementation(() => new Promise(() => {}));
	const user = show();
	await user.click(screen.getByText("入力と出力を比較"));
	const signal = fetchReport.mock.calls[0]?.[1]?.signal;
	expect(signal.aborted).toBe(false);
	await user.click(screen.getByText("比較を閉じる"));
	expect(signal.aborted).toBe(true);
});
it("keeps local bytes off the network and frees verified selections on clear", async () => {
	fetchReport.mockResolvedValue(report(true));
	const user = show();
	const make = vi.fn(() => "blob:source"),
		revoke = vi.fn();
	vi.stubGlobal(
		"URL",
		class extends URL {
			static override createObjectURL = make;
			static override revokeObjectURL = revoke;
		},
	);
	await user.click(screen.getByText("入力と出力を比較"));
	await user.click(await screen.findByText("手元のファイルで映像を比較"));
	const picker = screen.getByLabelText("入力映像") as HTMLInputElement;
	await user.upload(
		picker,
		new File(["xyz"], "other.mkv", { type: "video/x-matroska" }),
	);
	expect(await screen.findByText(/一致しません/)).toBeVisible();
	expect(make).not.toHaveBeenCalled();
	await user.upload(
		picker,
		new File(["abc"], "source.mkv", { type: "video/x-matroska" }),
	);
	expect(await screen.findByText("検査時のファイルと一致")).toBeVisible();
	expect(picker.files).toHaveLength(1);
	expect(make).toHaveBeenCalledTimes(1);
	expect(document.querySelector("video")).toBeNull();
	await user.click(screen.getByText("選択を解除"));
	await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:source"));
	expect(picker.files).toHaveLength(0);
	expect(fetchReport).toHaveBeenCalledTimes(1);
});
it("bounds playback by the video duration and maps marks only for one zero-origin video", () => {
	const job = report(true);
	expect(localTrack(job, 888032)).toEqual({ endMs: 888000, index: 0 });
	const track = { index: 2, attachedPicture: false, startMs: 20 };
	expect(
		localTrack(
			{
				...job,
				structuralProbe: { container: { startMs: 0 }, video: [track] },
			},
			100,
		),
	).toBeNull();
	const mkv = {
		container: { startMs: 0 },
		video: [track],
		observedVideoTimeline: {
			clock: "FILTER_PRESENTATION",
			streamIndex: 2,
			timeBase: { num: 1, den: 1000 },
			frameCount: 21312,
			firstPts: 20,
			lastPts: 887978,
			cadenceTicks: null,
		},
	};
	expect(localTrack({ ...job, structuralProbe: mkv }, 888032)).toEqual({
		index: null,
		endMs: 887958,
	});
	expect(
		localTrack(
			{ ...job, structuralProbe: { ...mkv, video: [{ ...track, index: 1 }] } },
			888032,
		),
	).toBeNull();
	expect(
		localTrack(
			{
				...job,
				structuralProbe: { ...mkv, video: [{ ...track, durationMs: 80 }] },
			},
			100,
		),
	).toEqual({ index: null, endMs: 80 });
	expect(
		localTrack(
			{
				...job,
				structuralProbe: { container: { startMs: 0 }, video: [track, track] },
			},
			100,
		),
	).toBeNull();
});

const sound = {
	continuousPts: true,
	fadeIn: true,
	fadeOut: true,
	sound: "PRESENT",
	overlapMs: 750,
	stereoFloorCentiDbTp: -6520,
	levelSpanLu: 5,
};
const quiet: FileQcFindingItem = {
	id: org,
	message: "Low-level audio",
	expected: null,
	ignoredByRegion: false,
	durationSec: 3,
	startFrame: null,
	endFrame: null,
	timecodeStart: null,
	timecodeEnd: null,
	hasEvidenceThumbnail: false,
	reviewStatus: "OPEN",
	reviewNote: null,
	reviewedAt: null,
	ruleId: "AUDIO_SILENCE",
	category: "AUDIO_DEFECT",
	severity: "INFO",
	startSec: 6,
	endSec: 9,
	streamIndex: 1,
	measured: { sceneReview: "LOW_LEVEL_AUDIO", sceneEvidence: sound },
};
const black = {
	...quiet,
	id: inputId,
	message: "Black video interval",
	durationSec: 0.75,
	ruleId: "VIDEO_BLACK",
	category: "VIDEO_DEFECT",
	streamIndex: 0,
	endSec: 6.75,
	measured: {
		sceneReview: "CINEMATIC_FADE",
		sceneEvidence: { ...sound, lowLevelOverlap: true },
	},
} satisfies FileQcFindingItem;

it.each([
	"ja",
	"en",
] as const)("distinguishes low-level audio from silence in the %s review", (locale) => {
	const ja = locale === "ja";
	const labels = messagesFor(locale).fileQc.studio.rule;
	const title = ja ? "低音量区間" : "Low-level audio";
	expect(findingLabel(quiet, labels)).toBe(title);
	const reason = (
		item: FileQcFindingItem,
		related: FileQcFindingItem[] = [],
	) => (
		<ReviewReason
			item={item}
			job={report(true)}
			related={related}
			open={vi.fn()}
		/>
	);
	const view = renderLocalized(reason(black, [quiet]), locale);
	expect(screen.getByRole("button")).toHaveTextContent(title);
	expect(view.container).toHaveTextContent(
		ja ? "低音量区間と重複 0.750 s" : "Low-level audio overlap 0.750 s",
	);
	expect(view.container).not.toHaveTextContent(/無音|silen/i);
	view.rerender(reason(quiet));
	expect(view.container).toHaveTextContent(
		ja ? "左右のチャンネル" : "both channels",
	);
	view.rerender(
		reason({
			...black,
			measured: {
				sceneReview: "SOUNDED_TRANSITION",
				sceneEvidence: {
					...sound,
					overlapMs: 0,
					audioAccent: true,
					stereoFloorCentiDbTp: -3050,
				},
			},
		}),
	);
	expect(view.container).toHaveTextContent(
		ja ? "暗転中" : "during the blackout",
	);
	view.rerender(
		reason({
			...black,
			measured: {
				sceneReview: "FADE_SILENCE",
				sceneEvidence: { ...sound, sound: "SILENT" },
			},
		}),
	);
	expect(view.container).toHaveTextContent(
		ja ? "無音と重複" : "Silent overlap",
	);
});

it("preserves custom rules, missing evidence and genuine silence on another track", () => {
	const labels = messagesFor("en").fileQc.studio.rule;
	const silence = { ...quiet, streamIndex: 2, measured: null };
	expect(findingLabel(silence, labels)).toBe("Audio silence");
	expect(findingLabel({ ...quiet, severity: "WARN" }, labels)).toBe(
		"Audio silence",
	);
	expect(findingLabel({ ...quiet, category: "ARTIFACT_SPEC" }, labels)).toBe(
		"AUDIO_SILENCE",
	);
	expect(findingLabel({ ...quiet, ruleId: "LOW_LEVEL_AUDIO" }, labels)).toBe(
		"LOW_LEVEL_AUDIO",
	);
	expect(
		findingLabel(
			{ ...quiet, measured: { sceneReview: "PICTURE_SILENCE" } },
			labels,
		),
	).toBe("Audio silence");
	expect(blackContext(black, [quiet], 20000)).toEqual(["middle"]);
	expect(blackContext(black, [quiet, silence], 20000)).toContain("quiet");
	expect(reviewScenes([black, quiet])[0]?.silent).toBe(false);
	expect(reviewScenes([black, quiet, silence])[0]?.silent).toBe(true);
});
