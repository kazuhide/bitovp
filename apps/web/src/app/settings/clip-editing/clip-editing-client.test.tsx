import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";

const mocks = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	canDiagnose: true,
	session: {
		configured: true,
		authenticated: true,
		mode: "users",
		role: "ADMIN",
		organizationId: "00000000-0000-4000-8000-000000000001",
		actorUserId: "00000000-0000-4000-8000-000000000002",
		effectiveUserId: "00000000-0000-4000-8000-000000000002",
	},
}));
const apiFetch = mocks.apiFetch;
vi.mock("@/lib/api", () => ({
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("@/lib/auth/use-role-access", () => ({
	useMutationAccess: () => mocks.canDiagnose,
}));
vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({ status: "success", data: mocks.session }),
}));

import { ClipEditingClient } from "./clip-editing-client";

beforeEach(() => {
	apiFetch.mockReset();
	mocks.canDiagnose = true;
	mocks.session.organizationId = "00000000-0000-4000-8000-000000000001";
});
const initial = {
	checkedAt: "2026-11-05T00:00:00Z",
	configuration: "CONFIGURED",
	profile: "nvidia",
	worker: { code: "NOT_CHECKED", readyCount: 0, failedCount: 0 },
	gateway: { code: "NOT_CHECKED", scope: "METADATA_ONLY" },
};

const diagnosed = () => ({
	...initial,
	checkedAt: new Date().toISOString(),
	worker: { code: "READY", readyCount: 1, failedCount: 0 },
	gateway: { code: "MODEL_MISMATCH", scope: "METADATA_ONLY" },
});

