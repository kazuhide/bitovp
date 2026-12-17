import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { finishChecked, watchAdmissionDecision } from "./revision";

describe("watch folder admission under the rule lock", () => {
	it("requires a fresh plan and a matching accepted revision before automatic billing", () => {
		const revision = fc.integer({ min: 1, max: 4 });
		const plan = fc.record({
			presetId: fc.constantFrom("a", "b"),
			presetRevision: revision,
			configRevision: revision,
		});
		fc.assert(
			fc.property(
				plan,
				plan,
				fc.option(revision),
				fc.boolean(),
				(built, current, receipt, managed) => {
					const action = watchAdmissionDecision(built, {
						...current,
						awsManagedEventRouting: managed,
						acceptedConfigRevision: receipt,
					});
					const stale =
						built.presetId !== current.presetId ||
						built.presetRevision !== current.presetRevision ||
						built.configRevision !== current.configRevision;
					expect(action === "reload").toBe(stale);
					expect(action === "match").toBe(
						!stale && (!managed || receipt === current.configRevision),
					);
					expect(action === "hold").toBe(
						!stale && managed && receipt !== current.configRevision,
					);
				},
			),
			{ numRuns: 500 },
		);
	});
	it.each([
		"template validation",
		"submit refusal",
	])("rechecks %s before stamping a terminal state", async (error) => {
		const plan = {
			id: "rule",
			presetId: "a",
			presetRevision: 2,
			configRevision: 5,
			triggerMode: "AWS_S3_EVENT",
		};
		const object = { id: "object", updatedAt: new Date() };
		const failure = { state: "ERROR" as const, error };
		const row = {
			...plan,
			awsManagedEventRouting: true,
			acceptedConfigRevision: 4,
		};
		const updateMany = vi.fn().mockResolvedValue({ count: 1 });
		const tx = {
			$queryRaw: vi
				.fn()
				.mockResolvedValueOnce([{ ...row, presetRevision: 3 }])
				.mockResolvedValueOnce([row])
				.mockResolvedValueOnce([{ ...row, acceptedConfigRevision: 5 }]),
			watchedObject: { updateMany },
		};
		const run = () => finishChecked(tx as never, plan, object, failure);
		expect((await run()).action).toBe("reload");
		expect(updateMany).not.toHaveBeenCalled();
		expect((await run()).action).toBe("hold");
		expect(updateMany).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					updatedAt: object.updatedAt,
					encodingJobId: null,
				}),
				data: expect.objectContaining({
					state: "ERROR",
					holdReason: "WATCH_CONFIG_REVISION_CHANGED",
				}),
			}),
		);
		expect((await run()).action).toBe("match");
		expect(updateMany).toHaveBeenLastCalledWith(
			expect.objectContaining({ data: failure }),
		);
	});
});
