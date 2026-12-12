import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import type { FileQcProfileItem } from "../files/file-qc-shared";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

import { ApiError } from "@/lib/api";
import { FileQcClient } from "../files/file-qc-client";
import { FileQcProfilesClient } from "./file-qc-profiles-client";

const id = "50000000-0000-4000-8000-000000000001";
const standards = ["STANDARD_FULL_GUARD", "OUTPUT_FOCUSED", "STRICT_DUAL_FULL"];
const storedRules = {
	formatVersion: 1,
	standardProfile: "STANDARD_FULL_GUARD",
	ignoreRegions: { headSec: 0, tailSec: 0, explicitRanges: [] },
	rules: [],
};
const profile = {
	id,
	slug: "intake-slate",
	name: "Intake slate",
	description: "Original",
	direction: "INTAKE",
	revision: 1,
	isBuiltIn: false,
	rules: storedRules,
} satisfies FileQcProfileItem;
const viewer = { ...OPERATOR_SESSION, role: "VIEWER" };
const admin = { ...OPERATOR_SESSION, role: "ADMIN" };

beforeEach(() => vi.resetAllMocks());

it("links from File QC and shows localized standard and organization profiles to read-only viewers", async () => {
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return viewer;
		if (url === "/api/file-qc/jobs") return { items: [] };
		if (url === "/api/file-qc/profiles") return { standards, items: [profile] };
		throw new Error(`Unexpected request ${url}`);
	});
	const view = renderWithQuery(<FileQcClient />, "ja");
	expect(screen.getByRole("link", { name: "QC プロファイル" })).toHaveAttribute(
		"href",
		"/qc/profiles",
	);
	view.rerender(<FileQcProfilesClient />);
	expect(await screen.findByText("出力重視")).toBeInTheDocument();
	expect(screen.getAllByText("読み取り専用")).toHaveLength(3);
	expect(screen.getByText(profile.name)).toBeInTheDocument();
	expect(
		screen.queryByRole("button", { name: "QC プロファイルを作成" }),
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole("button", { name: `${profile.name} を編集` }),
	).not.toBeInTheDocument();
});

it("creates an organization profile from a standard profile with validated rule overrides and ignore ranges", async () => {
	let profiles: FileQcProfileItem[] = [];
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return admin;
		if (url !== "/api/file-qc/profiles")
			throw new Error(`Unexpected request ${url}`);
		if (init?.method === "POST") {
			profiles = [{ ...profile, ...JSON.parse(String(init.body)) }];
			return profiles[0];
		}
		return { standards, items: profiles };
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcProfilesClient />);
	await user.click(
		await screen.findByRole("button", {
			name: "Copy Output focused to an organization profile",
		}),
	);
	const dialog = within(screen.getByRole("dialog", { name: "New QC profile" }));
	expect(dialog.getByLabelText("Standard base")).toHaveValue("OUTPUT_FOCUSED");
	await user.type(dialog.getByLabelText("Name"), "Output delivery");
	await user.type(
		dialog.getByLabelText("Profile identifier"),
		"output-delivery",
	);
	await user.selectOptions(dialog.getByLabelText("Check direction"), "OUTPUT");
	await user.clear(dialog.getByLabelText("Ignore from start (seconds)"));
	await user.type(dialog.getByLabelText("Ignore from start (seconds)"), "7.25");
	const ranges = [{ startSec: 30, endSec: 35, reason: "Slate" }];
	await user.clear(dialog.getByLabelText("Explicit ignore ranges (JSON)"));
	await user.paste(JSON.stringify(ranges));
	const overrides = [
		{ id: "VIDEO_BLACK", severity: "WARN", thresholds: { minimumMs: 1000 } },
	];
	await user.clear(dialog.getByLabelText("Rule overrides (JSON)"));
	await user.paste("{");
	await user.click(dialog.getByRole("button", { name: "Save" }));
	expect(await dialog.findByRole("alert")).toHaveTextContent(
		"Check the rule overrides and the ignore ranges.",
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	await user.clear(dialog.getByLabelText("Rule overrides (JSON)"));
	await user.paste(JSON.stringify(overrides));
	await user.click(dialog.getByRole("button", { name: "Save" }));
	expect(await screen.findByText("Output delivery")).toBeInTheDocument();
	const [, request] =
		apiFetch.mock.calls.find(([, init]) => init?.method === "POST") ?? [];
	expect(JSON.parse(request.body)).toEqual({
		slug: "output-delivery",
		name: "Output delivery",
		description: "",
		direction: "OUTPUT",
		rules: {
			formatVersion: 1,
			standardProfile: "OUTPUT_FOCUSED",
			ignoreRegions: { headSec: 7.25, tailSec: 0, explicitRanges: ranges },
			rules: [{ ...overrides[0], enabled: true }],
		},
	});
});

it("retains the operator's draft after a stale write and applies it only with explicit acceptance of the new revision", async () => {
	const latest = {
		...profile,
		revision: 2,
		description: "Concurrent description",
		rules: {
			...storedRules,
			ignoreRegions: { ...storedRules.ignoreRegions, tailSec: 8 },
		},
	};
	let current: FileQcProfileItem = profile;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return admin;
		if (url === "/api/file-qc/profiles") return { standards, items: [current] };
		if (url === `/api/file-qc/profiles/${id}` && init?.method === "PATCH") {
			const { expectedRevision, ...changes } = JSON.parse(String(init.body));
			if (expectedRevision === 1) {
				current = latest;
				throw new ApiError(409, "Stale revision");
			}
			current = { ...current, ...changes, revision: 3 };
			return current;
		}
		throw new Error(`Unexpected request ${url}`);
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcProfilesClient />);
	await user.click(
		await screen.findByRole("button", { name: "Edit Intake slate" }),
	);
	const dialog = within(
		screen.getByRole("dialog", { name: "Edit Intake slate" }),
	);
	await user.clear(dialog.getByLabelText("Name"));
	await user.type(dialog.getByLabelText("Name"), "Draft name");
	await user.clear(dialog.getByLabelText("Ignore from start (seconds)"));
	await user.type(dialog.getByLabelText("Ignore from start (seconds)"), "4");
	await user.click(dialog.getByRole("button", { name: "Save" }));
	expect(await dialog.findByRole("alert")).toHaveTextContent(
		"Your edits are still here",
	);
	expect(dialog.getByLabelText("Name")).toHaveValue("Draft name");
	expect(dialog.getByLabelText("Ignore from start (seconds)")).toHaveValue(4);
	expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
	await user.click(
		await dialog.findByRole("button", { name: "Keep my edits on revision 2" }),
	);
	expect(dialog.getByLabelText("Name")).toHaveValue("Draft name");
	expect(dialog.getByLabelText("Description")).toHaveValue(
		"Concurrent description",
	);
	expect(dialog.getByLabelText("Ignore from end (seconds)")).toHaveValue(8);
	await user.click(dialog.getByRole("button", { name: "Save" }));
	await waitFor(() =>
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
	);
	const writes = apiFetch.mock.calls.flatMap(([, init]) =>
		init?.method === "PATCH" ? [JSON.parse(String(init.body))] : [],
	);
	expect(writes).toEqual([
		{
			expectedRevision: 1,
			name: "Draft name",
			rules: {
				...storedRules,
				ignoreRegions: { ...storedRules.ignoreRegions, headSec: 4 },
			},
		},
		{
			expectedRevision: 2,
			name: "Draft name",
			rules: {
				...storedRules,
				ignoreRegions: { ...storedRules.ignoreRegions, headSec: 4, tailSec: 8 },
			},
		},
	]);
});
