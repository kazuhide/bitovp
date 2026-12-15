import { gzipSync } from "node:zlib";
import { verificationRequestSha256 } from "@bitovp/core";
import {
	fileQcPublicationTriggerKey,
	parseFileQcProfileSnapshot,
} from "@bitovp/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	context: vi.fn(),
	disabled: vi.fn(),
	getCredential: vi.fn(),
	browser: vi.fn(),
	head: vi.fn(),
	dispose: vi.fn(),
	createJob: vi.fn(),
	cancelJob: vi.fn(),
	reviewFinding: vi.fn(),
	updateProfile: vi.fn(),
	readThumbnail: vi.fn(),
	prisma: {
		$queryRaw: vi.fn(),
		preset: { findFirst: vi.fn() },
		qcProfile: { findUnique: vi.fn(), findMany: vi.fn() },
		fileQcJob: {
			findUnique: vi.fn(),
			findMany: vi.fn(),
			fields: { createdAt: "createdAt" },
		},
		fileQcFinding: { findFirst: vi.fn(), findMany: vi.fn() },
	},
}));

vi.mock("@/lib/server/context", () => ({ getServerContext: mocks.context }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: mocks.disabled,
}));
vi.mock("@/lib/server/storage", async (original) => ({
	...(await original<Record<string, unknown>>()),
	fileQcBrowserForCredentialId: mocks.browser,
}));
vi.mock("@/lib/server/file-qc-thumbnail", () => ({
	readFileQcThumbnail: mocks.readThumbnail,
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	createFileQcJob: mocks.createJob,
	requestFileQcCancellation: mocks.cancelJob,
	reviewFileQcFinding: mocks.reviewFinding,
	updateQcProfile: mocks.updateProfile,
}));

import { POST as cancel } from "./jobs/[id]/cancel/route";
import { PATCH as review } from "./jobs/[id]/findings/[findingId]/route";
import { GET as thumbnail } from "./jobs/[id]/findings/[findingId]/thumbnail/route";
import { GET as report } from "./jobs/[id]/report/route";
import { GET as detail } from "./jobs/[id]/route";
import { GET as list, POST as start } from "./jobs/route";
import { PATCH as updateProfile } from "./profiles/[id]/route";
import { GET as listProfiles } from "./profiles/route";

const org = "10000000-0000-4000-8000-000000000001";
const id = "10000000-0000-4000-8000-000000000002";
const credentialId = "10000000-0000-4000-8000-000000000003";
const requestKey = "10000000-0000-4000-8000-000000000004";
const findingId = "10000000-0000-4000-8000-000000000005";
const presetId = "10000000-0000-4000-8000-000000000006";
const profileId = "10000000-0000-4000-8000-000000000007";
const referenceQcJobId = "10000000-0000-4000-8000-000000000008";
const body = {
	credentialId,
	bucket: "fixture-bucket",
	objectKey: "検証/input.mov",
	requestKey,
};
const createdAt = new Date("2026-12-10T00:00:00Z");
const rows = {
	job: {
		id,
		status: "PENDING",
		direction: "INTAKE",
		verdict: null,
		bucket: body.bucket,
		objectKey: body.objectKey,
		progressPct: 0,
		encodingJobId: null,
		referenceQcJobId: null,
		createdAt,
		finishedAt: null,
		cancelRequestedAt: null,
	},
	finding: {
		id: findingId,
		ruleId: "audio-silent",
		category: "AUDIO_DEFECT",
		severity: "ERROR",
		ignoredByRegion: false,
		streamIndex: 2,
		startSec: 2,
		endSec: 9,
		durationSec: 7,
		startFrame: null,
		endFrame: null,
		timecodeStart: "00:00:02:00",
		timecodeEnd: "00:00:09:00",
		message: "No signal",
		measured: { level: "-inf" },
		expected: "Audio signal",
		evidenceThumbnailKey: "private-lease/path",
		reviewStatus: "OPEN",
		reviewNote: null,
		reviewedAt: null,
		reviewedBy: "private-audit-actor",
	},
};
const provenance = {
	target: {
		orgId: org,
		credentialId,
		namespaceId: "s3:aws",
		bucket: body.bucket,
		key: body.objectKey,
		objectVersion: "a".repeat(64),
		sha256: "b".repeat(64),
		profileDigest: "c".repeat(64),
		algorithmVersion: "file-qc-v1",
	},
	runtime: {
		ffmpegVersion: "9.1",
		ffprobeVersion: "9.1",
		mediaInfoVersion: "26.05",
	},
};
const fullJob = {
	...rows.job,
	status: "FINISHED",
	verdict: "FAIL",
	finishedAt: createdAt,
	structuralProbe: {
		container: { durationMs: 9000 },
		apiKey: "private-provider-key",
	},
	signalSummary: {
		artifactConstraintResults: [{ id: "duration", outcome: "unmeasuredFail" }],
	},
	profileSnapshot: { rules: { formatVersion: 1 } },
	recommendedActions: null,
	findingCounts: { ERROR: 1 },
	targetBytes: 2n ** 53n + 1n,
	provenance,
	error: null,
	leaseToken: "private-lease-token",
	findings: [
		rows.finding,
		{
			...rows.finding,
			id: credentialId,
			ruleId: "discard-this",
			ignoredByRegion: true,
		},
	],
};
const acquisition = {
	bytesTransferred: 512_000,
	requests: { head: 0, range: 3 },
	tools: { ffprobeVersion: "n8.1.3-fileqc4", mediaInfoVersion: "23.04" },
};
const inspectionIdentity = {
	size: 900_000,
	etag: '"inspected"',
	versionId: "fixture-v1",
};
const structuralJob = {
	...fullJob,
	mode: "FAST_STRUCTURAL",
	verdict: null,
	targetBytes: null,
	sourceIdentity: inspectionIdentity,
	acquisition,
	provenance: {
		mode: "FAST_STRUCTURAL",
		source: {
			orgId: org,
			credentialId,
			namespaceId: "s3:aws",
			bucket: body.bucket,
			key: body.objectKey,
			identity: inspectionIdentity,
		},
		runtime: acquisition.tools,
	},
	findings: [],
};
const publicationJobId = "10000000-0000-4000-8000-000000000009";
const stagingOwnerCredentialId = "10000000-0000-4000-8000-000000000010";
const publicationIntakeReportId = "10000000-0000-4000-8000-000000000011";
const ordinaryIntakeReportId = "10000000-0000-4000-8000-000000000012";
const detachedPublicationJobId = "10000000-0000-4000-8000-000000000013";
const publicationReferenceComparison = {
	status: "MATCHED",
	originalSeverity: "ERROR",
	effectiveSeverity: "INFO",
	matchedIntakeReportId: publicationIntakeReportId,
};
const stagingSource = {
	size: 1000,
	etag: '"fixture-private-etag"',
	versionId: "fixture-private-version",
};
const publicationJob = {
	...fullJob,
	direction: "OUTPUT",
	encodingJobId: publicationJobId,
	referenceQcJobId: publicationIntakeReportId,
	triggerKey: fileQcPublicationTriggerKey(
		publicationJobId,
		stagingSource,
		provenance.target.profileDigest,
	),
	bucket: "fixture-private-bucket",
	objectKey: "fixture-private-prefix/fixture-stage.mp4",
	sourceIdentity: stagingSource,
	findings: [
		...fullJob.findings,
		{
			...rows.finding,
			id: "10000000-0000-4000-8000-000000000014",
			ruleId: "AUDIO_SILENCE",
			severity: "INFO",
			message: "Known intake silence",
			measured: {
				...rows.finding.measured,
				referenceComparison: publicationReferenceComparison,
			},
		},
	],
	provenance: {
		...provenance,
		target: {
			...provenance.target,
			credentialId: stagingOwnerCredentialId,
			bucket: "fixture-private-bucket",
			key: "fixture-private-prefix/fixture-stage.mp4",
			objectVersion: "d".repeat(64),
		},
	},
};
let actor = "";
let sequence = 0;
function context(role: string, isImpersonating = false) {
	return {
		prisma: mocks.prisma,
		credentials: { get: mocks.getCredential },
		tenant: { actor, organizationId: org, role, isImpersonating },
	};
}
function req(path: string, method = "GET", data?: unknown) {
	return new Request(`http://test/api/file-qc/${path}`, {
		method,
		body: data === undefined ? undefined : JSON.stringify(data),
	});
}
const jobParams = () => ({ params: Promise.resolve({ id }) });
const findingParams = () => ({ params: Promise.resolve({ id, findingId }) });

