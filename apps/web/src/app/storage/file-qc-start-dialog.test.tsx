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

import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { FileQcStartDialog } from "./file-qc-start-dialog";
import { ObjectTable } from "./object-table";
import { StorageClient } from "./storage-client";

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

it("submits a structure inspection without selecting an output preset or reference", async () => {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "POST") return { id };
		return { standards: ["STANDARD_FULL_GUARD"], items: [] };
	});
	const user = userEvent.setup();
	renderWithQuery(
		<FileQcStartDialog
			target={target}
			supportsFastStructural
			onClose={() => {}}
		/>,
	);
	const dialog = await screen.findByRole("dialog");
	await user.selectOptions(
		within(dialog).getByRole("combobox", { name: "Inspection scope" }),
		"FAST_STRUCTURAL",
	);
	await user.selectOptions(
		within(dialog).getByRole("combobox", { name: "Check direction" }),
		"OUTPUT",
	);
	expect(
		within(dialog).queryByRole("combobox", { name: "Delivery specification" }),
	).not.toBeInTheDocument();
	await user.click(
		within(dialog).getByRole("button", { name: "Inspect structure" }),
	);
	await waitFor(() => expect(push).toHaveBeenCalledWith(`/qc/files/${id}`));
	const post = apiFetch.mock.calls.find(
		([url, init]) => url === "/api/file-qc/jobs" && init?.method === "POST",
	);
	expect(JSON.parse(post?.[1]?.body)).toEqual({
		...target,
		direction: "OUTPUT",
		mode: "FAST_STRUCTURAL",
		requestKey: expect.any(String),
	});
});

it("offers intentional interval comparison only for a qualified intake and the effective strict output profile", async () => {
	const required = "30000000-0000-4000-8000-000000000003";
	const preset = "30000000-0000-4000-8000-000000000004";
	const ordinary = "30000000-0000-4000-8000-000000000005";
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === "/api/file-qc/profiles")
			return {
				standards: [
					"STANDARD_FULL_GUARD",
					"STRICT_DUAL_FULL",
					"FULL_SIGNAL_REVIEW",
				],
				items: [
					{
						id: required,
						direction: "OUTPUT",
						name: "Delivery strict",
						rules: { formatVersion: 1, standardProfile: "STRICT_DUAL_FULL" },
					},
				],
			};
		if (url === "/api/file-qc/specs")
			return {
				items: [
					{ id: preset, name: "Fixed strict delivery", qcProfileId: required },
				],
			};
		if (url.startsWith("/api/file-qc/jobs?"))
			return {
				items: [
					{ id, objectKey: "approved.mov", createdAt: "2026-12-12" },
					{
						id: ordinary,
						objectKey: "unreviewed.mov",
						createdAt: "2026-12-12",
					},
				],
			};
		if (url === `/api/file-qc/jobs/${id}`)
			return { intentionalIntake: { hasConfirmedFindings: true } };
		if (url === `/api/file-qc/jobs/${ordinary}`)
			return { intentionalIntake: { hasConfirmedFindings: false } };
		if (init?.method === "POST") return { id };
		throw new Error(`Unexpected test request ${url}`);
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcStartDialog target={target} onClose={() => {}} />);
	const dialog = await screen.findByRole("dialog");
	await user.selectOptions(
		within(dialog).getByLabelText("Check direction"),
		"OUTPUT",
	);
	const reference = within(dialog).getByLabelText("Reference intake report");
	await within(dialog).findByRole("option", { name: /approved.mov/u });
	await user.selectOptions(reference, id);
	const option = { name: "Compare approved intake intervals" };
	expect(
		within(dialog).queryByRole("checkbox", option),
	).not.toBeInTheDocument();
	const profile = within(dialog).getByLabelText("QC profile");
	await user.selectOptions(profile, "STRICT_DUAL_FULL");
	await user.click(await within(dialog).findByRole("checkbox", option));
	await user.selectOptions(reference, ordinary);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith(`/api/file-qc/jobs/${ordinary}`),
	);
	expect(
		within(dialog).queryByRole("checkbox", option),
	).not.toBeInTheDocument();
	await user.selectOptions(profile, "FULL_SIGNAL_REVIEW");
	expect(
		await within(dialog).findByRole("checkbox", {
			name: "Compare intake transitions and silence",
		}),
	).not.toBeChecked();
	await user.selectOptions(profile, "STRICT_DUAL_FULL");
	await user.selectOptions(reference, id);
	expect(await within(dialog).findByRole("checkbox", option)).not.toBeChecked();
	await user.selectOptions(
		within(dialog).getByLabelText("Delivery specification"),
		preset,
	);
	expect(profile).toBeDisabled();
	await user.click(await within(dialog).findByRole("checkbox", option));
	await user.click(within(dialog).getByRole("button", { name: "Run File QC" }));
	await waitFor(() => expect(push).toHaveBeenCalledWith(`/qc/files/${id}`));
	const post = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	expect(JSON.parse(post?.[1]?.body)).toEqual({
		...target,
		direction: "OUTPUT",
		presetId: preset,
		referenceQcJobId: id,
		compareKnownIntakeFindings: true,
		requestKey: expect.any(String),
	});
});

