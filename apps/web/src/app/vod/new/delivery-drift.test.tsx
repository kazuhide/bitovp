import { DELIVERY_SPECS } from "@bitovp/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
	draftFingerprint,
	draftKey,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderWithQuery as wrap } from "@/test/render";
import { readVodPlanJson } from "@/test/vod-plan-preview";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
// The wizard calls useRouter for replace/push.
const replace = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace, push: vi.fn() }),
}));

import { tryImportPresetIntoWizard } from "./plan-to-wizard";
import { VodWizard } from "./wizard";

/**
 * Delivery-spec drift banner : loading a delivery preset retains
 * its constraints, and the CURRENT form plan is checked against them on every
 * render — the operator who edits away from spec is told, with the table, and
 * may dismiss (drift is legitimate; silence about it is the failure mode).
 */

const firstSpec = DELIVERY_SPECS[0];
if (!firstSpec) {
	throw new Error("no shipped delivery specs");
}
// Re-bound so the narrowing survives into closures (TS18048 otherwise).
const spec: (typeof DELIVERY_SPECS)[number] = firstSpec;

function mockApi(plan: unknown) {
	apiFetch.mockImplementation(async (input: string) => {
		if (input.startsWith("/api/delivery-presets/")) {
			return {
				// `id` included because the REAL route returns the whole
				// DeliverySpec — the first mock omitted it, the commitment
				// select correctly hid itself (no submit-gate-valid id, no
				// commitment), and the test read that as the strip being broken.
				spec: {
					id: spec.id,
					name: spec.name,
					plan,
					constraints: spec.constraints,
				},
			};
		}
		if (input === "/api/credentials") {
			return [];
		}
		if (input === "/api/bitmovin-accounts") {
			return [];
		}
		throw new Error(`unexpected fetch ${input}`);
	});
}

beforeEach(() => {
	localStorage.clear();
	vi.clearAllMocks();
});

describe("delivery drift banner", () => {
	it("a self-conforming load shows NO banner (zero deviations)", async () => {
		mockApi(spec.plan);
		wrap(<VodWizard deliveryPresetId={spec.id} />, "ja");
		await waitFor(() => {
			expect(
				apiFetch.mock.calls.some((c) =>
					String(c[0]).startsWith("/api/delivery-presets/"),
				),
			).toBe(true);
		});
		await waitFor(() => {
			expect(
				screen.queryByText(/要件を満たさない設定が \d+ 件あります/),
			).toBeNull();
		});
	});

	it("a deviating plan under the same spec shows the count, the table, and dismiss", async () => {
		// The spec's own plan with the video bitrate dropped below the window:
		// exactly what an operator editing away from spec produces.
		const deviating = JSON.parse(JSON.stringify(spec.plan)) as {
			renditions: { bitrate: number | null }[];
		};
		const first = deviating.renditions[0];
		if (!first) {
			throw new Error("no renditions");
		}
		first.bitrate = 30_000_000;
		mockApi(deviating);
		wrap(<VodWizard deliveryPresetId={spec.id} />, "ja");
		const banner =
			await screen.findByText(/要件を満たさない設定が 1 件あります/);
		expect(banner.textContent).toContain(spec.name);
		// Expand: the deviation row names the requirement and the found value.
		const user = userEvent.setup();
		await user.click(
			screen.getByRole("button", { name: "該当する設定を表示" }),
		);
		expect(screen.getByText(/Video bitrate 45–55 Mbps/)).toBeInTheDocument();
		expect(screen.getByText("30000000")).toBeInTheDocument();
		// Dismiss stops tracking entirely.
		await user.click(screen.getByRole("button", { name: "閉じる" }));
		expect(
			screen.queryByText(/要件を満たさない設定が \d+ 件あります/),
		).toBeNull();
	});
});

/**
 * review-205 I5: the two behaviors the ledger asserts that ZERO tests
 * watched — both of the reviewer's mutations survived 2,237 tests.
 */