beforeEach(() => {
	vi.resetAllMocks();
	actor = `user:fixture-${++sequence}`;
	mocks.context.mockResolvedValue(context("OPERATOR"));
	mocks.disabled.mockResolvedValue(null);
	mocks.head.mockResolvedValue({
		size: 1000,
		etag: '"strong-etag"',
		lastModified: "dropped",
	});
	mocks.browser.mockResolvedValue({
		provider: "AWS_S3",
		namespaceId: "s3:aws",
		browser: { headObject: mocks.head, dispose: mocks.dispose },
	});
	mocks.createJob.mockResolvedValue({ job: rows.job, replayed: false });
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(fullJob);
	mocks.prisma.fileQcFinding.findMany.mockResolvedValue(fullJob.findings);
});

afterEach(() => vi.unstubAllEnvs());

it("pins one server-resolved version and the normalized intake rules from the organization context", async () => {
	const response = await start(req("jobs", "POST", body));
	expect(response.status).toBe(201);
	expect(mocks.browser).toHaveBeenCalledWith(context("OPERATOR"), credentialId);
	expect(mocks.head).toHaveBeenCalledExactlyOnceWith({
		bucket: body.bucket,
		key: body.objectKey,
	});
	expect(mocks.dispose).toHaveBeenCalledOnce();
	expect(mocks.createJob).toHaveBeenCalledExactlyOnceWith(
		mocks.prisma,
		expect.objectContaining({
			credentialId,
			bucket: body.bucket,
			objectKey: body.objectKey,
			direction: "INTAKE",
			namespaceId: "s3:aws",
			triggerKey: `manual:${requestKey}`,
			sourceIdentity: expect.objectContaining({
				size: 1000,
				etag: '"strong-etag"',
			}),
			profileSnapshot: {
				formatVersion: 1,
				artifactConstraints: undefined,
				rules: {
					formatVersion: 1,
					standardProfile: "STANDARD_FULL_GUARD",
					ignoreRegions: { headSec: 0, tailSec: 0, explicitRanges: [] },
					rules: [],
				},
			},
		}),
	);
	expect(await response.json()).toMatchObject({
		id,
		status: "PENDING",
		verdict: null,
	});
});

it("opts into a structural inspection without changing the full request key", async () => {
	mocks.head.mockResolvedValueOnce(inspectionIdentity);
	mocks.createJob.mockResolvedValueOnce({
		job: { ...rows.job, mode: "FAST_STRUCTURAL", acquisition: null },
		replayed: false,
	});
	const response = await start(
		req("jobs", "POST", { ...body, mode: "FAST_STRUCTURAL" }),
	);
	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({
		id,
		status: "PENDING",
		mode: "FAST_STRUCTURAL",
		verdict: null,
		acquisition: null,
	});
	expect(mocks.createJob).toHaveBeenCalledExactlyOnceWith(
		mocks.prisma,
		expect.objectContaining({
			mode: "FAST_STRUCTURAL",
			triggerKey: `manual:${requestKey}`,
			sourceIdentity: expect.objectContaining(inspectionIdentity),
		}),
	);
	const legacy = await start(req("jobs", "POST", { ...body, mode: "FULL" }));
	expect(legacy.status).toBe(201);
	expect(await legacy.json()).not.toHaveProperty("acquisition");
	expect(mocks.createJob.mock.lastCall?.[1]).not.toHaveProperty("mode");
});

it("limits structural inspection admission to unlinked MOV or MP4 objects on S3", async () => {
	const fast = { ...body, mode: "FAST_STRUCTURAL" };
	for (const extra of [
		{ objectKey: "input.mxf" },
		{ encodingJobId: id },
		{ direction: "OUTPUT", referenceQcJobId },
		{ direction: "OUTPUT", presetId },
		{ qcProfileId: profileId },
		{ standardProfile: "STANDARD_FULL_GUARD" },
	]) {
		const refused = await start(req("jobs", "POST", { ...fast, ...extra }));
		expect(refused.status).toBe(400);
	}
	expect(mocks.browser).not.toHaveBeenCalled();

	mocks.browser.mockResolvedValueOnce({
		provider: "GCS",
		namespaceId: "gcs:test",
		browser: { headObject: mocks.head, dispose: mocks.dispose },
	});
	const unsupported = await start(req("jobs", "POST", fast));
	expect(unsupported.status).toBe(422);
	expect(mocks.dispose).toHaveBeenCalledOnce();
	expect(mocks.head).not.toHaveBeenCalled();
	expect(mocks.createJob).not.toHaveBeenCalled();

	mocks.browser.mockResolvedValueOnce({
		provider: "GENERIC_S3",
		namespaceId: "https://fixture.test",
		browser: { headObject: mocks.head, dispose: mocks.dispose },
	});
	const generic = await start(
		req("jobs", "POST", { ...fast, objectKey: "input.MP4" }),
	);
	expect(generic.status).toBe(201);
});

it("refuses a completed structural inspection as the intake reference for full QC", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce(structuralJob);
	const response = await start(
		req("jobs", "POST", { ...body, direction: "OUTPUT", referenceQcJobId }),
	);
	expect(response.status).toBe(409);
	expect(mocks.browser).not.toHaveBeenCalled();
	expect(mocks.createJob).not.toHaveBeenCalled();
});

it("applies dashboard selection before cursor pagination and preserves the missing-verdict group", async () => {
	const url =
		"jobs?ops=qc&opFilter=File+QC+intake&opResult=missing&opSample=only&opFrom=1735689600000&opTo=1735691400000&cursor=" +
		id;
	vi.stubEnv("GRAFANA_BITOVP_ORG_ID", "other");
	try {
		expect((await list(req(url))).status).toBe(403);
		vi.stubEnv("GRAFANA_BITOVP_ORG_ID", org);
		mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({ createdAt });
		mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([]);
		expect((await list(req(url))).status).toBe(200);
		expect(mocks.prisma.fileQcJob.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					AND: [
						{},
						expect.objectContaining({
							direction: "INTAKE",
							encodingJob: { is: { labels: { has: "test" } } },
							OR: expect.arrayContaining([
								{ finishedAt: null },
								{ verdict: null },
							]),
						}),
					],
					OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
				},
			}),
		);
	} finally {
		vi.unstubAllEnvs();
	}
});

it.each([
	"all",
	"missing",
])("withholds unobserved QC verdicts in the %s dashboard cohort", async (opResult) => {
	vi.stubEnv("GRAFANA_BITOVP_ORG_ID", org);
	const unobserved = [
		{ ...fullJob, status: "EVALUATING", verdict: "PASS" },
		{ ...fullJob, finishedAt: null },
		{ ...fullJob, finishedAt: new Date(createdAt.getTime() - 1) },
	];
	const valid = opResult === "all" ? [fullJob] : [];
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([
		...unobserved,
		...valid,
	]);
	const response = await list(
		req(
			`jobs?ops=qc&opFilter=File+QC+output&opResult=${opResult}&opSample=all&opFrom=1796850000000&opTo=1796980000000`,
		),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		items: [
			{ verdict: null },
			{ verdict: null },
			{ verdict: null },
			...valid.map(() => ({ verdict: "FAIL" })),
		],
	});
});

