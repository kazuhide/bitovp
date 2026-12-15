import { afterEach, expect, it, vi } from "vitest";
import { readReviewDescriptor, reviewMediaPath } from "./review-media";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ apiFetch: request }));
const org = "10000000-0000-4000-8000-000000000001";
const id = "10000000-0000-4000-8000-000000000002";
const finding = "10000000-0000-4000-8000-000000000003";

afterEach(() => {
	vi.useRealTimers();
	request.mockReset();
});

it("waits for verified media, keeping the report, viewer organization and request signal bound", async () => {
	vi.useFakeTimers();
	const data = { grant: "media", range: { startSeconds: 0, endSeconds: 50 } };
	request
		.mockResolvedValueOnce({ preparing: true })
		.mockResolvedValueOnce(data);
	const { signal } = new AbortController();
	const pending = readReviewDescriptor(reviewMediaPath(id), org, signal);
	await vi.advanceTimersByTimeAsync(1999);
	expect(request).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(1);
	expect(await pending).toEqual(data);
	expect(request).toHaveBeenCalledTimes(2);
	for (const call of request.mock.calls)
		expect(call).toEqual([
			`/api/file-qc/jobs/${id}/preview?expectedOrganizationId=${org}`,
			{ signal, cache: "no-store", headers: { "X-QC-Review": "1" } },
		]);
});

it("closing the review stops preparation polling without obtaining a grant", async () => {
	vi.useFakeTimers();
	request.mockResolvedValue({ preparing: true });
	const controller = new AbortController();
	const pending = readReviewDescriptor(
		reviewMediaPath(id, finding),
		org,
		controller.signal,
	);
	await vi.advanceTimersByTimeAsync(0);
	controller.abort();
	await expect(pending).rejects.toBe(controller.signal.reason);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(request).toHaveBeenCalledOnce();
	expect(request.mock.calls[0]?.[0]).toContain(
		`/jobs/${id}/findings/${finding}/preview?`,
	);
});
