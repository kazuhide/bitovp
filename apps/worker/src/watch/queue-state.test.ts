import type { Queue } from "bullmq";
import { expect, it, vi } from "vitest";
import { tenantQueue } from "../tenant/queue";
import { runInOrganization } from "../tenant/scope";
import { watchQueueState } from "./queue-state";

const organizationId = "ef984a2c-1d65-4f48-8eae-0f4be5c80432";
const jobId = "aa14e5f0-e526-4af1-886c-a9a1f2f9e1ed";

function fixture(state: string, overrides: Record<string, unknown> = {}) {
	const getState = vi.fn(async () => state);
	const record = {
		id: jobId,
		name: "orchestrate",
		data: { organizationId, payload: { encodingJobId: jobId } },
		getState,
		...overrides,
	};
	const getJob = vi.fn(async (_id: string) =>
		state === "absent" ? undefined : record,
	);
	const queue = tenantQueue({ getJob } as unknown as Queue);
	return {
		getState,
		getJob,
		read: (tenant = organizationId, generation = 0) =>
			runInOrganization(tenant, () =>
				watchQueueState(queue, jobId, generation),
			),
	};
}

it.each([
	["absent", "MISSING"],
	["completed", "TERMINAL"],
	["failed", "TERMINAL"],
	["active", "ACTIVE"],
	["delayed", "ACTIVE"],
	["waiting", "ACTIVE"],
	["waiting-children", "ACTIVE"],
	["prioritized", "ACTIVE"],
])("treats the original %s watch job as %s", async (state, expected) => {
	expect(await fixture(state).read()).toBe(expected);
});

it("requires both stable retry ID and matching payload generation", async () => {
	const id = `${jobId}-watch-4`;
	const { read, getJob } = fixture("active", {
		id,
		data: {
			organizationId,
			payload: { encodingJobId: jobId, queueGeneration: 4 },
		},
	});
	expect(await read(organizationId, 4)).toBe("ACTIVE");
	expect(getJob).toHaveBeenCalledExactlyOnceWith(id);
	await expect(
		fixture("failed", { id }).read(organizationId, 4),
	).rejects.toThrow("does not match");
	await expect(read(organizationId, 3)).rejects.toThrow("does not match");
	await expect(
		fixture("failed", {
			data: {
				organizationId,
				payload: { encodingJobId: jobId, queueGeneration: 1 },
			},
		}).read(),
	).rejects.toThrow("does not match");
});

it("defers recovery after a missing state or a Redis read failure", async () => {
	const { read, getState } = fixture("unknown");
	await expect(read()).rejects.toThrow("uncertain");
	getState.mockRejectedValueOnce(new Error("connection reset"));
	await expect(read()).rejects.toThrow("connection reset");
});

it("does not mistake a hidden tenant job for an unused queue ID", async () => {
	const { read, getState } = fixture("failed");
	await expect(read(jobId)).rejects.toThrow("unavailable");
	expect(getState).not.toHaveBeenCalled();
});

it.each([
	{ name: "unrelated" },
	{ id: "unrelated" },
	{ data: { organizationId, payload: { encodingJobId: "another" } } },
])("does not trust an unrelated retained record", async (fields) => {
	const { read, getState } = fixture("completed", fields);
	await expect(read()).rejects.toThrow("does not match");
	expect(getState).not.toHaveBeenCalled();
});