it("exposes the bounded acquisition on list, details and JSON without a publish certificate", async () => {
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([structuralJob]);
	const listed = await list(req("jobs?mode=FAST_STRUCTURAL"));
	expect(await listed.json()).toMatchObject({
		items: [{ id, mode: "FAST_STRUCTURAL", acquisition, verdict: null }],
	});
	expect(mocks.prisma.fileQcJob.findMany).toHaveBeenLastCalledWith(
		expect.objectContaining({
			where: { mode: "FAST_STRUCTURAL" },
		}),
	);
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([]);
	await list(req("jobs?mode=FULL"));
	expect(mocks.prisma.fileQcJob.findMany).toHaveBeenLastCalledWith(
		expect.objectContaining({
			where: { mode: "FULL" },
		}),
	);

	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(structuralJob);
	const inspected = await detail(req(`jobs/${id}`), jobParams());
	const json = await inspected.json();
	expect(json).toMatchObject({
		mode: "FAST_STRUCTURAL",
		acquisition,
		sourceIdentity: inspectionIdentity,
		verdict: null,
		targetBytes: null,
		findings: [],
		findingCounts: null,
		signalSummary: null,
		provenance: {
			mode: "FAST_STRUCTURAL",
			source: { key: body.objectKey, identity: inspectionIdentity },
			runtime: acquisition.tools,
		},
	});
	expect(json.provenance).not.toHaveProperty("target");
	const receipt = await report(
		req(`jobs/${id}/report?format=json`),
		jobParams(),
	);
	expect(receipt.status).toBe(200);
	expect(await receipt.json()).toMatchObject({ ...json, reportVersion: 1 });
	for (const format of ["pdf", "notice-ja", "notice-en"]) {
		const withheld = await report(
			req(`jobs/${id}/report?format=${format}`),
			jobParams(),
		);
		expect(withheld.status).toBe(409);
	}
});

it("refuses caller-supplied version or namespace, viewer writes and out-of-tenant credentials before any byte read", async () => {
	expect(
		(
			await start(
				req("jobs", "POST", {
					...body,
					namespaceId: "claimed",
					sourceIdentity: { etag: '"a"' },
				}),
			)
		).status,
	).toBe(400);
	mocks.context.mockResolvedValue(context("VIEWER"));
	expect((await start(req("jobs", "POST", body))).status).toBe(403);
	mocks.context.mockResolvedValue(context("OPERATOR", true));
	expect((await start(req("jobs", "POST", body))).status).toBe(403);
	mocks.context.mockResolvedValue(context("OPERATOR"));
	mocks.browser.mockResolvedValue(null);
	expect((await start(req("jobs", "POST", body))).status).toBe(404);
	expect(mocks.head).not.toHaveBeenCalled();
	expect(mocks.createJob).not.toHaveBeenCalled();
});

it("fails closed if the backend cannot bind an immutable object version", async () => {
	mocks.head.mockResolvedValue({ size: 1000, versionId: "null" });
	expect((await start(req("jobs", "POST", body))).status).toBe(422);
	expect(mocks.dispose).toHaveBeenCalledOnce();
	expect(mocks.createJob).not.toHaveBeenCalled();
});

it("seals a stored v2 specification with the required profile revision and finished intake reference", async () => {
	const constraint = {
		id: "length",
		path: "container.durationMs",
		requirement: "Delivery length",
		severity: "ERROR",
		expect: { gte: 500 },
		requireMeasured: true,
	};
	mocks.prisma.preset.findFirst.mockResolvedValue({
		id: presetId,
		revision: 8,
		spec: {
			formatVersion: 2,
			qcProfileId: profileId,
			constraints: [
				{ requirement: "Plan name", path: "name", expect: { eq: "Fixture" } },
			],
			artifactConstraints: [constraint],
		},
	});
	mocks.prisma.qcProfile.findUnique.mockResolvedValue({
		id: profileId,
		revision: 9,
		direction: "OUTPUT",
		rules: { formatVersion: 1, standardProfile: "STRICT_DUAL_FULL" },
	});
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		direction: "INTAKE",
		status: "FINISHED",
		provenance,
	});
	const data = { ...body, direction: "OUTPUT", presetId, referenceQcJobId };
	expect(
		(
			await start(
				req("jobs", "POST", {
					...data,
					standardProfile: "STANDARD_FULL_GUARD",
				}),
			)
		).status,
	).toBe(409);
	expect(mocks.head).not.toHaveBeenCalled();
	mocks.createJob.mockResolvedValue({ job: rows.job, replayed: true });
	expect((await start(req("jobs", "POST", data))).status).toBe(200);
	expect(mocks.createJob).toHaveBeenCalledWith(
		mocks.prisma,
		expect.objectContaining({
			presetId,
			presetRevision: 8,
			qcProfileId: profileId,
			qcProfileRevision: 9,
			referenceQcJobId,
			profileSnapshot: expect.objectContaining({
				rules: expect.objectContaining({ standardProfile: "STRICT_DUAL_FULL" }),
				artifactConstraints: [constraint],
			}),
		}),
	);
	expect(
		(
			await start(
				req("jobs", "POST", {
					...data,
					compareKnownIntakeFindings: true,
					referenceSnapshot: { target: provenance },
				}),
			)
		).status,
	).toBe(400);
	expect(
		(
			await start(
				req("jobs", "POST", {
					...data,
					compareKnownIntakeFindings: true,
				}),
			)
		).status,
	).toBe(200);
	expect(mocks.createJob).toHaveBeenLastCalledWith(
		mocks.prisma,
		expect.objectContaining({
			compareKnownIntakeFindings: true,
			referenceQcJobId,
		}),
	);
});

it("keeps list cursors tenant-scoped and honors the feature flag", async () => {
	mocks.disabled.mockResolvedValueOnce(new Response(null, { status: 404 }));
	expect((await list(req("jobs"))).status).toBe(404);
	expect(mocks.prisma.fileQcJob.findMany).not.toHaveBeenCalled();
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce(null);
	expect((await list(req(`jobs?cursor=${id}`))).status).toBe(404);
	expect(mocks.prisma.fileQcJob.findMany).not.toHaveBeenCalled();
	mocks.prisma.fileQcJob.findMany.mockResolvedValue([rows.job]);
	const res = await list(req("jobs?direction=INTAKE&status=PENDING&limit=3"));
	expect(await res.json()).toEqual({
		items: [{ ...rows.job, createdAt: createdAt.toISOString() }],
	});
	expect(mocks.prisma.fileQcJob.findMany).toHaveBeenCalledWith(
		expect.objectContaining({
			where: { direction: "INTAKE", status: "PENDING" },
			take: 4,
		}),
	);
});

const countedJob = {
	...fullJob,
	mode: "FULL",
	findingCounts: { FATAL: 0, ERROR: 1, WARN: 2, INFO: 4 },
};

it("summarizes the page in one organization-bound query without exposing evidence or notes", async () => {
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([
		countedJob,
		{ ...countedJob, id: referenceQcJobId, direction: "OUTPUT" },
		{ ...countedJob, id: publicationJobId },
	]);
	mocks.prisma.$queryRaw.mockResolvedValueOnce([
		{
			...rows.finding,
			qcJobId: id,
			ruleId: "AUDIO_SILENCE",
			reviewStatus: "CONFIRMED",
			confirmedIntentional: true,
			unmeasured: false,
		},
		{
			...rows.finding,
			qcJobId: referenceQcJobId,
			ruleId: "duration",
			category: "ARTIFACT_SPEC",
			unmeasured: true,
		},
	]);
	const response = await list(req("jobs?includeSummary=1&limit=2"));
	const { items } = await response.json();
	expect(items).toHaveLength(2);
	expect(items[0].queueSummary).toEqual({
		count: 3,
		ruleId: "AUDIO_SILENCE",
		category: "AUDIO_DEFECT",
		severity: "ERROR",
		startSec: 2,
		reviewStatus: "CONFIRMED",
		confirmedIntentional: true,
		unmeasured: false,
	});
	expect(items[1].queueSummary).toMatchObject({
		startSec: null,
		unmeasured: true,
		confirmedIntentional: false,
	});
	expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(1);
	const [sql, ids, organization] = mocks.prisma.$queryRaw.mock.calls[0] ?? [];
	expect(ids).toEqual([id, referenceQcJobId]);
	expect(organization).toBe(org);
	expect(sql.join("?")).toContain('f."organizationId" = ?::uuid');
	expect(sql.join("?")).toContain('NOT f."ignoredByRegion"');
	expect(sql.join("?")).toContain("ORDER BY f.severity DESC");
	expect(sql.join("?")).toContain("LIMIT 1");
});

