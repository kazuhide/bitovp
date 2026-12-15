import { expect, it, vi } from "vitest";
import { messagesFor } from "@/lib/i18n";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import { downloadReviewSummary, reviewSummary } from "./review-summary";
import { alignTranscript } from "./subtitle-alignment";
import { subtitleCopy } from "./subtitle-copy";
import { textDefaults, timingSummary } from "./subtitle-diagnostics";
import {
	applyReading,
	measureReading,
	readingExample,
} from "./subtitle-reading";
import type { SubtitleTrack } from "./subtitle-track";
import { compareVoice } from "./subtitle-voice";
import type { SpeechReport } from "./use-subtitle-speech";

const privateData = 'PRIVATE-SENTINEL</td><img src="https://invalid.example/">';

const finding: FileQcFindingItem = {
	id: privateData,
	ruleId: "VIDEO_BLACK",
	category: "VIDEO_DEFECT",
	severity: "ERROR",
	ignoredByRegion: false,
	streamIndex: 0,
	startSec: 0,
	endSec: 1.234,
	durationSec: 1.234,
	startFrame: null,
	endFrame: null,
	timecodeStart: privateData,
	timecodeEnd: privateData,
	message: privateData,
	measured: { value: privateData },
	expected: privateData,
	hasEvidenceThumbnail: true,
	reviewStatus: "OPEN",
	reviewNote: privateData,
	reviewedAt: privateData,
};
const job: FileQcDetail = {
	id: "20000000-0000-4000-8000-000000000002",
	status: "FINISHED",
	direction: "OUTPUT",
	verdict: "PASS_WITH_WARNINGS",
	bucket: privateData,
	objectKey: privateData,
	progressPct: 100,
	encodingJobId: privateData,
	referenceQcJobId: privateData,
	createdAt: privateData,
	cancelRequestedAt: null,
	finishedAt: "2026-12-10T13:30:00.000+09:00",
	profileSnapshot: privateData,
	provenance: privateData,
	sourceIdentity: null,
	structuralProbe: { container: { durationMs: 5000 } },
	signalSummary: { durationMs: 3500 },
	recommendedActions: privateData,
	findingCounts: privateData,
	error: privateData,
	targetBytes: privateData,
	findings: [],
};

const cues = [
	{
		number: 1,
		from: 0,
		to: 500,
		text: privateData,
		overlap: false,
		overrun: false,
	},
	{
		number: 2,
		from: 700,
		to: 3600,
		text: privateData,
		overlap: true,
		overrun: true,
	},
	{
		number: 3,
		from: 900,
		to: 1500,
		text: privateData,
		overlap: true,
		overrun: false,
	},
];
const track: SubtitleTrack = {
	name: privateData,
	format: "WebVTT",
	durationMs: 3500,
	digest: "a1".repeat(32),
	cues,
	flagged: cues.slice(1),
};

function read(html: string) {
	expect(html).not.toMatch(
		/PRIVATE-SENTINEL|https?:\/\/|VIDEO_BLACK|__proto__|constructor/,
	);
	const doc = new DOMParser().parseFromString(html, "text/html");
	expect(doc.querySelector("script,img,a,iframe,object,form,link")).toBeNull();
	expect(
		doc
			.querySelector("meta[http-equiv='Content-Security-Policy']")
			?.getAttribute("content"),
	).toContain("default-src 'none'");
	return doc;
}

