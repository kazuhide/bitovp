import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { CredentialWatch } from "./credential-watch";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("@/lib/auth/use-role-access", () => import("@/test/owner-role-access"));

it("only toggles this credential's S3 rules and routes reset acknowledgement through settings", async () => {
	const rule = {
		id: "active",
		name: "Review",
		credentialId: "selected",
		triggerMode: "AWS_S3_EVENT",
		enabled: true,
		awsManagedEventRouting: true,
		syncVersion: 7,
		syncedVersion: 6,
		bucket: "source",
		prefix: "in/",
	};
	apiFetch.mockResolvedValue([
		rule,
		{
			...rule,
			id: "blocked",
			name: "Blocked",
			enabled: false,
			disarmedByResetAt: "2026-12-18T00:00:00.000Z",
		},
		{
			...rule,
			id: "other",
			name: "Different credential",
			credentialId: "other",
		},
		{ ...rule, id: "poll", name: "Poll", triggerMode: "POLL" },
	]);
	renderWithQuery(<CredentialWatch credentialId="selected" />);
	expect(await screen.findByRole("link", { name: /Review/ })).toHaveAttribute(
		"href",
		"/settings/watch-folders?credentialId=selected&ruleId=active",
	);
	expect(
		screen.getByRole("link", { name: "Add watch folder" }),
	).toHaveAttribute("href", "/settings/watch-folders?credentialId=selected");
	expect(screen.queryByText(/Different credential|Poll/)).toBeNull();
	expect(screen.getAllByText("Sync pending")).toHaveLength(2);
	expect(screen.getAllByRole("button")).toHaveLength(1);
	await userEvent.click(
		screen.getByRole("button", { name: "Disable watch folder for Review" }),
	);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith("/api/watch-rules/active", {
			method: "PATCH",
			body: JSON.stringify({ enabled: false }),
		}),
	);
});
