import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import type { FileQcDetail } from "../file-qc-shared";
import { BurninLocal } from "./burnin-local";
import { BurninReview, burninReport } from "./burnin-review";
import {
	type LocalScope,
	type Result,
	scanBurnin,
	type Target,
} from "./burnin-sampler";
import type { SubtitleTrack } from "./subtitle-track";

vi.mock("./burnin-sampler", async (original) => ({
	...(await original<Record<string, unknown>>()),
	scanBurnin: vi.fn(),
}));

const scope: LocalScope = {
	timed: true,
	endMs: 30000,
	videos: [
		{ side: "input", url: "blob:input", sha256: "a".repeat(64) },
		{ side: "output", url: "blob:output", sha256: "b".repeat(64) },
	],
};
const track: SubtitleTrack = {
	name: "private.srt",
	digest: "c".repeat(64),
	durationMs: 30000,
	format: "SRT",
	flagged: [],
	cues: Array.from({ length: 25 }, (_, i) => ({
		number: i + 1,
		from: i * 1000,
		to: i * 1000 + 600,
		text: `PRIVATE-${i}`,
		overlap: false,
		overrun: false,
	})),
};
const jump = vi.fn(() => true);
const current = () => 7250;

function result(target: Target): Result {
	const sample = {
		metrics: {
			grid: { width: 240, height: 128, top: 80, bottom: 128 },
			times: [null, target.at, null],
			line: {
				x: 30,
				y: 88,
				width: 72,
				height: 24,
				contrast: 195,
				edge: 65,
				shade: 250,
				glyphs: 6,
			},
			count: 1,
			flags: [],
			temporal: null,
			reading: { text: "SECRET OCR", assisted: false, score: 88, cueScore: 86 },
		},
		crop: {
			image: { height: 80, width: 128 } as ImageData,
			x: 12,
			y: 80,
			width: 100,
			height: 36,
		},
	};
	return {
		target,
		otherLines: [],
		observations: [sample, sample],
		comparison: {
			flags: ["wider"],
			aspect: 20,
			score: 89,
			edge: 0,
			contrast: 0,
			height: 0,
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.mocked(scanBurnin).mockReset();
	jump.mockClear();
});

it("starts on demand, pages cue midpoints and seeks the selected time from the keyboard", async () => {
	const user = userEvent.setup();
	const putImageData = vi.fn();
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		putImageData,
	} as unknown as CanvasRenderingContext2D);
	vi.mocked(scanBurnin).mockImplementation(
		async (_scope, targets, _area, _signal, onResult) => {
			for (const target of targets) onResult(result(target));
		},
	);
	renderLocalized(
		<BurninReview
			scope={scope}
			subtitles={track}
			current={current}
			seek={jump}
		/>,
		"ja",
	);
	await user.tab();
	await user.keyboard("{Enter}");
	expect(screen.getByLabelText("調べる時刻")).toHaveValue("cues");
	expect(scanBurnin).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: "測定する" }));
	expect(await screen.findByText("横長に変化")).toBeVisible();
	expect(putImageData).toHaveBeenCalledTimes(2);
	expect(screen.getAllByRole("img")).toHaveLength(2);
	expect(screen.getAllByText("SECRET OCR · 88%")).toHaveLength(2);
	const targets = vi.mocked(scanBurnin).mock.calls[0]?.[1];
	expect(targets).toHaveLength(24);
	expect(targets?.[0]?.at).toBe(300);
	await user.selectOptions(screen.getByLabelText("測定位置"), "7");
	expect(screen.getByText("PRIVATE-7")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "この時刻へ移動" }));
	expect(jump).toHaveBeenCalledWith(7300);
	await user.click(screen.getByRole("button", { name: "続きを測定" }));
	expect(vi.mocked(scanBurnin).mock.calls[1]?.[1]).toEqual([
		{ at: 24300, cue: track.cues[24] },
	]);
	expect(screen.getByText("PRIVATE-24")).toBeVisible();
	expect(screen.queryByRole("button", { name: "続きを測定" })).toBeNull();
});

it("excludes OCR, cue text, cropped images, blob URLs and paths from a partial export", () => {
	const row = result({ at: 300, cue: track.cues[0] });
	const report = burninReport(
		scope,
		"lower",
		[row],
		track.digest,
		"stopped",
		24,
	);
	expect(report).toMatchObject({
		requested: 24,
		state: "stopped",
		subtitleSha256: track.digest,
		samples: [{ atMs: 300, cue: { number: 1, from: 0, to: 600 } }],
	});
	expect(report.samples[0]?.lines[0]?.observations[0]?.reading?.score).toBe(88);
	expect(JSON.stringify(report)).not.toMatch(
		/PRIVATE|SECRET|blob:|image|crop"|private\.srt/,
	);
});