describe("drift sources (review-205 I5)", () => {
	it("drift judges the IMPORTED RAW plan once one is loaded, not the mapped form", async () => {
		// Load the self-conforming spec (form path, no banner), then paste a
		// DEVIATING verbatim plan into the import box. The killed mutation —
		// `imported ? imported.raw : buildPlan(state)` → `buildPlan(state)` —
		// keeps judging the conforming form and shows nothing.
		mockApi(spec.plan);
		wrap(<VodWizard deliveryPresetId={spec.id} />, "ja");
		await waitFor(() => {
			expect(
				screen.queryByText(/要件を満たさない設定が \d+ 件あります/),
			).toBeNull();
		});
		const deviating = JSON.parse(JSON.stringify(spec.plan)) as {
			renditions: { bitrate: number | null }[];
		};
		const first = deviating.renditions[0];
		if (!first) {
			throw new Error("no renditions");
		}
		first.bitrate = 30_000_000;
		const user = userEvent.setup();
		await user.click(
			await screen.findByRole("button", { name: "プラン JSON をインポート…" }),
		);
		const importBox = screen
			.getAllByRole("textbox")
			.find((el) => el.tagName === "TEXTAREA");
		if (!importBox) {
			throw new Error("import textarea not rendered");
		}
		await user.click(importBox);
		await user.paste(JSON.stringify(deviating));
		await user.click(screen.getByRole("button", { name: "検証して読み込む" }));
		expect(
			await screen.findByText(/要件を満たさない設定が 1 件あります/),
		).toBeInTheDocument();
	});

	it("a SAVED user preset carrying a spec re-arms the banner on load", async () => {
		// The ledger's sentence; the reviewer deleted the whole userPresetId
		// branch of loadedSpec and 2,237 tests stayed green.
		const deviating = JSON.parse(JSON.stringify(spec.plan)) as {
			renditions: { bitrate: number | null }[];
		};
		const first = deviating.renditions[0];
		if (!first) {
			throw new Error("no renditions");
		}
		first.bitrate = 30_000_000;
		apiFetch.mockImplementation(async (input: string) => {
			if (input.startsWith("/api/presets/")) {
				return {
					id: "00000000-0000-4000-8000-0000000000a9",
					name: "Org saved mezz",
					body: deviating,
					spec: { constraints: spec.constraints },
				};
			}
			if (input === "/api/credentials" || input === "/api/bitmovin-accounts") {
				return [];
			}
			throw new Error(`unexpected fetch ${input}`);
		});
		wrap(
			<VodWizard userPresetId="00000000-0000-4000-8000-0000000000a9" />,
			"ja",
		);
		const banner =
			await screen.findByText(/要件を満たさない設定が 1 件あります/);
		expect(banner.textContent).toContain("Org saved mezz");
	});
});

