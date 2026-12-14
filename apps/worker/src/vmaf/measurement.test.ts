import type { AppPrismaClient } from "@bitovp/db";
import { watchMeasurementOutput } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { createMeasurement, watchMeasurementClaim } from "./measurement";

vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	watchMeasurementOutput: vi.fn(async () => "current"),
}));

const owner = { watch: true, status: "FINISHED", queueGeneration: 0 } as const;
const reference = {
	encodingJobId: "job",
	mode: "VOD",
	triggerKey: "vod-auto:job",
	model: "vmaf_v0.6.1",
} as const;

function fixture(states: string[]) {
	const lock = vi.fn(async () => [{ id: "job" }]);
	const parent = vi.fn(
		async (): Promise<{
			id: string;
			watchedObjects: { state: string }[];
		} | null> => ({
			id: "job",
			watchedObjects: states.map((state) => ({ state })),
		}),
	);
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
		expect(watchMeasurementOutput).toHaveBeenCalledBefore(f.lock);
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
			{
				...reference,
				encodingJob: {
					watchSourceDetached: false,
					watchedObjects: [{ id: "receipt" }],
				},
			},
			{ watchQueueGeneration: 0, watchParentStatus: "FINISHED" },
			0,
			"FINISHED",
		);
		expect(claim).toMatchObject({
			encodingJob: {
				is: {
					queueGeneration: 0,
					watchSourceDetached: false,
					watchedObjects: {
						some: { id: "receipt", state: { in: ["SUBMITTED", "ERROR"] } },
						every: { id: "receipt" },
					},
				},
			},
		});
	});

	it("does not let a replacement link authorize a detached reference, even after the creator is lost", async () => {
		const row = {
			...reference,
			encodingJob: {
				watchSourceDetached: true,
				watchedObjects: [{ id: "replacement" }],
			},
		};
		for (const params of [
			{},
			{ banding: true },
			{ watchQueueGeneration: 0, watchParentStatus: "FINISHED" },
		]) {
			expect(watchMeasurementClaim(row, params, 0, "FINISHED")).toBeNull();
		}
		const f = fixture(["SUBMITTED"]);
		f.parent.mockResolvedValueOnce(null);
		expect(await createMeasurement(f.db, "job", owner, reference)).toBeNull();
		expect(f.parent).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					watchSourceDetached: false,
				}),
			}),
		);
		expect(f.create).not.toHaveBeenCalled();
	});
	it("refuses a delayed claim without one receipt, including unstamped full-reference and combined jobs", () => {
		for (const watchedObjects of [[], [{ id: "a" }, { id: "b" }]]) {
			const row = {
				...reference,
				encodingJob: { watchSourceDetached: false, watchedObjects },
			};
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
		vi.mocked(watchMeasurementOutput).mockResolvedValueOnce("missing");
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
		expect(f.parent).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				where: expect.objectContaining({
					OR: expect.arrayContaining([{ watchSourceDetached: true }]),
				}),
			}),
		);
		const row = {
			...banding,
			encodingJob: { watchSourceDetached: true, watchedObjects: [] },
		};
		expect(
			watchMeasurementClaim(row, banding.params, 0, "FINISHED"),
		).toMatchObject({ encodingJob: { is: { watchedObjects: { none: {} } } } });
		expect(
			watchMeasurementClaim(
				{
					...row,
					encodingJob: {
						watchSourceDetached: false,
						watchedObjects: [{ id: "original" }],
					},
				},
				banding.params,
				0,
				"FINISHED",
			),
		).toMatchObject({
			encodingJob: {
				is: {
					watchSourceDetached: false,
					watchedObjects: { every: { id: "original" } },
				},
			},
		});
		expect(
			watchMeasurementClaim(row, banding.params, 0, "AWAITING_QC"),
		).toBeNull();
		expect(watchMeasurementClaim(reference, {}, undefined, "FINISHED")).toEqual(
			{},
		);
	});
});
