import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { FileQcClient } from "./file-qc-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

it.each([
	"OPERATOR",
	"VIEWER",
])("offers local WAV inspection to %s and restricts the storage action", async (role) => {
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? { ...OPERATOR_SESSION, role } : { items: [] },
	);
	const user = userEvent.setup();
	renderWithQuery(<FileQcClient />, "ja");
	await user.click(
		await screen.findByRole("button", { name: "WAV を端末内で検査" }),
	);
	expect(screen.getByRole("region", { name: "ADM BWF 検査" })).toBeVisible();
	const storage = screen.queryByRole("link", {
		name: "ストレージの動画を検査",
	});
	if (role === "OPERATOR") expect(storage).toHaveAttribute("href", "/storage");
	else expect(storage).toBeNull();
});

it("shows each file’s detection count and leading review without fabricating a timestamp", async () => {
	const job = {
		direction: "INTAKE",
		status: "FINISHED",
		verdict: "PASS_WITH_WARNINGS",
		createdAt: "2026-12-10T00:00:00Z",
	};
	const summary = {
		count: 3,
		severity: "WARN",
		ruleId: "VIDEO_BLACK",
		category: "VIDEO_DEFECT",
		startSec: 62.345,
		reviewStatus: "CONFIRMED",
		confirmedIntentional: true,
		unmeasured: false,
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: {
					items: [
						{ ...job, id: "a", objectKey: "a.mp4", queueSummary: summary },
						{
							...job,
							id: "b",
							objectKey: "b.mp4",
							queueSummary: {
								...summary,
								count: 1,
								category: "ARTIFACT_SPEC",
								ruleId: "duration",
								startSec: null,
								reviewStatus: "OPEN",
								confirmedIntentional: false,
								unmeasured: true,
							},
						},
					],
				},
	);
	renderWithQuery(<FileQcClient />, "ja");
	const first = (await screen.findByText("00:01:02.345")).closest("li");
	expect(first).toHaveTextContent("a.mp4");
	expect(first).toHaveTextContent("エラー・警告 3 件");
	expect(first).toHaveTextContent("警告 · 黒画面");
	expect(first).toHaveTextContent("意図どおりと確認済み");
	const second = screen.getByText("b.mp4").closest("li");
	expect(second).toHaveTextContent("duration");
	expect(second).toHaveTextContent("未測定");
	expect(second).toHaveTextContent("確認待ち");
	expect(second).not.toHaveTextContent("00:00:00.000");
});