describe("the delivery COMMITMENT select (ledger #149 — #82's last unreachable field)", () => {
	/**
	 * `state.delivery` and its round-trip landed with #82; no form ever wrote
	 * it, so WARN/REFUSE were reachable only by hand-editing plan JSON. The
	 * select's `value` is read straight off `state.delivery?.onDeviation`, so
	 * asserting the value AFTER selecting proves the patch landed in wizard
	 * state, not in some local mirror.
	 */
	it("commits REFUSE into wizard state, and dismiss clears it", async () => {
		// SELF-CONFORMING on purpose: the strip must render with ZERO
		// deviations, because committing to a spec you currently satisfy is
		// exactly when REFUSE is cheap to adopt. (And the first draft forgot
		// mockApi entirely — no spec ever loaded, nothing rendered.)
		mockApi(spec.plan);
		wrap(<VodWizard deliveryPresetId={spec.id} />, "ja");
		// Wait on the strip's TEXT first — findByLabelText's error swallows the
		// "did the strip render at all" question.
		await screen.findByText(/配信仕様:/);
		const select = (await screen.findByLabelText(
			/要件を満たさない場合の動作/,
		)) as HTMLSelectElement | HTMLElement;
		if (!(select instanceof HTMLSelectElement)) {
			throw new Error("commitment control is not a select");
		}
		expect(select.value).toBe(""); // banner-only default: no behaviour change
		expect([...select.options].map((o) => o.value)).toEqual([
			"",
			"WARN",
			"REFUSE",
		]);
		await userEvent.selectOptions(select, "REFUSE");
		expect(select.value).toBe("REFUSE");
	});

	const presetId = "00000000-0000-4000-8000-0000000000a9";
	it.each([
		{
			name: "submits the saved preset UUID selected in the wizard",
			inherited: undefined,
			version: 1,
		},
		{
			name: "preserves a different inherited commitment when dismissing the loaded spec",
			inherited: { specId: "mezz-h265-2160p", onDeviation: "WARN" },
			version: 1,
		},
		{
			name: "preserves an authored commitment to the same v2 preset through dismissal and submission",
			inherited: { specId: presetId, onDeviation: "WARN" },
			version: 2,
		},
		{
			name: "edits a REFUSE draft using the same uppercase saved preset UUID",
			inherited: { specId: presetId.toUpperCase(), onDeviation: "REFUSE" },
			version: 1,
			restored: true,
		},
		{
			name: "identifies the failing field when the API refuses a saved v1 commitment",
			inherited: { specId: presetId, onDeviation: "REFUSE" },
			version: 1,
			refused: true,
		},
	] as const)("$name", async (fixture) => {
		const { inherited, version } = fixture;
		const restored = "restored" in fixture;
		const accountId = "33333333-3333-4333-8333-333333333333";
		const credentialId = "44444444-4444-4444-8444-444444444444";
		const body = {
			...spec.plan,
			...(inherited && !restored ? { delivery: inherited } : {}),
			bitmovin: { ...spec.plan.bitmovin, accountId },
			inputs: spec.plan.inputs.map((input) => ({ ...input, credentialId })),
			outputs: spec.plan.outputs.map((output) => ({ ...output, credentialId })),
		};
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${presetId}`)
				return {
					id: presetId,
					name: "Org saved mezz",
					body,
					spec: {
						...(version === 2
							? {
									formatVersion: 2,
									artifactConstraints: [
										{
											id: "codec",
											path: "video.0.codec",
											requirement: "Measured video codec",
											expect: { eq: "h264" },
											severity: "ERROR",
											requireMeasured: true,
										},
									],
								}
							: {}),
						constraints: inherited
							? [
									{
										path: "name",
										requirement: "Delivery title",
										expect: { eq: "Required title" },
									},
								]
							: spec.constraints,
					},
				};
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
				return [{ id: credentialId, label: "Storage", provider: "AWS_S3" }];
			if (url === "/api/encoding-jobs" && init?.method === "POST") {
				if ("refused" in fixture)
					throw new ApiError(
						422,
						"Saved delivery specification requirements were not satisfied",
						{
							issues: [{ code: "PLAN_DELIVERY_DEVIATION", path: "name" }],
						},
					);
				return { id: "submitted" };
			}
			return [];
		});

		if (restored) {
			const mapped = tryImportPresetIntoWizard(body);
			if (!mapped.ok) throw new Error("Expected a form-mappable preset");
			writeWizardDraft(
				draftKey(
					["fixture-organization", "fixture-operator"],
					"vod",
					`user:${presetId}:${draftFingerprint(body)}`,
				),
				"vod",
				{ ...mapped.state, delivery: inherited },
				0,
			);
		}
		wrap(<VodWizard userPresetId={presetId} />);
		let submittedMode = inherited?.onDeviation;
		if (inherited) {
			if (restored)
				await userEvent.click(
					await screen.findByRole("button", { name: "Restore" }),
				);
			await screen.findByText(/Deviates from Org saved mezz/);
			if (inherited.specId.toLowerCase() === presetId) {
				const enforcement = screen.getByLabelText("Enforcement");
				expect(enforcement).toHaveValue(inherited.onDeviation);
				if (restored) {
					await userEvent.selectOptions(enforcement, "WARN");
					expect(enforcement).toHaveValue("WARN");
					submittedMode = "WARN";
				}
			} else {
				expect(screen.queryByLabelText("Enforcement")).not.toBeInTheDocument();
			}
			const commitment = `Enforcing ${inherited.specId} (${submittedMode})`;
			await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
			expect(
				screen.queryByText(/Deviates from Org saved mezz/),
			).not.toBeInTheDocument();
			expect(screen.getByText(commitment)).toBeInTheDocument();
		} else {
			const enforcement = await screen.findByLabelText("Enforcement");
			expect(enforcement).toHaveValue("");
			await userEvent.selectOptions(enforcement, "REFUSE");
		}
		await userEvent.click(
			within(
				screen.getByRole("navigation", { name: /wizard steps/i }),
			).getByRole("button", { name: /review/i }),
		);
		const start = screen.getByRole("button", { name: "Start encoding" });
		await waitFor(() => expect(start).toBeEnabled());
		await userEvent.click(start);
		if ("refused" in fixture) {
			const headline = await screen.findByText(
				"Saved delivery specification requirements were not satisfied",
			);
			expect(headline.closest('[role="alert"]')).toHaveTextContent("name");
		}
		const submitted = () =>
			apiFetch.mock.calls.find(
				([url, init]) =>
					url === "/api/encoding-jobs" && init?.method === "POST",
			);
		await waitFor(() => expect(submitted()).toBeDefined());
		expect(JSON.parse(String(submitted()?.[1]?.body))).toMatchObject({
			plan: {
				delivery: {
					specId: inherited?.specId ?? presetId,
					onDeviation: submittedMode ?? "REFUSE",
				},
			},
		});
	});

	it("dismiss clears the commitment FROM THE PLAN, not just from the screen", async () => {
		/*
		 * The first draft asserted the select's absence behind `if (dismiss)` —
		 * a guard that never ran (self-conforming spec, no banner, no dismiss
		 * button), which a survived mutation exposed: removing the dismiss
		 * handler's `patch({ delivery: undefined })` left the test green. And
		 * the select's absence would not have proven the state cleared anyway:
		 * the strip unmounts because driftSpec is null, so a stale
		 * `state.delivery` would keep refusing submissions INVISIBLY — the
		 * exact failure dismissing must rule out. So this test reads the
		 * compiled plan through the preview, where `buildPlan` emits
		 * `state.delivery` (core build-plan.ts) for submit.ts to enforce.
		 */
		const deviating = JSON.parse(JSON.stringify(spec.plan)) as {
			renditions: { bitrate: number | null }[];
			inputs?: { credentialId?: string }[];
			outputs?: { credentialId?: string }[];
		};
		const first = deviating.renditions[0];
		if (!first) {
			throw new Error("no renditions");
		}
		first.bitrate = 30_000_000;
		// Specs ship credential-free, so the mapped form is INCOMPLETE and the
		// preview shows "fill the required fields" instead of a document. Stand
		// in for the operator's credential picks so plan JSON can render.
		const cred = "11111111-1111-4111-8111-111111111111";
		for (const i of deviating.inputs ?? []) i.credentialId = cred;
		for (const o of deviating.outputs ?? []) o.credentialId = cred;
		mockApi(deviating);
		wrap(<VodWizard deliveryPresetId={spec.id} />, "ja");
		await screen.findByText(/要件を満たさない設定が 1 件あります/);

		const select = (await screen.findByLabelText(
			/要件を満たさない場合の動作/,
		)) as HTMLSelectElement | HTMLElement;
		if (!(select instanceof HTMLSelectElement)) {
			throw new Error("commitment control is not a select");
		}
		await userEvent.selectOptions(select, "REFUSE");

		// Presence FIRST: absence-after-dismiss proves nothing unless the
		// commitment demonstrably reached the plan while committed.
		expect(readVodPlanJson()).toContain('"onDeviation": "REFUSE"');

		await userEvent.click(screen.getByRole("button", { name: "閉じる" }));
		expect(
			screen.queryByLabelText(/要件を満たさない場合の動作/),
		).not.toBeInTheDocument();
		expect(readVodPlanJson()).not.toContain("onDeviation");
	});
});
