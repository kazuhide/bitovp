import {
	encodingPlanSchema,
	FILE_QC_ALGORITHM_VERSION,
	intakeQcSource,
	verificationRequestSha256,
} from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import fixture from "../../core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import { matchesFileQcAac } from "./file-qc-aac";
import { parseFileQcProfileSnapshot } from "./file-qc-admission";
import { fileQcReportGate } from "./file-qc-gate";
import { assertIntakeQcForSubmission, readIntakeQc } from "./file-qc-intake";
import { TENANT_ORGANIZATION } from "./tenant-client";

type Row = Parameters<typeof fileQcReportGate>[0];
type Finding = Parameters<typeof fileQcReportGate>[1][number];

const organizationId = "51010000-0000-4000-8000-000000000001";
const reportId = "51010000-0000-4000-8000-00000000000a";
const plan = encodingPlanSchema.parse(fixture);
const source = intakeQcSource(plan);
if (!source) throw new Error("Missing intake fixture");
const { credentialId, bucket, objectKey } = source;
const namespaceId = "test-s3";
const sha256 = "b".repeat(64);
const createdAt = new Date(1_000);
const finishedAt = new Date(2_000);
const sourceIdentity = { size: 42, etag: '"v1"', versionId: "1" };
const fieldCounts = {
	tff: 0,
	bff: 0,
	progressive: 20,
	undetermined: 0,
	repeatNeither: 20,
	repeatTop: 0,
	repeatBottom: 0,
};
const measuredVideo = {
	stream: 0,
	idet: [{ pointer: "0x1", counts: fieldCounts }],
	black: [],
	freeze: [],
	openFreezeAtMs: null,
	cropSampleCount: 1,
	activeArea: {
		version: 1,
		observations: 1,
		unknown: { signal: 0, clock: 0, format: 0 },
		samplesSha256: "a".repeat(64),
	},
};
const summary = {
	completed: true,
	progress: { ended: true },
	decodeErrors: { count: 0 },
	processErrors: { count: 0 },
	truncated: {
		stderrLines: 0,
		progressLines: 0,
		phaseLines: 0,
		intervals: 0,
		intervalEdges: 0,
		samples: 0,
		filterInstances: 0,
	},
	video: [measuredVideo],
	audio: [
		{
			track: { stream: 1 },
			silence: [],
			openSilenceAtMs: null,
			loudness: { integratedCentiLufs: -2300, truePeakCentiDbTp: -400 },
		},
	],
};
const rules = {
	formatVersion: 1,
	standardProfile: "FULL_SIGNAL_REVIEW",
	ignoreRegions: { headSec: 1 },
};
function report(standardProfile = "FULL_SIGNAL_REVIEW") {
	const profileSnapshot = parseFileQcProfileSnapshot({
		formatVersion: 1,
		rules: { ...rules, standardProfile },
	});
	const target = {
		orgId: organizationId,
		credentialId,
		bucket,
		key: objectKey,
		namespaceId,
		objectVersion: verificationRequestSha256(sourceIdentity),
		sha256,
		profileDigest: profileSnapshot.profileDigest,
		algorithmVersion: FILE_QC_ALGORITHM_VERSION,
	};
	return {
		id: reportId,
		organizationId,
		credentialId,
		bucket,
		objectKey,
		namespaceId,
		sourceIdentity,
		createdAt,
		finishedAt,
		profileSnapshot,
		direction: "INTAKE" as const,
		status: "FINISHED" as const,
		mode: "FULL" as const,
		verdict: "PASS" as const,
		cancelRequestedAt: null,
		targetBytes: 42n,
		targetSha256: sha256,
		provenance: {
			target,
			runtime: {
				mediaInfoAvailable: true,
				ffmpegVersion: "7",
				ffprobeVersion: "7",
			},
		},
		signalSummary: summary,
		structuralProbe: {
			video: [{ index: 0, attachedPicture: false }],
			audio: [{ index: 1 }],
			observedVideoTimeline: {
				clock: "FILTER_PRESENTATION",
				streamIndex: 0,
				timeBase: { num: 1, den: 25 },
				frameCount: 20,
				firstPts: 0,
				lastPts: 19,
				cadenceTicks: 1,
			},
		},
		findingCounts: { INFO: 0, WARN: 0, ERROR: 0, FATAL: 0 },
		qcProfileId: null,
		qcProfileRevision: null,
		findings: [],
	};
}
const warning: Finding = {
	severity: "WARN",
	ignoredByRegion: false,
	reviewStatus: "WAIVED",
	reviewedBy: "operator",
	reviewNote: "Reviewed",
	reviewedAt: new Date(3000),
};

