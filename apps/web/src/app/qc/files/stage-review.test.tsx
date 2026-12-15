import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { expect, it } from "vitest";
import { renderWithQuery } from "@/test/render";
import type { FileQcListItem } from "./file-qc-shared";
import { allFiles, GateStatus, laneFor, visibleJobs } from "./stage-review";

const base = {
	id: "A1",
	objectKey: "movie.mp4",
	direction: "INTAKE",
	verdict: "PASS",
	status: "FINISHED",
	cancelRequestedAt: null,
} as FileQcListItem;
it("a pending, failed, cancelled or quick inspection never enters the passed filter", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(
				"PENDING",
				"FINISHED",
				"STAGING",
				"CANCELED",
				"ERROR",
				"PROBING",
				"EVALUATING",
				"ANALYZING",
			) as fc.Arbitrary<FileQcListItem["status"]>,
			fc.boolean(),
			fc.boolean(),
			(status, quick, cancel) => {
				const job: FileQcListItem = {
					...base,
					status,
					mode: quick ? "FAST_STRUCTURAL" : undefined,
					cancelRequestedAt: cancel ? "now" : null,
				};
				expect(laneFor(job) === "PASSED").toBe(
					status === "FINISHED" && !quick && !cancel,
				);
			},
		),
	);
});
it("separates failures from measurement issues and repairs", () => {
	expect(laneFor({ ...base, verdict: "FAIL" })).toBe("FAILURE");
	expect(laneFor({ ...base, verdict: "NEEDS_REMEDIATION" })).toBe("REPAIR");
	expect(laneFor({ ...base, verdict: null })).toBe("ISSUES");
	expect(laneFor({ ...base, status: "ERROR", verdict: null })).toBe("ISSUES");
});
it("filters each stage by storage name and leads with an actionable reason", async () => {
	const one = {
		...base,
		direction: "OUTPUT" as const,
		id: "B",
		referenceQcJobId: "A1",
	};
	expect(
		visibleJobs([base, one], {
			...allFiles,
			direction: "OUTPUT",
			name: " MOVIE ",
		}),
	).toEqual([one]);
	const user = userEvent.setup();
	renderWithQuery(<GateStatus direction="OUTPUT" gate="UNVERSIONED" />, "ja");
	expect(screen.getByText("バージョン管理を有効にして再検査")).toBeVisible();
	await user.click(screen.getByRole("button", { name: /納品前/ }));
	expect(await screen.findByText(/実行時に/)).toBeVisible();
});
