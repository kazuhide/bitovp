import { Readable } from "node:stream";
import type { AppPrismaClient } from "@bitovp/db";
import {
	type ObjectIdentity,
	VersionExpectationUnsupportedError,
} from "@bitovp/storage";
import { beforeEach, expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import type { AdapterConfig } from "./adapters";
import { exitCodeFor, verifyJob } from "./job";

const ports = vi.hoisted(() => ({
	credentials: vi.fn(),
	ownership: vi.fn(),
	browser: vi.fn(),
	reference: vi.fn(),
	output: vi.fn(),
}));
vi.mock("@bitovp/db", () => ({
	createCredentialStore: ports.credentials,
	watchMeasurementOutput: ports.ownership,
}));
vi.mock("@bitovp/core", async (original) => ({
	...(await original<typeof import("@bitovp/core")>()),
	cipherFromEnv: () => ({}),
}));
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: ports.browser,
}));
vi.mock("./adapters", async (original) => {
	const real = await original<typeof import("./adapters")>();
	return {
		...real,
		probeFile: ports.reference,
		makeEngineDeps: (config: AdapterConfig) => ({
			...real.makeEngineDeps(config),
			probe: ports.output,
		}),
	};
});

const jobId = "88888888-8888-4888-8888-888888888888";
const inputId = "00000000-0000-4000-8000-000000000001";
const key = "sintel/Sintel.2010.1080p.mkv";
const current = { etag: '"original"', versionId: "v1", size: 8 };
const facts = { durationSec: 12, videoDurationSec: 12, nbFrames: 300, fps: 25 };
const modified = new Date("2026-12-14T00:00:00.000Z");
const receipt = {
	id: "receipt",
	state: "SUBMITTED",
	objectKey: key,
	size: 8n,
	s3Event: { etag: "original", versionId: "v1" },
	watchRule: {
		triggerMode: "AWS_S3_EVENT",
		credential: { provider: "AWS_S3" },
		credentialId: inputId,
		bucket: "sample-input-bucket",
		prefix: "sintel/",
		extensions: ["mkv"],
	},
};

beforeEach(() => {
	vi.resetAllMocks();
	ports.ownership.mockResolvedValue("current");
	ports.reference.mockResolvedValue(facts);
	ports.output.mockResolvedValue({
		height: 360,
		videoCodec: "h264",
		bitrateBps: 300000,
	});
});

function fixture(fields: Record<string, unknown> = {}) {
	const plan = {
		...structuredClone(base),
		manifests: [],
		muxings: base.muxings.slice(0, 1),
	};
	const row = {
		id: jobId,
		plan,
		status: "FINISHED",
		name: plan.name,
		createdAt: modified,
		queueGeneration: 1,
		createdBy: null,
		watchSourceDetached: false,
		watchedObjects: [{ id: receipt.id }],
		...fields,
	};
	const findMany = vi.fn(async () => [row]);
	const findFirst = vi.fn(
		async (): Promise<{ id: string } | null> => ({ id: jobId }),
	);
	const encodingJob = { findMany, findFirst };
	let inTransaction = false;
	const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
		inTransaction = true;
		try {
			return await run({ encodingJob });
		} finally {
			inTransaction = false;
		}
	});
	const records = vi.fn(async (): Promise<unknown[]> => [receipt]);
	const prisma = {
		encodingJob,
		watchedObject: { findMany: records, findFirst: async () => null },
		$transaction: transaction,
	} as unknown as AppPrismaClient;
	const credential = async (id: string) => ({
		provider: "AWS_S3",
		updatedAt: modified,
		config: { id },
		secret: "{}",
	});
	const get = vi.fn(credential);
	ports.credentials.mockReturnValue({ get, revealVersioned: credential });
	const head = vi.fn(async (): Promise<ObjectIdentity> => current);
	const read = vi.fn(async () => Readable.from([Buffer.from("original")]));
	const list = vi.fn(async () => ({
		objects: [{ key, size: 8, lastModified: modified.toISOString() }],
		prefixes: [],
	}));
	const source = { headObject: head, getObject: read, listObjects: list };
	const output = {
		listObjects: vi.fn(async ({ prefix }: { prefix: string }) => ({
			objects: ["init.mp4", "segment_0.m4s", "segment_1.m4s"].map((name) => ({
				key: prefix + name,
				size: 8,
			})),
			prefixes: [],
		})),
		getObject: vi.fn(async () => Readable.from([Buffer.from("fragment")])),
	};
	ports.browser.mockImplementation(({ config }) => {
		expect(inTransaction).toBe(false);
		return config.id === inputId ? source : output;
	});
	const run = () =>
		verifyJob({ prisma, jobIdPrefix: jobId, ffprobePath: "unused" });
	return {
		run,
		transaction,
		findFirst,
		records,
		read,
		head,
		list,
		output,
		get,
		plan,
	};
}

