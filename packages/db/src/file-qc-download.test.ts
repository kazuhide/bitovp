import { randomUUID } from "node:crypto";
import {
	FILE_QC_ALGORITHM_VERSION,
	verificationRequestSha256,
} from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AppPrismaClient } from "./client";
import { prepareFileQcJobData } from "./file-qc-admission";
import { readFileQcDownload } from "./file-qc-download";
import { TENANT_ORGANIZATION } from "./tenant-client";

const organizationId = randomUUID();
const inputId = randomUUID();
const outputId = randomUUID();
const sourceCredential = randomUUID();
const destinationCredential = randomUUID();
const rules = { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" };
const requirement = {
	id: "FRAME_COUNT",
	requirement: "20 frames",
	path: "video.0.frameCount",
	expect: { eq: 20 },
};

function report(direction: "INTAKE" | "OUTPUT", activePreset = false) {
	const output = direction === "OUTPUT";
	const id = output ? outputId : inputId;
	const created = output ? 4000 : 1000;
	const sha256 = (output ? "e" : "a").repeat(64);
	const qcProfile = {
		id: randomUUID(),
		organizationId,
		direction,
		revision: 3,
		rules: { ...rules },
	};
	const preset =
		output && activePreset
			? {
					id: randomUUID(),
					organizationId,
					revision: 2,
					kind: "FULL_PLAN",
					spec: {
						formatVersion: 2,
						constraints: [
							{
								requirement: "AVC",
								path: "video.codec",
								expect: { eq: "H264" },
							},
						],
						qcProfileId: qcProfile.id,
						artifactConstraints: [{ ...requirement }],
					},
				}
			: null;
	const args = prepareFileQcJobData(organizationId, {
		direction,
		credentialId: output ? destinationCredential : sourceCredential,
		namespaceId: "https://s3.example.test",
		bucket: "private",
		objectKey: output ? "delivery/output.mp4" : "masters/input.mp4",
		triggerKey: `manual:${id}`,
		referenceQcJobId: output ? inputId : null,
		profileSnapshot: {
			formatVersion: 1,
			rules,
			artifactConstraints: preset?.spec.artifactConstraints,
		},
		sourceIdentity: { size: 1234, etag: '"file"', versionId: "v1" },
		qcProfileId: qcProfile.id,
		qcProfileRevision: qcProfile.revision,
		presetId: preset?.id,
		presetRevision: preset?.revision,
	});
	const {
		credentialId,
		namespaceId,
		bucket,
		objectKey,
		profileSnapshot,
		sourceIdentity,
	} = args;
	return {
		...args,
		id,
		qcProfile,
		preset,
		referenceSnapshot: null,
		createdAt: new Date(created),
		startedAt: new Date(created + 10),
		finishedAt: new Date(created + 200),
		updatedAt: new Date(created + 200),
		status: "FINISHED",
		cancelRequestedAt: null,
		verdict: "PASS_WITH_WARNINGS",
		findings: [
			{
				id: randomUUID(),
				organizationId,
				qcJobId: id,
				ruleId: "BLACK_FRAME",
				createdAt: new Date(created + 100),
				severity: "WARN",
				ignoredByRegion: false,
				reviewStatus: "WAIVED",
				reviewedAt: new Date(created + 300),
				reviewedBy: "operator",
				reviewNote: "Fade after credits",
			},
		],
		findingCounts: { INFO: 0, WARN: 1, ERROR: 0, FATAL: 0 },
		targetSha256: sha256,
		targetBytes: 1234n,
		provenance: {
			target: {
				orgId: organizationId,
				credentialId,
				namespaceId,
				bucket,
				key: objectKey,
				profileDigest: profileSnapshot.profileDigest,
				objectVersion: verificationRequestSha256(sourceIdentity),
				sha256,
				algorithmVersion: FILE_QC_ALGORITHM_VERSION,
			},
			runtime: {
				mediaInfoAvailable: true,
				ffmpegVersion: "7",
				ffprobeVersion: "7",
			},
		},
		structuralProbe: {
			container: {
				formats: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
				mediaInfoFormat: "MPEG-4",
				formatProfile: "Base Media",
			},
			video: [{ index: 0, attachedPicture: false, codec: "h264" }],
			audio: [{ index: 1, codec: "aac" }],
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
		signalSummary: {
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
			video: [
				{
					stream: 0,
					idet: [
						{
							counts: {
								tff: 0,
								bff: 0,
								progressive: 20,
								undetermined: 0,
								repeatNeither: 20,
								repeatTop: 0,
								repeatBottom: 0,
							},
						},
					],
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
				},
			],
			audio: [
				{
					track: { stream: 1 },
					silence: [],
					openSilenceAtMs: null,
					loudness: { integratedCentiLufs: -2300, truePeakCentiDbTp: -400 },
				},
			],
			artifactConstraintResults: profileSnapshot.artifactConstraints.map(
				({ id, requirement, path, severity }) => ({
					id,
					requirement,
					path,
					severity,
					outcome: "pass",
				}),
			),
		},
	};
}

function pair(preset = false) {
	const input = report("INTAKE"),
		output = report("OUTPUT", preset);
	const clock = { active: true, now: new Date(10000) };
	const credential = {
		provider: "GENERIC_S3",
		organizationId,
		updatedAt: new Date(0),
	};
	const findFirst = vi.fn(async (_query: unknown): Promise<unknown> => null);
	const tx = {
		$queryRaw: async () => [clock],
		fileQcJob: { findMany: vi.fn(async () => [output, input]), findFirst },
		credential: {
			findUnique: async ({ where }: { where: { id: string } }) => ({
				...credential,
				id: where.id,
			}),
		},
	};
	const prisma = {
		[TENANT_ORGANIZATION]: organizationId,
		$transaction: vi.fn(async (run: (arg: typeof tx) => unknown) => run(tx)),
	};
	const read = () =>
		readFileQcDownload(prisma as unknown as AppPrismaClient, outputId, inputId);
	return { read, input, output, clock, credential, findFirst, prisma };
}

describe("manual QC download", () => {
	it.each([
		"revoked",
		"changed review",
		"changed measurement",
		"swapped reference",
		"changed target",
		"forged approval",
		"legacy silence transfer",
		"legacy cinematic transfer",
		"legacy intake signature",
		"missing output signature",
	])("binds the intentional snapshot and blocks a %s", async (mutation) => {
		const { read, input, output } = pair();
		const [audio] = input.signalSummary.audio;
		const [item] = input.findings;
		if (!audio || !item) throw new Error("Missing intake finding");
		const finding = Object.assign(item, {
			ruleId: "AUDIO_SILENCE",
			category: "AUDIO_DEFECT",
			streamIndex: 1,
			startSec: 0.1,
			endSec: 0.5,
			reviewStatus: "CONFIRMED",
			confirmedIntentional: true,
		});
		const snapshot = {
			formatVersion: 1,
			reportId: input.id,
			target: { ...input.provenance.target },
			byteCount: 1234,
			measurementSha256: verificationRequestSha256({
				provenance: input.provenance,
				structuralProbe: input.structuralProbe,
				signalSummary: input.signalSummary,
			}),
			findings: [
				{
					findingId: finding.id,
					streamIndex: 1,
					ruleId: finding.ruleId,
					interval: { startMs: 100, endMs: 500 },
					reviewedAt: finding.reviewedAt.toISOString(),
				},
			],
		};
		const [approval] = snapshot.findings;
		if (!approval) throw new Error("Missing approval");
		Object.assign(output, {
			referenceSnapshot: snapshot,
			requestHash: prepareFileQcJobData(organizationId, {
				...output,
				compareKnownIntakeFindings: true,
			}).requestHash,
		});
		expect((await read())?.receipt).toMatch(/^[0-9a-f]{64}$/u);
		switch (mutation) {
			case "revoked":
				finding.confirmedIntentional = false;
				finding.reviewStatus = "WAIVED";
				break;
			case "changed review":
				finding.reviewedAt = new Date(2000);
				break;
			case "changed measurement":
				audio.loudness.integratedCentiLufs++;
				break;
			case "swapped reference":
				snapshot.reportId = randomUUID();
				break;
			case "changed target":
				snapshot.target.sha256 = "b".repeat(64);
				break;
			case "forged approval":
				approval.interval.endMs++;
				break;
			default: {
				const observation = output.findings[0];
				if (!observation) throw new Error("Missing output finding");
				const comparison = {
					status:
						mutation === "legacy cinematic transfer"
							? "CINEMATIC_MATCH"
							: "MATCHED",
					matchedIntakeReportId: input.id,
					basis: "SAME_BYTES",
				};
				Object.assign(observation, {
					measured: { referenceComparison: comparison },
				});
				expect(await read()).not.toBeNull();
				const cinematic = mutation === "legacy cinematic transfer";
				const window = { startMs: 100, endMs: 500 };
				const bytes = (array: number[]) =>
					Buffer.from(array).toString("base64");
				const levels = bytes(Array(8).fill(106));
				const signature = {
					version: 2,
					video: 0,
					audio: 1,
					firstPts: 0,
					cadenceTicks: 1,
					frameCount: 20,
					firstMs: 100,
					windows: 8,
					luma: bytes(Array.from({ length: 20 }, (_, i) => i + 20)),
					motion: bytes(Array(20).fill(4)),
					sound: levels,
					fades: "C",
					blackSound: "A",
					blackLevels: [bytes(Array(7).fill(106))],
					silencePicture: [bytes(Array(22).fill(45))],
				};
				Object.assign(observation, {
					ruleId: cinematic ? "VIDEO_BLACK" : "AUDIO_SILENCE",
					category: cinematic ? "VIDEO_DEFECT" : "AUDIO_DEFECT",
					streamIndex: cinematic ? 0 : 1,
					startSec: 0.1,
					endSec: 0.5,
				});
				for (const row of [input, output]) {
					const image = row.signalSummary.video[0],
						sound = row.signalSummary.audio[0];
					if (!image || !sound) throw new Error("missing signal fixture");
					Object.assign(image, { black: [window] });
					Object.assign(sound, { silence: [window] });
				}
				const setIntake = (version: number) => {
					Object.assign(input.signalSummary, {
						sceneSignature: { ...signature, version },
					});
					snapshot.measurementSha256 = verificationRequestSha256({
						provenance: input.provenance,
						structuralProbe: input.structuralProbe,
						signalSummary: input.signalSummary,
					});
				};
				comparison.basis = "MEASURED_SIGNALS";
				setIntake(2);
				Object.assign(output.signalSummary, { sceneSignature: { version: 2 } });
				expect(await read()).toBeNull();
				const summary = Object.assign(output.signalSummary, {
					sceneSignature: structuredClone(signature),
				});
				expect(await read()).not.toBeNull();
				if (cinematic)
					summary.sceneSignature.blackLevels = [bytes(Array(7).fill(82))];
				else
					summary.sceneSignature.silencePicture = [bytes(Array(20).fill(45))];
				expect(await read()).toBeNull();
				summary.sceneSignature = structuredClone(signature);
				if (mutation === "legacy intake signature") setIntake(1);
				else if (mutation === "missing output signature")
					Reflect.deleteProperty(summary, "sceneSignature");
				else summary.sceneSignature.version = 1;
				break;
			}
		}
		expect(await read()).toBeNull();
	});

	it("binds both reports and every review in a stable receipt without exposing review details", async () => {
		const t = pair();
		const initial = await t.read();
		expect(initial?.receipt).toMatch(/^[a-f0-9]{64}$/u);
		expect(await t.read()).toEqual(initial);
		expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "RepeatableRead",
		});
		expect(initial?.output).toEqual({
			id: outputId,
			organizationId,
			credentialId: destinationCredential,
			namespaceId: "https://s3.example.test",
			bucket: "private",
			key: t.output.objectKey,
			size: 1234,
			etag: '"file"',
			versionId: "v1",
			sha256: t.output.targetSha256,
		});
		let previous = initial?.receipt;
		for (const row of [t.input, t.output]) {
			const warning = row.findings[0];
			if (!warning) throw new Error("Missing fixture warning");
			warning.reviewedAt = new Date(warning.reviewedAt.getTime() + 1);
			const updated = await t.read();
			expect(updated).not.toBeNull();
			expect(updated?.receipt).not.toBe(previous);
			previous = updated?.receipt;
		}
	});
	it("revalidates the applied specification even without a preset revision bump", async () => {
		const t = pair(true);
		expect(await t.read()).not.toBeNull();
		const spec = t.output.preset?.spec;
		if (!spec) throw new Error("Missing fixture spec");
		spec.artifactConstraints = [{ ...requirement, expect: { eq: 21 } }];
		expect(await t.read()).toBeNull();
	});
	it("blocks inactive organizations, withdrawn credentials and newer full checks on either object", async () => {
		const t = pair();
		t.clock.active = false;
		expect(await t.read()).toBeNull();
		t.clock.active = true;
		t.credential.provider = "GCS_HMAC";
		expect(await t.read()).toBeNull();
		t.credential.provider = "GENERIC_S3";
		t.findFirst.mockResolvedValueOnce({ id: randomUUID() });
		expect(await t.read()).toBeNull();
		t.findFirst
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: randomUUID() });
		expect(await t.read()).toBeNull();
		for (const row of [t.input, t.output]) {
			expect(t.findFirst).toHaveBeenCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({
						organizationId,
						direction: row.direction,
						mode: "FULL",
						bucket: row.bucket,
						objectKey: row.objectKey,
						createdAt: { gte: row.createdAt },
						OR: [
							{ credentialId: row.credentialId },
							{ namespaceId: row.namespaceId },
						],
					}),
				}),
			);
		}
	});
	it("rejects other delivery paths, source overwrites and invalid links", async () => {
		for (const patch of [
			{ encodingJobId: randomUUID() },
			{ referenceQcJobId: randomUUID() },
			{ objectKey: "masters/input.mp4" },
			{ objectKey: "bitovp-file-qc-staging/part.mp4" },
			{ triggerKey: "remediation-validation:manual" },
			{ triggerKey: "file-qc-publication:abc" },
			{ createdAt: new Date(1050) },
		]) {
			const t = pair();
			Object.assign(t.output, patch);
			t.output.provenance.target.key = t.output.objectKey;
			t.output.requestHash = prepareFileQcJobData(
				organizationId,
				t.output,
			).requestHash;
			expect(await t.read()).toBeNull();
		}
	});
	it("requires a measured AVC/AAC MP4 and matching exact presentation clocks", async () => {
		for (const patch of [
			{ video: [{ index: 0, attachedPicture: false, codec: "hevc" }] },
			{ audio: [] },
			{ audio: [{ index: 1, codec: "opus" }] },
			{
				container: {
					formats: ["mov", "mp4"],
					mediaInfoFormat: "MPEG-4",
					formatProfile: "QuickTime",
				},
			},
			{
				container: {
					formats: ["mp4"],
					mediaInfoFormat: "3GPP",
					formatProfile: null,
				},
			},
			{
				container: {
					formats: ["matroska"],
					mediaInfoFormat: "MPEG-4",
					formatProfile: "Base Media",
				},
			},
		]) {
			const t = pair();
			Object.assign(t.output.structuralProbe, patch);
			expect(await t.read()).toBeNull();
		}
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 10000 }), async (shift) => {
				const t = pair();
				const timeline = t.output.structuralProbe.observedVideoTimeline;
				timeline.firstPts += shift;
				timeline.lastPts += shift;
				expect(await t.read()).toBeNull();
			}),
			{ numRuns: 30 },
		);
	});
	it.each([
		"input",
		"output",
	] as const)("fails closed on changes to %s eligibility", async (side) => {
		for (const change of [
			"tenant",
			"mode",
			"profile",
			"review",
			"counts",
			"algorithm",
			"unversioned",
			"weak tag",
			"request",
			"digest",
			"size",
			"measurements",
			"canceled",
			"future",
		]) {
			const t = pair(),
				row = t[side];
			switch (change) {
				case "tenant":
					row.organizationId = randomUUID();
					break;
				case "mode":
					Object.assign(row, { mode: "FAST_STRUCTURAL" });
					break;
				case "profile":
					row.qcProfile.revision++;
					break;
				case "review":
					Object.assign(row.findings[0] ?? {}, { reviewStatus: "OPEN" });
					break;
				case "counts":
					row.findingCounts.WARN++;
					break;
				case "algorithm":
					Object.assign(row.provenance.target, { algorithmVersion: "older" });
					break;
				case "unversioned":
					row.sourceIdentity.versionId = "null";
					break;
				case "weak tag":
					row.sourceIdentity.etag = 'W/"weak"';
					break;
				case "request":
					row.requestHash = "d".repeat(64);
					break;
				case "digest":
					row.targetSha256 = "d".repeat(64);
					break;
				case "size":
					row.targetBytes++;
					break;
				case "measurements":
					row.signalSummary.video = [];
					break;
				case "canceled":
					Object.assign(row, { cancelRequestedAt: new Date() });
					break;
				case "future":
					row.finishedAt = new Date(999999);
					break;
			}
			if (change === "unversioned" || change === "weak tag") {
				row.provenance.target.objectVersion = verificationRequestSha256(
					row.sourceIdentity,
				);
				row.requestHash = prepareFileQcJobData(organizationId, row).requestHash;
			}
			expect(await t.read(), change).toBeNull();
		}
	});
});
