import { encodingPlanSchema } from "@bitovp/core";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import videoCopy from "@/test/fixtures/p1-video-copy.json";
import { renderWithQuery } from "@/test/render";
import { openVodPlanPreview, readVodPlanJson } from "@/test/vod-plan-preview";

/**
 * : no test in the repo rendered VodWizard at all (review-178 I1
 * measured it), so every conditionally-rendered slot — portal children,
 * effect-gated panels — was invisible to the suite; "portal children mount
 * after parent effects" is the defect class a mount catches. This is the
 * first mount: the wizard renders with its real providers, its first step's
 * fields are live (typing reaches state and re-renders), the stepper
 * navigates, and the plan preview opens on demand.
 *
 * The Review regression also builds a schema-valid plan through the real
 * manual storage controls. Only HTTP data is stubbed; placeholder collection,
 * conditional slot rendering, and the submission gate are real.
 */

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: routerPush, replace: vi.fn() }),
}));

import { ApiError } from "@/lib/api";
import { buildPlan, DEFAULT_WIZARD_STATE } from "./build-plan";
import { VodWizard } from "./wizard";

beforeEach(() => {
	vi.clearAllMocks();
	// Every wizard query resolves empty — a mount must not depend on data.
	apiFetch.mockResolvedValue([]);
});