async function expectUnverified(t: ReturnType<typeof fixture>) {
	const result = await t.run();
	expect(result.reference).toBeUndefined();
	expect(ports.reference).not.toHaveBeenCalled();
	expect(result.report.checks).toContainEqual(
		expect.objectContaining({
			id: "hygiene:watch-reference",
			verdict: "SKIP",
			detail: expect.stringContaining("Watch Folder"),
		}),
	);
	expect(result.report.checks).toContainEqual(
		expect.objectContaining({
			id: expect.stringMatching(/:segment-count$/),
			verdict: "SKIP",
		}),
	);
	expect(result.report.checks).toContainEqual(
		expect.objectContaining({
			id: expect.stringMatching(/:segments$/),
			verdict: "PASS",
		}),
	);
	expect(t.output.getObject).toHaveBeenCalled();
	expect(ports.output).toHaveBeenCalled();
}

it.each([
	{ watchSourceDetached: true, watchedObjects: [] },
	{ createdBy: "worker:watch", watchedObjects: [] },
	{ createdBy: "worker:watch-sweep", watchedObjects: [] },
])("skips a missing or detached Watch input without reading its current key (%#)", async (identity) => {
	const t = fixture(identity);
	await expectUnverified(t);
	expect(t.get).not.toHaveBeenCalledWith(inputId);
	expect(t.read).not.toHaveBeenCalled();
	expect(t.head).not.toHaveBeenCalled();
});

it.each([
	"superseded",
	"missing",
	"detached",
	"ambiguous",
	"during-probe",
])("does not attribute another Watch encoding's outputs to the selected job (%s)", async (reason) => {
	const t = fixture(
		reason === "detached"
			? { watchSourceDetached: true, watchedObjects: [{ id: "replacement" }] }
			: reason === "ambiguous"
				? { watchedObjects: [{ id: "one" }, { id: "two" }] }
				: {},
	);
	if (reason === "during-probe")
		ports.ownership
			.mockResolvedValueOnce("current")
			.mockResolvedValueOnce("superseded");
	if (reason === "superseded" || reason === "missing")
		ports.ownership.mockResolvedValueOnce(reason);
	const result = await t.run();
	expect(result.reference).toBeUndefined();
	expect(result.report.checks).toEqual([
		expect.objectContaining({ id: "hygiene:watch-output", verdict: "SKIP" }),
	]);
	expect(exitCodeFor(result.report).invalid).toBeTruthy();
	if (reason === "during-probe") {
		expect(ports.output).toHaveBeenCalled();
		expect(ports.ownership).toHaveBeenCalledTimes(2);
	} else {
		expect(ports.credentials).not.toHaveBeenCalled();
		expect(ports.browser).not.toHaveBeenCalled();
	}
});