const org = "40000000-0000-4000-8000-000000000177";
const fixtureSource = {
	id,
	status: "FINISHED",
	direction: "INTAKE",
	bucket: target.bucket,
	objectKey: target.objectKey,
	createdAt: "2026-12-14T10:00:00Z",
	sourceIdentity: { versionId: "source-v2" },
	intentionalIntake: { hasConfirmedFindings: true },
	provenance: {
		target: {
			orgId: org,
			credentialId,
			bucket: target.bucket,
			key: target.objectKey,
		},
	},
};
function resumeApi(
	organizationId = org,
	onPost: (body: string) => unknown = () => ({ id: "out" }),
) {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session")
			return { ...OPERATOR_SESSION, organizationId };
		if (url === "/api/credentials")
			return [{ id: credentialId, provider: "AWS_S3", label: "Primary" }];
		if (url === "/api/storage-presets") return [];
		if (url.endsWith("/storage/buckets")) return { buckets: [target.bucket] };
		if (url.includes("/storage/objects?"))
			return { prefixes: [], objects: [{ key: "media/copy.mp4", size: 123 }] };
		if (url === `/api/file-qc/jobs/${id}`) return fixtureSource;
		if (url.startsWith("/api/file-qc/jobs?")) return { items: [] };
		if (url === "/api/file-qc/profiles")
			return {
				standards: [
					"STANDARD_FULL_GUARD",
					"STRICT_DUAL_FULL",
					"FULL_SIGNAL_REVIEW",
				],
				items: [],
			};
		if (url === "/api/file-qc/specs") return { items: [] };
		if (init?.method === "POST") return onPost(String(init.body));
		throw new Error(`Unexpected request ${url}`);
	});
}
function storage(continueFromIntake = true) {
	return (
		<FeatureFlagsProvider flags={{ qcVmaf: true }}>
			<StorageClient
				continuation={continueFromIntake ? { id, output: true } : undefined}
			/>
		</FeatureFlagsProvider>
	);
}
it("preselects the originating intake even outside the first 100 and rechecks the selected output visibly", async () => {
	resumeApi();
	const user = userEvent.setup();
	const view = renderWithQuery(storage());
	const open = await screen.findByRole("button", {
		name: "Run File QC media/copy.mp4",
	});
	expect(screen.getByLabelText("Credential")).toHaveValue(credentialId);
	expect(apiFetch).toHaveBeenCalledWith(
		`/api/credentials/${credentialId}/storage/objects?bucket=fixture&prefix=media%2F`,
	);
	await user.type(screen.getByLabelText("Filter by name"), "copy");
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([url]) => url.endsWith("&search=copy")),
		).toBe(true),
	);
	await user.click(
		await screen.findByRole("button", { name: "Refresh listing" }),
	);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.filter(([url]) => url.endsWith("&search=copy"))
				.length,
		).toBeGreaterThanOrEqual(2),
	);
	await user.click(
		open.isConnected
			? open
			: await screen.findByRole("button", {
					name: "Run File QC media/copy.mp4",
				}),
	);
	const dialog = within(await screen.findByRole("dialog"));
	expect(dialog.getByLabelText("Check direction")).toHaveValue("OUTPUT");
	expect(dialog.getByLabelText("Reference intake report")).toHaveValue(id);
	expect(await dialog.findByText(/source-v2/)).toBeVisible();
	expect(
		dialog.getByRole("option", {
			name: /fixture\/media\/example.mov.*30000000/,
		}),
	).toBeInTheDocument();
	expect(dialog.getByText(/strict full profile/)).toBeVisible();
	await user.selectOptions(
		dialog.getByLabelText("QC profile"),
		"FULL_SIGNAL_REVIEW",
	);
	const approved = await dialog.findByRole("checkbox", {
		name: "Compare intake transitions and silence",
	});
	await user.click(approved);
	expect(approved).toBeChecked();
	await user.selectOptions(
		dialog.getByLabelText("QC profile"),
		"STRICT_DUAL_FULL",
	);
	expect(
		await dialog.findByRole("checkbox", {
			name: "Compare approved intake intervals",
		}),
	).not.toBeChecked();
	await user.click(dialog.getByRole("button", { name: "Run File QC" }));
	await waitFor(() => expect(push).toHaveBeenCalledWith("/qc/files/out"));
	const post = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	expect(JSON.parse(post?.[1].body)).toMatchObject({
		referenceQcJobId: id,
		objectKey: "media/copy.mp4",
		direction: "OUTPUT",
	});
	view.rerender(null);
	view.rerender(storage());
	expect(await screen.findByLabelText("Filter by name")).toHaveValue("copy");
	view.rerender(null);
	view.rerender(storage(false));
	expect(await screen.findByLabelText("Filter by name")).toHaveValue("copy");
});

