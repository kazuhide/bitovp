import type { CredentialSummaryWire } from "@bitovp/core";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery as render } from "@/test/render";
import {
	missingPoisCredential,
	PoisCredentialSelect,
} from "./pois-credential-select";

const data: CredentialSummaryWire[] = [
	{
		id: "stored",
		label: "Ad server",
		provider: "POIS_ENDPOINT",
		hasSecret: true,
		config: {},
		createdAt: "",
		updatedAt: "",
	},
	{
		id: "wrong",
		label: "Storage",
		provider: "AWS_S3",
		hasSecret: true,
		config: {},
		createdAt: "",
		updatedAt: "",
	},
	{
		id: "missing",
		label: "Empty",
		provider: "POIS_ENDPOINT",
		hasSecret: false,
		config: {},
		createdAt: "",
		updatedAt: "",
	},
];
const success = { status: "success" as const, data, error: null };

it("uses only available POIS labels and permits explicit removal of an unavailable selection", async () => {
	const onChange = vi.fn();
	const view = render(
		<PoisCredentialSelect
			id="old-credential"
			list={success}
			onChange={onChange}
		/>,
	);
	const select = screen.getByRole("combobox", {
		name: "POIS credential (optional)",
	});
	expect(select).toBeInvalid();
	expect(view.container.innerHTML).not.toContain("old-credential");
	expect(screen.queryByRole("textbox")).toBeNull();
	expect(
		screen.getAllByRole("option").map((option) => option.textContent),
	).toEqual(["Saved credentials", "Use no credentials", "Ad server"]);
	expect(onChange).not.toHaveBeenCalled();
	await userEvent.selectOptions(select, "");
	await userEvent.selectOptions(select, "stored");
	expect(onChange.mock.calls).toEqual([[undefined], ["stored"]]);
	expect(missingPoisCredential("stored", data)).toBe(false);
	expect(missingPoisCredential(undefined, undefined)).toBe(false);
	for (const id of ["old-credential", "missing", "wrong"])
		expect(missingPoisCredential(id, data)).toBe(true);
});

it("distinguishes loading, no matches and permission or read failures even with cached data", () => {
	const onChange = vi.fn();
	const view = render(
		<PoisCredentialSelect
			list={{ status: "pending", data: undefined, error: null }}
			onChange={onChange}
		/>,
	);
	expect(screen.getByRole("combobox")).toBeDisabled();
	expect(screen.getByText(/Loading POIS/)).toBeVisible();
	view.rerender(
		<PoisCredentialSelect
			list={{ ...success, data: [] }}
			onChange={onChange}
		/>,
	);
	expect(screen.getByText(/No POIS credentials/)).toBeVisible();
	for (const code of [403, 500]) {
		view.rerender(
			<PoisCredentialSelect
				list={{
					status: "error",
					data,
					error: new ApiError(code, "sensitive upstream text"),
				}}
				onChange={onChange}
			/>,
		);
		expect(screen.getByRole("combobox")).toBeDisabled();
		expect(screen.queryByText("Ad server")).toBeNull();
		expect(
			screen.queryByText(/sensitive upstream|No POIS credentials/),
		).toBeNull();
		expect(screen.getByRole("combobox")).toHaveAccessibleDescription(
			code === 403 ? /permission/ : /credentials/i,
		);
	}
	expect(onChange).not.toHaveBeenCalled();
});
