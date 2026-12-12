import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";

const apiFetch = vi.fn();
const push = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { FileQcStartDialog } from "./file-qc-start-dialog";
import { ObjectTable } from "./object-table";

const credentialId = "30000000-0000-4000-8000-000000000001";
const id = "30000000-0000-4000-8000-000000000002";
const target = {
	credentialId,
	bucket: "fixture",
	objectKey: "media/example.mov",
};

beforeEach(() => vi.resetAllMocks());

it("shows File QC beside Inspect only for an object and opens the dialog without starting work", async () => {
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: { standards: ["STANDARD_FULL_GUARD"], items: [] },
	);
	const user = userEvent.setup();
	const run = vi.fn();
	const view = renderWithQuery(
		<ObjectTable
			prefixes={["media/"]}
			objects={[{ key: target.objectKey, size: 42 }]}
			isLoading={false}
			hasNextPage={false}
			isFetchingNextPage={false}
			onFetchNextPage={() => {}}
			onOpenPrefix={() => {}}
			onInspect={() => {}}
			onRunFileQc={run}
		/>,
	);
	const row = screen.getByRole("row", { name: /example.mov/u });
	expect(
		within(row).getByRole("button", { name: `Inspect ${target.objectKey}` }),
	).toBeInTheDocument();
	await user.click(
		within(row).getByRole("button", {
			name: `Run File QC ${target.objectKey}`,
		}),
	);
	expect(run).toHaveBeenCalledExactlyOnceWith(
		target.objectKey,
		expect.any(HTMLButtonElement),
	);
	view.rerender(<FileQcStartDialog target={target} onClose={() => {}} />);
	const dialog = await screen.findByRole("dialog");
	const start = await within(dialog).findByRole("button", {
		name: "Run File QC",
	});
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	apiFetch.mockImplementationOnce(async () => ({ id }));
	await user.click(start);
	await waitFor(() => expect(push).toHaveBeenCalledWith(`/qc/files/${id}`));
	const [, request] =
		apiFetch.mock.calls.find(
			([url, init]) => url === "/api/file-qc/jobs" && init?.method === "POST",
		) ?? [];
	expect(JSON.parse(request.body)).toEqual({
		...target,
		direction: "INTAKE",
		requestKey: expect.any(String),
	});
});

it("withholds File QC submission and storage profile reads from viewers", async () => {
	apiFetch.mockImplementation(async () => ({
		...OPERATOR_SESSION,
		role: "VIEWER",
	}));
	renderWithQuery(<FileQcStartDialog target={target} onClose={() => {}} />);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith("/api/auth/session", {
			cache: "no-store",
		}),
	);
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	expect(apiFetch).not.toHaveBeenCalledWith("/api/file-qc/profiles");
});