describe("VodWizard — the first mount (ledger #91)", () => {
	it.each([
		false,
		true,
	])("pairs the HDR10+ JSON with the selected video's actual input after moving it: %s", async (moveVideo) => {
		const credentialId = "11111111-1111-4111-8111-111111111111";
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/credentials")
				return [{ id: credentialId, label: "HDR storage", provider: "AWS_S3" }];
			if (url.includes("/storage/objects"))
				return {
					prefixes: [],
					objects: [
						{ key: "metadata/selected.json", size: 100 },
						{ key: "hdr10.mov", size: 300 },
					],
				};
			return [];
		});
		const value = structuredClone(DEFAULT_WIZARD_STATE);
		value.name = "HDR10+ copied source";
		value.inputFiles[0] = {
			key: "main",
			inputKey: "main",
			kind: "S3",
			credentialId,
			bucket: "input",
			path: "hdr10.mov",
		};
		if (moveVideo) {
			const primary = value.inputFiles[0];
			if (!primary) throw new Error("missing copied input");
			value.inputFiles.push({ ...primary, key: "picture-file" });
			primary.path = "audio.wav";
		}
		value.output = {
			...value.output,
			credentialId,
			bucket: "output",
			basePath: "hdr10plus/",
		};
		value.sources = {
			hdr10PlusStreams: [
				{
					key: moveVideo ? "video" : "hdr-plus",
					videoInputFile: moveVideo ? "picture-file" : "main",
					metadataInputPath: "metadata/original.json",
					selectionMode: "AUTO",
				},
			],
		};
		value.videos = [
			{
				codec: "H265",
				height: 1080,
				bitrate: 5_000_000,
				h265: { profile: "MAIN10", dynamicRangeFormat: "HDR10" },
				extras: { source: moveVideo ? "video" : "hdr-plus" },
			},
		];
		renderWithQuery(
			<VodWizard copiedJob={{ id: "hdr-copy", plan: buildPlan(value) }} />,
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Job name")).toHaveValue(
				"HDR10+ copied source",
			),
		);
		fireEvent.click(screen.getByRole("button", { name: /^2\. Sources$/ }));
		const path = await screen.findByLabelText("HDR10+ metadata JSON path");
		if (moveVideo) {
			const location = screen.getByTitle("input / hdr10.mov").parentElement;
			const fileRow = location?.closest<HTMLElement>(
				"div.rounded-md.space-y-3",
			);
			if (!location || !fileRow) throw new Error("missing copied storage row");
			fireEvent.click(
				within(location).getByRole("button", { name: /enter manually/i }),
			);
			const bucket = within(fileRow).getByRole("textbox", { name: /bucket/i });
			if (!bucket) throw new Error("missing copied video bucket");
			fireEvent.change(bucket, { target: { value: "video-store" } });
			expect(path).toHaveValue("");
		}
		const source = path.closest(".space-y-3");
		if (!source) throw new Error("Missing source editor");
		fireEvent.click(
			within(source as HTMLElement).getByRole("button", {
				name: "Browse storage…",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("selected.json");
		expect(within(dialog).getByLabelText("Credential")).toBeDisabled();
		expect(within(dialog).getByLabelText("Bucket")).toHaveValue(
			moveVideo ? "video-store" : "input",
		);
		const pictureRow = within(dialog).getByText("hdr10.mov").closest("tr");
		const jsonRow = within(dialog).getByText("selected.json").closest("tr");
		if (!pictureRow || !jsonRow) throw new Error("missing picker row");
		expect(
			within(pictureRow).getByRole("button", { name: "Use as input" }),
		).toBeDisabled();
		fireEvent.click(
			within(jsonRow).getByRole("button", { name: "Use as input" }),
		);
		expect(path).toHaveValue("metadata/selected.json");
		const plan = JSON.parse(readVodPlanJson());
		expect(plan.hdr10PlusStreams[0]).toMatchObject({
			videoInputPath: "hdr10.mov",
			metadataInputPath: "metadata/selected.json",
		});
		expect(plan.inputs).toHaveLength(moveVideo ? 2 : 1);
		expect(
			plan.inputs.find(
				(input: { key: string }) =>
					input.key === plan.hdr10PlusStreams[0].inputKey,
			)?.bucket,
		).toBe(moveVideo ? "video-store" : "input");
		expect(
			screen.getByRole("button", { name: "Edit on timeline" }),
		).toBeDisabled();
		expect(
			screen.getByText(/This app cannot combine it with an input timeline yet/),
		).toBeInTheDocument();
	});

	it.each([
		"en",
		"ja",
	] as const)("starts a new VOD form on the pinned Beta release with visible help in %s", async (locale) => {
		renderWithQuery(<VodWizard />, locale);
		expect(
			screen.getByLabelText(
				locale === "ja"
					? "固定するエンコーダーバージョン"
					: "Pinned encoder version",
			),
		).toHaveValue("2.294.0");
		await userEvent.click(
			screen.getByRole("button", {
				name:
					locale === "ja"
						? "「エンコーダーバージョン」の説明"
						: /Encoder version.*more information/i,
			}),
		);
		expect(
			await screen.findByText(/Encoder 2\.294\.0.*Beta/),
		).toBeInTheDocument();
	});

	it.each([
		"ja",
		"en",
	] as const)("omits deployment-profile labeling in %s", async (locale) => {
		renderWithQuery(<VodWizard />, locale);
		expect(
			screen.queryByText(/Akamai-only deployment|Akamai 専用環境/),
		).toBeNull();
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith("/api/credentials"),
		);
	});
	it("keeps a valid AWS import available across rerenders", async () => {
		const raw = buildPlan({
			...DEFAULT_WIZARD_STATE,
			name: "profile-import",
			accountId: "33333333-3333-4333-8333-333333333333",
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					credentialId: "44444444-4444-4444-8444-444444444444",
					bucket: "synthetic",
					path: "input.mp4",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				kind: "S3",
				credentialId: "44444444-4444-4444-8444-444444444444",
				bucket: "synthetic",
				basePath: "output",
			},
		});
		const rendered = renderWithQuery(<VodWizard />);
		await userEvent.click(
			screen.getByRole("button", { name: /Import plan JSON/ }),
		);
		fireEvent.change(
			screen.getByRole("textbox", { name: /Import plan JSON/ }),
			{ target: { value: JSON.stringify(raw) } },
		);
		await userEvent.click(
			screen.getByRole("button", { name: /Validate.*load/i }),
		);
		expect(screen.getByRole("textbox", { name: /job name/i })).toHaveValue(
			"profile-import",
		);
		await userEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
		const submit = screen.getByRole("button", { name: /^Start encoding$/i });
		expect(submit).toBeEnabled();
		rendered.rerender(<VodWizard />);
		expect(submit).toBeEnabled();
		expect(screen.queryByText(/PROFILE_AKAMAI_ONLY/)).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});
	it("mounts with real providers: step-0 fields, stepper and on-demand preview", async () => {
		renderWithQuery(<VodWizard />);

		// Step 0 (basics): the job-name field is a real, labelled input.
		const name = screen.getByLabelText(/job name/i);
		expect(name).toBeInTheDocument();

		// Typing reaches state and survives the re-render.
		await userEvent.type(name, "mount-probe");
		expect((name as HTMLInputElement).value).toBe("mount-probe");

		// The stepper renders every step.
		for (const label of [
			/basics/i,
			/sources/i,
			/ladder/i,
			/output/i,
			/packaging/i,
			/encoding/i,
			/manifests/i,
			/review/i,
		]) {
			expect(
				screen.getAllByRole("button", { name: label }).length,
			).toBeGreaterThan(0);
		}

		expect(screen.queryByTestId("vod-plan-preview")).not.toBeInTheDocument();
		openVodPlanPreview();
		const preview = screen.getByRole("dialog", { name: "Plan preview" });
		expect(within(preview).getByTestId("plan-yaml")).toHaveTextContent(
			/complete the required fields/i,
		);
		expect(
			within(preview).queryByRole("button", {
				name: /Sources.*Choose the input credential or location/i,
			}),
		).not.toBeInTheDocument();
		expect(within(preview).queryByRole("alert")).not.toBeInTheDocument();
		expect(within(preview).getByText("In progress")).toBeVisible();
		expect(within(preview).getByText("Next field")).toBeVisible();
		await userEvent.click(
			within(preview).getByRole("button", { name: "Go to field" }),
		);
		expect(preview).not.toBeInTheDocument();
		await waitFor(() =>
			expect(screen.getByLabelText("Bitmovin account")).toHaveFocus(),
		);
		expect(screen.getByRole("button", { name: "1. Basics" })).toHaveAttribute(
			"aria-current",
			"step",
		);
		await userEvent.clear(screen.getByLabelText("Job name"));
		await userEvent.click(screen.getByRole("button", { name: "8. Review" }));
		const basics = screen.getByText("Basics", { exact: true, selector: "dt" });
		const accountIssue = screen.getByRole("button", {
			name: /Basics.*Select a Bitmovin account/i,
		});
		const nameIssue = screen.getByRole("button", {
			name: /Basics.*Job name/i,
		});
		const issues = accountIssue.closest("ol");
		expect(basics.nextElementSibling).toContainElement(issues);
		expect(issues).toContainElement(nameIssue);
		for (const label of ["Sources", "Output"]) {
			expect(
				screen.getByText(label, { exact: true, selector: "dt" }),
			).toBeVisible();
		}
		await userEvent.click(
			screen.getByRole("button", {
				name: /Sources.*Choose the input credential or location/i,
			}),
		);
		expect(screen.getByRole("button", { name: "2. Sources" })).toHaveAttribute(
			"aria-current",
			"step",
		);
		expect(document.getElementById("wz-in-0-cred")).toHaveFocus();
		await userEvent.click(
			screen.getByRole("button", { name: "Back to review" }),
		);
		expect(screen.getByRole("button", { name: "8. Review" })).toHaveAttribute(
			"aria-current",
			"step",
		);
	});
	it.each([
		"file",
		"streaming",
	] as const)("jumps across steps from the %s preview and closes it before moving focus", async (flow) => {
		renderWithQuery(<VodWizard flow={flow} />);
		await userEvent.click(screen.getByRole("button", { name: "2. Sources" }));
		openVodPlanPreview();
		const preview = screen.getByRole("dialog", { name: "Plan preview" });
		await userEvent.click(
			within(preview).getByRole("button", { name: "Open Basics" }),
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Bitmovin account")).toHaveFocus(),
		);
		expect(preview).not.toBeInTheDocument();
	});

	it.each([
		[
			"2. Sources",
			/^input \/ /,
			"wz-in-0-path",
			/Sources Enter an input object path/,
		],
		[
			"4. Output",
			/^output \/ /,
			"wz-out-bucket",
			/Output Enter the bucket name/,
		],
		[
			"4. Output",
			/^mirror$/,
			"wz-mirror-0-bucket",
			/Output Delivery mirror 1 .* Enter the bucket name/,
		],
	] as const)("reveals just the invalid S3 field when returning to %s (%s) from Review", async (step, summary, id, issue) => {
		const credentialId = "11111111-1111-4111-8111-111111111111";
		const accountId = "22222222-2222-4222-8222-222222222222";
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/credentials")
				return [{ id: credentialId, label: "S3 storage", provider: "AWS_S3" }];
			if (url === "/api/bitmovin-accounts")
				return [{ id: accountId, label: "Test account" }];
			return [];
		});
		const plan = buildPlan({
			...DEFAULT_WIZARD_STATE,
			accountId,
			name: "Storage focus",
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					credentialId,
					bucket: "input",
					path: "source.mp4",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId,
				bucket: "output",
				basePath: "folder",
			},
			additionalOutputs: [
				{ credentialId, kind: "S3", bucket: "mirror", name: "Mirror Output" },
			],
		});
		renderWithQuery(<VodWizard copiedJob={{ id: "storage-focus", plan }} />);
		await screen.findByDisplayValue("Storage focus");
		await userEvent.click(screen.getByRole("button", { name: step }));
		const row = screen.getByRole("group", { name: summary });
		await userEvent.click(
			within(row).getByRole("button", { name: "Enter manually" }),
		);
		const input = document.getElementById(id);
		if (!input) throw new Error(id);
		await userEvent.clear(input);
		await userEvent.click(screen.getByRole("button", { name: "8. Review" }));
		await userEvent.click(screen.getByRole("button", { name: issue }));
		await waitFor(() => expect(document.getElementById(id)).toHaveFocus());
		if (step === "4. Output") {
			expect(
				screen.getByRole("group", {
					name: id === "wz-out-bucket" ? /^mirror$/ : /^output \/ /,
				}),
			).toBeVisible();
		} else {
			// A same-step jump from the preview must reopen a partial summary too.
			await userEvent.click(
				screen.getByRole("button", { name: "Show summary" }),
			);
			expect(document.getElementById(id)).toBeNull();
			openVodPlanPreview();
			await userEvent.click(
				screen.getByRole("button", { name: "Go to field" }),
			);
			await waitFor(() => expect(document.getElementById(id)).toHaveFocus());
		}
	});

	it("navigates: the output step's base-path field accepts a placeholder path", async () => {
		renderWithQuery(<VodWizard />);
		// Jump via the stepper to Output (step 3).
		const [outputTab] = screen.getAllByRole("button", { name: /output/i });
		if (!outputTab) {
			throw new Error("stepper did not render an Output step");
		}
		await userEvent.click(outputTab);
		const base = screen.getByLabelText(/output folder/i, {
			selector: "input",
		});
		await userEvent.type(base, "videos/{{uuid}}/");
		expect((base as HTMLInputElement).value).toContain("{uuid}");
	});

	it("places captions, BIF and SCTE-35 triggers near the related streaming settings", () => {
		renderWithQuery(<VodWizard flow="streaming" />);
		const steps = within(
			screen.getByRole("navigation", { name: "Wizard steps" }),
		);

		fireEvent.click(steps.getByRole("button", { name: "4. Output" }));
		for (const action of [
			"Add caption output",
			"Add BIF thumbnails",
			"Add SCTE-35 trigger",
		]) {
			expect(screen.queryByRole("button", { name: action })).toBeNull();
		}
		fireEvent.click(steps.getByRole("button", { name: "3. Ladder" }));
		const caption = screen.getByText(
			"Caption conversion and output (optional)",
			{ selector: "summary" },
		);
		expect(caption.closest("details")).not.toHaveAttribute("open");
		fireEvent.click(caption);
		expect(
			screen.getByRole("button", { name: "Add caption output" }),
		).toBeVisible();
		fireEvent.click(steps.getByRole("button", { name: "5. Packaging" }));
		const bif = screen.getByText("BIF thumbnails (optional)", {
			selector: "summary",
		});
		expect(bif.closest("details")).not.toHaveAttribute("open");
		fireEvent.click(bif);
		expect(
			screen.getByRole("button", { name: "Add BIF thumbnails" }),
		).toBeVisible();
		fireEvent.click(steps.getByRole("button", { name: "6. Encoding" }));
		const triggers = screen.getByText("SCTE-35 triggers (optional)", {
			selector: "summary",
		});
		const customData = screen.getByText("Custom data (0)", {
			selector: "summary",
		});
		expect(triggers.closest("details")).not.toHaveAttribute("open");
		expect(customData.closest("details")).not.toHaveAttribute("open");
		fireEvent.click(triggers);
		expect(
			screen.getByRole("button", { name: "Add SCTE-35 trigger" }),
		).toBeVisible();
		fireEvent.click(customData);
		expect(screen.getByRole("button", { name: "Add field" })).toBeVisible();
	});

	it("opens Sources from a real keyframe validation issue in Review", async () => {
		const user = userEvent.setup();
		renderWithQuery(<VodWizard flow="streaming" />);
		const sources = screen.getByRole("button", { name: "2. Sources" });
		await user.click(sources);
		await user.click(screen.getByText("Keyframes — ad cues (0)"));
		await user.click(screen.getByRole("button", { name: "Add keyframe" }));
		await user.clear(screen.getByLabelText("Key", { selector: "input" }));
		await user.click(screen.getByRole("button", { name: "8. Review" }));
		await user.click(
			screen.getByRole("button", {
				name: /Sources.*Keyframes.*Keys are/i,
			}),
		);
		expect(sources).toHaveAttribute("aria-current", "step");
		expect(
			screen.getByText("Keyframes — ad cues (1)").closest("details"),
		).toHaveAttribute("open");
		expect(screen.getByLabelText("Key", { selector: "input" })).toHaveFocus();
	});

	it.each([
		["AWS_S3_ROLE_BASED", "S3_ROLE_BASED"],
		["AZURE_BLOB", "AZURE"],
		["AKAMAI_NETSTORAGE", "AKAMAI_NETSTORAGE"],
	])("authors role-based input and submits the selected %s output ACL", async (provider, outputKind) => {
		const accountId = "33333333-3333-4333-8333-333333333333";
		const credentialId = "44444444-4444-4444-8444-444444444444";
		const otherOutput = "55555555-5555-4555-8555-555555555555";
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === "/api/auth/session")
				return {
					configured: true,
					authenticated: true,
					mode: "users",
					role: "OPERATOR",
					organizationId: "fixture-organization",
					effectiveUserId: "fixture-operator",
				};
			if (url === "/api/bitmovin-accounts")
				return [{ id: accountId, label: "Test account" }];
			if (url === "/api/credentials")
				return [
					{
						id: credentialId,
						label: "Encoding IAM role",
						provider: "AWS_S3_ROLE_BASED",
					},
					{ id: otherOutput, label: "Other storage", provider },
				];
			if (url === "/api/encoding-jobs" && init?.method === "POST")
				return { id: "vod-role" };
			return [];
		});
		renderWithQuery(<VodWizard />);
		const step = async (name: RegExp) =>
			userEvent.click(
				within(
					screen.getByRole("navigation", { name: /wizard steps/i }),
				).getByRole("button", { name }),
			);
		fireEvent.change(screen.getByLabelText(/job name/i), {
			target: { value: "Role-based storage" },
		});
		await screen.findByRole("option", { name: "Test account" });
		await userEvent.selectOptions(
			screen.getByRole("combobox", { name: "Bitmovin account" }),
			accountId,
		);
		await step(/sources/i);
		await userEvent.selectOptions(
			screen.getByRole("combobox", { name: /^credential/i }),
			credentialId,
		);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		fireEvent.change(screen.getByLabelText(/^bucket/i), {
			target: { value: "input-bucket" },
		});
		fireEvent.change(screen.getByLabelText(/^object path/i), {
			target: { value: "media/clip.mp4" },
		});
		await step(/output/i);
		await userEvent.selectOptions(
			screen.getByRole("combobox", { name: /^credential/i }),
			credentialId,
		);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		fireEvent.change(screen.getByLabelText(/^bucket/i), {
			target: { value: "output-bucket" },
		});
		fireEvent.change(
			screen.getByLabelText(/output folder/i, { selector: "input" }),
			{ target: { value: "processed/clip" } },
		);
		if (outputKind !== "S3_ROLE_BASED") {
			await userEvent.selectOptions(
				screen.getByRole("combobox", { name: /^credential/i }),
				otherOutput,
			);
		}
		await step(/review/i);
		const start = screen.getByRole("button", { name: "Start encoding" });
		expect(start).toBeEnabled();
		await userEvent.click(start);
		const submit = () =>
			apiFetch.mock.calls.find(
				([url, init]) =>
					url === "/api/encoding-jobs" && init?.method === "POST",
			);
		await waitFor(() => expect(submit()).toBeDefined());
		const { plan } = JSON.parse(String(submit()?.[1]?.body));
		expect(plan.inputs).toEqual([
			expect.objectContaining({
				kind: "S3_ROLE_BASED",
				credentialId,
				bucket: "input-bucket",
			}),
		]);
		expect(plan.ingest[0]).toMatchObject({ inputPath: "media/clip.mp4" });
		expect(plan.outputs).toEqual([
			expect.objectContaining({
				kind: outputKind,
				credentialId:
					outputKind === "S3_ROLE_BASED" ? credentialId : otherOutput,
				...(outputKind === "S3_ROLE_BASED" ? { bucket: "output-bucket" } : {}),
				...(outputKind === "AZURE" ? { container: "output-bucket" } : {}),
			}),
		]);
		expect(plan.muxings[0].destination).toMatchObject({
			path: expect.stringContaining("processed/clip/"),
		});
		if (outputKind === "S3_ROLE_BASED")
			expect(plan.muxings[0].destination.acl).toBe("PRIVATE");
		else expect(plan.muxings[0].destination).not.toHaveProperty("acl");
		expect(apiFetch.mock.calls.some(([url]) => url.includes("/storage/"))).toBe(
			false,
		);
	});

	it("updates the inherited S3 ACL without rewriting an explicit omission on another muxing", async () => {
		const plan = encodingPlanSchema.parse(videoCopy);
		const first = plan.muxings[0]?.destination;
		const second = plan.muxings[1]?.destination;
		if (!first || !second) throw new Error("Missing muxing fixture");
		first.acl = "PUBLIC_READ";
		delete second.acl;
		renderWithQuery(<VodWizard copiedJob={{ id: "mixed-acl", plan }} />);
		await screen.findByDisplayValue(videoCopy.name);
		await userEvent.click(screen.getByRole("button", { name: "4. Output" }));
		const acl = screen.getByRole("checkbox", { name: /ACL PUBLIC_READ/ });
		expect(acl).toBeChecked();
		await userEvent.click(acl);
		const updated = encodingPlanSchema.parse(JSON.parse(readVodPlanJson()));
		expect(updated.muxings[0]?.destination?.acl).toBe("PRIVATE");
		expect(updated.muxings[1]?.destination).not.toHaveProperty("acl");
		expect(updated.manifests[0]?.destination?.acl).toBe("PRIVATE");
	});

	it("announces public read beside the selected ACL and keeps mirror rows accessible across disclosure changes", async () => {
		const user = userEvent.setup();
		renderWithQuery(<VodWizard flow="streaming" />);
		await user.click(screen.getByRole("button", { name: "4. Output" }));
		const acl = screen.getByRole("checkbox", { name: /ACL PUBLIC_READ/ });
		expect(acl).toBeChecked();
		expect(acl).toHaveAccessibleDescription(
			/Adding a playback URL does not change access/,
		);
		await user.click(acl);
		expect(acl).toHaveAccessibleDescription(/PRIVATE/);
		expect(acl).not.toBeChecked();
		const summary = screen.getByText("Additional delivery mirrors (optional)", {
			selector: "summary",
		});
		expect(summary.closest("details")).not.toHaveAttribute("open");
		await user.click(summary);
		await user.click(
			screen.getByRole("button", { name: "Add delivery mirror" }),
		);
		expect(summary).toHaveTextContent("Additional delivery mirrors (1)");
		const mirror = document.getElementById("wz-mirror-0-bucket");
		if (!mirror) throw new Error("Missing mirror location");
		fireEvent.change(mirror, { target: { value: "archive" } });
		await user.click(summary);
		expect(summary.closest("details")).not.toHaveAttribute("open");
		await user.click(summary);
		expect(mirror).toHaveValue("archive");
		await user.click(screen.getByRole("button", { name: "8. Review" }));
		await user.click(
			screen.getByRole("button", {
				name: /Output.*Delivery mirror 1.*Choose the output credential/,
			}),
		);
		expect(document.getElementById("wz-mirror-0-cred")).toHaveFocus();
		expect(
			screen
				.getByText("Additional delivery mirrors (1)", { selector: "summary" })
				.closest("details"),
		).toHaveAttribute("open");
	});

	it("the delivery-mirrors note rides its ? (review-uibatch #9)", async () => {
		renderWithQuery(<VodWizard />);
		const [outputTab] = screen.getAllByRole("button", { name: /output/i });
		if (!outputTab) {
			throw new Error("stepper did not render an Output step");
		}
		await userEvent.click(outputTab);
		expect(
			screen.queryByText(/one encode, several storages/i),
		).not.toBeInTheDocument();
		await userEvent.click(
			screen.getByRole("button", {
				name: /Delivery mirrors \(optional\) — more information/i,
			}),
		);
		expect(
			await screen.findByText(/one encode, several storages/i),
		).toBeInTheDocument();
	});

	it("renders Review placeholder tokens and paths after manual storage entry, then clears the gate when replaced", async () => {
		const user = userEvent.setup();
		const accountId = "33333333-3333-4333-8333-333333333333";
		const credentialId = "44444444-4444-4444-8444-444444444444";
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/bitmovin-accounts") {
				return [{ id: accountId, label: "Test account" }];
			}
			if (url === "/api/credentials") {
				return [{ id: credentialId, label: "Test S3", provider: "AWS_S3" }];
			}
			if (url.endsWith("/storage/buckets")) return { buckets: [] };
			return [];
		});
		renderWithQuery(<VodWizard />);
		const goTo = async (name: RegExp) => {
			await user.click(
				within(
					screen.getByRole("navigation", { name: /wizard steps/i }),
				).getByRole("button", { name }),
			);
		};
		const closePicker = async () => {
			await user.click(
				within(await screen.findByRole("dialog")).getByRole("button", {
					name: "Close",
				}),
			);
		};
		await user.type(screen.getByLabelText(/job name/i), "placeholder-review");
		await screen.findByRole("option", { name: "Test account" });
		await user.selectOptions(
			screen.getByRole("combobox", { name: "Bitmovin account" }),
			accountId,
		);
		await goTo(/sources/i);
		await user.selectOptions(
			screen.getByRole("combobox", { name: /^credential/i }),
			credentialId,
		);
		await closePicker();
		await user.type(screen.getByLabelText(/^bucket/i), "source-bucket");
		await user.type(
			screen.getByLabelText(/^object path/i, { selector: "input" }),
			"<INSERT_SOURCE>.mp4",
		);
		await goTo(/output/i);
		await user.selectOptions(
			screen.getByRole("combobox", { name: /^credential/i }),
			credentialId,
		);
		await closePicker();
		await user.type(screen.getByLabelText(/^bucket/i), "output-bucket");
		await user.click(screen.getByRole("button", { name: "Show summary" }));
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		const folder = screen.getByLabelText(/output folder/i, {
			selector: "input",
		});
		await user.clear(folder);
		await user.type(folder, "<INSERT_OUTPUT>");
		await goTo(/review/i);
		const warning = screen.getByRole("alert");
		expect(warning).toHaveTextContent("2 sample placeholder path(s)");
		expect(
			within(warning)
				.getAllByRole("term")
				.map((term) => term.textContent),
		).toEqual(["<INSERT_SOURCE>", "<INSERT_OUTPUT>"]);
		expect(
			within(warning)
				.getAllByRole("definition")
				.map((path) => path.textContent),
		).toEqual([
			"ingest[0].inputPath, ingest[1].inputPath",
			"muxings[0].destination.path, muxings[1].destination.path, manifests[0].destination.path",
		]);
		expect(
			screen.getByRole("button", { name: "Start encoding" }),
		).toBeDisabled();

		await goTo(/sources/i);
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		const source = screen.getByLabelText(/^object path/i, {
			selector: "input",
		});
		await user.clear(source);
		await user.type(source, "source.mp4");
		await goTo(/output/i);
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		const destination = screen.getByLabelText(/output folder/i, {
			selector: "input",
		});
		await user.clear(destination);
		await user.type(destination, "encoded");
		await goTo(/review/i);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Start encoding" }),
		).toBeEnabled();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});
});

