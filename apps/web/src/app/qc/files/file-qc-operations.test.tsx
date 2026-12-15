import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { FileQcClient } from "./file-qc-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

it("keeps the selected output verdict visible on an empty cohort without a first-use prompt", async () => {
	const operations = {
		ops: "qc",
		opFrom: "1735689600000",
		opTo: "1735691400000",
		opSample: "only",
		opFilter: "File QC output",
		opResult: "fail",
	} as const;
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? OPERATOR_SESSION : { items: [] },
	);
	renderWithQuery(<FileQcClient operations={operations} />, "ja");
	expect(
		await screen.findByText("この条件に一致する検査はありません。"),
	).toBeVisible();
	expect(screen.getByText(/ファイル QC 出力 · /)).toBeVisible();
	expect(screen.getByText(/test ラベルのみ/)).toBeVisible();
	expect(
		screen.getByRole("link", { name: "運用画面の条件を解除" }),
	).toHaveAttribute("href", "/qc/files");
	expect(
		screen.queryByRole("link", { name: "ストレージの動画を検査" }),
	).toBeNull();
	expect(
		apiFetch.mock.calls.some(
			([url]) =>
				url ===
				`/api/file-qc/jobs?${new URLSearchParams({ ...operations, includeSummary: "1" })}`,
		),
	).toBe(true);
});