it("cancels a stopped, closed or replaced scan and ignores stale results", async () => {
	const user = userEvent.setup();
	vi.mocked(scanBurnin).mockImplementation(
		(_s, _targets, _r, signal, onResult) =>
			new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => {
					onResult(result({ at: 333 }));
					resolve();
				});
			}),
	);
	const panel = (next: SubtitleTrack) => (
		<BurninReview
			scope={scope}
			subtitles={next}
			current={current}
			seek={jump}
		/>
	);
	const view = renderLocalized(panel(track));
	const toggle = screen.getByRole("button", {
		name: "Compare burned-in subtitles",
	});
	await user.click(toggle);
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	await user.click(screen.getByRole("button", { name: "Stop" }));
	expect(vi.mocked(scanBurnin).mock.calls[0]?.[3].aborted).toBe(true);
	expect(screen.queryByRole("img")).toBeNull();
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	view.rerender(panel({ ...track, digest: "d".repeat(64) }));
	expect(vi.mocked(scanBurnin).mock.calls[1]?.[3].aborted).toBe(true);
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	await user.click(toggle);
	expect(vi.mocked(scanBurnin).mock.calls[2]?.[3].aborted).toBe(true);
	expect(screen.queryByRole("img")).toBeNull();
});

it("prevents cue matching without a known clock, preserves missing frames and hides browser errors", async () => {
	const user = userEvent.setup();
	vi.mocked(scanBurnin)
		.mockImplementationOnce(async (_s, targets, _r, _signal, onResult) => {
			for (const target of targets)
				onResult({
					target,
					otherLines: [],
					observations: [null, null],
					comparison: null,
				});
		})
		.mockRejectedValueOnce(new Error("private video path"));
	renderLocalized(
		<BurninReview
			scope={{ ...scope, timed: false }}
			subtitles={track}
			current={current}
			seek={jump}
		/>,
	);
	await user.click(screen.getByText("Compare burned-in subtitles"));
	expect(
		screen.getByRole("option", { name: "Subtitle midpoints" }),
	).toBeDisabled();
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	expect(vi.mocked(scanBurnin).mock.calls[0]?.[1]).toEqual([{ at: 7250 }]);
	expect(screen.getAllByText("Frame unavailable")).toHaveLength(2);
	expect(screen.getByText("Go to time")).toBeDisabled();
	await user.selectOptions(screen.getByLabelText("Sample times"), "interval");
	expect(screen.queryByText("Frame unavailable")).toBeNull();
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Could not read video frames",
	);
	expect(document.body).not.toHaveTextContent("private video path");
	expect(screen.queryByText("Save measurements")).toBeNull();
});

it("enables standalone measurement only for verified operator media and releases a replacement", async () => {
	const org = "20000000-0000-4000-8000-000000000011";
	const job = {
		id: "20000000-0000-4000-8000-000000000012",
		direction: "INTAKE",
		status: "FINISHED",
		objectKey: "abc.mp4",
		bucket: "qc",
		targetBytes: "3",
		findings: [],
		provenance: {
			target: {
				orgId: org,
				key: "abc.mp4",
				bucket: "qc",
				sha256:
					"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			},
		},
		structuralProbe: {
			container: { durationMs: 30000, startMs: 0 },
			video: [
				{ index: 0, startMs: 0, durationMs: 30000, attachedPicture: false },
			],
		},
	} as unknown as FileQcDetail;
	const create = vi.fn(() => "blob:abc"),
		revoke = vi.fn();
	vi.stubGlobal(
		"URL",
		class extends URL {
			static override createObjectURL = create;
			static override revokeObjectURL = revoke;
		},
	);
	const panel = (id: string) => (
		<BurninLocal job={job} org={id} subtitles={null} cursor={500} seek={jump} />
	);
	const user = userEvent.setup();
	const view = renderLocalized(panel("wrong-org"));
	expect(screen.queryByText("Check burned-in subtitles")).toBeNull();
	view.rerender(panel(org));
	await user.click(screen.getByText("Check burned-in subtitles"));
	const file = screen.getByLabelText("Local video for this report");
	const upload = (bytes: string) =>
		user.upload(file, new File([bytes], "abc.mp4", { type: "video/mp4" }));
	await upload("xyz");
	await screen.findByRole("alert");
	expect(screen.queryByText("Analyze")).toBeNull();
	expect(create).not.toHaveBeenCalled();
	await upload("abc");
	expect(await screen.findByText("Analyze")).toBeEnabled();
	await upload("xyz");
	await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:abc"));
	expect(screen.queryByText("Analyze")).toBeNull();
	expect(scanBurnin).not.toHaveBeenCalled();
});
it("selects vertical text and inspects each result line in the same crop", async () => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		putImageData: vi.fn(),
	} as unknown as CanvasRenderingContext2D);
	vi.mocked(scanBurnin).mockImplementation(
		async (_scope, targets, _area, _signal, onResult) => {
			for (const target of targets) {
				const first = result(target);
				const next = result(target);
				if (next.comparison) next.comparison.flags = ["narrower"];
				first.otherLines.push(next);
				onResult(first);
			}
		},
	);
	const user = userEvent.setup();
	renderLocalized(<BurninReview scope={scope} current={current} seek={jump} />);
	await user.click(screen.getByText("Compare burned-in subtitles"));
	await user.selectOptions(screen.getByLabelText("Direction"), "vertical");
	expect(screen.getByLabelText("Search area")).toHaveValue("full");
	await user.click(screen.getByRole("button", { name: "Analyze" }));
	expect(vi.mocked(scanBurnin).mock.calls[0]?.[2]).toEqual({
		vertical: true,
		start: 0,
		end: 1,
	});
	expect(screen.getByText("Wider text")).toBeVisible();
	await user.selectOptions(screen.getByLabelText("Line"), "1");
	expect(screen.getByText("Narrower text")).toBeVisible();
	expect(screen.queryByText("Wider text")).toBeNull();
});
