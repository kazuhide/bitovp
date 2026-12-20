import type { IntakeQcSelection } from "@bitovp/core";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { mergeWizardDraft, projectWizardDraft } from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import { DEFAULT_WIZARD_STATE, type WizardState } from "./build-plan";
import { IntakeQcControl, pendingIntakeQc } from "./intake-qc";

const mock = vi.hoisted(() => ({ request: vi.fn(), change: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiFetch: mock.request }));
vi.mock("@/app/storage/file-qc-start-dialog", () => ({
	FileQcStartDialog: () => <div role="dialog" />,
}));
const file = {
	key: "main",
	inputKey: "main",
	kind: "GENERIC_S3" as const,
	credentialId: "00000000-0000-4000-8000-00000000000a",
	bucket: "test-media",
	path: "/Film/master.mov",
};
const selection = {
	reportId: "00000000-0000-4000-8000-00000000000b",
	targetDigest: "a".repeat(64),
};
function TestControl({
	enabled = true,
	files = [file],
	initial,
}: {
	enabled?: boolean;
	files?: (typeof file)[];
	initial?: IntakeQcSelection;
}) {
	const [intakeQc, set] = useState(initial);
	return (
		<FeatureFlagsProvider flags={{ qcVmaf: enabled }}>
			<IntakeQcControl
				state={{ inputFiles: files, intakeQc }}
				onChange={(value) => {
					set(value);
					mock.change(value);
				}}
			/>
		</FeatureFlagsProvider>
	);
}
afterEach(() => vi.clearAllMocks());
describe("input QC wizard", () => {
	it("offers a native selector and keyboard help, and clears a prior pass when rechecking", async () => {
		const user = userEvent.setup();
		renderWithQuery(<TestControl />);
		const summary = screen.getByText("Input QC before encoding (optional)", {
			selector: "summary",
		});
		expect(summary.closest("details")).not.toHaveAttribute("open");
		await user.click(summary);
		expect(summary.closest("details")).toHaveAttribute("open");
		const select = screen.getByRole("combobox", {
			name: "Input QC before encoding",
		});
		expect(select).toHaveValue("off");
		expect(mock.request).not.toHaveBeenCalled();
		await user.tab();
		await user.keyboard("{Enter}");
		expect((await screen.findByRole("tooltip")).textContent).toContain("4 GiB");
		await user.keyboard("{Escape}");
		mock.request.mockResolvedValueOnce({
			status: "PASSED",
			selection,
			reportId: selection.reportId,
		});
		await user.selectOptions(select, "required");
		expect(await screen.findByText("Input verified")).toBeInTheDocument();
		expect(mock.request).toHaveBeenCalledWith("/api/file-qc/encoding-input", {
			method: "POST",
			body: expect.any(String),
		});
		expect(JSON.parse(mock.request.mock.calls[0]?.[1].body)).toEqual({
			kind: file.kind,
			credentialId: file.credentialId,
			bucket: file.bucket,
			objectKey: "Film/master.mov",
		});
		expect(mock.change).toHaveBeenLastCalledWith(selection);
		mock.request.mockResolvedValueOnce({
			status: "REVIEW_REQUIRED",
			reportId: selection.reportId,
		});
		await user.click(
			screen.getByRole("button", { name: "Check latest report" }),
		);
		expect(await screen.findByText("Review warnings")).toBeInTheDocument();
		expect(mock.change).toHaveBeenLastCalledWith(pendingIntakeQc);
		expect(screen.getByRole("link", { name: "Open report" })).toHaveAttribute(
			"href",
			`/qc/files/${selection.reportId}`,
		);
		await user.selectOptions(select, "off");
		expect(mock.change).toHaveBeenLastCalledWith(undefined);
		expect(screen.queryByRole("status")).toBeNull();
	});
	it("opens a scan dialog only on demand and never converts a pending or failed lookup into permission", async () => {
		const user = userEvent.setup();
		renderWithQuery(<TestControl />, "ja");
		await user.click(
			screen.getByText("エンコード前の入力 QC（任意）", {
				selector: "summary",
			}),
		);
		mock.request.mockResolvedValueOnce({ status: "NOT_FOUND" });
		await user.selectOptions(
			screen.getByRole("combobox", { name: "エンコード前の入力 QC" }),
			"required",
		);
		expect(
			await screen.findByText("入力の全編検査がありません"),
		).toBeInTheDocument();
		expect(mock.change).toHaveBeenCalledExactlyOnceWith(pendingIntakeQc);
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "ファイル QC を実行" }),
		);
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(mock.request).toHaveBeenCalledOnce();
	});
	it("keeps a saved requirement when the source is unsupported, access is unavailable or QC is disabled", async () => {
		const user = userEvent.setup();
		const view = renderWithQuery(
			<TestControl files={[]} initial={pendingIntakeQc} />,
		);
		expect(
			screen.getByRole("button", { name: "Check latest report" }),
		).toBeDisabled();
		expect(mock.request).not.toHaveBeenCalled();
		view.rerender(<TestControl />);
		mock.request.mockRejectedValueOnce(new Error("private"));
		await user.click(
			screen.getByRole("button", { name: "Check latest report" }),
		);
		await waitFor(() =>
			expect(screen.getByRole("status")).toHaveTextContent(
				"Unable to verify input",
			),
		);
		view.rerender(<TestControl enabled={false} />);
		expect(screen.getByRole("status")).toHaveTextContent("QC disabled");
		expect(
			screen
				.getByText(/Input QC before encoding .*QC disabled/, {
					selector: "summary",
				})
				.closest("details"),
		).toHaveAttribute("open");
		expect(screen.queryByText(/optional/, { selector: "summary" })).toBeNull();
		expect(screen.getByRole("combobox")).toHaveValue("required");
	});
	it("retains required and selected states across draft restoration", () => {
		for (const intakeQc of [selection, pendingIntakeQc]) {
			const state: WizardState = {
				...DEFAULT_WIZARD_STATE,
				inputFiles: [file],
				intakeQc,
			};
			const draft = projectWizardDraft("vod", state);
			expect(
				mergeWizardDraft(DEFAULT_WIZARD_STATE, draft, "vod").intakeQc,
			).toEqual(intakeQc);
		}
	});
});