// This fixed ladder has no QC row. The storage fixture has matching segments
// from a previous or replacement encoding even when this attempt wrote none.
it.each([
	{ status: "RUNNING" },
	{ status: "CANCELED" },
	{ status: "QUEUED" },
	{ status: "ERROR" },
	{ status: "DRAFT" },
	{ status: "AWAITING_QC" },
	{ status: "QC_FAILED" },
	{ status: "CANCELED", watchSourceDetached: true, watchedObjects: [] },
	{ status: "RUNNING", createdBy: "worker:watch", watchedObjects: [] },
])("does not probe a $status Watch attempt at a reused output prefix (%#)", async (fields) => {
	const t = fixture({ ...fields, queueGeneration: 0 });
	// A running job could finish and be re-armed inside the probe. A canceled
	// job may be the newest receipt without ever leaving the queue.
	if (fields.status === "RUNNING")
		ports.output.mockImplementationOnce(async () => {
			ports.ownership.mockResolvedValue("superseded");
			return { height: 360, videoCodec: "h264", bitrateBps: 300000 };
		});
	const result = await t.run();
	expect(result.reference).toBeUndefined();
	expect(result.report.checks).toEqual([
		expect.objectContaining({
			id: "hygiene:watch-output",
			verdict: "SKIP",
			detail: expect.stringContaining(fields.status),
		}),
	]);
	expect(exitCodeFor(result.report)).toMatchObject({
		code: 1,
		invalid: expect.any(String),
	});
	expect(ports.credentials).not.toHaveBeenCalled();
	expect(ports.browser).not.toHaveBeenCalled();
	expect(ports.output).not.toHaveBeenCalled();
	expect(ports.reference).not.toHaveBeenCalled();
});

it.each([
	false,
	true,
])("discards observations if a FINISHED Watch job no longer matches the selected attempt (detached=%s)", async (detached) => {
	const t = fixture(
		detached ? { watchSourceDetached: true, watchedObjects: [] } : {},
	);
	t.findFirst.mockResolvedValueOnce({ id: jobId }).mockResolvedValueOnce(null);
	const result = await t.run();
	expect(t.findFirst).toHaveBeenLastCalledWith({
		where: {
			id: jobId,
			status: "FINISHED",
			queueGeneration: 1,
			watchSourceDetached: detached,
			watchedObjects: detached ? { none: {} } : { some: { id: receipt.id } },
		},
		select: { id: true },
	});
	expect(ports.output).toHaveBeenCalled();
	expect(result.reference).toBeUndefined();
	expect(result.report.checks).toEqual([
		expect.objectContaining({ id: "hygiene:watch-output", verdict: "SKIP" }),
	]);
	expect(exitCodeFor(result.report).invalid).toBeTruthy();
});

it("checks both sides of a conditional GET against the committed Watch event", async () => {
	const t = fixture();
	const result = await t.run();
	expect(t.transaction).toHaveBeenCalledWith(expect.any(Function), {
		isolationLevel: "RepeatableRead",
	});
	expect(ports.ownership).toHaveBeenCalledTimes(2);
	expect(ports.ownership).toHaveBeenCalledWith(expect.anything(), jobId);
	expect(t.head).toHaveBeenCalledTimes(2);
	expect(t.records).toHaveBeenCalledTimes(2);
	expect(t.read).toHaveBeenCalledExactlyOnceWith({
		bucket: receipt.watchRule.bucket,
		key,
		expect: current,
	});
	expect(result.reference).toEqual(facts);
	expect(result.report.checks).toContainEqual(
		expect.objectContaining({
			id: expect.stringMatching(/:segment-count$/),
			verdict: "PASS",
		}),
	);
	expect(
		result.report.checks.some((c) => c.id === "hygiene:watch-reference"),
	).toBe(false);
});

