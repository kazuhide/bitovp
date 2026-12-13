import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { createMeasurement, watchMeasurementClaim } from "./measurement";

const owner = { watch: true, status: "FINISHED", queueGeneration: 0 } as const;
const reference = {
	encodingJobId: "job",
	mode: "VOD",
	triggerKey: "vod-auto:job",
	model: "vmaf_v0.6.1",
} as const;

function fixture(states: string[]) {
	const lock = vi.fn(async () => [{ id: "job" }]);
	const parent = vi.fn(async () => ({
		id: "job",
		watchedObjects: states.map((state) => ({ state })),
	}));
	const create = vi.fn(async () => ({ id: "report" }));
	const db = {
		$transaction: (run: (tx: unknown) => unknown) =>
			run({
				$queryRaw: lock,
				encodingJob: { findFirst: parent },
				vmafJob: { create },
			}),
	} as unknown as AppPrismaClient;
	return { db, create, lock, parent };
}

describe("Watch measurement receipt ownership", () => {
	it.each(
		[[], ["STABLE"], ["ERROR", "SUBMITTED"]].map((states) => ({ states })),
	)("rejects an absent, uncommitted or ambiguous receipt after locking the parent ($states)", async ({
		states,
	}) => {
		const f = fixture(states);
		await expect(
			createMeasurement(f.db, "job", owner, reference),
		).resolves.toBeNull();
		expect(f.lock).toHaveBeenCalledBefore(f.parent);
		expect(f.parent).toHaveBeenCalledWith(
			expect.objectContaining({
				select: expect.objectContaining({
					watchedObjects: { take: 2, select: { state: true } },
				}),
			}),
		);
		expect(f.create).not.toHaveBeenCalled();
	});

	it.each([
		"SUBMITTED",
		"ERROR",
	])("keeps a linked %s receipt usable for its exact attempt", async (state) => {
		const f = fixture([state]);
		await expect(
			createMeasurement(f.db, "job", owner, reference),
		).resolves.toEqual({ id: "report" });
		const claim = watchMeasurementClaim(
			{ ...reference, encodingJob: { watchedObjects: [{ id: "receipt" }] } },
			{ watchQueueGeneration: 0, watchParentStatus: "FINISHED" },
			0,
			"FINISHED",
		);
		expect(claim).toMatchObject({
			encodingJob: {
				is: {
					queueGeneration: 0,
					watchedObjects: {
						some: { id: "receipt", state: { in: ["SUBMITTED", "ERROR"] } },
						every: { id: "receipt" },
					},
				},
			},
		});
	});

	it("refuses a delayed claim without one receipt, including unstamped full-reference and combined jobs", () => {
		for (const watchedObjects of [[], [{ id: "a" }, { id: "b" }]]) {
			const row = { ...reference, encodingJob: { watchedObjects } };
			expect(watchMeasurementClaim(row, {}, 0, "FINISHED")).toBeNull();
			expect(
				watchMeasurementClaim(
					row,
					{
						banding: true,
						watchQueueGeneration: 0,
						watchParentStatus: "FINISHED",
					},
					0,
					"FINISHED",
				),
			).toBeNull();
		}
	});

	it("allows output-only measurements of a finished encoding, while parked delivery still needs the receipt", async () => {
		const f = fixture([]);
		const banding = {
			...reference,
			model: "CAMBI",
			params: { kind: "BANDING" },
		};
		await expect(
			createMeasurement(f.db, "job", owner, banding),
		).resolves.toEqual({ id: "report" });
		await expect(
			createMeasurement(
				f.db,
				"job",
				{ ...owner, status: "AWAITING_QC" },
				banding,
			),
		).resolves.toBeNull();
		const row = { ...banding, encodingJob: { watchedObjects: [] } };
		expect(
			watchMeasurementClaim(row, banding.params, 0, "FINISHED"),
		).not.toBeNull();
		expect(
			watchMeasurementClaim(row, banding.params, 0, "AWAITING_QC"),
		).toBeNull();
		expect(watchMeasurementClaim(reference, {}, undefined, "FINISHED")).toEqual(
			{},
		);
	});
});
