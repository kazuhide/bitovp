import { randomUUID } from "node:crypto";
import { verificationRequestSha256 } from "@bitovp/core";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppPrismaClient } from "./client";
import type { CommittedFileQcIdentity } from "./file-qc-jobs";
import { persistFileQcShadowRun } from "./file-qc-shadow";
import { shadowDraft, shadowPayload } from "./file-qc-shadow.fixture";
import { checkShadowEvidence } from "./file-qc-shadow-evidence";
import { TENANT_ORGANIZATION } from "./tenant-client";

const identity: CommittedFileQcIdentity = {
	organizationId: randomUUID(),
	qcJobId: randomUUID(),
	mode: "FULL",
	attempts: 1,
	finishedAt: new Date(),
	targetSha256: "1".repeat(64),
	sourceIdentity: { versionId: "1", size: 1 },
	profileSnapshot: { revision: 1 },
};

it("rejects invalid bytes, missing completion, bad gzip and inconsistent cap states before opening a transaction", async () => {
	const transaction = vi.fn();
	const db = {
		[TENANT_ORGANIZATION]: identity.organizationId,
		$transaction: transaction,
	} as unknown as AppPrismaClient;
	const draft = shadowDraft();
	const compressed = shadowPayload(0, ["a".repeat(32768)]);
	const broken = {
		...compressed,
		eventsGzip: Buffer.alloc(compressed.storedBytes),
	};
	const oversized = Array.from({ length: 9 }, (_, streamIndex) => ({
		...compressed,
		streamIndex,
		storedBytes: 256 * 1024,
		eventsGzip: Buffer.alloc(256 * 1024),
	}));
	for (const input of [
		{ ...draft, receiptsJson: { ...draft.receiptsJson, totalEmitted: 1 } },
		{
			...draft,
			detectorVersions: { ...draft.detectorVersions, videoqc: null },
		},
		shadowDraft("COMPLETE", [broken]),
		shadowDraft("COMPLETE", [
			{ ...compressed, rawBytes: compressed.rawBytes - 1 },
		]),
		shadowDraft("COMPLETE", [{ ...compressed, eventCount: 2 }]),
		shadowDraft("COMPLETE", [{ ...compressed, rawBytes: 2097153 }]),
		shadowDraft("COMPLETE", [{ ...compressed, storedBytes: 262145 }]),
		shadowDraft("COMPLETE", [shadowPayload(0, Array(3201).fill("x"))]),
		shadowDraft("COMPLETE", [shadowPayload(0), shadowPayload(0)]),
		shadowDraft("COMPLETE", []),
		shadowDraft("COMPLETE", oversized),
		{
			...shadowDraft("INVALID_OR_INCOMPLETE"),
			overallStatus: "COMPLETE" as const,
		},
		{ ...shadowDraft("TRUNCATED_AT_CAP"), overallStatus: "COMPLETE" as const },
		{
			...shadowDraft("NOT_APPLICABLE"),
			overallStatus: "NOT_SUPPORTED_BUILD" as const,
		},
		{
			...shadowDraft("NOT_SUPPORTED_BUILD"),
			overallStatus: "NOT_APPLICABLE" as const,
		},
		{
			...draft,
			receiptsJson: { ...draft.receiptsJson, extra: "音".repeat(11000) },
		},
		{
			...draft,
			reconciliationJson: {
				...draft.reconciliationJson,
				extra: "b".repeat(65536),
			},
		},
		{
			...draft,
			byteStatsJson: { ...draft.byteStatsJson, extra: "c".repeat(2048) },
		},
		{ ...draft, detectorVersions: { invalid: 1n } },
	]) {
		await expect(persistFileQcShadowRun(db, identity, input)).rejects.toThrow();
	}
	expect(transaction).not.toHaveBeenCalled();
});