it("omits summaries for unfinished reports, inspections and incomplete or empty counts", async () => {
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([
		{ ...countedJob, status: "EVALUATING" },
		{ ...countedJob, finishedAt: null },
		{ ...countedJob, mode: "FAST_STRUCTURAL" },
		{ ...countedJob, findingCounts: { ERROR: 1 } },
		{ ...countedJob, findingCounts: { FATAL: 0, ERROR: 0, WARN: 0, INFO: 2 } },
	]);
	const result = await list(req("jobs?includeSummary=1"));
	expect(result.status).toBe(200);
	expect(await result.text()).not.toContain("queueSummary");
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
});

it.each([
	["VIEWER", false, "jobs?includeSummary=1"],
	["OPERATOR", true, "jobs?includeSummary=1"],
	["OPERATOR", false, "jobs"],
] as const)("never adds findings outside an explicit operator request (%s, impersonation=%s)", async (role, impersonating, url) => {
	mocks.context.mockResolvedValueOnce(context(role, impersonating));
	mocks.prisma.fileQcJob.findMany.mockResolvedValueOnce([
		{ ...countedJob, triggerKey: publicationJob.triggerKey },
	]);
	const result = await list(req(url));
	const { items } = await result.json();
	expect(items[0]).not.toHaveProperty("queueSummary");
	if (role === "VIEWER" || impersonating) expect(items[0].objectKey).toBeNull();
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
});

const loudnessPoint = {
	atMs: 999,
	momentaryCentiLufs: -2450,
	shortTermCentiLufs: null,
	integratedCentiLufs: -2350,
};
const phasePoint = { atMs: 110, correlationMilli: 0 };
const seriesJob = {
	...fullJob,
	mode: "FULL",
	signalSummary: {
		completed: true,
		progress: { ended: true },
		processErrors: { count: 0 },
		durationMs: 9000,
		truncated: { samples: 0 },
		audio: [
			{
				track: { stream: 1, isDolbyE: true },
				loudnessSampleCount: 0,
				phaseSampleCount: 0,
			},
			{
				track: { stream: 7, isDolbyE: false },
				loudnessSampleCount: 1,
				phaseSampleCount: 1,
			},
		],
	},
};
const phaseRow = {
	metric: "STEREO_PHASE",
	intervalMs: 1000,
	samplesGzip: null,
	samplesJson: [{ ...phasePoint, extra: "not public" }],
};
const loudnessRow = {
	metric: "LOUDNESS",
	intervalMs: 1000,
	samplesGzip: gzipSync(JSON.stringify([loudnessPoint])),
	samplesJson: null,
};
const readSeries = (query = "series=audio&track=1") =>
	detail(req(`jobs/${id}?${query}`), jobParams());

const intake = { ...seriesJob, id: referenceQcJobId, organizationId: org };
const output = {
	id,
	organizationId: org,
	direction: "OUTPUT",
	mode: "FULL",
	status: "FINISHED",
	referenceQcJobId,
	referenceQcJob: intake,
};

it("reads the sole measured intake ordinal through its tenant-bound output, without source access", async () => {
	mocks.context.mockResolvedValue(context("VIEWER"));
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(output);
	mocks.prisma.$queryRaw.mockResolvedValue([loudnessRow, phaseRow]);
	const response = await readSeries("series=reference");
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({
		referenceQcJobId,
		tracks: [{ ordinal: 1, stream: 7 }],
		audio: {
			track: 1,
			streamIndex: 7,
			durationMs: 9000,
			partial: false,
			loudness: [loudnessPoint],
			phase: [phasePoint],
		},
	});
	expect(mocks.prisma.fileQcJob.findUnique).toHaveBeenCalledExactlyOnceWith({
		where: { id, organizationId: org },
		select: expect.objectContaining({
			referenceQcJob: {
				select: expect.objectContaining({ signalSummary: true }),
			},
		}),
	});
	expect(mocks.prisma.$queryRaw.mock.calls[0]).toEqual(
		expect.arrayContaining([org, referenceQcJobId, "a1"]),
	);
	expect(mocks.prisma.fileQcFinding.findMany).not.toHaveBeenCalled();
	expect(mocks.getCredential).not.toHaveBeenCalled();
	expect(mocks.browser).not.toHaveBeenCalled();
});

it("requires a choice among measured intake tracks and preserves partial evidence from that ordinal", async () => {
	const summary = intake.signalSummary;
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		...output,
		referenceQcJob: {
			...intake,
			signalSummary: {
				...summary,
				audio: [
					...summary.audio,
					{ ...summary.audio[1], track: { stream: 9, isDolbyE: false } },
				],
			},
		},
	});
	const tracks = [
		{ ordinal: 1, stream: 7 },
		{ ordinal: 2, stream: 9 },
	];
	expect(await (await readSeries("series=reference")).json()).toEqual({
		referenceQcJobId,
		tracks,
		audio: null,
	});
	for (const track of [0, 9])
		expect((await readSeries(`series=reference&track=${track}`)).status).toBe(
			404,
		);
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
	mocks.prisma.$queryRaw.mockResolvedValue([phaseRow]);
	expect(await (await readSeries("series=reference&track=2")).json()).toEqual({
		referenceQcJobId,
		tracks,
		audio: {
			track: 2,
			streamIndex: 9,
			durationMs: 9000,
			partial: true,
			loudness: [],
			phase: [phasePoint],
		},
	});
	expect(mocks.prisma.$queryRaw.mock.calls[0]).toEqual(
		expect.arrayContaining([org, referenceQcJobId, "a2"]),
	);
});

it("accepts only an authorized reference selection without client-supplied job IDs", async () => {
	for (const suffix of [
		"&series=audio",
		"&track=0&track=1",
		"&track=01",
		"&track=-1",
		"&track=128",
		"&track=",
		`&findingCursor=${findingId}`,
		`&referenceQcJobId=${id}`,
	]) {
		expect((await readSeries(`series=reference${suffix}`)).status).toBe(400);
	}
	mocks.context.mockResolvedValueOnce({ ...context("VIEWER"), tenant: null });
	expect((await readSeries("series=reference")).status).toBe(403);
	mocks.disabled.mockResolvedValueOnce(new Response(null, { status: 404 }));
	expect((await readSeries("series=reference")).status).toBe(404);
	expect(mocks.prisma.fileQcJob.findUnique).not.toHaveBeenCalled();
});

it("requires an intact same-tenant full output-to-intake link and visibility of both reports", async () => {
	for (const job of [
		null,
		{ ...output, referenceQcJobId: null },
		{ ...output, referenceQcJob: null },
		{ ...output, referenceQcJobId: ordinaryIntakeReportId },
		{ ...output, direction: "INTAKE" },
		{ ...output, referenceQcJob: { ...intake, direction: "OUTPUT" } },
		...[
			{ status: "ANALYZING" },
			{ mode: "FAST_STRUCTURAL" },
			{ organizationId: credentialId },
			{ triggerKey: publicationJob.triggerKey },
		].flatMap((change) => [
			{ ...output, ...change },
			{ ...output, referenceQcJob: { ...intake, ...change } },
		]),
	]) {
		for (const auth of [context("VIEWER"), context("ADMIN", true)]) {
			mocks.context.mockResolvedValueOnce(auth);
			mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce(job);
			expect((await readSeries("series=reference")).status).toBe(404);
		}
	}
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
});

it("rejects an ambiguous intake inventory and missing measurements", async () => {
	const summary = intake.signalSummary;
	const [excluded, measured] = summary.audio;
	for (const audio of [
		[],
		[excluded],
		[measured, measured],
		[measured, null],
		[{ ...measured, loudnessSampleCount: 0, phaseSampleCount: 0 }],
	]) {
		mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
			...output,
			referenceQcJob: { ...intake, signalSummary: { ...summary, audio } },
		});
		expect((await readSeries("series=reference")).status).toBe(404);
	}
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(output);
	mocks.prisma.$queryRaw.mockResolvedValueOnce([]);
	expect((await readSeries("series=reference")).status).toBe(404);
	mocks.prisma.$queryRaw.mockResolvedValueOnce([
		{
			...loudnessRow,
			samplesGzip: null,
			samplesJson: [
				{
					atMs: 999,
					momentaryCentiLufs: null,
					shortTermCentiLufs: null,
					integratedCentiLufs: null,
				},
			],
		},
	]);
	expect((await readSeries("series=reference")).status).toBe(404);
});