it("uses the stored verdict and all supplied findings, with only allowlisted labels and identifiers", () => {
	const rows: FileQcFindingItem[] = [
		finding,
		{
			...finding,
			ignoredByRegion: true,
			reviewStatus: "WAIVED",
			category: "ARTIFACT_SPEC",
			severity: "WARN",
			startSec: null,
			endSec: null,
			streamIndex: null,
		},
		...["__proto__", "constructor", privateData].map((ruleId) => ({
			...finding,
			ruleId,
		})),
	];
	const doc = read(
		reviewSummary("en", messagesFor("en").fileQc, job, rows, null),
	);
	const text = doc.body.textContent;
	for (const label of [
		"Pass with warnings",
		"Output",
		"2026-12-10 04:30:00",
		"00:00:03.500",
		job.id,
		"Error",
		"Warning",
		"Waived",
		"Ignored by region",
		"00:00:00.000",
		"00:00:01.234",
	])
		expect(text).toContain(label);
	expect(text).not.toContain("subtitle");
	expect(text?.match(/Black frames/g)).toHaveLength(1);
	expect(text?.match(/Other check/g)).toHaveLength(4);
	expect(doc.querySelectorAll("tbody tr")).toHaveLength(5);
	expect(
		[...doc.querySelectorAll(".counts dd")].map((cell) => cell.textContent),
	).toEqual(["5", "4", "0", "1", "0"]);
	expect(
		[...doc.querySelectorAll("tbody tr:first-child td")].map(
			(td) => td.textContent,
		),
	).toContain("0");
	expect(doc.querySelector("style")?.textContent).toContain("@media print");
});

it("separates Japanese local timing checks, omits unflagged cues and never exposes caption text", () => {
	const doc = read(
		reviewSummary(
			"ja",
			messagesFor("ja").fileQc,
			{ ...job, direction: "INTAKE", verdict: "FAIL" },
			[finding],
			track,
		),
	);
	expect(doc.documentElement.lang).toBe("ja");
	const text = doc.body.textContent;
	const m = messagesFor("ja").fileQc;
	for (const label of [
		"Failure",
		"入力",
		"黒画面",
		"WebVTT",
		"00:00:00.700",
		"00:00:03.600",
		"#2",
		"#3",
		track.digest,
		m.handoff.scope,
		m.captions.overlap,
		m.captions.overrun,
	])
		expect(text).toContain(label);
	expect(text).not.toContain("00:00:00.500");
	expect(text).not.toContain(m.captions.unknown);
	expect(doc.querySelectorAll("tbody tr")).toHaveLength(3);
});

it("exports applied reading limits and combined reasons exactly once, without subtitle text", () => {
	const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	const result = applyReading(
		track,
		cues.map((cue) => measureReading(cue, segmenter)),
		readingExample,
	);
	if (!result) throw new Error("No measurements");
	for (const lang of ["en", "ja"] as const) {
		const doc = read(
			reviewSummary(lang, messagesFor(lang).fileQc, job, [], result),
		);
		const m = messagesFor(lang).fileQc.reading;
		expect(doc.body.textContent).toContain(m.summary);
		expect(doc.body.textContent).toContain(m.basis);
		expect(doc.querySelectorAll("tbody tr")).toHaveLength(3);
		const row = doc.querySelector("tbody tr")?.textContent;
		expect(row).toContain(m.short);
		expect(row).toContain("500 ms");
		expect(row).toContain(m.fast);
		expect(row).toContain(m.wide);
		expect(
			[...doc.querySelectorAll("dl:last-of-type dd")]
				.map((el) => el.textContent)
				.slice(-4),
		).toEqual(["1000", "12", "20", "2"]);
	}
});

it("leaves missing metadata unknown and does not check overruns without a duration", () => {
	const unknown = {
		...job,
		id: privateData,
		finishedAt: privateData,
		verdict: null,
		structuralProbe: null,
		signalSummary: null,
	};
	const doc = read(
		reviewSummary("en", messagesFor("en").fileQc, unknown, [], {
			...track,
			durationMs: null,
			digest: privateData,
			format: "SRT",
		}),
	);
	const m = messagesFor("en").fileQc;
	expect(doc.body.textContent).toContain(m.noFindings);
	expect(doc.body.textContent).toContain(m.captions.unknown);
	expect(doc.body.textContent).toContain(m.captions.overlap);
	expect(doc.body.textContent).not.toContain(m.captions.overrun);
	expect(doc.body.textContent).not.toMatch(
		/Invalid Date|NaN|SHA-256|Pass|QC job ID/,
	);
});