it("binds unavailable status to its receipt and digest", () => {
	for (const status of ["NOT_APPLICABLE", "NOT_SUPPORTED_BUILD"] as const) {
		const draft = shadowDraft(status);
		const { run } = checkShadowEvidence(draft);
		expect(run.payloadDigest).toBe(
			verificationRequestSha256({
				overallStatus: status,
				receiptsJson: draft.receiptsJson,
				reconciliationJson: draft.reconciliationJson,
				byteStatsJson: draft.byteStatsJson,
				payloads: [],
			}),
		);
	}
});

it("requires matching track and completion evidence even when both detectors emitted zero events", () => {
	const draft = shadowDraft("COMPLETE", [
		{ ...shadowPayload(1), detector: "AUDIOQC" },
		shadowPayload(0),
	]);
	expect(checkShadowEvidence(draft).run.receiptsJson.totalEmitted).toBe(0);
	for (const [key, value] of Object.entries({
		stream: "0",
		ver: "2",
		clock_anom: "1",
		nonfinite: "1",
		emitted: "1",
		c_dropped: "1",
	})) {
		const altered = structuredClone(draft);
		const receipts = altered.receiptsJson as {
			streams: [{ done: Record<string, string> }];
		};
		receipts.streams[0].done[key] = value;
		expect(() => checkShadowEvidence(altered)).toThrow(
			/Invalid File QC shadow/,
		);
	}
});

it("accounts for each UTF-8 byte and rejects any forged budget total", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(
				...([
					"receiptsBytes",
					"reconciliationBytes",
					"byteStatsBytes",
					"rawPayloadBytes",
					"storedPayloadBytes",
					"totalStoredBytes",
				] as const),
			),
			fc.integer({ min: 1, max: 2097153 }),
			fc.fullUnicodeString({ maxLength: 256 }),
			(key, offset, text) => {
				const draft = shadowDraft("COMPLETE", [shadowPayload(2, [{ text }])]);
				expect(checkShadowEvidence(draft).payloads[0]?.eventCount).toEqual(1);
				draft.byteStatsJson[key] += offset;
				expect(() => checkShadowEvidence(draft)).toThrow(
					/Invalid File QC shadow/,
				);
			},
		),
	);
});

it("hashes sorted tracks and canonical JSON across the 32 KiB storage boundary", () => {
	const small = shadowPayload(0, ["a".repeat(32764)]);
	const big = shadowPayload(1, ["a".repeat(32765)]);
	expect([small.rawBytes, big.rawBytes]).toEqual([32768, 32769]);
	expect(small.eventsGzip).toBeNull();
	expect(big.eventsJson).toBeNull();
	const draft = shadowDraft("COMPLETE", [small, big]);
	const reversed = {
		...draft,
		payloads: [big, small],
		detectorVersions: {
			ffmpegVersion: "fileqc-fixture",
			audioqc: null,
			videoqc: 1,
		},
	};
	expect(checkShadowEvidence(draft).run).toEqual(
		checkShadowEvidence(reversed).run,
	);
});

it("binds every committed identity field and stops before the run lock on mismatch", async () => {
	const { qcJobId: id, ...fields } = identity;
	const job = { id, ...fields, status: "FINISHED" };
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(
				{ organizationId: randomUUID() },
				{ id: randomUUID() },
				{ status: "ERROR" },
				{ mode: "FAST_STRUCTURAL" },
				{ finishedAt: null },
				{ finishedAt: new Date(identity.finishedAt.getTime() + 1) },
				{ attempts: 2 },
				{ targetSha256: null },
				{ targetSha256: "2".repeat(64) },
				{ sourceIdentity: { size: 2 } },
				{ profileSnapshot: { revision: 2 } },
			),
			async (change) => {
				const query = vi.fn(async () => [{ ...job, ...change }]);
				const db = {
					[TENANT_ORGANIZATION]: identity.organizationId,
					$transaction: (fn: (tx: object) => unknown) =>
						fn({ $queryRaw: query }),
				} as unknown as AppPrismaClient;
				expect(await persistFileQcShadowRun(db, identity, shadowDraft())).toBe(
					"REJECTED_IDENTITY_MISMATCH",
				);
				expect(query).toHaveBeenCalledTimes(1);
			},
		),
	);
});