const inventory = {
	observedAt: Date.now(),
	backend: "CUDA",
	devices: [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5090" }],
	models: ["qwen3.8:27b-q8_0"],
};
const preferences = { method: "LOCAL", version: null, providerEnabled: true };

it("shows the method and cached hardware on the first read without a POST", async () => {
	apiFetch.mockResolvedValueOnce({
		...initial,
		clipMethod: preferences,
		inventory,
	});
	renderWithQuery(<ClipEditingClient />);
	expect(
		await screen.findByText("NVIDIA GeForce RTX 5090"),
	).toBeInTheDocument();
	expect(screen.getByText("qwen3.8:27b-q8_0")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
	expect(apiFetch).toHaveBeenCalledTimes(1);
});

const gpuInventory = () => ({
	observedAt: Date.now(),
	runtimes: [
		{
			runtimeId: "nvidia-cuda",
			bindingDigest: "e".repeat(64),
			profile: "nvidia",
			backend: "CUDA",
			devices: [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5060 Ti" }],
			models: [
				{
					name: "qwen4-local:35b-a3b-q8_0",
					digest: "a".repeat(64),
					runtimeVersion: "0.40.21",
					available: true,
				},
				{
					name: "qwen4-local:35b-a3b-q4_k_m",
					digest: "d".repeat(64),
					runtimeVersion: "0.40.21",
					available: true,
				},
				{
					name: "qwen4:35b-a3b-gguf-bf16",
					digest: "b".repeat(64),
					runtimeVersion: "0.40.21",
					available: false,
				},
			],
		},
		{
			runtimeId: "amd-rocm",
			bindingDigest: "f".repeat(64),
			profile: "amd",
			backend: "ROCm",
			devices: [{ id: "ROCm0", name: "AMD Radeon 890M Graphics" }],
			models: [
				{
					name: "qwen3.8:27b-q8_0",
					digest: "c".repeat(64),
					runtimeVersion: "0.40.14",
					available: true,
				},
			],
		},
	],
});
const nvidiaTarget = {
	bindingDigest: "e".repeat(64),
	runtimeId: "nvidia-cuda",
	profile: "nvidia",
	backend: "CUDA",
	model: "qwen4-local:35b-a3b-q8_0",
	modelDigest: "a".repeat(64),
	runtimeVersion: "0.40.21",
};

it("lists GPU-specific models and saves only a verified target", async () => {
	const target = nvidiaTarget;
	apiFetch
		.mockResolvedValueOnce({
			...initial,
			inventory: gpuInventory(),
			modelSelection: { target: null, version: null },
		})
		.mockResolvedValueOnce({
			target,
			version: "00000000-0000-4000-8000-000000000003",
		});
	renderWithQuery(<ClipEditingClient />);
	const picker = await screen.findByRole("combobox", {
		name: "Model for new clip jobs",
	});
	expect(within(picker).queryByRole("option", { name: /bf16/ })).toBeNull();
	expect(
		within(picker).getByRole("option", { name: "qwen4-local:35b-a3b-q4_k_m" }),
	).toBeEnabled();
	expect(screen.getByText("qwen4:35b-a3b-gguf-bf16")).toBeInTheDocument();
	const option = within(picker).getByRole("option", {
		name: /qwen4-local:35b-a3b-q8_0/,
	}) as HTMLOptionElement;
	fireEvent.change(picker, { target: { value: option.value } });
	fireEvent.click(screen.getByRole("button", { name: "Save model" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	expect(apiFetch.mock.calls[1]?.[0]).toBe("/api/settings/clip-editing/model");
	expect(JSON.parse(apiFetch.mock.calls[1]?.[1].body)).toEqual({
		target,
		expectedVersion: null,
	});
});

it("keeps the saved model when an older settings read finishes later", async () => {
	const old = {
		...initial,
		inventory: gpuInventory(),
		modelSelection: { target: null, version: null },
	};
	const confirmed = {
		target: nvidiaTarget,
		version: "00000000-0000-4000-8000-000000000003",
	};
	let resolveOld!: (response: typeof old) => void;
	apiFetch
		.mockResolvedValueOnce(old)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveOld = resolve;
				}),
		)
		.mockResolvedValueOnce(confirmed);
	const { client } = renderWithQuery(<ClipEditingClient />);
	const select = await screen.findByRole("combobox", {
		name: "Model for new clip jobs",
	});
	const filter = { queryKey: ["clip-editing-diagnostics"] };
	const refetch = client.refetchQueries(filter);
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	const option = within(select).getByRole("option", {
		name: nvidiaTarget.model,
	}) as HTMLOptionElement;
	fireEvent.change(select, { target: { value: option.value } });
	fireEvent.click(screen.getByRole("button", { name: "Save model" }));
	const observed = () =>
		client.getQueriesData<{ modelSelection: unknown }>(filter)[0]?.[1]
			?.modelSelection;
	await waitFor(() => expect(observed()).toEqual(confirmed));
	await act(async () => {
		resolveOld(old);
		await refetch;
	});
	await waitFor(() => expect(observed()).toEqual(confirmed));
	expect(
		screen.getByRole("combobox", { name: "Model for new clip jobs" }),
	).toHaveValue(option.value);
});

it("distinguishes two selectable runtimes on the same GPU with the same model tag", async () => {
	const inventory = gpuInventory();
	const [primary] = inventory.runtimes;
	if (!primary) throw new Error("Missing GPU fixture");
	inventory.runtimes.push({ ...primary, runtimeId: "nvidia-cuda-spare" });
	apiFetch.mockResolvedValueOnce({
		...initial,
		inventory,
		modelSelection: { target: null, version: null },
	});
	const view = renderWithQuery(<ClipEditingClient />);
	const select = await screen.findByRole("combobox", {
		name: "Model for new clip jobs",
	});
	const primaryGroup = within(select).getByRole("group", {
		name: "NVIDIA GeForce RTX 5060 Ti · CUDA · nvidia-cuda",
	});
	const spareGroup = within(select).getByRole("group", {
		name: "NVIDIA GeForce RTX 5060 Ti · CUDA · nvidia-cuda-spare",
	});
	expect(
		within(primaryGroup).getByRole("option", { name: nvidiaTarget.model }),
	).not.toHaveValue(
		(
			within(spareGroup).getByRole("option", {
				name: nvidiaTarget.model,
			}) as HTMLOptionElement
		).value,
	);
	view.unmount();
});

it("preserves the named GPU and method settings while a manual refresh runs", async () => {
	let resolve!: (value: unknown) => void;
	apiFetch
		.mockResolvedValueOnce({ ...initial, clipMethod: preferences, inventory })
		.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("NVIDIA GeForce RTX 5090");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	expect(apiFetch).toHaveBeenLastCalledWith(
		"/api/settings/clip-editing",
		expect.objectContaining({ method: "POST", body: "{}" }),
	);
	expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
	expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
	expect(screen.getByText("NVIDIA GeForce RTX 5090")).toBeInTheDocument();
	await act(async () =>
		resolve({
			...diagnosed(),
			inventory: {
				...inventory,
				observedAt: Date.now(),
				devices: [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5080" }],
			},
		}),
	);
	await screen.findByText("NVIDIA GeForce RTX 5080");
	expect(screen.queryByText("NVIDIA GeForce RTX 5090")).not.toBeInTheDocument();
	await screen.findByText("Required model missing or different");
});

it("keeps the timestamped old inventory visible and reports a failed update even when readiness succeeds", async () => {
	apiFetch
		.mockResolvedValueOnce({ ...initial, inventory })
		.mockResolvedValueOnce({
			...diagnosed(),
			gateway: { code: "READY", scope: "METADATA_ONLY" },
			inventoryRefresh: "FAILED",
		});
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("NVIDIA GeForce RTX 5090");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await screen.findByRole("alert");
	expect(screen.getByText("NVIDIA GeForce RTX 5090")).toBeInTheDocument();
	expect(screen.getByText(/Inventory checked/)).toBeInTheDocument();
});

it("uses another tab's updated version for a save after refreshing", async () => {
	const updated = {
		method: "BITMOVIN",
		version: "other-version",
		providerEnabled: true,
	};
	apiFetch
		.mockResolvedValueOnce({ ...initial, clipMethod: preferences })
		.mockResolvedValueOnce({ ...diagnosed(), clipMethod: updated })
		.mockResolvedValueOnce({ ...preferences, version: "saved-version" });
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Configured");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() =>
		expect(
			screen.getByRole("radio", { name: "Use Bitmovin API" }),
		).toBeChecked(),
	);
	fireEvent.click(screen.getByRole("radio", { name: "Run locally" }));
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(apiFetch).toHaveBeenLastCalledWith(
		"/api/settings/clip-editing",
		expect.objectContaining({
			method: "PATCH",
			body: JSON.stringify({
				method: "LOCAL",
				expectedVersion: "other-version",
			}),
		}),
	);
});

it("keeps a completed local save when an older refresh response arrives afterward", async () => {
	let resolveRefresh!: (value: unknown) => void;
	const saved = {
		method: "BITMOVIN",
		version: "saved-version",
		providerEnabled: true,
	};
	apiFetch
		.mockResolvedValueOnce({ ...initial, clipMethod: preferences })
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRefresh = resolve;
				}),
		)
		.mockResolvedValueOnce(saved);
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Configured");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	fireEvent.click(screen.getByRole("radio", { name: "Use Bitmovin API" }));
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(3));
	await act(async () =>
		resolveRefresh({ ...diagnosed(), clipMethod: preferences }),
	);
	await screen.findByText("Required model missing or different");
	expect(screen.getByRole("radio", { name: "Use Bitmovin API" })).toBeChecked();
});

