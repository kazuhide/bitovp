import {
	compileExpectedArtefacts,
	type EncodingPlan,
	encodingPlanSchema,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/vmaf-only-h264.plan.json";
import { type EngineDeps, ReportBuilder, verifyArtefacts } from "./engine";
import { addQcMeasurementChecks, verifyJob } from "./job";

const ports = vi.hoisted(() => ({ credentials: vi.fn(), browser: vi.fn() }));
vi.mock("@bitovp/db", () => ({
	createCredentialStore: ports.credentials,
	watchMeasurementOutput: vi.fn(async () => "current"),
}));
vi.mock("@bitovp/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@bitovp/core")>()),
	cipherFromEnv: () => ({}),
}));
vi.mock("@bitovp/storage", () => ({
	createBrowserForCredential: ports.browser,
}));

const id = "00000000-0000-4000-8000-000000000001";
const origin = "00000000-0000-4000-8000-000000000002";
const secondary = "00000000-0000-4000-8000-000000000003";

function azure(
	key: string,
	credentialId: string,
	expectedAccountName?: string,
) {
	return {
		key,
		credentialId,
		kind: "AZURE",
		container: "media",
		expectedAccountName,
	};
}
function retained(outputs: unknown[], delivery = false) {
	return encodingPlanSchema.parse({
		...base,
		outputs,
		muxings: [
			{
				key: "video",
				streamKey: "v540",
				kind: "MP4",
				filename: "v540.mp4",
				destination: { outputKey: "origin", path: "media/qc" },
			},
		],
		qc: { vmaf: true, only: !delivery, mirrorPath: "media" },
	});
}
function storage() {
	const listAll = vi.fn(async () => [{ key: "media/qc/v540.mp4", size: 400 }]);
	const fetchConcatenated = vi.fn(async () => "local-fixture");
	const probe = vi.fn(async () => ({ height: 540 }));
	return { listAll, fetchConcatenated, probe };
}
beforeEach(() => {
	vi.resetAllMocks();
	ports.credentials.mockImplementation(() => {
		throw new Error("Unexpected credential read");
	});
	ports.browser.mockImplementation(() => {
		throw new Error("Unexpected storage browser");
	});
});
async function expectBlocked(plan: EncodingPlan, reason: RegExp) {
	const prisma = {
		$transaction(run: (tx: unknown) => unknown) {
			return run(this);
		},
		encodingJob: {
			findMany: async () => [
				{
					id,
					name: plan.name,
					status: "FINISHED",
					plan,
					createdAt: new Date(),
				},
			],
		},
	} as unknown as AppPrismaClient;
	for (const excludeOlderThanJob of [false, true]) {
		await expect(
			verifyJob({
				prisma,
				jobIdPrefix: id,
				ffprobePath: "unused",
				excludeOlderThanJob,
			}),
		).rejects.toThrow(reason);
	}
	expect(ports.credentials).not.toHaveBeenCalled();
	expect(ports.browser).not.toHaveBeenCalled();
	const expected = compileExpectedArtefacts(plan);
	const deps = storage();
	const report = await verifyArtefacts(expected, deps as unknown as EngineDeps);
	expect(report.checks).toEqual([
		expect.objectContaining({
			id: "hygiene:storage-conflict",
			verdict: "FAIL",
			detail: expect.stringMatching(reason),
		}),
	]);
	expect(deps.listAll).not.toHaveBeenCalled();
	expect(deps.fetchConcatenated).not.toHaveBeenCalled();
	expect(deps.probe).not.toHaveBeenCalled();
	if (!expected.qc) return;
	const measurement = new ReportBuilder().build(plan.name);
	addQcMeasurementChecks(measurement, {
		expected,
		job: { status: "FINISHED", qcOverriddenAt: null },
		gate: undefined,
		vmaf: {
			status: "FINISHED",
			model: "vmaf_v0.6.1",
			error: null,
			gateVerdict: null,
			results: [
				{
					renditionRef: { renditionKey: "v540" },
					pooled: { mean: 95 },
					provenance: null,
				},
			],
		},
	});
	expect(measurement.checks).toContainEqual(
		expect.objectContaining({
			id: "qc:results",
			verdict: "FAIL",
			detail: expect.stringMatching(reason),
		}),
	);
}

