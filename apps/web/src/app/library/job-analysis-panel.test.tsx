import { act, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { testActivityStream } from "@/test/activity-stream";
import { renderWithQuery } from "@/test/render";
import { useJobAnalysis } from "./job-analysis-panel";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ apiFetch: read }));

function AnalysisStatus() {
	const analysis = useJobAnalysis("job", true);
	return <output>{analysis.data?.source?.state}</output>;
}

it("shows worker recovery from ERROR through RUNNING to READY when changes commit", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	read.mockResolvedValue({ enabled: true, source: { state: "ERROR" } });
	const view = renderWithQuery(<AnalysisStatus />);
	const activity = testActivityStream(view.client);
	try {
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(screen.getByRole("status")).toHaveTextContent("ERROR");
		for (const state of ["RUNNING", "READY"]) {
			read.mockResolvedValue({ enabled: true, source: { state } });
			activity.send({ area: "library" });
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(screen.getByRole("status")).toHaveTextContent(state);
		}
		const reads = read.mock.calls.length;
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(read).toHaveBeenCalledTimes(reads);
	} finally {
		activity.close();
		view.unmount();
		vi.useRealTimers();
	}
});
