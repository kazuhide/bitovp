import { expect, it } from "vitest";
import { operationsListPath, parseOperationsFilter } from "./operations-filter";

const window = {
	opFrom: "1735689600000",
	opTo: "1735691400000",
	opSample: "all",
};
it("keeps direct visits unfiltered but refuses incomplete or malformed selections", () => {
	expect(parseOperationsFilter({})).toBeUndefined();
	for (const query of [
		{ ops: "submitted" },
		{ ...window, ops: "finished", opResult: "fail" },
		{ ...window, ops: "priority", opFilter: "90", opResult: "pass" },
		{ ...window, ops: "priority", opFilter: "101" },
		{ ...window, ops: "qc" },
		{ ...window, ops: "status", opFilter: "DRAFT" },
		{ ...window, ops: "finished", opTo: window.opFrom },
		{ ...window, ops: "finished", opSample: ["all", "exclude"] },
	])
		expect(parseOperationsFilter(query)).toBeNull();
});
it.each([
	"File QC intake",
	"File QC output",
	"VMAF gate",
])("routes %s explicitly", (opFilter) => {
	const selection = parseOperationsFilter({
		...window,
		ops: "qc",
		opResult: "missing",
		opFilter,
	});
	if (!selection) throw Error("missing selection");
	expect(operationsListPath(selection)).toBe(
		opFilter === "VMAF gate" ? "/vod/jobs" : "/qc/files",
	);
});