describe("retained VOD verification storage identity", () => {
	it("rejects a retained unpinned Azure delivery even without QC", async () => {
		const plan = retained(
			[azure("origin", origin), azure("copy", secondary)],
			true,
		);
		delete plan.qc;
		await expectBlocked(plan, /shared Azure container/);
	});
	it.each([
		undefined,
		"archiveacct",
	])("refuses an unpinned shared container even when the other credential has a pin (%s)", async (pin) => {
		await expectBlocked(
			retained([azure("origin", origin), azure("copy", secondary, pin)]),
			/shared Azure container/,
		);
	});
	it.each([
		"S3",
		"S3_ROLE_BASED",
		"GENERIC_S3",
		"GCS",
		"GCS_SERVICE_ACCOUNT",
		"AZURE",
	])("rejects a standard %s QC mirror overwriting delivery", async (kind) => {
		const output =
			kind === "AZURE"
				? azure("origin", origin, "original")
				: { kind, key: "origin", credentialId: origin, bucket: "media" };
		await expectBlocked(retained([output], true), /Ambiguous QC mirror output/);
	});
	it.each([
		{
			description: "one historical Azure credential",
			outputs: [azure("origin", origin)],
		},
		{
			description: "one credential with two aliases",
			outputs: [azure("origin", origin), azure("copy", origin)],
		},
		{
			description: "separate Azure accounts",
			outputs: [
				azure("origin", origin, "original"),
				azure("copy", secondary, "other"),
			],
		},
		{ description: "S3 when QC is the sole writer", outputs: base.outputs },
	])("checks a legitimate measurement on $description", async ({ outputs }) => {
		const expected = compileExpectedArtefacts(retained(outputs));
		const deps = storage();
		const report = await verifyArtefacts(
			expected,
			deps as unknown as EngineDeps,
		);
		expect(report.counts.FAIL).toBe(0);
		expect(report.checks).toContainEqual(
			expect.objectContaining({ id: "qc:mirror:v540", verdict: "PASS" }),
		);
		expect(deps.listAll).toHaveBeenCalledExactlyOnceWith("origin", "media/qc/");
		expect(deps.probe).toHaveBeenCalledOnce();
	});
});

describe("persisted file-only Watch provenance", () => {
	it.each([
		{
			createdBy: "user:archive",
			watchedObjects: [],
			queueGeneration: 0,
			labels: ["watch:archive"],
			watchContinuationId: null,
			literal: false,
		},
		{
			createdBy: null,
			watchedObjects: [],
			queueGeneration: 2,
			labels: ["watch:archive"],
			watchContinuationId: secondary,
			literal: false,
		},
		{
			createdBy: "worker:watch-sweep",
			watchedObjects: [],
			queueGeneration: 0,
			labels: [],
			watchContinuationId: null,
			literal: true,
		},
		{
			createdBy: "worker:watch",
			watchedObjects: [],
			queueGeneration: 1,
			labels: [],
			watchContinuationId: null,
			literal: true,
		},
		{
			createdBy: null,
			watchedObjects: [],
			watchSourceDetached: true,
			queueGeneration: 1,
			labels: [],
			watchContinuationId: null,
			literal: true,
		},
		{
			createdBy: null,
			watchedObjects: [{ id: "retained" }],
			queueGeneration: 1,
			labels: [],
			watchContinuationId: null,
			literal: true,
		},
	])("selects the Azure listing prefix from retained delivery evidence ($createdBy, generation $queueGeneration, literal $literal)", async ({
		labels,
		literal,
		...identity
	}) => {
		const path = "out/files-{uuid}/";
		const plan = encodingPlanSchema.parse({
			...base,
			bitmovin: { ...base.bitmovin, labels },
			outputs: [azure("origin", origin, "original")],
			muxings: [
				{
					key: "film",
					kind: "PROGRESSIVE_MOV",
					streamKey: "v540",
					filename: "movie.mov",
					destination: { outputKey: "origin", path },
				},
			],
			qc: undefined,
		});
		const findMany = vi.fn(async () => [
			{
				id,
				...identity,
				watchHandoff: null,
				name: plan.name,
				status: "FINISHED",
				plan,
				createdAt: new Date(),
			},
		]);
		const prisma = {
			$transaction(run: (tx: unknown) => unknown) {
				return run(this);
			},
			encodingJob: { findMany, findFirst: async () => ({ id }) },
		} as unknown as AppPrismaClient;
		const credential = {
			provider: "AZURE_BLOB",
			updatedAt: new Date(),
			config: { accountName: "original" },
		};
		ports.credentials.mockReturnValue({
			get: async (key: string) => (key === origin ? credential : undefined),
			revealVersioned: async () => ({ ...credential, secret: "{}" }),
		});
		const listObjects = vi.fn(async () => ({ objects: [], prefixes: [] }));
		ports.browser.mockReturnValue({ listObjects });
		for (const excludeOlderThanJob of [false, true]) {
			listObjects.mockClear();
			await verifyJob({
				prisma,
				jobIdPrefix: id,
				ffprobePath: "unused",
				excludeOlderThanJob,
			});
			expect(listObjects).toHaveBeenCalledWith(
				expect.objectContaining({
					bucket: "media",
					prefix: literal ? path : "out/files-",
				}),
			);
		}
		expect(findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				select: expect.objectContaining({
					createdBy: true,
					watchSourceDetached: true,
					queueGeneration: true,
					watchedObjects: expect.objectContaining({ select: { id: true } }),
				}),
			}),
		);
	});
});
