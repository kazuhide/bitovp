import { afterEach, describe, expect, it, vi } from "vitest";
import { createTenantDispatcher } from "../tenant/dispatch";
import { requireOrganizationId, runInOrganization } from "../tenant/scope";
import { createInboundWakePump } from "./inbound-wake";

const row = {
	organizationId: "00000000-0000-4000-8000-000000000001",
	eventId: "e0352f90-3f1d-43ba-a629-f99f6aa35262",
};

afterEach(() => vi.useRealTimers());

describe("inbound webhook wake pump", () => {
	it("uses the targeted receipt without reading the whole inbox on an idle connection", async () => {
		vi.useFakeTimers();
		const dispatch = vi.fn(async () => {});
		const recover = vi.fn(async () => {});
		const pump = createInboundWakePump({ dispatch, recover, failed: vi.fn() });
		pump.message(row);
		pump.message(row);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(dispatch.mock.calls).toEqual([[row]]);
		expect(recover).not.toHaveBeenCalled();
		await pump.close();
	});

	it("recovers from queue errors, then resumes idle without periodic scans", async () => {
		vi.useFakeTimers();
		const dispatch = vi.fn(async () => {
			throw new Error("broker");
		});
		const recover = vi.fn(async () => {});
		recover.mockRejectedValueOnce(new Error("broker still offline"));
		const failed = vi.fn();
		const pump = createInboundWakePump({ dispatch, recover, failed });
		pump.message(row);
		await vi.advanceTimersByTimeAsync(0);
		expect(failed).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(recover).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(recover).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(recover).toHaveBeenCalledTimes(2);
		await pump.close();
	});

	it("recovers all tenants if the first wake failed within one tenant and another arrived during backoff", async () => {
		vi.useFakeTimers();
		const first = row.organizationId;
		const second = "00000000-0000-4000-8000-000000000002";
		const forEachOrganization = createTenantDispatcher({
			organization: { findMany: async () => [{ id: first }, { id: second }] },
		});
		const recoveries: string[] = [];
		const failed = vi.fn();
		const pump = createInboundWakePump({
			dispatch: async () => {
				throw new Error("broker unavailable");
			},
			failed,
			recover: () =>
				forEachOrganization(() => {
					recoveries.push(requireOrganizationId());
				}),
		});
		try {
			await runInOrganization(first, async () => {
				pump.message(row);
				await vi.advanceTimersByTimeAsync(0);
				expect(failed).toHaveBeenCalledOnce();
				runInOrganization(second, () =>
					pump.message({ ...row, organizationId: second }),
				);
				await vi.advanceTimersByTimeAsync(1000);
				expect(requireOrganizationId()).toBe(first);
				expect(recoveries).toEqual([first, second]);
			});
		} finally {
			await pump.close();
		}
	});
	it("keeps notifications that commit while the startup recovery is still running", async () => {
		vi.useFakeTimers();
		const dispatch = vi.fn(async () => {});
		let complete = () => {};
		const recover = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					complete = resolve;
				}),
		);
		const pump = createInboundWakePump({ dispatch, recover, failed: vi.fn() });
		pump.recover();
		await vi.advanceTimersByTimeAsync(0);
		pump.message(row);
		expect(dispatch).not.toHaveBeenCalled();
		complete();
		await vi.advanceTimersByTimeAsync(0);
		expect(dispatch).toHaveBeenCalledWith(row);
		await pump.close();
	});
});
