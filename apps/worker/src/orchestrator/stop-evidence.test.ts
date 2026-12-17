import type { StepLogEntry } from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	createEvidenceReconciler,
	neverDispatched,
	readStopEvidence,
} from "./stop-evidence";
import type { StopRemoteDeps } from "./stop-remote-encodings";

const create = (resourceId: string): StepLogEntry => ({
	kind: "CREATE_ENCODING",
	step: resourceId,
	payload: {},
	refs: {},
	resourceId,
	status: "DONE",
});
const start = (step: string, attempted = false): StepLogEntry => ({
	kind: "START_ENCODING",
	step: `start-${step}`,
	payload: {},
	refs: { encodingId: step },
	status: "PENDING",
	...(attempted ? { startedAt: "2026-12-18T00:00:00.012Z" } : {}),
});

describe("AWS VOD stop evidence", () => {
	it("requires at least one unattempted START for each create, even with duplicates", () => {
		fc.assert(
			fc.property(
				fc.array(fc.boolean(), { maxLength: 8 }),
				fc.boolean(),
				(attempts, duplicate) => {
					const other = { ...create("a"), step: "duplicate" };
					const entries = [
						create("a"),
						...attempts.map((a) => start("a", a)),
						...(duplicate ? [other] : []),
						create("b"),
						start("b", true),
					];
					expect(neverDispatched(entries, "a")).toBe(
						attempts.length > 0 && !attempts.some(Boolean) && !duplicate,
					);
					expect(neverDispatched(entries, "b")).toBe(false);
				},
			),
			{ numRuns: 300, seed: 51209 },
		);
	});
	it("uses only provider readbacks, never the status before STOP", async () => {
		const status = new Map([
			["a", "ERROR"],
			["b", "FINISHED"],
			["c", "RUNNING"],
			["d", "CREATED"],
			["e", "CREATED"],
			["f", "QUEUED"],
		]);
		const sdk = {
			getEncodingStatus: async (id: string) => {
				const state = status.get(id);
				if (!state) throw new Error("unavailable");
				return { status: state };
			},
		};
		const entries = [
			...Array.from(status.keys(), create),
			start("d"),
			start("e", true),
		];
		const proof = await readStopEvidence(
			entries,
			[...status.keys(), "unknown"],
			sdk,
		);
		expect(proof).toEqual({
			confirmedTerminalEncodingIds: ["a", "b"],
			confirmedNeverStartedEncodingIds: ["d"],
		});
		status.set("c", "CANCELED");
		const updated = await readStopEvidence(entries, status.keys(), sdk, proof);
		expect(updated.confirmedTerminalEncodingIds).toEqual(["a", "b", "c"]);
	});
	it("rechecks a reset-stamped pointer and fences concurrent retry", async () => {
		const row = {
			id: "job",
			status: "CANCELED",
			bitmovinAccountId: "account",
			bitmovinEncodingId: "b",
			encoderStoppedConfirmedFor: "b",
			updatedAt: new Date(),
			queueGeneration: 5,
			confirmedTerminalEncodingIds: [],
			confirmedNeverStartedEncodingIds: [],
			stepLog: [create("a"), create("b"), start("a"), start("b", true)],
		};
		const updateMany = vi.fn().mockResolvedValue({ count: 0 });
		const read = vi.fn().mockResolvedValue({ status: "CREATED" });
		const refresh = createEvidenceReconciler({
			prisma: { encodingJob: { findMany: async () => [row], updateMany } },
			revealBitmovinAccount: async () => ({
				apiKey: "fixture",
				tenantOrgId: null,
			}),
			makeSdk: () => ({ getEncodingStatus: read }),
		} as unknown as StopRemoteDeps);
		await refresh();
		expect(read.mock.calls).toEqual([["a"], ["b"]]);
		expect(updateMany).toHaveBeenCalledWith({
			where: expect.objectContaining({
				id: row.id,
				status: "CANCELED",
				queueGeneration: 5,
				updatedAt: row.updatedAt,
				attemptClaimedAt: null,
				bitmovinEncodingId: "b",
			}),
			data: {
				confirmedTerminalEncodingIds: [],
				confirmedNeverStartedEncodingIds: ["a"],
				updatedAt: row.updatedAt,
			},
		});
	});
});
