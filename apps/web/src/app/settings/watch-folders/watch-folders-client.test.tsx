import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";

vi.mock("@/lib/auth/use-role-access", () => import("@/test/owner-role-access"));

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

// The StoragePicker is its own tested surface; here it answers a canned
// location on open so the create flow can be driven end-to-end.
vi.mock("@/components/storage-picker", () => ({
	StoragePicker: ({
		open,
		onSelect,
	}: {
		open: boolean;
		onSelect: (selection: {
			credentialId: string;
			bucket: string;
			path: string;
		}) => void;
	}) =>
		open ? (
			<button
				type="button"
				onClick={() =>
					onSelect({
						credentialId: "00000000-0000-4000-8000-0000000000e2",
						bucket: "hot",
						path: "in/",
					})
				}
			>
				mock-pick
			</button>
		) : null,
}));

import { WatchFoldersClient } from "./watch-folders-client";

/**
 *  PR3 — the create flow posts the schema-validated payload, the
 * list shows counts/errors, re-arm hits its route, and ja renders through
 * the catalogue (incl. the no-writes promise — the page's contract line).
 */

const RULE = {
	id: "00000000-0000-4000-8000-0000000000f1",
	name: "mezz-drop",
	credentialId: "00000000-0000-4000-8000-0000000000e2",
	credentialLabel: "cred",
	bucket: "hot",
	prefix: "in/",
	extensions: ["mp4"],
	presetId: "00000000-0000-4000-8000-0000000000e1",
	presetName: "mezz",
	outputPrefixTemplate: "watch/{basename}",
	labels: [],
	enabled: true,
	triggerMode: "POLL" as "POLL" | "AWS_S3_EVENT",
	pollIntervalSec: 120,
	stabilityChecks: 2,
	maxConcurrentJobs: 3,
	lastSweepAt: "2026-08-13T11:00:00.000Z",
	disarmedByResetAt: null as string | null,
	lastError: null,
	objectCounts: { SUBMITTED: 2, SEEN: 1, ERROR: 1 },
};

const WEBHOOK_PATH = `/api/webhooks/watch-folders/00000000-0000-4000-8000-000000000001/${RULE.id}`;