it("revalidates a remote version returned after a local save during refresh", async () => {
	let resolveRefresh!: (value: unknown) => void;
	const localSave = { ...preferences, version: "local-V1" };
	const remoteSave = { ...preferences, version: "remote-V2" };
	apiFetch
		.mockResolvedValueOnce({ ...initial, clipMethod: preferences })
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRefresh = resolve;
				}),
		)
		.mockResolvedValueOnce(localSave)
		.mockResolvedValueOnce({ ...initial, clipMethod: remoteSave })
		.mockResolvedValueOnce({ ...preferences, version: "next-save" });
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Configured");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled(),
	);
	await act(async () =>
		resolveRefresh({ ...diagnosed(), clipMethod: remoteSave }),
	);
	await screen.findByText("Required model missing or different");
	expect(apiFetch).toHaveBeenNthCalledWith(4, "/api/settings/clip-editing");
	await waitFor(() =>
		expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled(),
	);
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(apiFetch).toHaveBeenLastCalledWith(
		"/api/settings/clip-editing",
		expect.objectContaining({
			method: "PATCH",
			body: JSON.stringify({ method: "LOCAL", expectedVersion: "remote-V2" }),
		}),
	);
});

it("keeps fresher settings if an earlier local save returns after a refresh", async () => {
	let resolveSave!: (value: unknown) => void;
	apiFetch
		.mockResolvedValueOnce({ ...initial, clipMethod: preferences })
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveSave = resolve;
				}),
		)
		.mockResolvedValueOnce({
			...diagnosed(),
			clipMethod: { ...preferences, version: "later-version" },
		});
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Configured");
	fireEvent.click(screen.getByRole("radio", { name: "Use Bitmovin API" }));
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await screen.findByText("Required model missing or different");
	await act(async () =>
		resolveSave({
			method: "BITMOVIN",
			version: "older-version",
			providerEnabled: true,
		}),
	);
	expect(screen.getByRole("radio", { name: "Run locally" })).toBeChecked();
});

it("shows native dependency failures returned by explicit refresh", async () => {
	apiFetch.mockResolvedValueOnce(initial).mockResolvedValueOnce({
		...diagnosed(),
		gateway: {
			code: "READY",
			scope: "METADATA_ONLY",
			native: {
				version: "bitovp-native-editing-preflight-v1",
				checkedAt: Date.now(),
				code: "UNAVAILABLE",
				checks: [{ component: "ASR_MODEL", code: "MISSING" }],
			},
		},
	});
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Configured");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await screen.findByText("Some dependencies are unavailable");
	expect(screen.getByText("Speech model")).toBeInTheDocument();
	expect(screen.getByText("Not installed")).toBeInTheDocument();
});