it("reveals the muxing field identified by an issue in Review", async () => {
	renderWithQuery(<VodWizard flow="streaming" />);
	const packaging = screen.getByRole("button", { name: "5. Packaging" });
	fireEvent.click(packaging);
	const primary = within(screen.getByRole("region", { name: "v360" }));
	fireEvent.click(
		primary.getByRole("button", { name: "Add container format" }),
	);
	const extra = within(screen.getByRole("region", { name: "v360-leg1" }));
	fireEvent.change(extra.getByLabelText("Container"), {
		target: { value: "MP4" },
	});
	fireEvent.change(extra.getByLabelText("Filename"), {
		target: { value: "video.mp4" },
	});
	await userEvent.click(extra.getByText("Output details"));
	fireEvent.change(extra.getByLabelText("Fragment duration (ms)"), {
		target: { value: "0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	fireEvent.click(
		screen.getByRole("button", {
			name: /Packaging.*v360-leg1.*Fragment duration \(ms\).*Must be greater than 0/,
		}),
	);
	expect(packaging).toHaveAttribute("aria-current", "step");
	const fragmentDuration = within(
		screen.getByRole("region", { name: "v360-leg1" }),
	).getByLabelText("Fragment duration (ms)");
	expect(fragmentDuration).toHaveValue(0);
	expect(fragmentDuration).toHaveFocus();
	expect(fragmentDuration.closest("details")).toHaveAttribute("open");
	const primaryOutput = within(screen.getByRole("region", { name: "v360" }));
	expect(
		primaryOutput.getByText("Output details").closest("details"),
	).not.toHaveAttribute("open");
});

it("reserves a muxing key after its rendition changes height", async () => {
	renderWithQuery(<VodWizard flow="streaming" />);
	const packaging = screen.getByRole("button", { name: "5. Packaging" });
	const addContainer = (key: string) =>
		fireEvent.click(
			within(screen.getByRole("region", { name: key })).getByRole("button", {
				name: "Add container format",
			}),
		);

	fireEvent.click(packaging);
	addContainer("v360");
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	fireEvent.change(screen.getByLabelText("Video 1 height"), {
		target: { value: "540" },
	});
	fireEvent.change(screen.getByLabelText("Video settings to reuse"), {
		target: { value: "" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Add video" }));
	fireEvent.change(screen.getByLabelText("Video 2 height"), {
		target: { value: "360" },
	});
	fireEvent.click(packaging);
	addContainer("v360");
	const previous = within(screen.getByRole("region", { name: "v360-leg1" }));
	expect(previous.getByText(/extra container of v540/i)).toBeVisible();
	const added = within(screen.getByRole("region", { name: "v360-leg2" }));
	fireEvent.change(added.getByLabelText("Container"), {
		target: { value: "MP4" },
	});
	fireEvent.change(added.getByLabelText("Filename"), {
		target: { value: "second.mp4" },
	});
	await userEvent.click(added.getByText("Output details"));
	fireEvent.change(added.getByLabelText("Fragment duration (ms)"), {
		target: { value: "0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	fireEvent.click(
		screen.getByRole("button", {
			name: /Packaging.*v360-leg2.*Fragment duration \(ms\).*Must be greater than 0/,
		}),
	);
	const reopened = within(screen.getByRole("region", { name: "v360-leg2" }));
	expect(reopened.getByLabelText("Fragment duration (ms)")).toBeVisible();
	expect(
		within(screen.getByRole("region", { name: "v360-leg1" }))
			.getByText("Output details")
			.closest("details"),
	).not.toHaveAttribute("open");
});

describe("VodWizard — template edit mode (ledger #109 §5)", () => {
	it("loads the template, shows the banner, and PATCHes with the loaded updatedAt as the CAS token", async () => {
		const { samplePresetPlan } = await import("@bitovp/core/presets");
		const raw = samplePresetPlan("fixed-bitrate-hls-on-aws") as {
			bitmovin: Record<string, unknown>;
		};
		// A SAVED template always carries its account and REAL credential ids
		// (POST refuses an invalid plan); the sample fixture ships placeholder
		// credential names — substitute UUIDs, as a real template row would
		// have. (First probe of this test found both gaps one at a time:
		// accountId, then inputs.0.credentialId, each failing the schema parse
		// and silently disabling the primary action.)
		const uuidify = (node: unknown): unknown => {
			if (Array.isArray(node)) {
				return node.map(uuidify);
			}
			if (node && typeof node === "object") {
				const out: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(node)) {
					out[k] =
						k === "credentialId" && typeof v === "string"
							? "44444444-4444-4444-8444-444444444444"
							: uuidify(v);
				}
				return out;
			}
			return node;
		};
		const body = uuidify({
			...raw,
			bitmovin: {
				...raw.bitmovin,
				accountId: "33333333-3333-4333-8333-333333333333",
			},
		});
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === "/api/presets/tpl-1" && !init) {
				return {
					name: "hardened-hls",
					body,
					updatedAt: "2026-08-15T00:00:00.000Z",
				};
			}
			if (url === "/api/presets/tpl-1" && init?.method === "PATCH") {
				return { id: "tpl-1" };
			}
			return [];
		});
		renderWithQuery(<VodWizard editPresetId="tpl-1" />);

		// The banner names the template being edited.
		expect(
			await screen.findByText(/Editing template .hardened-hls./i),
		).toBeInTheDocument();

		// The primary action lives on the Review step (the same slot job
		// submission occupies outside edit mode) — navigate via the STEPPER's
		// own nav (a bare /review/i also matches preview-rail buttons).
		const stepsNav = screen.getByRole("navigation", {
			name: /wizard steps/i,
		});
		await userEvent.click(
			within(stepsNav).getByRole("button", { name: /review/i }),
		);
		const update = await screen.findByRole("button", {
			name: /Update template/i,
		});
		await userEvent.click(update);

		const findPatch = () =>
			apiFetch.mock.calls.find(
				([url, init]) =>
					url === "/api/presets/tpl-1" &&
					(init as RequestInit | undefined)?.method === "PATCH",
			);
		await waitFor(() => {
			if (!findPatch()) {
				throw new Error("PATCH never fired");
			}
		});
		const patch = findPatch();
		if (!patch) {
			throw new Error("PATCH never fired");
		}
		const payload = JSON.parse((patch[1] as RequestInit).body as string) as {
			plan?: unknown;
			expectedUpdatedAt?: string;
		};
		// CAS token = the row's updatedAt AS LOADED — a stale one is how the
		// server detects the lost race (409).
		expect(payload.expectedUpdatedAt).toBe("2026-08-15T00:00:00.000Z");
		expect(payload.plan).toBeDefined();
		// No job was submitted.
		expect(
			apiFetch.mock.calls.find(([url]) => url === "/api/encoding-jobs"),
		).toBeUndefined();
	});
});

describe("VodWizard — requested preset must load before editing", () => {
	const cases = [
		{
			props: { presetName: "requested" },
			url: "/api/sample-presets/requested",
			response: (plan: unknown) => plan,
		},
		{
			props: { userPresetId: "requested" },
			url: "/api/presets/requested",
			response: (plan: unknown) => ({
				name: "requested",
				body: plan,
				updatedAt: "2026-09-07T00:00:00Z",
			}),
		},
		{
			props: { editPresetId: "requested" },
			url: "/api/presets/requested",
			response: (plan: unknown) => ({
				name: "requested",
				body: plan,
				updatedAt: "2026-09-07T00:00:00Z",
			}),
		},
		{
			props: { deliveryPresetId: "requested" },
			url: "/api/delivery-presets/requested",
			response: (plan: unknown) => ({
				spec: { name: "requested", plan, constraints: [] },
			}),
		},
	];
	for (const entry of cases) {
		it(`${Object.keys(entry.props)[0]} prevents edits being overwritten by a delayed response`, async () => {
			const { samplePresetPlan } = await import("@bitovp/core/presets");
			let finish = (_value: unknown) => {};
			const pending = new Promise((resolve) => {
				finish = resolve;
			});
			apiFetch.mockImplementation((url: string) =>
				url === entry.url ? pending : Promise.resolve([]),
			);
			renderWithQuery(<VodWizard {...entry.props} />);
			expect(screen.getByRole("status")).toHaveTextContent("Loading preset");
			expect(screen.queryByLabelText(/job name/i)).toBeNull();
			expect(
				screen.queryByRole("navigation", { name: /wizard steps/i }),
			).toBeNull();
			finish(
				entry.response({
					...samplePresetPlan("fixed-bitrate-hls-on-aws"),
					name: "loaded-plan",
				}),
			);
			expect(await screen.findByLabelText(/job name/i)).toHaveValue(
				"loaded-plan",
			);
		});

		it(`${Object.keys(entry.props)[0]} explains failed loading and retries the selected preset`, async () => {
			const { samplePresetPlan } = await import("@bitovp/core/presets");
			let failed = true;
			apiFetch.mockImplementation((url: string) =>
				url === entry.url
					? failed
						? Promise.reject(new Error("preset unavailable"))
						: Promise.resolve(
								entry.response({
									...samplePresetPlan("fixed-bitrate-hls-on-aws"),
									name: "recovered-plan",
								}),
							)
					: Promise.resolve([]),
			);
			renderWithQuery(<VodWizard {...entry.props} />);
			expect(await screen.findByRole("alert")).toHaveTextContent(
				/Could not load preset.*requested/,
			);
			expect(screen.queryByLabelText(/job name/i)).toBeNull();
			failed = false;
			await userEvent.click(screen.getByRole("button", { name: "Retry" }));
			expect(await screen.findByLabelText(/job name/i)).toHaveValue(
				"recovered-plan",
			);
			expect(
				apiFetch.mock.calls.some(
					([, init]) => (init as RequestInit | undefined)?.method === "POST",
				),
			).toBe(false);
		});
	}
});

describe("VodWizard — cached template revision stays bound to its body", () => {
	const oldRevision = "2026-09-07T00:00:00.000Z";
	const newRevision = "2026-09-07T00:01:00.000Z";
	async function template(name: string, updatedAt: string) {
		const { samplePresetPlan } = await import("@bitovp/core/presets");
		const body = JSON.parse(
			JSON.stringify(samplePresetPlan("fixed-bitrate-hls-on-aws")),
			(key, value) =>
				key === "credentialId" ? "44444444-4444-4444-8444-444444444444" : value,
		);
		body.name = name;
		body.bitmovin.accountId = "33333333-3333-4333-8333-333333333333";
		return { name, body, updatedAt };
	}
	async function saveTemplate() {
		await userEvent.click(
			within(
				screen.getByRole("navigation", { name: /wizard steps/i }),
			).getByRole("button", { name: /review/i }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: /Update template/i }),
		);
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.some(([, init]) => init?.method === "PATCH"),
			).toBe(true),
		);
		const call = apiFetch.mock.calls.find(
			([, init]) => init?.method === "PATCH",
		);
		return JSON.parse(call?.[1].body as string);
	}

	it("waits for a deferred warm-cache refresh and PATCHes the refreshed body with its own token", async () => {
		const cached = await template("cached-A", oldRevision);
		const current = await template("current-B", newRevision);
		let finish = (_value: unknown) => {};
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		apiFetch.mockImplementation((url: string, init?: RequestInit) => {
			if (url === "/api/presets/tpl-cache")
				return init?.method === "PATCH"
					? Promise.resolve({ id: "tpl-cache" })
					: pending;
			return Promise.resolve([]);
		});
		const view = renderWithQuery(null);
		view.client.setQueryData(["user-preset", "tpl-cache"], cached);
		view.rerender(<VodWizard editPresetId="tpl-cache" />);
		expect(screen.queryByLabelText(/job name/i)).toBeNull();
		expect(screen.getByRole("status")).toHaveTextContent("Loading preset");
		await act(async () => {
			finish(current);
			await pending;
		});
		expect(await screen.findByLabelText(/job name/i)).toHaveValue("current-B");
		const payload = await saveTemplate();
		expect(payload.expectedUpdatedAt).toBe(newRevision);
		expect(payload.plan.name).toBe("current-B");
	});

	it("keeps the applied token when another reader refreshes cache, preserving edits and reporting a conflict", async () => {
		const cached = await template("cached-A", oldRevision);
		const current = await template("current-B", newRevision);
		let readRow = cached;
		let storedRow = cached;
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === "/api/presets/tpl-cache") {
				if (init?.method === "PATCH") {
					const payload = JSON.parse(init.body as string);
					if (payload.expectedUpdatedAt !== storedRow.updatedAt)
						throw new ApiError(409, "Preset was modified since you loaded it");
					storedRow = { ...storedRow, body: payload.plan };
					return { id: "tpl-cache" };
				}
				return readRow;
			}
			return [];
		});
		const view = renderWithQuery(null);
		view.client.setQueryData(["user-preset", "tpl-cache"], cached);
		view.rerender(<VodWizard editPresetId="tpl-cache" />);
		const name = await screen.findByLabelText(/job name/i);
		await userEvent.clear(name);
		await userEvent.type(name, "my-edit");
		readRow = current;
		storedRow = current;
		await act(() =>
			view.client.fetchQuery({
				queryKey: ["user-preset", "tpl-cache"],
				queryFn: () => apiFetch("/api/presets/tpl-cache"),
			}),
		);
		expect(name).toHaveValue("my-edit");
		const payload = await saveTemplate();
		expect(payload.expectedUpdatedAt).toBe(oldRevision);
		expect(payload.plan.name).toBe("my-edit");
		expect(await screen.findByText(/modified.*reload/i)).toHaveAttribute(
			"role",
			"alert",
		);
		expect(storedRow).toEqual(current);
		expect(routerPush).not.toHaveBeenCalled();
	});
});

