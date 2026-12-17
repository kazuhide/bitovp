import { tenantQueueEnvelope } from "@bitovp/core";
import { DelayedError, type Job } from "bullmq";
import { afterEach, expect, it, vi } from "vitest";
import { INACTIVE_ORGANIZATION_ERROR } from "../tenant/admission";
import { withPendingReceiptRetry } from "./receipt-retry";

function work(kind: "receipt" | "silence" = "receipt") {
	const moveToDelayed = vi.fn(async () => {});
	const job = {
		token: "lease",
		attemptsStarted: 14,
		moveToDelayed,
		data: tenantQueueEnvelope("00000000-0000-4000-8000-000000000001", {
			kind,
			eventId: "9b9876a7-ff81-4f30-adbd-62e58f15b210",
		}),
	} as unknown as Job;
	return { job, moveToDelayed };
}

afterEach(() => vi.useRealTimers());

it("delays an accepted receipt even after the ordinary retry allowance, then delivers it when the dependency recovers", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(100_000);
	const { job, moveToDelayed } = work();
	const deliver = vi
		.fn<(_: Job) => Promise<string>>()
		.mockRejectedValueOnce(new Error("transient write failure"))
		.mockResolvedValueOnce("acknowledged");
	const onRetry = vi.fn();
	const consume = withPendingReceiptRetry(deliver, onRetry);
	await expect(consume(job)).rejects.toBeInstanceOf(DelayedError);
	expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(160_000, "lease");
	await expect(consume(job)).resolves.toBe("acknowledged");
	expect(moveToDelayed).toHaveBeenCalledTimes(1);
	expect(onRetry).toHaveBeenCalledExactlyOnceWith(
		"00000000-0000-4000-8000-000000000001",
	);
});

it("keeps denied organizations and non-receipt work on the existing queue error path", async () => {
	const receipt = work();
	const silence = work("silence");
	const denied = new Error(INACTIVE_ORGANIZATION_ERROR);
	const other = new Error("transient error on the non-receipt job");
	const consume = withPendingReceiptRetry(
		vi.fn().mockRejectedValueOnce(denied).mockRejectedValueOnce(other),
	);
	await expect(consume(receipt.job)).rejects.toBe(denied);
	await expect(consume(silence.job)).rejects.toBe(other);
	expect(receipt.moveToDelayed).not.toHaveBeenCalled();
	expect(silence.moveToDelayed).not.toHaveBeenCalled();
});