function mockApi(
	over: {
		rules?: (typeof RULE)[];
		objects?: unknown[];
		heldPage?: (after: string | null) => {
			objects: unknown[];
			nextHeldCursor?: string;
		};
		reArmError?: Error;
		templateIssues?: unknown[];
		createError?: ApiError;
		credentialProvider?:
			| "AWS_S3"
			| "GENERIC_S3"
			| "GCS_SERVICE_ACCOUNT"
			| "AZURE_BLOB";
		eventTokenConfigured?: boolean;
	} = {},
) {
	let tokenConfigured = over.eventTokenConfigured === true;
	let tokenVersion = 0;
	apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
		if (
			over.createError &&
			path === "/api/watch-rules" &&
			init?.method === "POST"
		)
			throw over.createError;
		if (
			over.templateIssues &&
			((path === "/api/watch-rules" && init?.method === "POST") ||
				init?.method === "PATCH")
		) {
			throw new ApiError(422, "Preset cannot serve as a watch template", {
				issues: over.templateIssues,
			});
		}
		if (path.endsWith("/re-arm") && over.reArmError) {
			throw over.reArmError;
		}
		if (path.endsWith("/event-token") && init?.method === "POST") {
			tokenConfigured = true;
			tokenVersion += 1;
			return {
				token: `issued-token-${tokenVersion}`,
				webhookPath: WEBHOOK_PATH,
			};
		}
		if (init?.method) {
			return { id: "new" };
		}
		if (path === "/api/watch-rules") {
			return over.rules ?? [RULE];
		}
		if (path === "/api/storage-presets")
			return [
				{
					id: RULE.id,
					role: "OUTPUT",
					bucket: "delivery",
					prefix: "out/",
					label: "Delivery",
				},
				{
					id: RULE.credentialId,
					role: "INPUT",
					bucket: "inbox",
					prefix: "in/",
					label: "Input only",
				},
			];
		if (path.includes("/revisions?")) {
			const snapshot = {
				presetName: "Show",
				presetId: RULE.presetId,
				presetRevision: 1,
				extensions: ["mp4"],
				outputBasePrefix: "out/",
				outputPrefixTemplate: "{uuid}",
			};
			return {
				from: { ...snapshot, revision: 2, outputBucket: "old" },
				to: { ...snapshot, revision: 3, outputBucket: "new" },
				enabled: true,
			};
		}
		if (path === "/api/presets") {
			return [{ id: "00000000-0000-4000-8000-0000000000e1", name: "mezz" }];
		}
		if (path === "/api/credentials") {
			return [
				{
					id: RULE.credentialId,
					provider: over.credentialProvider ?? "GENERIC_S3",
				},
			];
		}
		if (path.startsWith("/api/watch-rules/")) {
			return {
				...RULE,
				...over.rules?.find((rule) => path.endsWith(rule.id)),
				objects: over.objects ?? [],
				...(path.includes("?held=1") &&
					over.heldPage?.(
						new URL(path, "http://test").searchParams.get("after"),
					)),
				webhookPath: WEBHOOK_PATH,
				eventTokenConfigured: tokenConfigured,
			};
		}
		return [];
	});
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("WatchFoldersClient", () => {
	it("lists rules with the counts line and the no-writes promise", async () => {
		mockApi();
		renderWithQuery(<WatchFoldersClient />);
		expect(await screen.findByText("mezz-drop")).toBeInTheDocument();
		// N-9: "1 errors" was pinned as correct before the One/Other split.
		expect(
			screen.getByText(/2 submitted · 1 pending · 1 error$/),
		).toBeInTheDocument();
		expect(
			screen.getByText(/read-only access to watch your input files/),
		).toBeInTheDocument();
	});

	it("creates a rule from the picked location (schema-validated payload)", async () => {
		mockApi({ rules: [] });
		renderWithQuery(<WatchFoldersClient />);
		await screen.findByText(/No watch rules yet/);
		await userEvent.type(screen.getByLabelText("Rule name"), "mezz-drop");
		// The Field's <label htmlFor> makes "Watched location" the button's
		// ACCESSIBLE name; the visible copy is the reliable handle.
		await userEvent.click(screen.getByText("Choose bucket / prefix…"));
		await userEvent.click(screen.getByRole("button", { name: "mock-pick" }));
		await userEvent.selectOptions(
			screen.getByLabelText("Job template (FULL_PLAN preset)"),
			"00000000-0000-4000-8000-0000000000e1",
		);
		await userEvent.click(screen.getByRole("button", { name: "Create rule" }));
		await waitFor(() => {
			const call = apiFetch.mock.calls.find(
				([, init]) => (init as RequestInit | undefined)?.method === "POST",
			);
			expect(call?.[0]).toBe("/api/watch-rules");
			const payload = JSON.parse((call?.[1] as RequestInit).body as string);
			expect(payload).toMatchObject({
				name: "mezz-drop",
				bucket: "hot",
				prefix: "in/",
				extensions: ["mp4", "mov", "mxf"],
				outputPrefixTemplate: "watch/{rule}/{date}/{basename}-{uuid}",
				triggerMode: "POLL",
			});
		});
		expect(screen.queryByLabelText("Trigger")).toBeNull();
	});

	it.each([
		["AWS_S3", "S3 events (Lambda)", "AWS_S3_EVENT"],
		["GCS_SERVICE_ACCOUNT", "GCS events (Pub/Sub)", "GCS_PUBSUB"],
		["AZURE_BLOB", "Azure Blob events (Event Grid)", "AZURE_EVENT_GRID"],
	] as const)("offers an event trigger for %s and submits the selected mode", async (credentialProvider, label, mode) => {
		mockApi({ rules: [], credentialProvider });
		const user = userEvent.setup();
		renderWithQuery(<WatchFoldersClient />);
		await user.type(screen.getByLabelText("Rule name"), "mezz-drop");
		await user.click(screen.getByText("Choose bucket / prefix…"));
		await user.click(screen.getByRole("button", { name: "mock-pick" }));
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Trigger" }),
			label,
		);
		await user.selectOptions(
			screen.getByLabelText("Job template (FULL_PLAN preset)"),
			RULE.presetId,
		);
		await user.click(screen.getByRole("button", { name: "Create rule" }));
		expect(apiFetch).toHaveBeenCalledWith(
			"/api/watch-rules",
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining(`"triggerMode":"${mode}"`),
			}),
		);
	});

	it("copies the webhook path and shows issued tokens for one expanded view", async () => {
		mockApi({ rules: [{ ...RULE, triggerMode: "AWS_S3_EVENT" }] });
		const user = userEvent.setup();
		renderWithQuery(<WatchFoldersClient />);
		await user.click(
			await screen.findByRole("button", { name: "Events & objects" }),
		);
		expect(await screen.findByLabelText("Webhook path")).toHaveValue(
			WEBHOOK_PATH,
		);
		expect(screen.queryByText(/swept /)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Copy webhook path" }));
		expect(await navigator.clipboard.readText()).toBe(WEBHOOK_PATH);
		await user.click(screen.getByRole("button", { name: "Generate token" }));
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/watch-rules/${RULE.id}/event-token`,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ rotate: false }),
			}),
		);
		expect(await screen.findByLabelText("Event token")).toHaveValue(
			"issued-token-1",
		);
		await user.click(screen.getByRole("button", { name: "Copy event token" }));
		expect(await navigator.clipboard.readText()).toBe("issued-token-1");
		await user.click(screen.getByRole("button", { name: "Hide" }));
		await user.click(screen.getByRole("button", { name: "Events & objects" }));
		expect(
			await screen.findByRole("button", { name: "Rotate token" }),
		).toBeEnabled();
		expect(screen.queryByLabelText("Event token")).toBeNull();
	});

	it("asks before revoking a event token on rotation", async () => {
		mockApi({
			rules: [{ ...RULE, triggerMode: "AWS_S3_EVENT" }],
			eventTokenConfigured: true,
		});
		const user = userEvent.setup();
		renderWithQuery(<WatchFoldersClient />);
		await user.click(
			await screen.findByRole("button", { name: "Events & objects" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Rotate token" }),
		);
		expect(
			screen.getByText(/Rotation revokes the previous token immediately/),
		).toBeInTheDocument();
		expect(apiFetch).not.toHaveBeenCalledWith(
			`/api/watch-rules/${RULE.id}/event-token`,
			expect.anything(),
		);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Rotate token" }));
		await user.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Rotate token",
			}),
		);
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/watch-rules/${RULE.id}/event-token`,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ rotate: true }),
			}),
		);
	});

	it.each([
		["en", "Delete", /history.*retries.*VMAF/],
		["ja", "削除", /検知履歴.*再試行.*VMAF/],
	] as const)("warns about losing retry and QC evidence before deleting a Watch rule (%s)", async (locale, button, warning) => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
		try {
			mockApi();
			renderWithQuery(<WatchFoldersClient />, locale);
			await screen.findByText(RULE.name);
			await userEvent.click(screen.getByRole("button", { name: button }));
			expect(confirm).toHaveBeenCalledWith(expect.stringMatching(warning));
			expect(
				apiFetch.mock.calls.some(
					([, init]) => (init as RequestInit | undefined)?.method === "DELETE",
				),
			).toBe(false);
		} finally {
			confirm.mockRestore();
		}
	});
	it("creating without a location is refused client-side, translated", async () => {
		mockApi({ rules: [] });
		renderWithQuery(<WatchFoldersClient />, "ja");
		await screen.findByText(/監視ルールがまだありません/);
		await userEvent.click(screen.getByRole("button", { name: "ルールを作成" }));
		expect(
			await screen.findByText(/まず監視するバケットとプレフィックスを選択/),
		).toBeInTheDocument();
		expect(
			apiFetch.mock.calls.find(
				([, init]) => (init as RequestInit | undefined)?.method === "POST",
			),
		).toBeUndefined();
	});

	it("only offers registered outputs and edits the template settings without replacing the source", async () => {
		mockApi();
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Edit rule" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		await dialog.findByRole("option", { name: /Delivery/ });
		expect(dialog.queryByRole("option", { name: /Input only/ })).toBeNull();
		await userEvent.selectOptions(
			dialog.getByLabelText("Output location"),
			RULE.id,
		);
		const input = dialog.getByDisplayValue("mp4");
		await userEvent.clear(input);
		await userEvent.type(input, "MOV, mp4");
		await userEvent.click(dialog.getByRole("button", { name: "Save rule" }));
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				"/api/watch-rules/" + RULE.id,
				expect.objectContaining({ method: "PATCH" }),
			),
		);
		const payload = apiFetch.mock.calls.find(
			([, init]) => init?.method === "PATCH",
		)?.[1].body;
		expect(JSON.parse(payload)).toEqual({
			presetId: RULE.presetId,
			extensions: ["mov", "mp4"],
			outputPrefixTemplate: RULE.outputPrefixTemplate,
			outputLocationPresetId: RULE.id,
		});
	});
	it("shows the managed ARN and requires a reviewed in-place approval instead of re-arming a held object", async () => {
		const rule = {
			...RULE,
			triggerMode: "AWS_S3_EVENT" as const,
			awsManagedEventRouting: true,
			watchLambdaArn: "arn:fixture",
			configRevision: 3,
			syncVersion: 4,
			syncedVersion: 4,
		};
		mockApi({
			rules: [rule],
			eventTokenConfigured: true,
			objects: [
				{
					id: "held",
					objectKey: "in/show.mp4",
					state: "ERROR",
					error: "internal",
					holdReason: "WATCH_CONFIG_REVISION_CHANGED",
					acceptedConfigRevision: 2,
				},
			],
		});
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Events & objects" }),
		);
		await screen.findByDisplayValue("arn:fixture");
		expect(screen.getByText("Synced")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Re-encode" })).toBeNull();
		await userEvent.click(
			await screen.findByRole("button", { name: "Review changes" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		await dialog.findByText(/old\/out/);
		expect(dialog.getByText(/new\/out/)).toBeInTheDocument();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
		await userEvent.click(
			dialog.getByRole("button", { name: "Approve revision 3 and resume" }),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				"/api/watch-rules/" + RULE.id + "/objects/held/approve-revision",
				expect.objectContaining({
					method: "POST",
					body: JSON.stringify({
						expectedAcceptedRevision: 2,
						approvedConfigRevision: 3,
					}),
				}),
			),
		);
	});
	it("finds a receipt beyond the first 100 held rows and opens the matching review", async () => {
		const managed = {
			...RULE,
			triggerMode: "AWS_S3_EVENT" as const,
			awsManagedEventRouting: true,
			configRevision: 3,
		};
		const held = (id: string) => ({
			id,
			objectKey: `in/${id}.mp4`,
			state: "ERROR",
			error: "Review",
			holdReason: "WATCH_CONFIG_REVISION_CHANGED",
			acceptedConfigRevision: 2,
		});
		mockApi({
			rules: [managed],
			objects: [],
			heldPage: (after) =>
				after === RULE.id
					? { objects: [held("last")] }
					: { objects: [held("first")], nextHeldCursor: RULE.id },
		});
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Events & objects" }),
		);
		const only = screen.getByRole("checkbox", {
			name: "Show only uploads awaiting approval",
		});
		await userEvent.click(only);
		await screen.findByText("in/first.mp4");
		expect(
			screen.getByRole("button", { name: "Previous page" }),
		).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Next page" }));
		await screen.findByText("in/last.mp4");
		expect(screen.queryByText("in/first.mp4")).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Previous page" }),
		);
		await screen.findByText("in/first.mp4");
		await userEvent.click(screen.getByRole("button", { name: "Next page" }));
		await screen.findByText("in/last.mp4");
		await userEvent.click(
			screen.getByRole("button", { name: "Review changes" }),
		);
		const dialog = within(await screen.findByRole("dialog"));
		await dialog.findByText("in/last.mp4");
		await userEvent.click(
			await dialog.findByRole("button", {
				name: "Approve revision 3 and resume",
			}),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/watch-rules/${RULE.id}/objects/last/approve-revision`,
				expect.objectContaining({ method: "POST" }),
			),
		);
	});
	it("expanding a rule shows objects with job links; re-arm posts", async () => {
		mockApi({
			objects: [
				{
					id: "00000000-0000-4000-8000-0000000000f2",
					objectKey: "in/show.mp4",
					state: "SUBMITTED",
					stableCount: 2,
					error: null,
					updatedAt: "2026-08-13T11:00:00.000Z",
					encodingJob: { id: "job-1", status: "RUNNING", name: "show.mp4" },
				},
			],
		});
		renderWithQuery(<WatchFoldersClient />);
		await screen.findByText("mezz-drop");
		await userEvent.click(screen.getByRole("button", { name: "Objects" }));
		expect(await screen.findByText("in/show.mp4")).toBeInTheDocument();
		expect(screen.getByText("job: RUNNING")).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Re-encode" }),
		).toHaveAccessibleDescription(
			/hot\/in\/show.mp4 with mezz.*additional charges/,
		);
		// C-1: the FIRST click only arms the confirm — money moves on the
		// second. One click must never POST.
		await userEvent.click(screen.getByRole("button", { name: "Re-encode" }));
		expect(
			apiFetch.mock.calls.find(
				([, init]) => (init as RequestInit | undefined)?.method === "POST",
			),
		).toBeUndefined();
		await userEvent.click(
			screen.getByRole("button", { name: "Really re-encode? Click again" }),
		);
		await waitFor(() => {
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/watch-rules/${RULE.id}/re-arm`,
				expect.objectContaining({ method: "POST" }),
			);
		});
	});

	it("keeps a disabled rule read-only and names the extra paid job before selection", async () => {
		mockApi({
			rules: [{ ...RULE, enabled: false }],
			objects: [{ id: "prior", objectKey: "in/test.mp4", state: "SUBMITTED" }],
		});
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Objects" }),
		);
		const button = await screen.findByRole("button", { name: "Re-encode" });
		expect(button).toBeDisabled();
		expect(button).toHaveAccessibleDescription(/in\/test.mp4.*disabled/);
	});
	it("a REFUSED re-arm surfaces the server's reason beside the row", async () => {
		mockApi({
			objects: [
				{
					id: "00000000-0000-4000-8000-0000000000f2",
					objectKey: "in/show.mp4",
					state: "SUBMITTED",
					stableCount: 2,
					error: null,
					updatedAt: "2026-08-13T11:00:00.000Z",
					encodingJob: { id: "job-1", status: "RUNNING", name: "show.mp4" },
				},
			],
			reArmError: new Error(
				"This object already has a STABLE row pending or in flight — re-arming again would bill twice for one file",
			),
		});
		renderWithQuery(<WatchFoldersClient />);
		await screen.findByText("mezz-drop");
		await userEvent.click(screen.getByRole("button", { name: "Objects" }));
		await screen.findByText("in/show.mp4");
		await userEvent.click(screen.getByRole("button", { name: "Re-encode" }));
		await userEvent.click(
			screen.getByRole("button", { name: "Really re-encode? Click again" }),
		);
		expect(
			await screen.findByText(/Re-encode failed: .*bill twice/),
		).toBeInTheDocument();
	});

	it("enabling a reset-disarmed rule asks first, and consent carries the ack (ledger #132)", async () => {
		mockApi({
			rules: [
				{
					...RULE,
					enabled: false,
					disarmedByResetAt: "2026-08-21T00:00:00.000Z",
				},
			],
		});
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Enable" }),
		);
		// No PATCH yet — the dialog intercepts.
		expect(
			apiFetch.mock.calls.filter(
				([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
			),
		).toHaveLength(0);
		expect(
			screen.getByText("Re-detect everything under this prefix?"),
		).toBeInTheDocument();
		await userEvent.click(
			screen.getByRole("button", { name: "Enable and re-detect" }),
		);
		const patches = apiFetch.mock.calls.filter(
			([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
		);
		expect(patches).toHaveLength(1);
		expect(JSON.parse(String((patches[0]?.[1] as RequestInit).body))).toEqual({
			enabled: true,
			acknowledgeRedetection: true,
		});
	});

	it("an un-stamped rule enables with no dialog (ledger #132)", async () => {
		mockApi({ rules: [{ ...RULE, enabled: false }] });
		renderWithQuery(<WatchFoldersClient />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Enable" }),
		);
		expect(
			screen.queryByText("Re-detect everything under this prefix?"),
		).toBeNull();
		const patches = apiFetch.mock.calls.filter(
			([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
		);
		expect(patches).toHaveLength(1);
		expect(JSON.parse(String((patches[0]?.[1] as RequestInit).body))).toEqual({
			enabled: true,
		});
	});

	it.each([
		[
			"WATCH_PRESET_UNAVAILABLE",
			"FULL_PLAN プリセットを選び直して",
			"choose an available FULL_PLAN preset",
		],
		[
			"WATCH_CREDENTIAL_UNAVAILABLE",
			"認証情報が見つかりません",
			"selected credential is unavailable",
		],
		[
			"WATCH_TRIGGER_CREDENTIAL_MISMATCH",
			"「定期確認」に変更",
			"switch to Scheduled scans",
		],
		["WATCH_FOLDER_PREFIX_INVALID", "1,024バイト以内", "1,024 bytes"],
		[
			"WATCH_AZURE_ACCOUNT_INVALID",
			"有効なストレージアカウント名",
			"valid storage account name",
		],
		[
			"UNKNOWN_CODE",
			"監視場所、開始条件、ジョブテンプレート",
			"watched location, trigger and job template",
		],
		[
			undefined,
			"監視場所、開始条件、ジョブテンプレート",
			"watched location, trigger and job template",
		],
	] as const)("shows localized recovery for a rejected rule (%s)", async (code, ja, en) => {
		for (const locale of ["ja", "en"] as const) {
			mockApi({
				rules: [],
				createError: new ApiError(
					422,
					"Raw API diagnostic",
					code ? { code } : undefined,
				),
			});
			const view = renderWithQuery(<WatchFoldersClient />, locale);
			const japanese = locale === "ja";
			await userEvent.type(
				screen.getByLabelText(japanese ? "ルール名" : "Rule name"),
				"drop",
			);
			await userEvent.click(
				screen.getByText(
					japanese
						? "バケット / プレフィックスを選択…"
						: "Choose bucket / prefix…",
				),
			);
			await userEvent.click(screen.getByRole("button", { name: "mock-pick" }));
			await userEvent.selectOptions(
				screen.getByLabelText(/FULL_PLAN/),
				RULE.presetId,
			);
			await userEvent.click(
				screen.getByRole("button", {
					name: japanese ? "ルールを作成" : "Create rule",
				}),
			);
			const alert = await screen.findByRole("alert");
			expect(alert).toHaveTextContent(japanese ? ja : en);
			expect(alert).not.toHaveTextContent(
				/Raw API diagnostic|監視に使用できません|cannot be used with a watch rule/,
			);
			view.unmount();
		}
	});

	it("explains conflicting outputs and credentials in Japanese on create", async () => {
		mockApi({
			rules: [],
			templateIssues: [
				{ code: "SELF_INTERSECTION", message: "First output" },
				{ code: "SELF_INTERSECTION", message: "Second output" },
				{ code: "CREDENTIAL_PROVIDER", message: "Wrong account" },
			],
		});
		renderWithQuery(<WatchFoldersClient />, "ja");
		await userEvent.type(screen.getByLabelText("ルール名"), RULE.name);
		await userEvent.click(screen.getByText("バケット / プレフィックスを選択…"));
		await userEvent.click(screen.getByRole("button", { name: "mock-pick" }));
		await userEvent.selectOptions(
			screen.getByLabelText("ジョブテンプレート(FULL_PLAN プリセット)"),
			RULE.presetId,
		);
		await userEvent.click(screen.getByRole("button", { name: "ルールを作成" }));
		const error = await screen.findByRole("alert");
		expect(within(error).getByText(/繰り返し課金/)).toHaveTextContent(
			"監視場所と重ならないバケットまたはプレフィックス",
		);
		expect(error).toHaveTextContent("監視場所の認証情報");
		expect(error).not.toHaveTextContent(/output|Wrong account|Preset cannot/);
	});

	it("localizes template problems together on re-enable", async () => {
		mockApi({
			rules: [{ ...RULE, enabled: false }],
			templateIssues: [
				"PLAN_RETIRED_OUTPUT",
				"PLAN_RETIRED_AUDIO_CODEC",
				"NOT_A_PLAN",
				"INPUT_COUNT",
				"NO_INGEST",
				"HDR10_PLUS_SIDECAR",
				"CAPTION_SOURCE",
				"VERIFIED_AUDIO_SOURCE",
				"UNSUPPORTED_SOURCE",
				"OUTPUT_PATH",
				"INPUT_KIND",
				"SELF_INTERSECTION",
				"CREDENTIAL_PROVIDER",
			].map((code) => ({ code, message: "Unsupported template" })),
		});
		renderWithQuery(<WatchFoldersClient />, "ja");
		await userEvent.click(
			await screen.findByRole("button", { name: "有効化" }),
		);
		const error = await screen.findByRole("alert");
		for (const text of [
			"SFTP 出力を別の出力先に変更してください",
			"AC3 は Dolby Digital",
			"廃止されたプリセット",
			"入力が1つだけ",
			"入力ストリームを1つ以上",
			"HDR10+ の映像とメタデータ JSON",
			"同じファイルに埋め込まれた字幕",
			"音声をコピーするには",
			"複数の素材や固定の素材",
			"重複しない相対パス",
			"ストレージブラウザーで選べる",
			"出力ファイルが再検知",
			"監視場所の認証情報",
		])
			expect(error).toHaveTextContent(text);
		expect(error).not.toHaveTextContent(/Unsupported|Preset cannot/);
	});

	it.each([
		["ja", "有効化", "テンプレートの入出力設定を確認"],
		["en", "Enable", "Check the watched location"],
	] as const)("uses one localized fallback for unknown template issues (%s)", async (locale, button, guidance) => {
		mockApi({
			rules: [{ ...RULE, enabled: false }],
			templateIssues: [
				{ code: "FUTURE_CODE", message: "Unknown detail" },
				{ code: "constructor", message: "Unknown detail" },
				null,
			],
		});
		renderWithQuery(<WatchFoldersClient />, locale);
		await userEvent.click(await screen.findByRole("button", { name: button }));
		const error = await screen.findByRole("alert");
		expect(within(error).getByText(guidance, { exact: false })).toBeVisible();
		expect(error).not.toHaveTextContent(/Unknown detail|Preset cannot/);
	});

	it("renders Japanese throughout", async () => {
		mockApi();
		renderWithQuery(<WatchFoldersClient />, "ja");
		expect(await screen.findByText("mezz-drop")).toBeInTheDocument();
		expect(screen.getAllByText("監視フォルダー").length).toBeGreaterThan(0);
		expect(
			screen.getByText(
				"入力ファイルは読み取り専用で監視し、処理履歴はアプリのデータベースに保存します。",
			),
		).toBeInTheDocument();
		expect(screen.getByText("投入 2 · 待機 1 · エラー 1")).toBeInTheDocument();
	});
});

it("reports failed watch-folder reads instead of calling them empty", async () => {
	apiFetch.mockRejectedValue(new Error("offline"));
	renderWithQuery(<WatchFoldersClient />);
	expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
	expect(screen.queryByText("No watch folders yet.")).not.toBeInTheDocument();
	mockApi();
	for (const retry of screen.getAllByRole("button", { name: "Retry" }))
		await userEvent.click(retry);
	expect(await screen.findByText("mezz-drop")).toBeInTheDocument();
});

it("shows failed object reads and toggle failures with recovery", async () => {
	mockApi();
	const read = apiFetch.getMockImplementation();
	apiFetch.mockImplementation((url: string, options?: RequestInit) =>
		options?.method === "PATCH" || url.endsWith(RULE.id)
			? Promise.reject(new Error("offline"))
			: read?.(url, options),
	);
	renderWithQuery(<WatchFoldersClient />);
	await userEvent.click(await screen.findByRole("button", { name: "Objects" }));
	expect(
		await screen.findByRole("button", { name: "Retry" }),
	).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Disable" }));
	await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
});

it.each([
	["ja", "有効化", /Per-Title.*エンコーダー変数.*out\/\{uuid\}/],
	["en", "Enable", /Per-Title.*encoder variables.*out\/\{uuid\}/],
] as const)("explains a forbidden Per-Title prefix separately from file collisions (%s)", async (locale, button, remedy) => {
	mockApi({
		rules: [
			{ ...RULE, enabled: false, outputPrefixTemplate: "out/{height}-{uuid}" },
		],
		templateIssues: [
			{
				code: "OUTPUT_PATH",
				reason: "PER_TITLE_VARIABLE",
				message: "Raw server message",
			},
		],
	});
	renderWithQuery(<WatchFoldersClient />, locale);
	await userEvent.click(await screen.findByRole("button", { name: button }));
	const error = await screen.findByRole("alert");
	expect(error).toHaveTextContent(remedy);
	expect(error).not.toHaveTextContent(
		/Raw server message|重複しない相対パス|distinct relative path/,
	);
});
