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
	video: [{ stream: 0 }],
	audio: [
		{
			track: { stream: 1 },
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
