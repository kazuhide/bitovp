import type { Job } from "bullmq";
import { afterEach, expect, it, vi } from "vitest";
import { handleFailedQueueJob } from "./failed-queue-job";
import type { LiveChannelDeps } from "./orchestrator/live-processor";

const { recordStaging, stop } = vi.hoisted(() => ({
	recordStaging: vi.fn(),
	stop: vi.fn(),
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	recordAbandonedFileQcStagingFailure: recordStaging,
}));
vi.mock("./orchestrator/stop-remote-encodings", () => ({
	stopRemoteEncodingsFor: stop,
}));

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});
it.each([
	{ updated: 1, staged: false, shouldStop: true },
	{ updated: 0, staged: true, shouldStop: true },
	{ updated: 0, staged: false, shouldStop: false },
])("allows unattended cleanup only after a successful failure write ($updated, $staged)", async ({
	updated,
	staged,
	shouldStop,
}) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const updateMany = vi.fn().mockResolvedValue({ count: updated });
	const findUnique = vi.fn().mockResolvedValue({
		createdBy: "operator",
		watchedObjects: [],
		queueGeneration: 0,
		watchHandoff: null,
		fileQcPublicationPhase: updated ? null : "ADMITTED",
		status: "QUEUED",
		attemptClaimedAt: null,
	});
	const prisma = { encodingJob: { findUnique, updateMany } };
	const id = "2889a313-48f8-49dd-a486-9137388c4193";
	const deps = { prisma } as unknown as LiveChannelDeps;
	const job = { id, data: { encodingJobId: id } } as Job;
	recordStaging.mockResolvedValue(staged);
	stop.mockResolvedValue(undefined);
	await handleFailedQueueJob(deps, "orchestrator", job, "stalled");
	expect(findUnique).toHaveBeenCalledWith(
		expect.objectContaining({ where: { id } }),
	);
	expect(updateMany).toHaveBeenCalledWith(
		expect.objectContaining({
			where: expect.objectContaining({
				id,
				fileQcPublicationPhase: null,
				queueGeneration: 0,
				status: { in: ["QUEUED", "RUNNING"] },
			}),
		}),
	);
	if (updated) expect(recordStaging).not.toHaveBeenCalled();
	else expect(recordStaging).toHaveBeenCalledWith(prisma, id, "stalled", 0);
	if (shouldStop)
		expect(stop).toHaveBeenCalledWith(deps, id, {
			unattendedOnly: true,
			queueGeneration: 0,
		});
	else expect(stop).not.toHaveBeenCalled();
});

it("ignores the initial delivery's failure after an ordinary retry has taken ownership", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const id = "2889a313-48f8-49dd-a486-9137388c4193";
	const updateMany = vi.fn();
	const findUnique = vi.fn().mockResolvedValue({
		createdBy: "operator",
		watchedObjects: [],
		status: "QUEUED",
		queueGeneration: 2,
		watchHandoff: null,
		attemptClaimedAt: null,
		fileQcPublicationPhase: null,
	});
	const deps = {
		prisma: { encodingJob: { findUnique, updateMany } },
	} as unknown as LiveChannelDeps;
	const job = { id, data: { encodingJobId: id } } as Job;
	await handleFailedQueueJob(deps, "orchestrator", job, "stalled");
	expect(findUnique).toHaveBeenCalledOnce();
	expect(updateMany).not.toHaveBeenCalled();
	expect(recordStaging).not.toHaveBeenCalled();
	expect(stop).not.toHaveBeenCalled();
});

it.each([
	"state",
	"persistence",
])("propagates live-to-VOD %s failure to the shutdown drain", async (where) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const failed = async () => {
		throw new Error("recovery failed");
	};
	const job = {
		data: {
			action: "live-to-vod",
			liveChannelId: "channel",
			liveChannelRunId: "run",
			encodingId: "encoding",
			attemptId: "attempt",
		},
		getState: where === "state" ? failed : async () => "failed",
	} as unknown as Job;
	const deps = {
		prisma: { liveChannel: { findUnique: failed } },
	} as unknown as LiveChannelDeps;
	await expect(
		handleFailedQueueJob(deps, "liveChannel", job, "failed"),
	).rejects.toThrow();
});