it("reads one audio ordinal under the tenant and retains independent clocks, null and zero", async () => {
	mocks.context.mockResolvedValue(context("VIEWER"));
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(seriesJob);
	mocks.prisma.$queryRaw.mockResolvedValue([phaseRow, loudnessRow]);
	const response = await readSeries();
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({
		track: 1,
		streamIndex: 7,
		durationMs: 9000,
		partial: false,
		loudness: [loudnessPoint],
		phase: [phasePoint],
	});
	expect(mocks.prisma.$queryRaw.mock.calls[0]).toEqual(
		expect.arrayContaining([org, id, "a1"]),
	);
	expect(mocks.prisma.fileQcJob.findUnique).toHaveBeenCalledWith({
		where: { id, organizationId: org },
		select: {
			id: true,
			mode: true,
			status: true,
			triggerKey: true,
			signalSummary: true,
		},
	});
	expect(mocks.prisma.fileQcFinding.findMany).not.toHaveBeenCalled();
	expect(mocks.getCredential).not.toHaveBeenCalled();
});

it("reflects the full output scan override only for finished remediation validations without exposing its trigger", async () => {
	for (const [direction, triggerKey, full] of [
		["INTAKE", "remediation-validation:private", false],
		["OUTPUT", "ordinary", false],
		["OUTPUT", "remediation-validation:private", true],
	] as const) {
		mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
			...seriesJob,
			status: "FINISHED",
			direction,
			triggerKey,
		});
		const result = await detail(req(`jobs/${id}`), jobParams());
		expect(result.status).toBe(200);
		const job = await result.json();
		expect(job.fullRemediationScan).toBe(full ? true : undefined);
		expect(job).not.toHaveProperty("triggerKey");
	}
});

it("does not fetch series with normal details, invalid parameters, or unavailable reports", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(seriesJob);
	expect((await detail(req(`jobs/${id}`), jobParams())).status).toBe(200);
	for (const query of [
		"track=1",
		"series=audio&track=1&track=0",
		"series=audio&series=other",
		"series=audio&track=-1",
		"series=audio&track=128",
		"series=audio&track=1.0",
		"series=audio&track=01",
		"series=audio&track=",
		"series=video",
		`series=audio&findingCursor=${findingId}`,
	])
		expect((await readSeries(query)).status).toBe(400);
	expect((await readSeries("series=audio")).status).toBe(404);
	expect((await readSeries("series=audio&track=2")).status).toBe(404);
	for (const job of [
		null,
		{ ...seriesJob, status: "ANALYZING" },
		{ ...seriesJob, mode: "FAST_STRUCTURAL" },
	]) {
		mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce(job);
		expect((await readSeries()).status).toBe(404);
	}
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		...seriesJob,
		triggerKey: publicationJob.triggerKey,
	});
	for (const auth of [context("VIEWER"), context("ADMIN", true)]) {
		mocks.context.mockResolvedValue(auth);
		expect((await readSeries()).status).toBe(404);
	}
	mocks.disabled.mockResolvedValueOnce(new Response(null, { status: 404 }));
	expect((await readSeries()).status).toBe(404);
	expect(mocks.prisma.$queryRaw).not.toHaveBeenCalled();
});

it("withholds damaged or oversized observations without discarding another metric", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(seriesJob);
	for (const row of [
		{
			...loudnessRow,
			samplesGzip: gzipSync(
				" ".repeat(3 * 1024 * 1024) + JSON.stringify([loudnessPoint]),
			),
		},
		{ ...loudnessRow, samplesGzip: Buffer.from("not gzip") },
		{ ...loudnessRow, samplesGzip: gzipSync("[") },
		{ ...loudnessRow, intervalMs: 30 },
		{
			...loudnessRow,
			samplesGzip: null,
			samplesJson: [{ ...loudnessPoint, atMs: -1 }],
		},
		{
			...loudnessRow,
			samplesGzip: null,
			samplesJson: [{ ...loudnessPoint, momentaryCentiLufs: "-24" }],
		},
		{
			...loudnessRow,
			samplesGzip: null,
			samplesJson: [loudnessPoint, loudnessPoint],
		},
	]) {
		mocks.prisma.$queryRaw.mockResolvedValueOnce([row, phaseRow]);
		expect(await (await readSeries()).json()).toMatchObject({
			partial: true,
			loudness: [],
			phase: [phasePoint],
		});
	}
	mocks.prisma.$queryRaw.mockResolvedValueOnce([]);
	expect(await (await readSeries()).json()).toMatchObject({
		partial: true,
		loudness: [],
		phase: [],
	});
});

it("flags incomplete scans, omitted observations and invalid phase evidence", async () => {
	mocks.prisma.$queryRaw.mockResolvedValue([loudnessRow, phaseRow]);
	for (const metadata of [
		{ completed: false },
		{ progress: { ended: false } },
		{ progress: undefined },
		{ processErrors: { count: 1 } },
		{ processErrors: undefined },
		{ truncated: { samples: 2 } },
	]) {
		mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
			...seriesJob,
			signalSummary: { ...seriesJob.signalSummary, ...metadata },
		});
		expect(await (await readSeries()).json()).toMatchObject({
			partial: true,
			loudness: [loudnessPoint],
			phase: [phasePoint],
		});
	}
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(seriesJob);
	mocks.prisma.$queryRaw.mockResolvedValueOnce([
		loudnessRow,
		{ ...phaseRow, samplesJson: [{ ...phasePoint, correlationMilli: 1001 }] },
	]);
	expect(await (await readSeries()).json()).toMatchObject({
		partial: true,
		loudness: [loudnessPoint],
		phase: [],
	});
});

it("preserves gaps without inventing observations and rejects repeated time buckets", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		...seriesJob,
		signalSummary: {
			...seriesJob.signalSummary,
			audio: [
				{
					track: { stream: 5, isDolbyE: false },
					loudnessSampleCount: 0,
					phaseSampleCount: 2,
				},
			],
		},
	});
	for (const atMs of [2110, 900, 100]) {
		const samplesJson = [phasePoint, { ...phasePoint, atMs }];
		mocks.prisma.$queryRaw.mockResolvedValueOnce([
			{ ...phaseRow, samplesJson },
		]);
		expect(await (await readSeries("series=audio")).json()).toMatchObject({
			track: 0,
			streamIndex: 5,
			partial: true,
			loudness: [],
			phase: atMs === 2110 ? samplesJson : [],
		});
	}
});

it("keeps provenance bound and out-of-range bytes exact while redacting private report fields", async () => {
	const response = await detail(req(`jobs/${id}`), jobParams());
	const wire = await response.text();
	const parsed = JSON.parse(wire);
	expect(response.status).toBe(200);
	expect(parsed).toMatchObject({
		provenance,
		signalSummary: fullJob.signalSummary,
		targetBytes: "9007199254740993",
		findings: [{ hasEvidenceThumbnail: true }, { ignoredByRegion: true }],
	});
	expect(wire).not.toMatch(
		/private-lease|private-audit-actor|private-provider-key/u,
	);
});