it("admits exactly 2 MiB including metadata and rejects the next UTF-8 byte", () => {
	const max = 2 ** 21;
	const tracks = Array.from({ length: 64 }, (_, index) =>
		shadowPayload(index, ["a".repeat(32764)]),
	);
	// All tracks are just below or at the gzip threshold. Reduce the final
	// track to reserve exactly the measured metadata and accounting digits.
	let length = 32764;
	let draft = shadowDraft("COMPLETE", tracks);
	for (let i = 0; i < 5 && draft.byteStatsJson.totalStoredBytes !== max; i++) {
		length -= draft.byteStatsJson.totalStoredBytes - max;
		tracks[63] = shadowPayload(63, ["a".repeat(length)]);
		draft = shadowDraft("COMPLETE", tracks);
	}
	expect(checkShadowEvidence(draft).run.byteStatsJson.totalStoredBytes).toBe(
		max,
	);
	tracks[63] = shadowPayload(63, ["a".repeat(length + 1)]);
	const over = shadowDraft("COMPLETE", tracks);
	expect(over.byteStatsJson.totalStoredBytes).toBe(max + 1);
	expect(() => checkShadowEvidence(over)).toThrow(/Invalid File QC shadow/);
});

it("preserves the first committed evidence through failed writes, uncertain commits and replays", async () => {
	const { qcJobId: id, ...fields } = identity;
	const parent = { id, ...fields, status: "FINISHED" };
	const failures = ["timeout", "insert", "response", "none"] as const;
	await fc.assert(
		fc.asyncProperty(
			fc.array(
				fc.record({
					value: fc.integer({ min: 0, max: 2 }),
					fault: fc.constantFrom(...failures),
				}),
				{ minLength: 4, maxLength: 12 },
			),
			async (attempts) => {
				let saved: unknown;
				let savedPayloads: unknown;
				let first: number | undefined;
				for (const { value, fault } of attempts) {
					const draft = shadowDraft("COMPLETE", [
						shadowPayload(0, [{ value }]),
					]);
					const create = vi.fn(({ data }: { data: unknown }) => ({
						id: "run",
						data,
					}));
					const transaction = async (
						callback: (tx: object) => Promise<string>,
					) => {
						const result = await callback({
							$queryRaw: (text: TemplateStringsArray) => {
								if (fault === "timeout") throw new Error("timeout");
								if (text.join("?").includes('FROM "FileQcJob"'))
									return [parent];
								if (text.join("?").includes('FROM "FileQcShadowPayload"'))
									return savedPayloads;
								return saved ? [saved] : [];
							},
							fileQcShadowRun: { create },
							fileQcShadowPayload: {
								createMany: () => {
									if (fault === "insert") throw new Error("insert");
									return { count: 1 };
								},
							},
						});
						saved ??= create.mock.calls[0]?.[0].data;
						savedPayloads ??= draft.payloads;
						if (fault === "response") throw new Error("response");
						return result;
					};
					const db = {
						[TENANT_ORGANIZATION]: identity.organizationId,
						$transaction: transaction,
					} as unknown as AppPrismaClient;
					const result = persistFileQcShadowRun(db, identity, draft);
					if (
						fault === "timeout" ||
						fault === "response" ||
						(fault === "insert" && first === undefined)
					)
						await expect(result).rejects.toThrow(fault);
					else
						expect(await result).toBe(
							first === undefined
								? "PERSISTED"
								: first === value
									? "ALREADY_PERSISTED_IDENTICAL"
									: "CONFLICT_EXISTING_RUN",
						);
					if (first !== undefined) expect(create).not.toHaveBeenCalled();
					if (first === undefined && (fault === "response" || fault === "none"))
						first = value;
				}
			},
		),
		{ numRuns: 50 },
	);
});