it("does not call a partial native report complete readiness", async () => {
	apiFetch.mockResolvedValueOnce({
		...diagnosed(),
		gateway: {
			code: "READY",
			scope: "METADATA_ONLY",
			native: {
				version: "bitovp-native-editing-preflight-v1",
				checkedAt: Date.now(),
				code: "READY",
				checks: [{ component: "ASR_MODEL", code: "READY" }],
			},
		},
	});
	renderWithQuery(<ClipEditingClient />);
	const label = await screen.findByText("Native editing dependencies");
	expect(label.parentElement).toHaveTextContent("Not checked");
});

it("never refreshes without mutation permission", async () => {
	mocks.canDiagnose = false;
	apiFetch.mockResolvedValue({ ...initial, inventory });
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("NVIDIA GeForce RTX 5090");
	expect(
		screen.queryByRole("button", { name: "Refresh" }),
	).not.toBeInTheDocument();
	expect(apiFetch).toHaveBeenCalledTimes(1);
});

it("does not show an expired diagnostic as current readiness", async () => {
	apiFetch.mockResolvedValueOnce({
		...diagnosed(),
		checkedAt: new Date(Date.now() - 46_000).toISOString(),
	});
	renderWithQuery(<ClipEditingClient />);
	await screen.findAllByText("Diagnosis expired");
	expect(screen.queryByText("Ready")).not.toBeInTheDocument();
	expect(screen.queryByText(/Ready: 1/)).not.toBeInTheDocument();
});

it("discards an old organization's pending refresh", async () => {
	let resolve!: (value: unknown) => void;
	apiFetch
		.mockResolvedValueOnce({ ...initial, inventory })
		.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		)
		.mockResolvedValueOnce(initial);
	const view = renderWithQuery(<ClipEditingClient />);
	await screen.findByText("NVIDIA GeForce RTX 5090");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	mocks.session.organizationId = "00000000-0000-4000-8000-000000000003";
	view.rerender(<ClipEditingClient />);
	await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(3));
	expect(screen.queryByText("NVIDIA GeForce RTX 5090")).not.toBeInTheDocument();
	await act(async () => resolve({ ...diagnosed(), inventory }));
	expect(
		screen.queryByText("Required model missing or different"),
	).not.toBeInTheDocument();
	expect(screen.queryByText("NVIDIA GeForce RTX 5090")).not.toBeInTheDocument();
});

it("keeps refresh errors sanitized and preserves existing results", async () => {
	apiFetch
		.mockResolvedValueOnce({ ...initial, inventory })
		.mockRejectedValueOnce(new Error("private-token-and-host"))
		.mockResolvedValueOnce(diagnosed());
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("NVIDIA GeForce RTX 5090");
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	const alert = await screen.findByRole("alert");
	expect(within(alert).queryByText(/private-token/)).not.toBeInTheDocument();
	expect(screen.getByText("NVIDIA GeForce RTX 5090")).toBeInTheDocument();
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await screen.findByText("Required model missing or different");
});

it("keeps editing off without settings and does not offer a cloud provider form", async () => {
	apiFetch.mockResolvedValue({
		...initial,
		configuration: "DISABLED",
		profile: undefined,
	});
	renderWithQuery(<ClipEditingClient />);
	await screen.findByText("Off");
	expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
	expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
	expect(apiFetch).toHaveBeenCalledTimes(1);
});

it("saves the execution method without requesting an output in Settings", async () => {
	apiFetch
		.mockResolvedValueOnce({
			...initial,
			configuration: "DISABLED",
			clipMethod: { method: "LOCAL", version: null, providerEnabled: true },
		})
		.mockResolvedValueOnce({
			method: "BITMOVIN",
			version: "00000000-0000-4000-8000-000000000004",
			providerEnabled: true,
		});
	renderWithQuery(<ClipEditingClient />);
	fireEvent.click(
		await screen.findByRole("radio", { name: "Use Bitmovin API" }),
	);
	expect(screen.queryAllByRole("textbox")).toHaveLength(0);
	expect(screen.getByRole("radio", { name: "Use Bitmovin API" })).toBeChecked();
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() =>
		expect(apiFetch).toHaveBeenLastCalledWith(
			"/api/settings/clip-editing",
			expect.objectContaining({
				method: "PATCH",
				body: JSON.stringify({ method: "BITMOVIN", expectedVersion: null }),
			}),
		),
	);
});