it.each([
	{
		provider: "AWS_S3",
		config: { region: "us-east-1" },
		namespaceId: "s3:aws",
		canPreview: true,
	},
	{
		provider: "GENERIC_S3",
		config: { host: "objects.example.invalid", port: 9000, ssl: true },
		namespaceId: "https://objects.example.invalid:9000",
		canPreview: true,
	},
	{
		provider: "GENERIC_S3",
		config: {
			host: "objects.example.invalid",
			port: 9000,
			ssl: false,
			accessStyle: "VIRTUAL_HOSTED",
		},
		namespaceId: "http://objects.example.invalid:9000",
		bucket: "media.100.101.102.103",
		canPreview: true,
	},
	{
		provider: "GENERIC_S3",
		config: {
			host: "objects.example.invalid",
			port: 9000,
			ssl: true,
			accessStyle: "VIRTUAL_HOSTED",
		},
		namespaceId: "https://objects.example.invalid:9000",
		canPreview: false,
	},
	{
		provider: "GENERIC_S3",
		config: {
			host: "objects.example.invalid",
			port: 9000,
			ssl: true,
			accessStyle: "VIRTUAL_HOSTED",
		},
		namespaceId: "https://objects.example.invalid:9000",
		bucketHostnameAllowed: true,
		canPreview: true,
	},
	{
		provider: "GENERIC_S3",
		config: { host: "archived.example.invalid", port: 9000, ssl: true },
		namespaceId: "https://archived.example.invalid:9000",
		canPreview: false,
	},
	{
		provider: "AZURE_BLOB",
		config: { accountName: "fixture" },
		namespaceId: "https://fixture.blob.core.windows.net",
		canPreview: false,
	},
	{
		provider: "GENERIC_S3",
		config: { host: "replacement.example.invalid", ssl: true },
		namespaceId: "https://objects.example.invalid",
		canPreview: false,
	},
])("offers interval playback only for the matched pinned storage ($provider, $namespaceId)", async ({
	provider,
	config,
	namespaceId,
	canPreview,
	bucket = body.bucket,
	bucketHostnameAllowed,
}) => {
	const hosts = ["objects.example.invalid", "replacement.example.invalid"];
	if (bucketHostnameAllowed) hosts.push(`${bucket}.objects.example.invalid`);
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", hosts.join(","));
	const operator = context("OPERATOR");
	const now = Date.now();
	mocks.context.mockResolvedValue({
		...operator,
		tenant: {
			...operator.tenant,
			payload: {
				mode: "users",
				iat: now - 1000,
				abs: now + 300_000,
				exp: now + 300_000,
				sessionGeneration: 1,
			},
		},
	});
	mocks.getCredential.mockResolvedValue({
		provider,
		organizationId: org,
		config,
	});
	const profileSnapshot = {
		formatVersion: 1,
		rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
	};
	const key = "fixture.mp4";
	const target = {
		...provenance.target,
		namespaceId,
		bucket,
		key,
		objectVersion: verificationRequestSha256(inspectionIdentity),
		profileDigest: parseFileQcProfileSnapshot(profileSnapshot).profileDigest,
	};
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		...fullJob,
		mode: "FULL",
		credentialId,
		namespaceId,
		bucket,
		objectKey: key,
		sourceIdentity: inspectionIdentity,
		targetBytes: BigInt(inspectionIdentity.size),
		targetSha256: target.sha256,
		profileSnapshot,
		provenance: { ...provenance, target },
		structuralProbe: {
			container: { formats: ["mov", "mp4"], startMs: 0, durationMs: 12000 },
			video: [
				{
					index: 0,
					codec: "h264",
					attachedPicture: false,
					startMs: 0,
					durationMs: 12000,
				},
			],
		},
	});
	mocks.prisma.fileQcFinding.findMany.mockResolvedValue([
		{ ...rows.finding, streamIndex: 0 },
	]);
	const response = await detail(req(`jobs/${id}`), jobParams());
	expect(response.status).toBe(200);
	const report = await response.json();
	expect(report).toMatchObject({
		status: "FINISHED",
		provenance: { target: { objectVersion: target.objectVersion } },
		findings: [{ streamIndex: 0 }],
	});
	expect(report.canPreviewFindings).toBe(canPreview ? true : undefined);
	expect(mocks.getCredential).toHaveBeenCalledExactlyOnceWith(credentialId);
	expect(mocks.browser).not.toHaveBeenCalled();
});

it("offers comparison authoring only to operators with a pinned full intake report", async () => {
	const profileSnapshot = {
		formatVersion: 1,
		rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
	};
	const pinned = {
		...fullJob,
		mode: "FULL",
		credentialId,
		namespaceId: provenance.target.namespaceId,
		sourceIdentity: inspectionIdentity,
		profileSnapshot,
		targetSha256: provenance.target.sha256,
		targetBytes: BigInt(inspectionIdentity.size),
		provenance: {
			...provenance,
			target: {
				...provenance.target,
				objectVersion: verificationRequestSha256(inspectionIdentity),
				profileDigest:
					parseFileQcProfileSnapshot(profileSnapshot).profileDigest,
			},
		},
	};
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(pinned);
	const get = () => detail(req(`jobs/${id}`), jobParams());
	expect(await (await get()).json()).toMatchObject({
		intentionalIntake: { hasConfirmedFindings: false },
	});
	mocks.prisma.fileQcFinding.findFirst.mockResolvedValueOnce({ id: findingId });
	expect(await (await get()).json()).toMatchObject({
		intentionalIntake: { hasConfirmedFindings: true },
	});
	expect(mocks.prisma.fileQcFinding.findFirst).toHaveBeenLastCalledWith({
		where: { qcJobId: id, organizationId: org, confirmedIntentional: true },
		select: { id: true },
	});
	mocks.prisma.fileQcFinding.findFirst.mockClear();
	for (const tenant of [context("VIEWER"), context("OPERATOR", true)]) {
		mocks.context.mockResolvedValueOnce(tenant);
		expect(await (await get()).json()).not.toHaveProperty("intentionalIntake");
	}
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
		...pinned,
		sourceIdentity: { ...inspectionIdentity, versionId: "replacement" },
	});
	expect(await (await get()).json()).not.toHaveProperty("intentionalIntake");
	expect(mocks.prisma.fileQcFinding.findFirst).not.toHaveBeenCalled();
});

it("lets a Viewer list, read and export publication QC without revealing private staging storage or its intake link", async () => {
	mocks.context.mockResolvedValue(context("VIEWER"));
	mocks.prisma.fileQcJob.findMany.mockResolvedValue([
		publicationJob,
		{ ...publicationJob, id: detachedPublicationJobId, encodingJobId: null },
		{
			...fullJob,
			direction: "OUTPUT",
			referenceQcJobId: ordinaryIntakeReportId,
		},
	]);
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(publicationJob);
	mocks.prisma.fileQcFinding.findMany.mockResolvedValue(
		publicationJob.findings,
	);
	const listResponse = await list(req("jobs"));
	expect(listResponse.status).toBe(200);
	expect.soft(await listResponse.json()).toMatchObject({
		items: [
			{
				id,
				encodingJobId: publicationJobId,
				referenceQcJobId: null,
				bucket: null,
				objectKey: null,
				verdict: "FAIL",
			},
			{
				id: detachedPublicationJobId,
				encodingJobId: null,
				referenceQcJobId: null,
			},
			{
				bucket: body.bucket,
				objectKey: body.objectKey,
				referenceQcJobId: ordinaryIntakeReportId,
			},
		],
	});
	const detailResponse = await detail(req(`jobs/${id}`), jobParams());
	const jsonResponse = await report(
		req(`jobs/${id}/report?format=json`),
		jobParams(),
	);
	const safeProvenance = {
		target: {
			sha256: provenance.target.sha256,
			profileDigest: provenance.target.profileDigest,
			algorithmVersion: provenance.target.algorithmVersion,
		},
		runtime: provenance.runtime,
	};
	for (const response of [detailResponse, jsonResponse]) {
		expect(response.status).toBe(200);
		const wire = await response.text();
		expect.soft(JSON.parse(wire)).toMatchObject({
			bucket: null,
			objectKey: null,
			sourceIdentity: null,
			referenceQcJobId: null,
			provenance: safeProvenance,
			structuralProbe: { container: { durationMs: 9000 } },
			signalSummary: fullJob.signalSummary,
			findings: [
				{ hasEvidenceThumbnail: true },
				{ ignoredByRegion: true },
				{
					measured: {
						level: "-inf",
						referenceComparison: {
							...publicationReferenceComparison,
							matchedIntakeReportId: null,
						},
					},
				},
			],
		});
		expect(JSON.parse(wire).provenance).toEqual(safeProvenance);
		for (const secret of [
			publicationJob.bucket,
			publicationJob.objectKey,
			publicationIntakeReportId,
			stagingOwnerCredentialId,
			stagingSource.etag,
			stagingSource.versionId,
			publicationJob.provenance.target.objectVersion,
			publicationJob.triggerKey,
		])
			expect(wire).not.toContain(secret);
	}
	for (const format of ["notice-en", "notice-ja", "pdf"]) {
		const response = await report(
			req(`jobs/${id}/report?format=${format}`),
			jobParams(),
		);
		expect(response.status).toBe(200);
		let text = await response.text();
		if (format === "pdf") {
			text = Array.from(text.matchAll(/<([a-f\d]+)> Tj/giu), ([, hex]) =>
				Buffer.from(hex ?? "", "hex")
					.swap16()
					.toString("utf16le"),
			).join(" ");
		}
		expect(text).toContain("No signal");
		expect(text).not.toMatch(
			/fixture-private|fixture-stage|credentialId|objectVersion/u,
		);
		expect(text).not.toContain(publicationIntakeReportId);
	}
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
		...fullJob,
		direction: "OUTPUT",
		referenceQcJobId: ordinaryIntakeReportId,
	});
	expect(
		await (await detail(req(`jobs/${id}`), jobParams())).json(),
	).toMatchObject({
		referenceQcJobId: ordinaryIntakeReportId,
	});
});

