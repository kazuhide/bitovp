import { expect, it } from "vitest";
import { routeError, vmafRetentionConflict } from "./http";

it.each([
	["VmafJob_activeMeasurement_fkey", "VMAF_MEASUREMENT_ACTIVE"],
	["VmafJob_requiredReport_fkey", "VMAF_REPORT_REQUIRED"],
])("shows the same deletion conflict for both driver metadata formats of %s", async (constraint, code) => {
	for (const meta of [
		{ constraint },
		{ field_name: `${constraint} (index)` },
	]) {
		const failure = {
			code: "P2003",
			meta,
			message: "database connection detail",
		};
		expect(vmafRetentionConflict(failure)).toBe(code);
		const response = routeError(failure);
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body).toMatchObject({ details: { code } });
		expect(body.error).not.toMatch(/connection detail|_fkey/);
	}
});

it("does not classify unrelated database failures as active QC work", () => {
	expect(
		vmafRetentionConflict({
			code: "P2003",
			meta: { constraint: "unrelated_fkey" },
		}),
	).toBeUndefined();
	expect(
		vmafRetentionConflict({
			code: "P2034",
			meta: { constraint: "VmafJob_requiredReport_fkey" },
		}),
	).toBeUndefined();
});
