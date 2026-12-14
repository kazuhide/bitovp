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
		name: "動画をストレージから検査",
	});
	if (role === "OPERATOR") expect(storage).toHaveAttribute("href", "/storage");
	else expect(storage).toBeNull();
});