it("retains private publication proof for an Operator with an active organization session", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(publicationJob);
	mocks.prisma.fileQcFinding.findMany.mockResolvedValue(
		publicationJob.findings,
	);
	for (const response of [
		await detail(req(`jobs/${id}`), jobParams()),
		await report(req(`jobs/${id}/report?format=json`), jobParams()),
	]) {
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			bucket: publicationJob.bucket,
			objectKey: publicationJob.objectKey,
			provenance: publicationJob.provenance,
			sourceIdentity: stagingSource,
			referenceQcJobId: publicationIntakeReportId,
			findings: [
				{ hasEvidenceThumbnail: true },
				{ ignoredByRegion: true },
				{ measured: { referenceComparison: publicationReferenceComparison } },
			],
		});
	}
	mocks.context.mockResolvedValue(context("ADMIN", true));
	const impersonated = await detail(req(`jobs/${id}`), jobParams());
	expect(await impersonated.json()).toMatchObject({
		bucket: null,
		objectKey: null,
		sourceIdentity: null,
		referenceQcJobId: null,
	});
});

it("propagates scoped cancel and conditional audited review without caller-supplied attribution", async () => {
	mocks.cancelJob.mockResolvedValue({
		...rows.job,
		status: "CANCELED",
		cancelRequestedAt: createdAt,
	});
	const response = await cancel(req(`jobs/${id}/cancel`, "POST"), jobParams());
	expect(await response.json()).toMatchObject({ status: "CANCELED" });
	expect(mocks.cancelJob).toHaveBeenCalledExactlyOnceWith(mocks.prisma, id);
	const path = `jobs/${id}/findings/${findingId}`;
	const change = {
		reviewStatus: "WAIVED",
		expectedReviewedAt: null,
		reviewNote: "Accepted exception",
	};
	expect(
		(
			await review(
				req(path, "PATCH", { ...change, reviewNote: "  " }),
				findingParams(),
			)
		).status,
	).toBe(400);
	expect(
		(
			await review(
				req(path, "PATCH", { ...change, actor: "forged" }),
				findingParams(),
			)
		).status,
	).toBe(400);
	mocks.reviewFinding.mockResolvedValue({
		...rows.finding,
		reviewStatus: "WAIVED",
		reviewedAt: createdAt,
	});
	expect(
		(await review(req(path, "PATCH", change), findingParams())).status,
	).toBe(200);
	expect(mocks.reviewFinding).toHaveBeenCalledExactlyOnceWith(
		mocks.prisma,
		id,
		findingId,
		{
			actor,
			reviewStatus: "WAIVED",
			reason: "Accepted exception",
			expectedReviewedAt: null,
		},
	);
	mocks.reviewFinding.mockResolvedValue(null);
	mocks.prisma.fileQcFinding.findFirst.mockResolvedValue({ id: findingId });
	expect(
		(await review(req(path, "PATCH", change), findingParams())).status,
	).toBe(409);
});

it("forwards an explicit intentional confirmation with the authenticated reviewer and a reason", async () => {
	const path = `jobs/${id}/findings/${findingId}`;
	const change = {
		reviewStatus: "CONFIRMED",
		expectedReviewedAt: null,
		reviewNote: "Intentional silence during the slate",
		confirmedIntentional: true,
	};
	expect(
		(
			await review(
				req(path, "PATCH", { ...change, reviewNote: undefined }),
				findingParams(),
			)
		).status,
	).toBe(400);
	expect(
		(
			await review(
				req(path, "PATCH", { ...change, reviewStatus: "WAIVED" }),
				findingParams(),
			)
		).status,
	).toBe(400);
	expect(mocks.reviewFinding).not.toHaveBeenCalled();
	mocks.reviewFinding.mockResolvedValue({
		...rows.finding,
		reviewStatus: "CONFIRMED",
		confirmedIntentional: true,
		reviewedAt: createdAt,
	});
	const response = await review(req(path, "PATCH", change), findingParams());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ confirmedIntentional: true });
	expect(mocks.reviewFinding).toHaveBeenCalledExactlyOnceWith(
		mocks.prisma,
		id,
		findingId,
		{
			actor,
			reviewStatus: "CONFIRMED",
			confirmedIntentional: true,
			reason: change.reviewNote,
			expectedReviewedAt: null,
		},
	);
});

it("allows selecting built-in/custom profiles and reserves CAS edits for the organization administrator", async () => {
	mocks.prisma.qcProfile.findMany.mockResolvedValue([]);
	expect(await (await listProfiles(req("profiles"))).json()).toEqual({
		standards: [
			"STANDARD_FULL_GUARD",
			"OUTPUT_FOCUSED",
			"STRICT_DUAL_FULL",
			"FULL_SIGNAL_REVIEW",
		],
		items: [],
	});
	const path = `profiles/${id}`;
	const patch = { expectedRevision: 3, name: "Custom review" };
	expect(
		(await updateProfile(req(path, "PATCH", patch), jobParams())).status,
	).toBe(403);
	expect(mocks.updateProfile).not.toHaveBeenCalled();
	mocks.context.mockResolvedValue(context("ADMIN"));
	mocks.prisma.qcProfile.findUnique.mockResolvedValue({ id });
	mocks.updateProfile.mockResolvedValue(null);
	expect(
		(await updateProfile(req(path, "PATCH", patch), jobParams())).status,
	).toBe(409);
	expect(mocks.updateProfile).toHaveBeenCalledWith(mocks.prisma, id, patch);
});

it("downloads completed JSON, PDF and localized draft formats without releasing ignored findings to the draft", async () => {
	const json = await report(req(`jobs/${id}/report?format=json`), jobParams());
	expect(json.headers.get("content-disposition")).toContain(".json");
	expect(await json.json()).toMatchObject({
		reportVersion: 1,
		provenance,
		findings: expect.any(Array),
	});
	const pdf = await report(req(`jobs/${id}/report?format=pdf`), jobParams());
	expect(pdf.headers.get("content-type")).toBe("application/pdf");
	const bytes = Buffer.from(await pdf.arrayBuffer());
	expect(bytes.subarray(0, 8).toString()).toBe("%PDF-1.4");
	const notice = await report(
		req(`jobs/${id}/report?format=notice-ja`),
		jobParams(),
	);
	const text = await notice.text();
	expect(text).toContain("納品ファイルの QC 結果");
	expect(text).toContain("以下の点をご確認ください。");
	expect(text).toContain("[エラー] audio-silent");
	expect(text).toContain("基準値  Audio signal");
	expect(text).toContain("00:00:02:00");
	expect(text).toContain("No signal");
	expect(text).not.toMatch(/discard-this|private-lease|fixture-bucket/u);
	const english = await report(
		req(`jobs/${id}/report?format=notice-en`),
		jobParams(),
	);
	expect(await english.text()).toContain("Subject: Delivery file QC findings");
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
		...fullJob,
		status: "ANALYZING",
	});
	expect(
		(await report(req(`jobs/${id}/report?format=json`), jobParams())).status,
	).toBe(409);
});