it("does not carry a storage path or reference into another organization", async () => {
	resumeApi("40000000-0000-4000-8000-000000000188");
	renderWithQuery(storage());
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Could not restore",
	);
	expect(screen.queryByText(/example.mov/)).toBeNull();
	expect(apiFetch).not.toHaveBeenCalledWith("/api/credentials");
});

it("keeps the selected version after preflight and separates its receipt from an actual job", async () => {
	const digest = "6".repeat(64);
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "POST")
			return JSON.parse(String(init.body)).checkVersionOnly
				? { digest, version: null }
				: { id };
		return { standards: ["STANDARD_FULL_GUARD"], items: [] };
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcStartDialog target={target} onClose={() => {}} />);
	await user.click(
		await screen.findByRole("button", { name: "Check object version" }),
	);
	expect(await screen.findByText(/No stable version/)).toBeVisible();
	expect(push).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: "Run File QC" }));
	await waitFor(() => expect(push).toHaveBeenCalledWith(`/qc/files/${id}`));
	expect(
		apiFetch.mock.calls
			.filter(([, init]) => init?.method === "POST")
			.map(([, init]) => JSON.parse(init.body)),
	).toEqual([
		{ ...target, checkVersionOnly: true },
		{
			...target,
			direction: "INTAKE",
			expectedVersionDigest: digest,
			requestKey: expect.any(String),
		},
	]);
});

it("requires a successful retry after a requested version check fails", async () => {
	let checks = 0;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "POST") {
			if (!JSON.parse(String(init.body)).checkVersionOnly)
				throw new Error("Unexpected submission");
			if (!checks++) throw new Error("Missing object");
			return { digest: "7".repeat(64), version: "object-v2" };
		}
		return { standards: ["STANDARD_FULL_GUARD"], items: [] };
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcStartDialog target={target} onClose={() => {}} />);
	const check = await screen.findByRole("button", {
		name: "Check object version",
	});
	await user.click(check);
	expect(await screen.findByText(/Could not verify the version/)).toBeVisible();
	const run = screen.getByRole("button", { name: "Run File QC" });
	expect(run).toBeDisabled();
	await user.click(check);
	expect(await screen.findByText("object-v2")).toBeVisible();
	expect(run).toBeEnabled();
	expect(push).not.toHaveBeenCalled();
});