describe("AAC delivery evidence", () => {
	const aac = plan.renditions.find((r) => r.codec === "AAC");
	if (aac?.codec !== "AAC") throw new Error("Missing AAC fixture");
	const probe = { codec: "aac", sampleRate: aac.rate };
	it.each([
		["MONO", 1, "mono", "stereo"],
		["CL_STEREO", 2, "stereo", "mono"],
		["CL_SURROUND", 3, "3.0", "3.0(back)"],
		["CL_4_0", 4, "4.0", "quad"],
		["CL_5_0_BACK", 5, "5.0", "5.0(side)"],
		["CL_5_1_BACK", 6, "5.1", "5.1(side)"],
		["CL_7_1", 8, "7.1", "7.1(wide)"],
		["CL_7_1_WIDE_BACK", 8, "7.1(wide)", "7.1(wide-side)"],
	] as const)("requires count and speaker positions for %s", (channelLayout, count, layout, other) => {
		const selected = { ...aac, channelLayout };
		expect(
			matchesFileQcAac(selected, {
				...probe,
				channels: count,
				channelLayout: layout,
			}),
		).toBe(true);
		expect(
			matchesFileQcAac(selected, {
				...probe,
				channels: count,
				channelLayout: other,
			}),
		).toBe(false);
		expect(matchesFileQcAac(selected, { ...probe, channels: count })).toBe(
			false,
		);
		expect(
			matchesFileQcAac(selected, { ...probe, channelLayout: layout }),
		).toBe(false);
		fc.assert(
			fc.property(
				fc.option(fc.integer({ min: 0, max: 32 })),
				fc.constantFrom(layout, other, null),
				(channels, measuredLayout) => {
					return (
						matchesFileQcAac(selected, {
							...probe,
							channels,
							channelLayout: measuredLayout,
						}) === (channels === count && measuredLayout === layout)
					);
				},
			),
		);
	});
	it("keeps NONE and optional HE-AAC layouts unconstrained while enforcing explicit requirements", () => {
		expect(matchesFileQcAac({ ...aac, channelLayout: "NONE" }, probe)).toBe(
			true,
		);
		for (const codec of ["HE_AAC_V1", "HE_AAC_V2"] as const) {
			const selected = {
				...aac,
				bitrate: 64000,
				codec,
				channelLayout: undefined,
			};
			expect(matchesFileQcAac(selected, probe)).toBe(true);
			expect(matchesFileQcAac(selected, { ...probe, sampleRate: 32000 })).toBe(
				false,
			);
			const stereo = { ...selected, channelLayout: "CL_STEREO" };
			expect(
				matchesFileQcAac(stereo, {
					...probe,
					channels: 1,
					channelLayout: "mono",
				}),
			).toBe(false);
			expect(
				matchesFileQcAac(stereo, {
					...probe,
					channels: 2,
					channelLayout: "stereo",
				}),
			).toBe(true);
		}
	});
});