it("names built-in findings in Japanese drafts and keeps custom rules distinct", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValueOnce({
		...fullJob,
		findings: [
			{ ...rows.finding, ruleId: "AUDIO_SILENCE" },
			{
				...rows.finding,
				id: credentialId,
				category: "ARTIFACT_SPEC",
				ruleId: "VIDEO_BLACK",
			},
		],
	});
	const draft = await report(
		req(`jobs/${id}/report?format=notice-ja`),
		jobParams(),
	);
	const text = await draft.text();
	expect(text).toContain("[エラー] 無音区間（AUDIO_SILENCE）");
	expect(text).toContain("[エラー] VIDEO_BLACK");
	expect(text).not.toContain("黒画面");
});

it("looks up thumbnails by job and finding and serves only the authorized organization bytes", async () => {
	const path = `jobs/${id}/findings/${findingId}/thumbnail`;
	mocks.context.mockResolvedValue(context("VIEWER", true));
	expect((await thumbnail(req(path), findingParams())).status).toBe(403);
	mocks.context.mockResolvedValue(context("VIEWER"));
	mocks.prisma.fileQcFinding.findFirst.mockResolvedValueOnce(null);
	expect((await thumbnail(req(path), findingParams())).status).toBe(404);
	expect(mocks.readThumbnail).not.toHaveBeenCalled();
	mocks.prisma.fileQcFinding.findFirst.mockResolvedValueOnce({
		evidenceThumbnailKey: "lease/finding.jpg",
	});
	mocks.readThumbnail.mockResolvedValueOnce({
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
	});
	const response = await thumbnail(req(path), findingParams());
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("private, no-store");
	expect(response.headers.get("content-type")).toBe("image/jpeg");
	expect(mocks.prisma.fileQcFinding.findFirst).toHaveBeenCalledWith(
		expect.objectContaining({
			where: { id: findingId, qcJobId: id, qcJob: { status: "FINISHED" } },
		}),
	);
	expect(mocks.readThumbnail).toHaveBeenCalledExactlyOnceWith(
		org,
		id,
		findingId,
		"lease/finding.jpg",
	);
});

it("continues an inspection only for its scoped, unchanged storage identity", async () => {
	const submit = () =>
		start(req("jobs", "POST", { ...body, fromInspectionId: id }));
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(structuralJob);
	mocks.head.mockResolvedValue({
		...inspectionIdentity,
		versionId: "replaced",
	});
	expect((await submit()).status).toBe(409);
	expect(mocks.createJob).not.toHaveBeenCalled();
	expect(mocks.prisma.fileQcJob.findUnique).toHaveBeenCalledWith({
		where: {
			id,
			organizationId: org,
			credentialId,
			namespaceId: "s3:aws",
			bucket: body.bucket,
			objectKey: body.objectKey,
			status: "FINISHED",
			mode: "FAST_STRUCTURAL",
		},
		select: { sourceIdentity: true },
	});
	mocks.head.mockResolvedValue(inspectionIdentity);
	expect((await submit()).status).toBe(201);
	expect(mocks.createJob).toHaveBeenCalledOnce();
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(null);
	expect((await submit()).status).toBe(409);
	expect(mocks.createJob).toHaveBeenCalledOnce();
});

it("accepts the same strong ETag when S3 returns the null version sentinel", async () => {
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue({
		sourceIdentity: { size: 1000, etag: '"strong-etag"' },
	});
	mocks.head.mockResolvedValue({
		size: 1000,
		etag: '"strong-etag"',
		versionId: "null",
	});
	expect(
		(await start(req("jobs", "POST", { ...body, fromInspectionId: id })))
			.status,
	).toBe(201);
});

it("can inspect a version without enqueueing QC, then refuses an object replaced after that preview", async () => {
	mocks.head.mockResolvedValue(inspectionIdentity);
	const preview = await start(
		req("jobs", "POST", { ...body, checkVersionOnly: true }),
	);
	expect(preview.status).toBe(200);
	const receipt = await preview.json();
	expect(receipt).toEqual({
		digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
		version: "fixture-v1",
	});
	expect(mocks.createJob).not.toHaveBeenCalled();
	mocks.head.mockResolvedValue({
		...inspectionIdentity,
		versionId: "new-version",
	});
	const request = { ...body, expectedVersionDigest: receipt.digest };
	expect((await start(req("jobs", "POST", request))).status).toBe(409);
	expect(mocks.createJob).not.toHaveBeenCalled();
	mocks.head.mockResolvedValue(inspectionIdentity);
	expect((await start(req("jobs", "POST", request))).status).toBe(201);
	expect(mocks.createJob).toHaveBeenCalledOnce();
	expect(mocks.dispose).toHaveBeenCalledTimes(3);
});

it("reports an ETag alone as unversioned, and never treats an invalid preview key as a submission", async () => {
	const preview = await start(
		req("jobs", "POST", { ...body, checkVersionOnly: true }),
	);
	expect(preview.status).toBe(200);
	expect(await preview.json()).toMatchObject({ version: null });
	expect(
		(await start(req("jobs", "POST", { ...body, checkVersionOnly: false })))
			.status,
	).toBe(400);
	expect(mocks.createJob).not.toHaveBeenCalled();
});

it("authorizes scene advice against the stored finding and reads matching review history only", async () => {
	const { POST } = await import(
		"./jobs/[id]/findings/[findingId]/assessment/route"
	);
	const invoke = (body: unknown = { organizationId: org }) =>
		POST(req("assessment", "POST", body), findingParams());
	for (const role of [context("VIEWER"), context("ADMIN", true)]) {
		mocks.context.mockResolvedValueOnce(role);
		expect((await invoke()).status).toBe(403);
	}
	expect((await invoke({ organizationId: id })).status).toBe(400);
	expect(
		(await invoke({ organizationId: org, endpoint: "override" })).status,
	).toBe(400);
	expect(mocks.prisma.fileQcFinding.findFirst).not.toHaveBeenCalled();
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "");
	vi.stubEnv("BITOVP_AISA_TRANSLATION_MODEL", "");
	const identity = {
		targetSha256: "6".repeat(64),
		namespaceId: "s3:aws",
		bucket: "test",
		objectKey: "file.mov",
		credentialId: id,
		profileSnapshot: { formatVersion: 1 },
		direction: "INTAKE",
	};
	mocks.prisma.fileQcFinding.findFirst.mockResolvedValueOnce({
		ruleId: "VIDEO_BLACK",
		category: "VIDEO_DEFECT",
		streamIndex: 0,
		startSec: 5,
		endSec: 6,
		qcJob: { ...identity, triggerKey: null, finishedAt: new Date(9000) },
	});
	mocks.prisma.fileQcFinding.findMany
		.mockResolvedValueOnce([
			{
				qcJobId: "older",
				reviewedAt: new Date(8000),
				confirmedIntentional: true,
				reviewStatus: "CONFIRMED",
				qcJob: { finishedAt: new Date(6000) },
			},
		])
		.mockResolvedValueOnce([]);
	const response = await invoke();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toContain("no-store");
	expect(await response.json()).toEqual({
		jobId: id,
		findingId,
		organizationId: org,
		advice: null,
		previous: { intentional: 1, mistaken: 0, other: 0, partial: false },
	});
	const scope = mocks.prisma.fileQcFinding.findMany.mock.calls[0]?.[0].where;
	expect(scope).toMatchObject({
		organizationId: org,
		ruleId: "VIDEO_BLACK",
		streamIndex: 0,
		startSec: 5,
		endSec: 6,
		qcJob: {
			...identity,
			organizationId: org,
			profileSnapshot: { equals: identity.profileSnapshot },
		},
	});
	expect(mocks.reviewFinding).not.toHaveBeenCalled();
});