it("replays the same admission after a lost response and a version check, including a pinned intake", async () => {
	const user = userEvent.setup();
	const digest = "a".repeat(64);
	const attempts: { requestKey: string }[] = [];
	const accepted = new Set<string>();
	resumeApi(org, (body) => {
		const request = JSON.parse(body);
		if (request.checkVersionOnly) return { digest, version: "copy-v1" };
		attempts.push(request);
		accepted.add(request.requestKey);
		if (attempts.length === 1)
			throw new Error("Response lost after acceptance");
		return { id: "out" };
	});
	renderWithQuery(storage());
	await user.click(
		await screen.findByRole("button", { name: "Run File QC media/copy.mp4" }),
	);
	const dialog = within(await screen.findByRole("dialog"));
	expect(await dialog.findByText(/source-v2/)).toBeVisible();
	const submit = await dialog.findByRole("button", { name: "Run File QC" });
	await user.click(submit);
	expect(await dialog.findByRole("alert")).toHaveTextContent(
		"File QC could not be queued.",
	);
	expect(push).not.toHaveBeenCalled();
	await user.click(
		dialog.getByRole("button", { name: "Check object version" }),
	);
	expect(await dialog.findByText("copy-v1")).toBeVisible();
	expect(attempts).toHaveLength(1);
	await user.click(submit);
	await waitFor(() =>
		expect(push).toHaveBeenCalledExactlyOnceWith("/qc/files/out"),
	);
	expect(attempts).toHaveLength(2);
	expect(attempts[0]).toEqual({
		...target,
		objectKey: "media/copy.mp4",
		direction: "OUTPUT",
		referenceQcJobId: id,
		requestKey: expect.any(String),
	});
	expect(attempts[1]).toEqual({
		...attempts[0],
		expectedVersionDigest: digest,
	});
	expect(accepted.size).toBe(1);
});

it("gives changed profiles and references distinct keys and preserves the original key when restored", async () => {
	const user = userEvent.setup();
	const attempts: { requestKey: string }[] = [];
	const digest = "8".repeat(64);
	resumeApi(org, (body) => {
		const request = JSON.parse(body);
		if (request.checkVersionOnly) return { digest, version: "copy-v2" };
		attempts.push(request);
		throw new Error("Response lost after acceptance");
	});
	renderWithQuery(storage());
	await user.click(
		await screen.findByRole("button", { name: "Run File QC media/copy.mp4" }),
	);
	const dialog = within(await screen.findByRole("dialog"));
	await user.click(
		dialog.getByRole("button", { name: "Check object version" }),
	);
	expect(await dialog.findByText("copy-v2")).toBeVisible();
	const tryStart = async () => {
		await user.click(
			await dialog.findByRole("button", { name: "Run File QC" }),
		);
		expect(await dialog.findByRole("alert")).toHaveTextContent(
			"File QC could not be queued.",
		);
	};
	const profile = dialog.getByLabelText("QC profile");
	const reference = dialog.getByLabelText("Reference intake report");
	await tryStart();
	await user.selectOptions(profile, "STRICT_DUAL_FULL");
	await tryStart();
	await user.selectOptions(reference, "");
	await tryStart();
	await user.selectOptions(reference, id);
	await tryStart();
	expect(attempts).toHaveLength(4);
	expect(attempts[0]).toMatchObject({
		referenceQcJobId: id,
		expectedVersionDigest: digest,
	});
	expect(attempts[1]).toMatchObject({
		standardProfile: "STRICT_DUAL_FULL",
		referenceQcJobId: id,
		expectedVersionDigest: digest,
	});
	expect(attempts[2]).not.toHaveProperty("referenceQcJobId");
	expect(
		new Set(attempts.slice(0, 3).map((attempt) => attempt.requestKey)).size,
	).toBe(3);
	expect(attempts[3]).toEqual(attempts[1]);
});