it.each([
	"lost",
	"replaced",
	"wrong-credential",
	"wrong-key",
	"changed-version",
	"no-etag",
	"unavailable",
])("does not issue a Watch GET with invalid evidence (%s)", async (reason) => {
	const t = fixture();
	if (reason === "lost") t.records.mockResolvedValue([]);
	if (reason === "replaced")
		t.records.mockResolvedValue([{ ...receipt, id: "other" }]);
	if (reason === "wrong-credential")
		t.records.mockResolvedValue([
			{
				...receipt,
				watchRule: { ...receipt.watchRule, credentialId: "other" },
			},
		]);
	if (reason === "wrong-key")
		t.records.mockResolvedValue([
			{ ...receipt, objectKey: "sintel/replacement.mkv" },
		]);
	if (reason === "changed-version")
		t.head.mockResolvedValue({ ...current, versionId: "v2" });
	if (reason === "no-etag") t.head.mockResolvedValue({ size: 8 });
	if (reason === "unavailable")
		t.records.mockRejectedValue(new Error("temporary database failure"));
	await expectUnverified(t);
	expect(t.read).not.toHaveBeenCalled();
});

it.each([
	"unsupported",
	"short",
	"deleted",
	"replaced",
])("discards a transfer with uncertain identity and never retries unconditionally (%s)", async (reason) => {
	const t = fixture();
	if (reason === "unsupported")
		t.read.mockRejectedValue(
			new VersionExpectationUnsupportedError(
				receipt.watchRule.bucket,
				key,
				current,
				"unsupported",
			),
		);
	if (reason === "short")
		t.read.mockResolvedValue(Readable.from([Buffer.from("short")]));
	if (reason === "deleted")
		t.records.mockResolvedValueOnce([receipt]).mockResolvedValueOnce([]);
	if (reason === "replaced")
		t.head
			.mockResolvedValueOnce(current)
			.mockResolvedValueOnce({ ...current, versionId: "v2" });
	await expectUnverified(t);
	expect(t.read).toHaveBeenCalledExactlyOnceWith({
		bucket: receipt.watchRule.bucket,
		key,
		expect: current,
	});
});

it.each([
	true,
	false,
])("compares the exact POLL listing timestamp before a version-pinned transfer (unchanged=%s)", async (unchanged) => {
	const t = fixture({ queueGeneration: 0, createdBy: "worker:watch-sweep" });
	const mtimeMs = modified.getTime() + 327;
	t.records.mockResolvedValue([
		{
			...receipt,
			watchRuleId: "rule",
			watchRule: { ...receipt.watchRule, triggerMode: "POLL" },
			s3Event: null,
			createdAt: modified,
			mtimeMs,
			contentId: `8:${mtimeMs}`,
		},
	]);
	const identity = { ...current, lastModified: modified.toISOString() };
	t.head.mockResolvedValue(identity);
	t.list.mockResolvedValue({
		objects: [
			{
				key,
				size: 8,
				lastModified: new Date(mtimeMs + (unchanged ? 0 : 1)).toISOString(),
			},
		],
		prefixes: [],
	});
	if (unchanged) {
		const result = await t.run();
		expect(result.reference).toEqual(facts);
		expect(t.read).toHaveBeenCalledExactlyOnceWith({
			bucket: receipt.watchRule.bucket,
			key,
			expect: identity,
		});
	} else {
		await expectUnverified(t);
		expect(t.read).not.toHaveBeenCalled();
	}
	expect(t.list).toHaveBeenCalledWith(
		expect.objectContaining({ prefix: key, limit: 2 }),
	);
});

it("does not use one upload receipt to infer the duration of another source", async () => {
	const t = fixture();
	t.plan.ingest = t.plan.ingest.map((item) =>
		item.key === "audio"
			? { ...item, inputPath: "sintel/alternate.mkv" }
			: item,
	);
	await expectUnverified(t);
	expect(t.read).not.toHaveBeenCalled();
	expect(t.head).not.toHaveBeenCalled();
});

it("keeps the original ordinary VOD verification path", async () => {
	const t = fixture({ watchedObjects: [] });
	const result = await t.run();
	expect(result.reference).toEqual(facts);
	expect(t.head).not.toHaveBeenCalled();
	expect(t.records).not.toHaveBeenCalled();
	expect(t.read).toHaveBeenCalledExactlyOnceWith({
		bucket: receipt.watchRule.bucket,
		key,
	});
});