describe("wizard reference-data recovery", () => {
	it.each([
		403, 503,
	])("distinguishes list errors from unselected credentials (%s)", async (status) => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/credentials")
				throw new ApiError(status, "Synthetic error");
			return [];
		});
		renderWithQuery(<VodWizard />);
		await userEvent.click(screen.getByRole("button", { name: "4. Output" }));
		const field = screen.getByLabelText("Credential");
		await waitFor(() =>
			expect(field).toHaveDisplayValue(
				status === 403
					? "You don’t have access to this list."
					: "Could not load this list. Try again.",
			),
		);
		expect(field).toHaveValue("");
	});

	it.each([
		["/api/bitmovin-accounts", "Could not load Bitmovin accounts"],
		["/api/credentials", "Could not load credentials"],
	])("recovers %s without discarding edited fields", async (endpoint, message) => {
		let failed = true;
		apiFetch.mockImplementation((url: string) =>
			url === endpoint && failed
				? Promise.reject(new Error("offline"))
				: Promise.resolve([]),
		);
		renderWithQuery(<VodWizard />);
		await userEvent.type(screen.getByLabelText(/job name/i), "keep-my-work");
		expect(
			(await screen.findByText(new RegExp(message))).closest('[role="alert"]'),
		).not.toBeNull();
		failed = false;
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() =>
			expect(screen.queryByText(new RegExp(message))).toBeNull(),
		);
		expect(screen.getByLabelText(/job name/i)).toHaveValue("keep-my-work");
	});
	it("lets a raw imported plan resolve placeholder paths without reimporting", async () => {
		const raw = buildPlan({
			...DEFAULT_WIZARD_STATE,
			name: "placeholder-import",
			accountId: "33333333-3333-4333-8333-333333333333",
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					credentialId: "44444444-4444-4444-8444-444444444444",
					bucket: "synthetic",
					path: "<INSERT_INPUT_PATH>",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: "44444444-4444-4444-8444-444444444444",
				bucket: "synthetic",
				basePath: "output",
			},
		});
		// A valid destination-key layout the wizard cannot reproduce stays in
		// the raw JSON editor, including its placeholder-resolution checklist.
		if (!raw.outputs[0]) throw new Error("Expected the origin output");
		raw.outputs[0].key = "custom-origin";
		for (const entry of [...(raw.manifests ?? []), ...raw.muxings]) {
			if (entry.destination) entry.destination.outputKey = "custom-origin";
		}
		renderWithQuery(<VodWizard />);
		await userEvent.click(
			screen.getByRole("button", { name: /Import plan JSON/ }),
		);
		fireEvent.change(
			screen.getByRole("textbox", { name: /Import plan JSON/ }),
			{ target: { value: JSON.stringify(raw) } },
		);
		await userEvent.click(
			screen.getByRole("button", { name: /Validate.*load/i }),
		);
		expect(
			screen.getByRole("region", { name: /Preset checklist/i }),
		).toBeInTheDocument();
	});
});