it("shows the track count and zero flags without inventing a digest or listing cue details", () => {
	const doc = read(
		reviewSummary(
			"en",
			messagesFor("en").fileQc,
			{ ...job, signalSummary: null },
			[],
			{
				...track,
				durationMs: 5000,
				digest: null,
				format: "SRT",
				cues: cues.slice(0, 1),
				flagged: [],
			},
		),
	);
	expect(doc.body.textContent).toContain("00:00:05.000");
	expect(doc.body.textContent).toContain(
		messagesFor("en").fileQc.captions.empty,
	);
	expect(doc.body.textContent).not.toMatch(/SHA-256|00:00:00.500/);
	expect(
		[...doc.querySelectorAll("section:last-child dd")].map(
			(cell) => cell.textContent,
		),
	).toEqual(["SRT", "1", "0"]);
	expect(doc.querySelector("table")).toBeNull();
});

it("exports numeric speech and audio evidence separately from the verdict, keeping all local text and identifiers private", () => {
	const limits = { startMs: 100, endMs: 100 };
	const alignment = alignTranscript(
		cues.slice(0, 1),
		[
			{
				number: 1,
				from: 100,
				to: 800,
				text: privateData,
				translation: privateData,
				confidence: 0.73,
			},
		],
		"translation",
		limits,
	);
	const audio = {
		durationMs: 2000,
		levels: new Float32Array(),
		regions: [{ from: 100, to: 900 }],
		thresholdDb: -40,
		channels: 2,
		decoder: "pcm" as const,
		sampleRate: 16000,
		digest: "7b".repeat(32),
	};
	const activity = compareVoice(cues, audio, limits);
	const speech: SpeechReport = {
		status: { speech: "ready", audio: "ready", reference: "ready" },
		model: privateData,
		mode: "translation",
		limits,
		alignment,
		activity,
		audio,
		transcriptDigest: "91".repeat(32),
		referenceDigest: privateData,
		timing: timingSummary(
			alignment.flatMap((item) =>
				item.delta ? [{ at: 100, delta: item.delta }] : [],
			),
		),
		acousticTiming: timingSummary([]),
	};
	for (const lang of ["en", "ja"] as const) {
		const m = subtitleCopy(lang);
		const html = reviewSummary(lang, messagesFor(lang).fileQc, job, [], {
			...track,
			format: "TTML",
			textLimits: textDefaults,
			cues: cues.map((cue) => ({ ...cue, textIssues: ["brackets"] })),
			speech,
		});
		const text = read(html).body.textContent;
		for (const value of [
			"TTML",
			m.speech,
			m.transcript,
			m.audio,
			m.brackets,
			m.exact,
			"73%",
			"-300 ms",
			m.unobserved,
			audio.digest,
			speech.transcriptDigest,
		])
			expect(text).toContain(value);
		expect(text).toContain(m.referenceOnly);
		const pending = read(
			reviewSummary(lang, messagesFor(lang).fileQc, job, [], {
				...track,
				format: "ASS",
				speech: {
					...speech,
					model: undefined,
					alignment: [],
					timing: timingSummary([]),
					status: { speech: "ready", audio: "ready", reference: "mismatch" },
				},
			}),
		).body.textContent;
		expect(pending).toContain(m.mismatch);
		expect(pending).not.toContain("-300 ms");
	}
});

it("downloads HTML with a fixed filename and releases the blob URL", () => {
	const create = vi.fn(() => "blob:summary");
	const revoke = vi.fn();
	const click = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => {});
	vi.useFakeTimers();
	vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
	try {
		downloadReviewSummary("en", messagesFor("en").fileQc, job, [], null);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ type: "text/html;charset=utf-8" }),
		);
		expect(click.mock.instances[0]).toMatchObject({
			download: "bitovp-file-qc-review.html",
			href: "blob:summary",
		});
		vi.runAllTimers();
		expect(revoke).toHaveBeenCalledWith("blob:summary");
	} finally {
		vi.useRealTimers();
		click.mockRestore();
		vi.unstubAllGlobals();
	}
});
