import { expect, it } from "vitest";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import {
	blackContext,
	intervalCounts,
	matchReport,
	verifiedLocalFile,
} from "./pair-review-data";

function item(
	ruleId: string,
	startSec: number,
	endSec: number,
	streamIndex = 0,
) {
	return {
		ruleId,
		startSec,
		endSec,
		streamIndex,
		category: ruleId === "AUDIO_SILENCE" ? "AUDIO_DEFECT" : "VIDEO_DEFECT",
	} as FileQcFindingItem;
}
it("puts a nested freeze in context without downgrading either finding", () => {
	const black = item("VIDEO_BLACK", 0, 3.625);
	const freeze = item("VIDEO_FREEZE", 0, 2.875);
	const others = [black, freeze, item("AUDIO_SILENCE", 3.625, 5, 1)];
	expect(blackContext(black, others, 888032)).toEqual(["edges", "still"]);
	expect(blackContext(freeze, others, 888032)).toEqual(["inside"]);
	expect(
		blackContext(
			black,
			[item("VIDEO_FREEZE", 0, 3.626), item("VIDEO_FREEZE", 0, 2, 2)],
			888032,
		),
	).toEqual(["edges"]);
	expect(
		blackContext(
			item("VIDEO_BLACK", 100, 103),
			[item("AUDIO_SILENCE", 102, 104, 1)],
			888032,
		),
	).toEqual(["middle", "quiet"]);
	expect(blackContext(item("VIDEO_BLACK", 880, 888.032), [], 888032)).toEqual([
		"edges",
	]);
	expect(
		blackContext({ ...black, category: "ARTIFACT_SPEC" }, others, 888032),
	).toEqual([]);
	expect(blackContext({ ...black, streamIndex: null }, others, 888032)).toEqual(
		[],
	);
});
const org = "20000000-0000-4000-8000-000000000011";
const inputId = "20000000-0000-4000-8000-000000000012";
const sha256 =
	"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const input = {
	findings: [],
	id: inputId,
	objectKey: "video.mkv",
	bucket: "qc",
	targetBytes: "3",
	provenance: {
		target: { sha256, orgId: org, bucket: "qc", key: "video.mkv" },
	},
	direction: "INTAKE",
	status: "FINISHED",
	profileSnapshot: { rules: { standardProfile: "STANDARD_FULL_GUARD" } },
	structuralProbe: { video: [{ index: 0, attachedPicture: false }] },
	signalSummary: {
		completed: true,
		progress: { ended: true },
		processErrors: { count: 0 },
		decodeErrors: { count: 0 },
		truncated: { intervals: 0, intervalEdges: 0 },
		video: [
			{
				stream: 0,
				black: [{ startMs: 0, endMs: 3625 }],
				freeze: [],
				openFreezeAtMs: null,
				activeArea: { version: 1, observations: 21312 },
			},
		],
		audio: [],
	},
} as unknown as FileQcDetail;

it("distinguishes omitted filters, missing or truncated evidence, and zero measured intervals", () => {
	expect(intervalCounts(input)).toEqual([1, 0, null]);
	expect(
		intervalCounts({
			...input,
			signalSummary: {
				...(input.signalSummary as object),
				video: [{ stream: 0, black: [], freeze: [], openFreezeAtMs: null }],
			},
		}),
	).toEqual([null, null, null]);
	expect(
		intervalCounts({
			...input,
			direction: "OUTPUT",
			fullRemediationScan: true,
		}),
	).toEqual([1, 0, null]);
	expect(
		intervalCounts({
			...input,
			direction: "OUTPUT",
			signalSummary: { completed: true },
		}),
	).toEqual(["excluded", "excluded", "excluded"]);
	expect(intervalCounts({ ...input, signalSummary: null })).toEqual([
		null,
		null,
		null,
	]);
	expect(intervalCounts({ ...input, profileSnapshot: null })).toEqual([
		null,
		null,
		null,
	]);
	for (const change of [
		{ truncated: { intervalEdges: 1, intervals: 0 } },
		{ decodeErrors: { count: 1 } },
		{ completed: false },
	])
		expect(
			intervalCounts({
				...input,
				signalSummary: { ...(input.signalSummary as object), ...change },
			}),
		).toEqual([null, null, null]);
});
it("requires measured audio covering the probe before claiming no silence", () => {
	const measured = {
		track: { stream: 2, isDolbyE: false },
		silence: [],
		observedEndMs: 4000,
		openSilenceAtMs: null,
	};
	const probe = { index: 2, skipAudioAnalysis: false, isDolbyE: false };
	const count = (audio: unknown[], observations: unknown[]) =>
		intervalCounts({
			...input,
			structuralProbe: { audio },
			signalSummary: {
				...(input.signalSummary as object),
				audio: observations,
			},
		} as FileQcDetail)[2];
	expect(count([probe], [measured])).toBe(0);
	expect(
		count([probe], [{ ...measured, silence: [{ startMs: 0, endMs: 2000 }] }]),
	).toBe(1);
	expect(
		count([{ ...probe, isDolbyE: null, skipAudioAnalysis: true }], [measured]),
	).toBeNull();
	expect(count([{ index: 2 }], [measured])).toBeNull();
	expect(count([probe, { ...probe, index: 3 }], [measured])).toBeNull();
	expect(count([{ ...probe, index: 1 }], [measured])).toBeNull();
	expect(count([probe], [{ ...measured, observedEndMs: null }])).toBeNull();
	expect(count([probe], [{ ...measured, openSilenceAtMs: 100 }])).toBeNull();
});

it("requires the retained reference, scope and a finished full report", () => {
	expect(matchReport(input, org, inputId, "INTAKE")).toBe(true);
	for (const change of [
		{ id: org },
		{ objectKey: null },
		{ bucket: null },
		{ direction: "OUTPUT" as const },
		{ status: "ERROR" as const },
		{ mode: "FAST_STRUCTURAL" as const },
		{ provenance: null },
		{ objectKey: "other" },
	])
		expect(matchReport({ ...input, ...change }, org, inputId, "INTAKE")).toBe(
			false,
		);
	expect(matchReport(input, inputId, inputId, "INTAKE")).toBe(false);
});
it("checks the whole file before use, rejecting a same-length change or a superseded selection", async () => {
	const signal = new AbortController();
	const check = (s: string) =>
		verifiedLocalFile(new Blob([s]), sha256, 3, signal.signal, () => {});
	expect(await check("abc")).toBe(true);
	expect(await check("abd")).toBe(false);
	expect(await check("abcd")).toBe(false);
	signal.abort();
	await expect(check("abc")).rejects.toThrow();
});