describe("report gate", () => {
	it("keeps profile exclusions while refusing fatal findings and mandatory unavailable measurements", () => {
		const row = report();
		expect(fileQcReportGate(row, [])).toBe("PASSED");
		expect(
			fileQcReportGate(row, [
				{ ...warning, severity: "ERROR", ignoredByRegion: true },
			]),
		).toBe("PASSED");
		expect(
			fileQcReportGate(row, [
				{ ...warning, severity: "FATAL", ignoredByRegion: true },
			]),
		).toBe("FAILED");
		expect(fileQcReportGate({ ...row, verdict: "FAIL" }, [])).toBe("FAILED");
		expect(fileQcReportGate({ ...row, direction: "OUTPUT" }, [])).toBe(
			"PASSED",
		);
		expect(
			fileQcReportGate(
				{ ...report("STRICT_DUAL_FULL"), direction: "OUTPUT" },
				[],
			),
		).toBe("EVIDENCE_MISSING");
		expect(fileQcReportGate(report("OUTPUT_FOCUSED"), [])).toBe(
			"EVIDENCE_MISSING",
		);
	});
	it("requires observed picture evidence for FULL even when no black or freeze intervals were detected", () => {
		const row = report();
		const { activeArea, ...targeted } = measuredVideo;
		const withoutArea = { ...targeted, cropSampleCount: 0 };
		for (const video of [
			{ stream: 0 },
			withoutArea,
			{ ...withoutArea, idet: [] },
			{ ...measuredVideo, idet: [] },
			{
				...measuredVideo,
				idet: [
					{
						pointer: "0x1",
						counts: { ...fieldCounts, progressive: 0, repeatNeither: 0 },
					},
				],
			},
			{ ...measuredVideo, activeArea: { ...activeArea, observations: 0 } },
			{ ...measuredVideo, activeArea: { ...activeArea, samplesSha256: "" } },
			{ ...measuredVideo, cropSampleCount: 2 },
			{ ...measuredVideo, openFreezeAtMs: 0 },
			{ ...measuredVideo, black: [{ startMs: -1, endMs: 5 }] },
			{ ...measuredVideo, freeze: [{ startMs: 4, endMs: 4 }] },
		]) {
			for (const direction of ["INTAKE", "OUTPUT"] as const) {
				expect(
					fileQcReportGate(
						{
							...row,
							direction,
							signalSummary: { ...summary, video: [video] },
						},
						[],
					),
				).toBe("EVIDENCE_MISSING");
			}
		}
		// A targeted output measures field order without running active-area or interval filters.
		const output = {
			...report("STANDARD_FULL_GUARD"),
			direction: "OUTPUT" as const,
		};
		expect(
			fileQcReportGate(
				{ ...output, signalSummary: { ...summary, video: [withoutArea] } },
				[],
			),
		).toBe("PASSED");
		expect(
			fileQcReportGate(
				{
					...output,
					signalSummary: { ...summary, video: [{ ...withoutArea, idet: [] }] },
				},
				[],
			),
		).toBe("EVIDENCE_MISSING");
	});
	it("distinguishes an observed unsupported picture format from no observation", () => {
		const video = {
			...measuredVideo,
			cropSampleCount: 0,
			activeArea: {
				...measuredVideo.activeArea,
				unknown: { signal: 0, clock: 0, format: 1 },
				samplesSha256:
					"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
			},
		};
		expect(
			fileQcReportGate(
				{ ...report(), signalSummary: { ...summary, video: [video] } },
				[],
			),
		).toBe("PASSED");
	});
	it("blocks any lost signal receipt even after a warning has been waived", () => {
		const row: Row = {
			...report(),
			verdict: "PASS_WITH_WARNINGS",
			findingCounts: { ...report().findingCounts, WARN: 1 },
		};
		fc.assert(
			fc.property(
				fc.subarray([
					"black",
					"freeze",
					"openFreezeAtMs",
					"activeArea",
					"cropSampleCount",
					"idet",
					"silence",
					"openSilenceAtMs",
				]),
				fc.boolean(),
				(omitted, output) => {
					const signals = structuredClone(summary);
					for (const field of omitted) {
						for (const track of [...signals.video, ...signals.audio])
							Reflect.deleteProperty(track, field);
					}
					expect(
						fileQcReportGate(
							{
								...row,
								direction: output ? "OUTPUT" : "INTAKE",
								signalSummary: signals,
							},
							[warning],
						),
					).toBe(omitted.length ? "EVIDENCE_MISSING" : "PASSED");
				},
			),
		);
	});
	it("resolves only attributed intentional scene warnings, never errors", () => {
		const row: Row = {
			...report(),
			verdict: "PASS_WITH_WARNINGS",
			findingCounts: { ...report().findingCounts, WARN: 1 },
		};
		const scene: Finding = {
			...warning,
			ruleId: "VIDEO_BLACK",
			category: "VIDEO_DEFECT",
			streamIndex: 0,
			startSec: 0.12,
			endSec: 0.7,
			reviewStatus: "CONFIRMED",
			confirmedIntentional: true,
		};
		expect(fileQcReportGate(row, [scene])).toBe("PASSED");
		expect(fileQcReportGate(row, [{ ...scene, severity: "ERROR" }])).toBe(
			"FAILED",
		);
		expect(fileQcReportGate({ ...row, direction: "OUTPUT" }, [scene])).not.toBe(
			"PASSED",
		);
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(intentional, valid, hasNote, current, attributed, known) => {
					const finding: Finding = {
						...scene,
						confirmedIntentional: intentional,
						endSec: valid ? 0.7 : 0.1,
						reviewNote: hasNote ? "Fade" : "",
						reviewedAt: current ? finishedAt : createdAt,
						reviewedBy: attributed ? "operator" : null,
						ruleId: known ? "VIDEO_BLACK" : "OTHER",
					};
					expect(fileQcReportGate(row, [finding])).toBe(
						intentional && valid && hasNote && current && attributed && known
							? "PASSED"
							: "REVIEW_REQUIRED",
					);
				},
			),
		);
	});
	it("requires a reasoned, attributable waiver after completion for every active warning", () => {
		const row: Row = {
			...report(),
			verdict: "PASS_WITH_WARNINGS",
			findingCounts: { ...report().findingCounts, WARN: 2 },
		};
		expect(
			fileQcReportGate(row, [
				warning,
				{ ...warning, reviewStatus: "FALSE_POSITIVE" },
			]),
		).toBe("PASSED");
		expect(fileQcReportGate(row, [warning])).toBe("EVIDENCE_MISSING");
		for (const change of [
			{ reviewStatus: "OPEN" as const },
			{ reviewNote: "  " },
			{ reviewedAt: createdAt },
			{ reviewedBy: null },
		])
			expect(fileQcReportGate(row, [warning, { ...warning, ...change }])).toBe(
				"REVIEW_REQUIRED",
			);
		expect(
			fileQcReportGate(row, [warning, { ...warning, severity: "ERROR" }]),
		).toBe("FAILED");
	});
	it("rejects mismatched identities, track coverage, timestamps, diagnostics and provenance", () => {
		const row = report();
		for (const change of [
			{ credentialId: organizationId },
			{ organizationId: credentialId },
			{ targetBytes: 41n },
			{ targetSha256: "a".repeat(64) },
			{ sourceIdentity: { ...sourceIdentity, versionId: "2" } },
			{ objectKey: `${objectKey}2` },
			{ namespaceId: "another" },
			{ bucket: "other" },
			{ finishedAt: new Date(900) },
			{ cancelRequestedAt: createdAt },
			{ profileSnapshot: {} },
			{ provenance: {} },
			{ signalSummary: { ...summary, truncated: {} } },
			{ signalSummary: { ...summary, decodeErrors: { count: 1 } } },
			{ signalSummary: { ...summary, audio: [] } },
			{ signalSummary: { ...summary, audio: [{ track: { stream: 2 } }] } },
			{ signalSummary: { ...summary, video: [] } },
			{ structuralProbe: { ...row.structuralProbe, audio: [] } },
		])
			expect(fileQcReportGate({ ...row, ...change }, [])).not.toBe("PASSED");
	});
	it("passes iff the full current report is complete, immutable, successful and reviewed", () => {
		fc.assert(
			fc.property(
				fc.tuple(
					...([
						fc.boolean(),
						fc.boolean(),
						fc.boolean(),
						fc.boolean(),
						fc.boolean(),
						fc.boolean(),
						fc.boolean(),
					] as const),
				),
				([full, finished, failed, versioned, current, complete, reviewed]) => {
					const baseline = report();
					const row: Row = {
						...baseline,
						mode: full ? "FULL" : "FAST_STRUCTURAL",
						finishedAt: finished ? finishedAt : null,
						verdict: failed ? "FAIL" : "PASS_WITH_WARNINGS",
						findingCounts: { ...baseline.findingCounts, WARN: 1 },
						sourceIdentity: versioned
							? sourceIdentity
							: { ...sourceIdentity, versionId: "null" },
						provenance: {
							...baseline.provenance,
							target: {
								...baseline.provenance.target,
								algorithmVersion: current ? FILE_QC_ALGORITHM_VERSION : "old",
							},
						},
						signalSummary: { ...summary, completed: complete },
					};
					const decision = fileQcReportGate(row, [
						{ ...warning, reviewStatus: reviewed ? "WAIVED" : "OPEN" },
					]);
					expect(decision === "PASSED").toBe(
						full &&
							finished &&
							!failed &&
							versioned &&
							current &&
							complete &&
							reviewed,
					);
				},
			),
			{ numRuns: 500 },
		);
	});
});
describe("version-pinned intake admission", () => {
	function setup() {
		const findFirst = vi.fn(async (): Promise<unknown> => report());
		const tx = { fileQcJob: { findFirst }, $queryRaw: vi.fn(async () => []) };
		const prisma = {
			[TENANT_ORGANIZATION]: organizationId,
			$transaction: vi.fn(async (run: (arg: typeof tx) => unknown) => run(tx)),
		} as unknown as AppPrismaClient;
		return { prisma, tx, findFirst };
	}
	it("reads only the newest full report and rechecks the selected digest and audio track under lock", async () => {
		const { prisma, tx, findFirst } = setup();
		const first = await readIntakeQc(prisma, source);
		if (first.status !== "PASSED") throw new Error(first.status);
		expect(findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					organizationId,
					credentialId,
					bucket,
					objectKey,
					direction: "INTAKE",
					mode: "FULL",
				},
				orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			}),
		);
		const selected = { ...plan, intakeQc: first.selection };
		expect(
			await assertIntakeQcForSubmission(
				tx as unknown as AppTransactionClient,
				organizationId,
				selected,
			),
		).toBe(true);
		expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
		expect(
			(
				await readIntakeQc(prisma, source, {
					...selected,
					ingest: selected.ingest.map((i) =>
						i.selectionMode === "AUDIO_RELATIVE" ? { ...i, position: 1 } : i,
					),
				})
			).status,
		).toBe("UNSUPPORTED");
		findFirst.mockResolvedValueOnce({
			...report(),
			signalSummary: { ...summary, durationMs: 400 },
		});
		expect((await readIntakeQc(prisma, source, selected)).status).toBe(
			"CHANGED",
		);
		findFirst.mockResolvedValueOnce({ ...report(), id: organizationId });
		expect((await readIntakeQc(prisma, source, selected)).status).toBe(
			"CHANGED",
		);
		findFirst.mockResolvedValueOnce({ ...report(), status: "QUEUED" });
		expect((await readIntakeQc(prisma, source, selected)).status).toBe(
			"INCOMPLETE",
		);
		findFirst.mockResolvedValueOnce({
			...report(),
			organizationId: credentialId,
		});
		expect(await readIntakeQc(prisma, source, selected)).toEqual({
			status: "NOT_FOUND",
		});
	});
	it("normalizes saved profile rules and rejects stale revisions and foreign owners", async () => {
		const { prisma, findFirst } = setup();
		const qcProfile = {
			id: organizationId,
			organizationId,
			direction: "INTAKE",
			revision: 4,
			rules,
		};
		const row = {
			...report(),
			qcProfileId: qcProfile.id,
			qcProfileRevision: 4,
			qcProfile,
		};
		findFirst.mockResolvedValueOnce(row);
		expect((await readIntakeQc(prisma, source)).status).toBe("PASSED");
		for (const patch of [
			{ revision: 5 },
			{ organizationId: credentialId },
			{ direction: "OUTPUT" },
			{ rules: {} },
		]) {
			findFirst.mockResolvedValueOnce({
				...row,
				qcProfile: { ...qcProfile, ...patch },
			});
			expect((await readIntakeQc(prisma, source)).status).toBe("OUTDATED");
		}
	});
});
