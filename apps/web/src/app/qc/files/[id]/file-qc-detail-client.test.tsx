import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";

const apiFetch = vi.fn();
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("@/app/qc/[id]/banding-interval-player", () => ({
	BandingIntervalPlayer: ({
		url,
		ariaLabel,
		range,
		onClose,
	}: {
		url: string;
		ariaLabel: string;
		range: { startSeconds: number; endSeconds: number };
		onClose: () => void;
	}) => (
		<section
			aria-label={ariaLabel}
			data-url={url}
			data-range={`${range.startSeconds}-${range.endSeconds}`}
		>
			<button type="button" onClick={onClose}>
				Close preview
			</button>
		</section>
	),
}));

import { FileQcDetailClient } from "./file-qc-detail-client";
import { ReviewStudio } from "./review-studio";

const id = "20000000-0000-4000-8000-000000000002";
const org = "20000000-0000-4000-8000-000000000001";
const finding: FileQcFindingItem = {
	id: "20000000-0000-4000-8000-000000000003",
	ruleId: "audio-silent",
	category: "AUDIO_DEFECT",
	severity: "ERROR",
	ignoredByRegion: false,
	streamIndex: 1,
	startSec: 2,
	endSec: 9,
	durationSec: 7,
	startFrame: null,
	endFrame: null,
	timecodeStart: null,
	timecodeEnd: null,
	message: "No signal",
	measured: null,
	expected: "Audio signal",
	hasEvidenceThumbnail: true,
	reviewStatus: "OPEN",
	reviewNote: null,
	reviewedAt: null,
};
const pending: FileQcDetail = {
	id,
	status: "ANALYZING",
	direction: "INTAKE",
	verdict: null,
	bucket: "media",
	objectKey: "fixture.mov",
	progressPct: 34,
	encodingJobId: null,
	referenceQcJobId: null,
	createdAt: "2026-12-10T03:00:00.000Z",
	cancelRequestedAt: null,
	finishedAt: null,
	profileSnapshot: null,
	provenance: null,
	sourceIdentity: null,
	structuralProbe: null,
	signalSummary: null,
	recommendedActions: null,
	findingCounts: null,
	error: null,
	targetBytes: null,
	findings: [],
};

beforeEach(() => vi.resetAllMocks());

it.each([
	{
		identity: { versionId: "pinned-video", etag: '"fixture"' },
		title: "Object version ID",
		value: "pinned-video",
	},
	{
		identity: { versionId: "null", etag: '"fixture"' },
		title: "ETag",
		value: '"fixture"',
	},
])("labels the structural acquisition version evidence as $title", async ({
	identity,
	title,
	value,
}) => {
	const job: FileQcDetail = {
		...pending,
		status: "FINISHED",
		mode: "FAST_STRUCTURAL",
		progressPct: 100,
		sourceIdentity: { size: 1024 ** 3, ...identity },
		acquisition: {
			bytesTransferred: 2 * 1024 ** 2,
			requests: { head: 0, range: 19 },
			tools: { ffprobeVersion: "fixture-ffprobe", mediaInfoVersion: "23.04" },
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? { ...OPERATOR_SESSION, organizationId: org }
			: job,
	);
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	expect(
		await screen.findByText("QC verdict not assessed"),
	).toBeInTheDocument();
	expect(screen.getByText("Structure only")).toBeInTheDocument();
	expect(screen.getByText("2.0 MB")).toBeInTheDocument();
	expect(screen.getByText("19")).toBeInTheDocument();
	expect(
		screen.getByText(title, { exact: true }).nextElementSibling,
	).toHaveTextContent(value);
	expect(
		screen.queryByText("Object version digest", { exact: true }),
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole("heading", { name: "Findings" }),
	).not.toBeInTheDocument();
	expect(screen.queryByRole("link", { name: /PDF/u })).not.toBeInTheDocument();
	expect(
		await screen.findByRole("link", { name: /JSON/u }),
	).toBeInTheDocument();
});

it("shows a Viewer's completed report and evidence with the publication target withheld", async () => {
	const digest = "a".repeat(64);
	const job: FileQcDetail = {
		...pending,
		direction: "OUTPUT",
		status: "FINISHED",
		verdict: "FAIL",
		bucket: null,
		objectKey: null,
		provenance: {
			target: { sha256: digest, profileDigest: "b".repeat(64) },
			runtime: { ffmpegVersion: "fixture-ffmpeg" },
		},
		findings: [finding],
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? { ...OPERATOR_SESSION, organizationId: org, role: "VIEWER" }
			: job,
	);
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	expect(
		await screen.findByRole("heading", { name: "File QC report" }),
	).toBeInTheDocument();
	expect(screen.getByText(digest)).toBeInTheDocument();
	expect(screen.getByText(/FFmpeg fixture-ffmpeg/u)).toBeInTheDocument();
	expect(screen.getByText("No signal")).toBeInTheDocument();
	expect(screen.queryByText("Object version digest")).not.toBeInTheDocument();
	expect(
		screen.queryByRole("button", { name: "Preview finding interval" }),
	).not.toBeInTheDocument();
});

it.each([
	{ namespaceId: "s3:aws", eligible: true },
	{ namespaceId: "https://objects.example.invalid:9000", eligible: true },
	{ namespaceId: "https://fixture.blob.core.windows.net", eligible: false },
])("offers a verified interval only for eligible report storage ($namespaceId)", async ({
	namespaceId,
	eligible,
}) => {
	const visualFinding: FileQcFindingItem = {
		...finding,
		streamIndex: 0,
		category: "VIDEO_DEFECT",
		ruleId: "freeze",
	};
	const job: FileQcDetail = {
		...pending,
		status: "FINISHED",
		objectKey: "fixture.mp4",
		...(eligible ? { canPreviewFindings: true } : {}),
		sourceIdentity: { size: 32, versionId: "version-one" },
		provenance: {
			target: {
				namespaceId,
				sha256: "a".repeat(64),
				objectVersion: "object-version",
				profileDigest: "b".repeat(64),
			},
			runtime: {},
		},
		structuralProbe: {
			container: { formats: ["mov", "mp4"], startMs: 0, durationMs: 10000 },
			video: [
				{
					index: 0,
					startMs: 0,
					durationMs: 10000,
					codec: "h264",
					attachedPicture: false,
				},
			],
		},
		findings: [
			visualFinding,
			{ ...finding, id: "20000000-0000-4000-8000-000000000004" },
		],
	};
	const base = `/api/file-qc/jobs/${id}/findings/${visualFinding.id}/preview`;
	const descriptor = `${base}?expectedOrganizationId=${org}`;
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === descriptor)
			return {
				grant: "signed-grant",
				range: { startSeconds: 2, endSeconds: 9 },
			};
		return job;
	});
	renderWithQuery(
		<FileQcDetailClient id={id} assetOrganizationId={org} canPreviewEvidence />,
	);
	await screen.findByRole("heading", { name: "Findings" });
	expect(
		screen.getByText("Object version digest", { exact: true }),
	).toBeInTheDocument();
	if (!eligible) {
		expect(
			screen.queryByRole("button", { name: "Preview finding interval" }),
		).not.toBeInTheDocument();
		expect(apiFetch).not.toHaveBeenCalledWith(descriptor, expect.anything());
		return;
	}
	const button = await screen.findByRole("button", {
		name: "Preview finding interval",
	});
	expect(apiFetch).not.toHaveBeenCalledWith(descriptor, expect.anything());
	const user = userEvent.setup();
	await user.click(button);
	const player = await screen.findByRole("region", {
		name: "File QC interval preview · freeze",
	});
	expect(player).toHaveAttribute(
		"data-url",
		`${base}?grant=signed-grant&expectedOrganizationId=${org}`,
	);
	expect(player).toHaveAttribute("data-range", "2-9");
	expect(button).toHaveAttribute("aria-expanded", "true");
	await user.click(screen.getByRole("button", { name: "Close preview" }));
	expect(player).not.toBeInTheDocument();
	expect(button).toHaveFocus();
});

it("preserves unresolved evidence during polling and localizes completed report actions and explicit optional outcomes", async () => {
	let current: FileQcDetail = pending;
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? { ...OPERATOR_SESSION, role: "VIEWER" }
			: current,
	);
	const user = userEvent.setup();
	renderWithQuery(
		<FileQcDetailClient id={id} assetOrganizationId={org} />,
		"ja",
	);
	expect((await screen.findAllByText("—")).length).toBeGreaterThan(0);
	expect(screen.getByText("映像・音声を解析中")).toBeInTheDocument();
	expect(screen.queryByText("Pass")).not.toBeInTheDocument();
	expect(
		screen.queryByRole("link", { name: "JSON レポートをダウンロード" }),
	).not.toBeInTheDocument();
	current = {
		...pending,
		status: "FINISHED",
		verdict: "FAIL",
		finishedAt: "2026-12-10T03:05:00.000Z",
		signalSummary: {
			artifactConstraintResults: [
				{
					id: "codec",
					path: "video.0.codec",
					requirement: "映像コーデック",
					outcome: "unmeasuredFail",
				},
				{
					id: "optional",
					path: "audio.0.codec",
					requirement: "音声形式",
					outcome: "skippedOptional",
				},
			],
		},
		findings: [finding],
	};
	await user.click(screen.getByRole("button", { name: "更新" }));
	expect(await screen.findByText("Failure")).toBeInTheDocument();
	expect(screen.getByText("ファイル形式とトラック")).toBeInTheDocument();
	expect(screen.getByText("映像・音声の測定結果")).toBeInTheDocument();
	expect(screen.getByText("必須項目が未測定")).toBeInTheDocument();
	expect(screen.getByText("任意項目が未測定")).toBeInTheDocument();
	expect(
		screen.getByRole("link", { name: "JSON レポートをダウンロード" }),
	).toHaveAttribute(
		"href",
		`/api/file-qc/jobs/${id}/report?format=json&expectedOrganizationId=${org}`,
	);
	expect(
		screen.getByRole("link", { name: "確認依頼の下書きをダウンロード" }),
	).toHaveAttribute("href", expect.stringContaining("format=notice-ja"));
	expect(screen.getByRole("img", { name: "指摘箇所の画像" })).toHaveAttribute(
		"src",
		`/api/file-qc/jobs/${id}/findings/${finding.id}/thumbnail?expectedOrganizationId=${org}`,
	);
	expect(
		screen.queryByRole("button", { name: "保存" }),
	).not.toBeInTheDocument();
});

it("requires a waiver reason and submits the review against the displayed revision", async () => {
	let state = finding;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			state = {
				...state,
				reviewStatus: "WAIVED",
				reviewNote: "Approved delivery exception",
				reviewedAt: "2026-12-10T03:06:00.000Z",
			};
			return state;
		}
		return {
			...pending,
			status: "FINISHED",
			verdict: "FAIL",
			findings: [state],
		};
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	await user.selectOptions(
		await screen.findByLabelText("Review status"),
		"WAIVED",
	);
	const save = screen.getByRole("button", { name: "Save" });
	expect(save).toBeDisabled();
	await user.type(
		screen.getByLabelText("Review reason"),
		"Approved delivery exception",
	);
	await user.click(save);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/file-qc/jobs/${id}/findings/${finding.id}`,
			{
				method: "PATCH",
				body: JSON.stringify({
					reviewStatus: "WAIVED",
					reviewNote: "Approved delivery exception",
					expectedReviewedAt: null,
				}),
			},
		),
	);
	expect(
		await screen.findByText("Approved delivery exception"),
	).toBeInTheDocument();
	expect(screen.getByText("Failure")).toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: "Open only" }));
	expect(
		await screen.findByText("Saved · audio-silent · Waived"),
	).toBeVisible();
	expect(screen.getByText("0 still open")).toBeVisible();
	expect(screen.getByText("Verdict · Failure")).toBeVisible();
});

it("does not report a previous save while an edited reason is unsaved or its retry failed", async () => {
	const user = userEvent.setup();
	let state = finding;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			if (state.reviewedAt) throw new Error("save failed");
			state = {
				...state,
				reviewStatus: "WAIVED",
				reviewNote: "First",
				reviewedAt: "2026-12-10T03:06:00.000Z",
			};
			return state;
		}
		return {
			...pending,
			status: "FINISHED",
			verdict: "FAIL",
			findings: [state],
		};
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	await user.selectOptions(
		await screen.findByLabelText("Review status"),
		"WAIVED",
	);
	await user.type(screen.getByLabelText("Review reason"), "First");
	await user.click(screen.getByRole("button", { name: "Save" }));
	const saved = "Saved · audio-silent · Waived";
	expect(await screen.findByText(saved)).toBeVisible();
	await user.type(screen.getByLabelText("Review reason"), " edit");
	expect(screen.queryByText(saved)).not.toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: "Save" }));
	expect(await screen.findByRole("alert")).toBeVisible();
	expect(screen.queryByText(saved)).not.toBeInTheDocument();
	expect(screen.getByLabelText("Review reason")).toHaveValue("First edit");
});
it("requires a reason to confirm an intentional intake interval in Japanese", async () => {
	let state = finding;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			state = {
				...state,
				reviewStatus: "CONFIRMED",
				confirmedIntentional: true,
				reviewNote: "演出上の無音区間",
				reviewedAt: "2026-12-10T03:06:00.000Z",
			};
			return state;
		}
		return {
			...pending,
			status: "FINISHED",
			intentionalIntake: {
				hasConfirmedFindings: state.confirmedIntentional === true,
			},
			findings: [{ ...state, ruleId: "AUDIO_SILENCE" }],
		};
	});
	const user = userEvent.setup();
	const { client } = renderWithQuery(<FileQcDetailClient id={id} />, "ja");
	const queues = [["file-qc-jobs"], ["file-qc-jobs", { ops: "qc" }]];
	for (const key of queues)
		client.setQueryData(key, { pages: [], pageParams: [] });
	expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
	await user.selectOptions(
		await screen.findByLabelText("確認状況"),
		"CONFIRMED",
	);
	const intentional = screen.getByRole("checkbox", {
		name: "この区間を「意図どおり」として記録",
	});
	await user.click(intentional);
	const save = screen.getByRole("button", { name: "保存" });
	expect(save).toBeDisabled();
	const reason = screen.getByLabelText("判断の理由");
	expect(reason).toBeRequired();
	await user.type(reason, "演出上の無音区間");
	await user.click(save);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/file-qc/jobs/${id}/findings/${finding.id}`,
			{
				method: "PATCH",
				body: JSON.stringify({
					reviewStatus: "CONFIRMED",
					reviewNote: "演出上の無音区間",
					confirmedIntentional: true,
					expectedReviewedAt: null,
				}),
			},
		),
	);
	expect(
		await screen.findByText("意図どおり", { exact: true }),
	).toBeInTheDocument();
	for (const key of queues)
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
	expect(
		screen.getByRole("link", {
			name: "ストレージから出力ファイルのコピーを選択",
		}),
	).toHaveAttribute("href", `/storage?qcInput=${id}`);
});

it("shows the retained original severity and links the matched intake report", async () => {
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? { ...OPERATOR_SESSION, role: "VIEWER" }
			: {
					...pending,
					status: "FINISHED",
					direction: "OUTPUT",
					referenceQcJobId: finding.id,
					findings: [
						{
							...finding,
							severity: "INFO",
							measured: {
								referenceComparison: {
									originalSeverity: "ERROR",
									effectiveSeverity: "INFO",
									matchedIntakeReportId: finding.id,
									status: "MATCHED",
								},
							},
						},
					],
				},
	);
	renderWithQuery(<FileQcDetailClient id={id} />);
	expect(
		await screen.findByRole("link", { name: "View matched intake report" }),
	).toHaveAttribute("href", `/qc/files/${finding.id}`);
	expect(screen.getByText("Original severity was Error")).toBeInTheDocument();
	expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
});

it("keeps review drafts across selection, but never across a server revision", async () => {
	const user = userEvent.setup();
	const second = {
		...finding,
		id: "20000000-0000-4000-8000-000000000004",
		ruleId: "VIDEO_FREEZE",
		category: "VIDEO_DEFECT",
		startSec: 12,
		endSec: 16,
		streamIndex: 0,
		reviewStatus: "CONFIRMED",
	} as const;
	let first = finding;
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: {
					...pending,
					status: "FINISHED",
					findings: [first, second],
					signalSummary: { durationMs: 21000 },
				},
	);
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	const reason = await screen.findByLabelText("Review reason");
	await user.type(reason, "check this take");
	await user.click(screen.getByRole("button", { name: "Next finding" }));
	expect(screen.getByLabelText("Review reason")).toHaveValue("");
	expect(screen.getByRole("slider")).toHaveValue("12000");
	await user.click(screen.getByRole("button", { name: "Zoom to interval" }));
	expect(screen.getByRole("slider")).toHaveAttribute("max", "18000");
	await user.click(screen.getByRole("button", { name: "Open only" }));
	expect(screen.getByLabelText("Review reason")).toHaveValue("check this take");
	expect(screen.getByRole("button", { name: "Next finding" })).toBeDisabled();
	first = {
		...first,
		reviewedAt: "2026-01-01T00:00:00.000Z",
		reviewNote: "updated by reviewer",
	};
	await user.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() =>
		expect(screen.getByLabelText("Review reason")).toHaveValue(
			"updated by reviewer",
		),
	);
});

it("does not silently substitute another track for missing audio and clears stale measurements", async () => {
	const user = userEvent.setup();
	const job = {
		...pending,
		status: "FINISHED",
		findings: [finding],
		signalSummary: {
			durationMs: 10000,
			audio: [2, 3].map((stream) => ({
				track: { stream, isDolbyE: false },
				loudnessSampleCount: 1,
				phaseSampleCount: 0,
			})),
		},
	};
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url.includes("?series="))
			return {
				track: 0,
				streamIndex: 2,
				durationMs: 10000,
				partial: true,
				loudness: [
					{
						atMs: 2700,
						momentaryCentiLufs: -2560,
						shortTermCentiLufs: null,
						integratedCentiLufs: null,
					},
				],
				phase: [],
			};
		return job;
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	const select = await screen.findByRole("combobox", { name: "Audio stream" });
	expect(select).toHaveValue("");
	expect(apiFetch.mock.calls.some(([url]) => url.includes("?series="))).toBe(
		false,
	);
	await user.selectOptions(select, "0");
	expect(await screen.findByText("-25.6 LUFS")).toBeInTheDocument();
	expect(screen.getByText("Partial measurements")).toBeInTheDocument();
	await user.selectOptions(select, "1");
	expect(
		await screen.findByText("Audio measurements unavailable"),
	).toBeInTheDocument();
	expect(screen.queryByText("-25.6 LUFS")).not.toBeInTheDocument();
});

it("releases a manual audio selection on automatic advance to an unmeasured stream", async () => {
	const user = userEvent.setup();
	let reviewed = false;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			reviewed = true;
			return {};
		}
		if (url.includes("?series="))
			return {
				track: 0,
				streamIndex: 2,
				durationMs: 10000,
				partial: false,
				loudness: [
					{
						atMs: 2700,
						momentaryCentiLufs: -2560,
						shortTermCentiLufs: null,
						integratedCentiLufs: null,
					},
				],
				phase: [],
			};
		const first = {
			...finding,
			id: "20000000-0000-4000-8000-000000000005",
			ruleId: "VIDEO_FREEZE",
			category: "VIDEO_DEFECT",
			streamIndex: 0,
			reviewStatus: reviewed ? "CONFIRMED" : "OPEN",
			reviewedAt: reviewed ? "2026-12-01T00:00:00Z" : null,
		};
		return {
			...pending,
			status: "FINISHED",
			findings: [first, finding],
			signalSummary: {
				durationMs: 10000,
				audio: [2, 3].map((stream) => ({
					track: { stream, isDolbyE: false },
					loudnessSampleCount: 1,
					phaseSampleCount: 0,
				})),
			},
		};
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	await user.click(await screen.findByRole("button", { name: "Open only" }));
	const select = screen.getByRole("combobox", { name: "Audio stream" });
	await user.selectOptions(select, "1");
	await user.selectOptions(select, "0");
	await screen.findByText("-25.6 LUFS");
	await user.selectOptions(screen.getByLabelText("Review status"), "CONFIRMED");
	await user.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() => expect(select).toHaveValue(""));
	expect(screen.queryByText("-25.6 LUFS")).not.toBeInTheDocument();
});

it("retains a failed save and draft after another finding is selected, then clears the alert on retry", async () => {
	const user = userEvent.setup();
	let fail!: (error: Error) => void;
	let attempts = 0;
	const first = { ...finding, ruleId: "AUDIO_SILENCE" };
	const second = {
		...finding,
		id: "20000000-0000-4000-8000-000000000004",
		ruleId: "VIDEO_FREEZE",
	};
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH" && ++attempts === 1)
			return new Promise((_resolve, reject) => {
				fail = reject;
			});
		return { ...pending, status: "FINISHED", findings: [first, second] };
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	await user.type(
		await screen.findByLabelText("Review reason"),
		"Listen again",
	);
	await user.click(screen.getByRole("button", { name: "Save" }));
	await user.click(screen.getByRole("button", { name: "Next finding" }));
	fail(new Error("unsaved"));
	expect(await screen.findByRole("alert")).toHaveTextContent("Audio silence");
	await user.click(screen.getByRole("button", { name: "Previous finding" }));
	expect(screen.getByLabelText("Review reason")).toHaveValue("Listen again");
	expect(screen.getByRole("alert")).toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() =>
		expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
	);
	expect(attempts).toBe(2);
});

it("shows findings beyond a short container clock without expanding preview rights or renaming delivery rules", async () => {
	const item = {
		...finding,
		category: "VIDEO_DEFECT",
		ruleId: "VIDEO_BLACK",
		streamIndex: 0,
		startSec: 9,
		endSec: 10,
	};
	const custom = {
		...item,
		id: "20000000-0000-4000-8000-000000000004",
		category: "ARTIFACT_SPEC",
		startSec: null,
		endSec: null,
	};
	const job = {
		...pending,
		objectKey: "short.mp4",
		status: "FINISHED",
		canPreviewFindings: true,
		findings: [item, custom],
		structuralProbe: {
			container: { durationMs: 8000, startMs: 0, formats: ["mp4"] },
			video: [
				{
					durationMs: 8000,
					index: 0,
					startMs: 0,
					codec: "h264",
					attachedPicture: false,
				},
			],
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? OPERATOR_SESSION : job,
	);
	renderWithQuery(
		<FileQcDetailClient id={id} assetOrganizationId={org} canPreviewEvidence />,
	);
	const slider = await screen.findByRole("slider");
	expect(slider).toHaveAttribute("max", "10000");
	expect(slider).toHaveValue("9000");
	expect(
		screen.queryByRole("button", { name: "Preview finding interval" }),
	).not.toBeInTheDocument();
	expect(
		screen.getByRole("button", { name: /File level.*VIDEO_BLACK/ }),
	).toBeInTheDocument();
	expect(
		screen.getByRole("button", { name: /Black frames at 00:00:09/ }),
	).toBeInTheDocument();
});

const inputId = "30000000-0000-4000-8000-000000000002";
function imageFinding(second: number): FileQcFindingItem {
	return {
		...finding,
		streamIndex: 0,
		category: "VIDEO_DEFECT",
		ruleId: "VIDEO_BLACK",
		id: `40000000-0000-4000-8000-${String(second).padStart(12, "0")}`,
		startSec: second,
		endSec: second + 2,
		durationSec: 2,
	};
}

function evidenceReport(
	findings: FileQcFindingItem[],
	change?: Partial<FileQcDetail>,
	organizationId?: string,
	canPreview = true,
) {
	const job: FileQcDetail = {
		...pending,
		direction: "OUTPUT",
		referenceQcJobId: inputId,
		objectKey: "fixture.mp4",
		status: "FINISHED",
		canPreviewFindings: true,
		structuralProbe: {
			container: { formats: ["mp4"], startMs: 0, durationMs: 10000 },
			video: [
				{
					index: 0,
					durationMs: 10000,
					startMs: 0,
					attachedPicture: false,
					codec: "h264",
				},
			],
		},
		findings,
		...change,
	};
	return (
		<ReviewStudio
			key={JSON.stringify([id, organizationId])}
			job={job}
			findings={findings}
			organizationId={organizationId}
			canPreview={canPreview}
			failedSaves={[]}
			renderDetail={(item) => item.id}
		/>
	);
}

it("retains the playable preroll when idle and pins a timed audio finding to its measured stream", async () => {
	const user = userEvent.setup();
	const audio = [1, 2].map((index) => ({
		index,
		language: index === 1 ? "eng" : "jpn",
		startMs: 0,
		channels: 2,
		isDolbyE: false,
		skipAudioAnalysis: false,
	}));
	const job = {
		structuralProbe: {
			container: { formats: ["mp4"], startMs: 0, durationMs: 25000 },
			video: [
				{
					index: 0,
					durationMs: 25000,
					startMs: 0,
					attachedPicture: false,
					codec: "h264",
				},
			],
			audio,
		},
		signalSummary: {
			durationMs: 25000,
			audio: audio.map(({ index }) => ({
				track: { stream: index, isDolbyE: false },
				loudnessSampleCount: 1,
				phaseSampleCount: 0,
			})),
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: { track: 1, streamIndex: 2, loudness: [], phase: [] },
	);
	renderWithQuery(
		evidenceReport(
			[
				{
					...finding,
					streamIndex: 2,
					startSec: 10,
					endSec: 11,
					durationSec: 1,
				},
			],
			job,
			org,
		),
	);
	const stream = screen.getByRole("combobox", { name: "Audio stream" });
	expect(stream).toHaveValue("1");
	expect(within(stream).getAllByRole("option")).toHaveLength(1);
	fireEvent.change(screen.getByRole("slider", { name: "Timeline position" }), {
		target: { value: 5100 },
	});
	await user.click(screen.getByRole("button", { name: "Zoom to interval" }));
	const slider = screen.getByRole("slider", { name: "Timeline position" });
	expect(slider).toHaveAttribute("min", "5000");
	expect(slider).toHaveAttribute("max", "16000");
	expect(slider).toHaveValue("5100");
});

const exampleCaptions = `WEBVTT

00:01.000 --> 00:02.000
<i>Opening</i>

00:01.800 --> 00:03.000
Other speaker

00:03.000 --> 00:04.000
Adjacent

00:09.000 --> 00:11.000
Long caption

00:11.000 --> 00:12.000
After end`;

function captionFile() {
	return screen.getByLabelText("External subtitles", { selector: "input" });
}

it("links local cue flags to the shared clock without widening the review interval", async () => {
	const user = userEvent.setup();
	renderWithQuery(evidenceReport([imageFinding(1)], {}, org));
	const section = within(
		screen.getByRole("region", { name: "External subtitles" }),
	);
	await user.upload(captionFile(), new File([exampleCaptions], "example.vtt"));
	const flagged = await section.findByRole("button", {
		name: "Flagged cues (4)",
	});
	expect(section.getAllByText("Overlap")).toHaveLength(2);
	expect(section.getAllByText("Past end")).toHaveLength(2);
	expect(section.getByRole("button", { name: /After end/ })).toBeDisabled();
	expect(screen.getAllByText("<i>Opening</i>")).toHaveLength(2);
	expect(
		screen.queryByRole("img", { name: "Subtitle timing and flagged cues" }),
	).toBeVisible();
	const slider = screen.getByRole("slider", { name: "Timeline position" });
	fireEvent.change(slider, { target: { value: 1800 } });
	expect(section.getAllByRole("button", { current: "time" })).toHaveLength(2);
	fireEvent.change(slider, { target: { value: 2000 } });
	expect(section.getAllByRole("button", { current: "time" })).toHaveLength(1);
	await user.click(flagged);
	expect(section.queryByText("Adjacent")).toBeNull();
	await user.click(screen.getByRole("button", { name: "Zoom to interval" }));
	// Playable reports retain the complete five-second context when playback closes.
	expect(slider).toHaveAttribute("max", "8000");
	await user.click(section.getByRole("button", { name: /Long caption/ }));
	expect(slider).toHaveAttribute("max", "10000");
	expect(slider).toHaveValue("9000");
	expect(
		apiFetch.mock.calls.filter(([url]) => url !== "/api/auth/session"),
	).toHaveLength(0);
	const report = screen.getByRole("button", {
		name: /Download review summary/,
	});
	expect(report).toBeEnabled();
	await user.upload(captionFile(), new File(["1\ninvalid"], "bad.srt"));
	expect(await section.findByRole("alert")).toHaveTextContent("Line 2");
	expect(screen.queryByText("Long caption")).toBeNull();
	expect(report).toBeDisabled();
	await user.click(section.getByRole("button", { name: "Remove subtitles" }));
	expect(report).toBeEnabled();
	expect(section.getByRole("button", { name: "Load subtitles" })).toHaveFocus();
});

it("keeps an unknown media duration separate from the last finding and clears local text on scope changes", async () => {
	const user = userEvent.setup();
	const rows = [imageFinding(1)];
	const view = renderWithQuery(
		evidenceReport(rows, { structuralProbe: null }, org),
	);
	await user.upload(captionFile(), new File([exampleCaptions], "local.vtt"));
	expect(await screen.findByText(/Duration unknown/)).toBeVisible();
	expect(screen.queryByText("Past end")).toBeNull();
	expect(
		screen.getByRole("button", { name: "Flagged cues (2)" }),
	).toBeEnabled();
	view.rerender(evidenceReport(rows, { status: "ANALYZING" }, org));
	expect(screen.queryByText("local.vtt")).toBeNull();
	view.rerender(evidenceReport(rows, {}, org));
	expect(screen.queryByText("local.vtt")).toBeNull();
	view.rerender(evidenceReport(rows, { objectKey: null }, org));
	expect(
		screen.queryByRole("region", { name: "External subtitles" }),
	).toBeNull();
	expect(
		screen.queryByRole("button", { name: /Download review summary/ }),
	).toBeNull();
});

it("keeps subtitles aligned when the new track shortens an unknown timeline", async () => {
	const user = userEvent.setup();
	const report = {
		structuralProbe: null,
		signalSummary: {
			audio: [1, 2].map((stream) => ({
				track: { stream, isDolbyE: false },
				loudnessSampleCount: 1,
				phaseSampleCount: 0,
			})),
		},
	};
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		const track = url.endsWith("track=1") ? 1 : 0;
		return {
			track,
			streamIndex: track + 1,
			partial: true,
			durationMs: null,
			loudness: [
				{
					atMs: track === 0 ? 9500 : 2500,
					momentaryCentiLufs: -2560,
					shortTermCentiLufs: null,
					integratedCentiLufs: null,
				},
			],
			phase: [],
		};
	});
	const view = renderWithQuery(evidenceReport([], report, org));
	const slider = await screen.findByRole("slider", {
		name: "Timeline position",
	});
	await user.upload(captionFile(), new File([exampleCaptions], "local.vtt"));
	const captions = within(
		screen.getByRole("region", { name: "External subtitles" }),
	);
	await user.click(
		await captions.findByRole("button", { name: /Long caption/ }),
	);
	expect(slider).toHaveValue("9000");
	expect(captions.getByRole("button", { current: "time" })).toHaveTextContent(
		"Long caption",
	);
	await user.selectOptions(
		screen.getByRole("combobox", { name: "Audio stream" }),
		"1",
	);
	await waitFor(() =>
		expect(
			screen.getByRole("slider", { name: "Timeline position" }),
		).toHaveValue("2500"),
	);
	expect(captions.getByRole("button", { current: "time" })).toHaveTextContent(
		"Other speaker",
	);
	expect(screen.getAllByText("Other speaker")).toHaveLength(2);
	expect(screen.getAllByText("Long caption")).toHaveLength(1);
	expect(screen.getByText(/Duration unknown/)).toBeVisible();

	// The 3–5 s finding extends the shorter series. Its zoomed view ends at
	// 7 s once the longer series is restored. All clocks must use that edge.
	view.rerender(evidenceReport([imageFinding(3)], report, org));
	const audio = screen.getByRole("combobox", { name: "Audio stream" });
	const timeline = screen.getByRole("slider", { name: "Timeline position" });
	await user.selectOptions(audio, "0");
	await user.click(captions.getByRole("button", { name: /Long caption/ }));
	expect(timeline).toHaveValue("9000");
	await user.selectOptions(audio, "1");
	expect(timeline).toHaveValue("5000");
	await user.click(screen.getByRole("button", { name: "Zoom to interval" }));
	await user.selectOptions(audio, "0");
	expect(timeline).toHaveValue("7000");
	expect(captions.queryByRole("button", { current: "time" })).toBeNull();
	expect(screen.getAllByText("Long caption")).toHaveLength(1);
	expect(screen.getAllByText("00:00:07.000").length).toBeGreaterThanOrEqual(2);
});

it("requires a successful refresh after a save before appending more pages and sharing review counts", async () => {
	const user = userEvent.setup();
	const report = {
		...pending,
		status: "FINISHED",
		findings: [finding],
		nextFindingCursor: "last",
	};
	const updated = {
		...finding,
		reviewStatus: "CONFIRMED",
		reviewedAt: "2026-12-13T06:00:00Z",
	};
	let saved = false,
		unavailable = true,
		loads = 0;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			saved = true;
			return updated;
		}
		if (url.includes("findingCursor")) {
			loads++;
			return { ...report, findings: [], nextFindingCursor: null };
		}
		if (!saved) return report;
		if (unavailable) throw new Error("Refresh failed");
		return { ...report, findings: [updated] };
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	const more = await screen.findByRole("button", { name: "Load more" });
	const summary = screen.getByRole("button", {
		name: /Download review summary/,
	});
	await user.selectOptions(
		await screen.findByLabelText("Review status"),
		"CONFIRMED",
	);
	await user.click(screen.getByRole("button", { name: "Save" }));
	await screen.findByRole("alert");
	await user.click(more);
	expect(loads).toBe(0);
	expect(more).toBeDisabled();
	expect(summary).toBeDisabled();
	unavailable = false;
	await user.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(more).toBeEnabled());
	expect(screen.getByLabelText("Review status")).toHaveValue("CONFIRMED");
	await user.click(more);
	await waitFor(() => expect(summary).toBeEnabled());
	expect(loads).toBe(1);
});

it("can expand long subtitle text even when the cue cannot be selected", async () => {
	const user = userEvent.setup();
	renderWithQuery(evidenceReport([], {}, org));
	await user.upload(
		captionFile(),
		new File(
			["WEBVTT\n\n00:11.000 --> 00:14.000\nLine A\nLine B\nLine C\nLine D"],
			"caption.vtt",
		),
	);
	const text = await screen.findByText("Line A Line B Line C Line D");
	const expand = screen.getByRole("button", { name: "Full text" });
	expect(text).toHaveClass("line-clamp-3");
	await user.click(expand);
	expect(expand).toHaveAttribute("aria-pressed", "true");
	expect(text).not.toHaveClass("line-clamp-3");
	await user.click(expand);
	expect(text).toHaveClass("line-clamp-3");
});

it("retains local reading limits across replacement and measures the new file independently", async () => {
	const user = userEvent.setup();
	renderWithQuery(evidenceReport([], {}, org));
	const tab = within(
		screen.getByRole("region", { name: "External subtitles" }),
	);
	const data =
		"WEBVTT\n\n00:00.000 --> 00:00.500\n👩🏽‍💻 abc\n\n00:00.500 --> 00:01.500\nABCDEFGHIJKLM";
	await user.upload(captionFile(), new File([data], "cues.vtt"));
	const toggle = await tab.findByRole("button", { name: "Readability" });
	const flagged = (count: number) =>
		tab.getByRole("button", { name: `Flagged cues (${count})` });
	expect(flagged(0)).toBeVisible();
	await user.click(toggle);
	const cps = await tab.findByRole("combobox", { name: "Max characters/s" });
	expect(cps).toHaveValue("12");
	expect(flagged(2)).toBeVisible();
	expect(tab.getByText("Too short · 500 ms")).toBeVisible();
	expect(tab.getByText("Fast reading · 13.0 char/s")).toBeVisible();
	await user.click(flagged(2));
	await user.selectOptions(cps, "15");
	expect(flagged(1)).toHaveAttribute("aria-pressed", "true");
	expect(tab.queryByText("ABCDEFGHIJKLM")).toBeNull();
	await user.selectOptions(tab.getByLabelText("Minimum duration (ms)"), "500");
	expect(flagged(0)).toBeVisible();
	expect(tab.getByText("No flags in the checks performed")).toBeVisible();
	await user.upload(captionFile(), new File([exampleCaptions], "new.vtt"));
	const reset = await tab.findByRole("button", { name: "Readability" });
	expect(reset).toHaveAttribute("aria-pressed", "true");
	expect(
		await tab.findByRole("combobox", { name: "Max characters/s" }),
	).toHaveValue("15");
	expect(tab.getByLabelText("Minimum duration (ms)")).toHaveValue("500");
	await user.click(reset);
	expect(tab.getByText("Readability not checked")).toBeVisible();
	expect(flagged(4)).toBeVisible();
	expect(tab.queryByRole("combobox", { name: "Max characters/s" })).toBeNull();
});

it("marks unavailable segmentation explicitly and holds the export until timing-only review is chosen", async () => {
	const user = userEvent.setup();
	renderWithQuery(evidenceReport([], {}, org));
	await user.upload(captionFile(), new File([exampleCaptions], "test.vtt"));
	const toggle = await screen.findByRole("button", { name: "Readability" });
	const summary = screen.getByRole("button", {
		name: /Download review summary/,
	});
	const old = Intl.Segmenter;
	try {
		vi.stubGlobal(
			"Intl",
			Object.assign(Object.create(Intl), { Segmenter: undefined }),
		);
		await user.click(toggle);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Reading checks unavailable",
		);
		expect(summary).toBeDisabled();
		await user.click(toggle);
		expect(summary).toBeEnabled();
	} finally {
		vi.unstubAllGlobals();
	}
	expect(Intl.Segmenter).toBe(old);
});

it("does not restore an obsolete FileReader after replacement or removal", async () => {
	const user = userEvent.setup();
	const requests: FileReader[] = [];
	const read = vi
		.spyOn(FileReader.prototype, "readAsArrayBuffer")
		.mockImplementation(function (this: FileReader) {
			requests.push(this);
		});
	try {
		renderWithQuery(evidenceReport([], {}, org));
		const text = "1\n00:00:01,000 --> 00:00:02,000\nOld";
		const load = (name: string) =>
			user.upload(captionFile(), new File([text], name));
		const complete = (reader: FileReader | undefined) => {
			if (!reader) throw Error("Missing request");
			Object.defineProperty(reader, "result", {
				value: new TextEncoder().encode(text).buffer,
			});
			reader.dispatchEvent(new ProgressEvent("load"));
		};
		await load("a.srt");
		await load("b.srt");
		complete(requests[0]);
		await user.click(screen.getByRole("button", { name: "Remove subtitles" }));
		complete(requests[1]);
		await user.upload(captionFile(), new File([], "empty.srt"));
		expect(await screen.findByRole("alert")).toHaveTextContent("nonempty");
		expect(screen.queryByText("Old")).toBeNull();
		expect(requests).toHaveLength(2);
	} finally {
		read.mockRestore();
	}
});

it("pages timed images in order, counts overlap across pages once and synchronizes the review", async () => {
	const user = userEvent.setup();
	const rows = [
		{ ...imageFinding(12), startSec: null, endSec: null },
		{ ...imageFinding(11), hasEvidenceThumbnail: false },
		{ ...imageFinding(10), endSec: 10 },
		{
			...imageFinding(7),
			severity: "WARN",
			ignoredByRegion: true,
			reviewStatus: "WAIVED",
		},
		...[5, 3, 6, 1, 2, 4].map(imageFinding),
	] satisfies FileQcFindingItem[];
	renderWithQuery(evidenceReport(rows, {}, org));
	const strip = screen.getByRole("region", { name: "Visual evidence" });
	const images = () => strip.querySelectorAll("img");
	const list = screen.getByRole("list", { name: "Finding navigator" });
	const button = (name: string | RegExp) =>
		within(strip).getByRole("button", { name });
	expect(images()).toHaveLength(0);
	expect(list.querySelectorAll("img").length).toBeGreaterThan(0);
	expect(strip).toHaveTextContent("Loaded matches with images · 7");
	expect(strip).toHaveTextContent("00:00:08.000");
	await user.click(button("Show visual evidence"));
	expect(images()).toHaveLength(6);
	expect(list.querySelectorAll("img")).toHaveLength(0);
	expect(within(strip).queryByRole("button", { pressed: true })).toBeNull();
	expect(images()[0]).toHaveAttribute(
		"src",
		`/api/file-qc/jobs/${id}/findings/${imageFinding(1).id}/thumbnail?expectedOrganizationId=${org}`,
	);
	fireEvent.error(images()[0] as HTMLImageElement);
	expect(images()).toHaveLength(5);
	expect(strip).toHaveTextContent("Image unavailable");
	await user.click(button(/^00:00:06/));
	await user.keyboard("{ArrowRight}");
	expect(button(/^00:00:07/)).toHaveFocus();
	expect(images()).toHaveLength(1);
	expect(strip).toHaveTextContent("7–7 / 7");
	expect(screen.getByRole("slider")).toHaveValue("7000");
	expect(
		screen.getByRole("region", { name: "Selected finding" }),
	).toHaveTextContent(imageFinding(7).id);
	await user.keyboard("{ArrowLeft}");
	expect(button(/^00:00:06/)).toHaveFocus();
	await user.click(button("Next images"));
	await user.click(button("Previous images"));
	expect(button(/^00:00:01/)).toHaveFocus();
	await user.click(screen.getByRole("button", { name: "Open only" }));
	expect(strip).toHaveTextContent("00:00:07.000");
	expect(
		within(strip).queryByRole("button", { name: "Next images" }),
	).toBeNull();
	await user.selectOptions(
		screen.getByRole("combobox", { name: "Filter by severity" }),
		"WARN",
	);
	expect(strip).not.toBeInTheDocument();
	expect(apiFetch).not.toHaveBeenCalled();
});

it("issues a comparison only for an explicit, eligible image action and retires it on selection", async () => {
	const user = userEvent.setup();
	const rows = [imageFinding(1), imageFinding(2), imageFinding(9)];
	const view = renderWithQuery(evidenceReport(rows, {}, org));
	apiFetch.mockImplementation(() => new Promise(() => {}));
	await user.click(
		screen.getByRole("button", { name: "Show visual evidence" }),
	);
	const strip = within(screen.getByRole("region", { name: "Visual evidence" }));
	const compare = () => strip.queryAllByRole("button", { name: /^Compare / });
	expect(compare()).toHaveLength(2);
	expect(apiFetch).not.toHaveBeenCalled();
	await user.click(
		strip.getByRole("button", {
			name: "Compare Black frames at 00:00:02.000 with input",
		}),
	);
	expect(apiFetch).toHaveBeenCalledTimes(1);
	const [path, request] = apiFetch.mock.calls[0] ?? [];
	expect(path).toBe(
		`/api/file-qc/jobs/${id}/findings/${imageFinding(2).id}/preview?compare=${inputId}&expectedOrganizationId=${org}`,
	);
	expect(request.signal.aborted).toBe(false);
	await user.click(strip.getByRole("button", { name: /^00:00:01/ }));
	expect(request.signal.aborted).toBe(true);
	view.rerender(evidenceReport(rows, {}, org, false));
	expect(compare()).toHaveLength(0);
	view.rerender(evidenceReport(rows, { referenceQcJobId: null }, org));
	expect(compare()).toHaveLength(0);
	view.rerender(evidenceReport(rows, { canPreviewFindings: undefined }, org));
	expect(compare()).toHaveLength(0);
	view.rerender(evidenceReport(rows, { status: "ANALYZING" }, org));
	expect(screen.queryByRole("region", { name: "Visual evidence" })).toBeNull();
	view.rerender(evidenceReport(rows));
	expect(screen.queryByRole("region", { name: "Visual evidence" })).toBeNull();
	expect(screen.queryByRole("img")).toBeNull();
	expect(apiFetch).toHaveBeenCalledTimes(1);
});

it("shows a lone phase reading at the origin without inventing a duration", async () => {
	const user = userEvent.setup();
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url.includes("?series=")) {
			const track = url.endsWith("track=1") ? 1 : 0;
			return {
				track,
				streamIndex: track + 1,
				durationMs: 0,
				partial: false,
				loudness: [],
				phase: [{ atMs: 0, correlationMilli: track === 0 ? -320 : 750 }],
			};
		}
		return {
			...pending,
			status: "FINISHED",
			findings: [],
			signalSummary: {
				durationMs: 0,
				audio: [1, 2].map((stream) => ({
					track: { stream, isDolbyE: false },
					loudnessSampleCount: 0,
					phaseSampleCount: 1,
				})),
			},
		};
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	await screen.findByText("-0.32");
	expect(screen.queryByRole("slider")).not.toBeInTheDocument();
	expect(screen.queryByText("No measured timeline")).not.toBeInTheDocument();
	await user.selectOptions(
		screen.getByRole("combobox", { name: "Audio stream" }),
		"1",
	);
	await screen.findByText("0.75");
	expect(screen.queryByText("-0.32")).not.toBeInTheDocument();
	expect(document.querySelector('path[d*="NaN"]')).toBeNull();
});

it("does not let pagination cancel a saved finding refresh", async () => {
	const user = userEvent.setup();
	const updated = {
		...finding,
		reviewStatus: "CONFIRMED" as const,
		reviewedAt: "2026-12-13T06:00:00Z",
	};
	const report = {
		...pending,
		status: "FINISHED" as const,
		findings: [finding],
		nextFindingCursor: "second",
	};
	let saved = false,
		pages = 0;
	let resume!: () => void;
	const refresh = new Promise<void>((resolve) => {
		resume = resolve;
	});
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (init?.method === "PATCH") {
			saved = true;
			return updated;
		}
		if (url.includes("findingCursor")) {
			pages++;
			return { ...report, findings: [], nextFindingCursor: null };
		}
		if (!saved) return report;
		await refresh;
		return { ...report, findings: [updated] };
	});
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	const next = await screen.findByRole("button", { name: "Load more" });
	const summary = screen.getByRole("button", {
		name: /Download review summary/,
	});
	expect(summary).toBeDisabled();
	await user.selectOptions(
		await screen.findByLabelText("Review status"),
		"CONFIRMED",
	);
	await user.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() => expect(next).toBeDisabled());
	await user.click(next);
	expect(pages).toBe(0);
	resume();
	await waitFor(() => expect(next).toBeEnabled());
	expect(screen.getByLabelText("Review status")).toHaveValue("CONFIRMED");
	await user.click(next);
	await waitFor(() => expect(pages).toBe(1));
	await waitFor(() => expect(summary).toBeEnabled());
});

it("reveals a selected row when a filter moves it to the top of the same list", async () => {
	const user = userEvent.setup();
	const warning = {
		...finding,
		id: "20000000-0000-4000-8000-000000000004",
		severity: "WARN",
		ruleId: "VIDEO_FREEZE",
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: { ...pending, status: "FINISHED", findings: [finding, warning] },
	);
	renderWithQuery(<FileQcDetailClient id={id} assetOrganizationId={org} />);
	const list = await screen.findByRole("list", { name: "Finding navigator" });
	await user.click(screen.getByRole("button", { name: "Next finding" }));
	const selected = list.lastElementChild;
	if (!selected) throw new Error("Missing warning");
	// Keep the same selected element and viewport size. Simulate a browser
	// that retains the old pixel offset when earlier rows disappear.
	list.scrollTop = 60;
	list.getBoundingClientRect = () => new DOMRect(0, 0, 300, 60);
	selected.getBoundingClientRect = () =>
		new DOMRect(0, (list.children.length - 1) * 60 - list.scrollTop, 300, 60);
	await user.selectOptions(
		screen.getByRole("combobox", { name: "Filter by severity" }),
		"WARN",
	);
	expect(list.firstElementChild).toBe(selected);
	expect(list.scrollTop).toBe(0);
	// Filtering again with the same first row also restores its visibility.
	list.scrollTop = 60;
	await user.click(screen.getByRole("button", { name: "Open only" }));
	expect(list.scrollTop).toBe(0);
});

it("retries only the failed audio request on refresh and preserves the draft", async () => {
	const user = userEvent.setup();
	let attempts = 0;
	const canonicalId = "a0000000-0000-4000-8000-000000000002";
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url.includes("?series=")) {
			if (++attempts === 1) throw new Error("Temporary failure");
			return {
				track: 0,
				streamIndex: 1,
				durationMs: 10000,
				partial: false,
				loudness: [],
				phase: [{ atMs: 2000, correlationMilli: 380 }],
			};
		}
		return {
			...pending,
			id: canonicalId,
			status: "FINISHED",
			findings: [finding],
			signalSummary: {
				durationMs: 10000,
				audio: [
					{
						track: { stream: 1, isDolbyE: false },
						loudnessSampleCount: 0,
						phaseSampleCount: 1,
					},
				],
			},
		};
	});
	renderWithQuery(
		<FileQcDetailClient
			id={canonicalId.toUpperCase()}
			assetOrganizationId={org}
		/>,
	);
	await screen.findByText("Audio measurements unavailable");
	await user.type(
		await screen.findByLabelText("Review reason"),
		"Inspect again",
	);
	const refresh = screen.getByRole("button", { name: "Refresh" });
	await user.click(refresh);
	await screen.findByText("0.38", {}, { timeout: 1500 });
	expect(screen.getByLabelText("Review reason")).toHaveValue("Inspect again");
	await waitFor(() => expect(refresh).toBeEnabled());
	await user.click(refresh);
	await waitFor(() => expect(refresh).toBeEnabled());
	expect(attempts).toBe(2);
});

it("starts full QC only after confirming the same inspected object and opens the bound folder", async () => {
	const credentialId = "40000000-0000-4000-8000-000000000030";
	const job = {
		...pending,
		mode: "FAST_STRUCTURAL",
		status: "FINISHED",
		provenance: {
			source: {
				credentialId,
				orgId: org,
				bucket: pending.bucket,
				key: pending.objectKey,
			},
		},
		structuralProbe: {
			video: [{ index: 0, codec: "h264", width: 640, height: 360 }],
			audio: [{ index: 1, codec: "aac", channels: 2 }],
		},
	};
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session")
			return { ...OPERATOR_SESSION, organizationId: org };
		if (url === "/api/file-qc/profiles")
			return { standards: ["STANDARD_FULL_GUARD"], items: [] };
		if (init?.method === "POST") return { id: "continued" };
		return job;
	});
	const user = userEvent.setup();
	const view = renderWithQuery(
		<FileQcDetailClient id={id} assetOrganizationId={org} />,
	);
	const launch = await screen.findByRole("button", {
		name: "Run full QC on this file",
	});
	expect(screen.getByText("Video 0 · H264 640 × 360")).toBeVisible();
	expect(screen.getByText("Audio 1 · AAC 2 ch")).toBeVisible();
	expect(
		screen.getByRole("link", { name: "Open the same folder" }),
	).toHaveAttribute("href", `/storage?qcFolder=${id}`);
	await user.click(launch);
	const start = await screen.findByRole("button", { name: "Run File QC" });
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	await user.click(start);
	await waitFor(() => expect(push).toHaveBeenCalledWith("/qc/files/continued"));
	const post = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	expect(JSON.parse(post?.[1].body)).toEqual({
		credentialId,
		bucket: pending.bucket,
		objectKey: pending.objectKey,
		direction: "INTAKE",
		fromInspectionId: id,
		requestKey: expect.any(String),
	});
	view.rerender(
		<FileQcDetailClient id={id} assetOrganizationId={credentialId} />,
	);
	expect(
		screen.queryByRole("link", { name: "Open the same folder" }),
	).toBeNull();
	expect(
		screen.queryByRole("button", { name: "Run full QC on this file" }),
	).toBeNull();
});

it("exposes overlapping findings by keyboard and keeps the total independent of the navigator filter", async () => {
	const user = userEvent.setup();
	const same = imageFinding(3);
	const freeze = {
		...same,
		id: imageFinding(1).id,
		ruleId: "VIDEO_FREEZE",
		reviewStatus: "CONFIRMED" as const,
	};
	renderWithQuery(
		evidenceReport([same, freeze, imageFinding(5)], { verdict: "FAIL" }, org),
	);
	const group = screen.getByRole("button", {
		name: /2 overlapping findings at 00:00:03/,
	});
	group.focus();
	await user.keyboard("{Enter}");
	expect(screen.getByText("Frozen picture · Confirmed")).toBeVisible();
	expect(screen.getByText("2 still open")).toBeVisible();
	expect(screen.getByText("Verdict · Failure")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Open only" }));
	expect(screen.queryByRole("button", { name: /2 overlapping/ })).toBeNull();
	expect(screen.getByText("All 3 findings · 1 reviewed")).toBeVisible();
});

it("explains unavailable perceptual evidence and shows measured crop coverage separately", async () => {
	const job = {
		...pending,
		status: "FINISHED",
		verdict: "FAIL",
		findings: [
			{
				...finding,
				ruleId: "VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE",
				category: "VIDEO_TECH",
			},
		],
		signalSummary: {
			video: [
				{
					stream: 0,
					cropSampleCount: 17,
					activeArea: {
						version: 1,
						observations: 20,
						unknown: { signal: 1, clock: 1, format: 1 },
					},
				},
				{
					stream: 1,
					cropSampleCount: 10,
					activeArea: {
						version: 1,
						observations: 10,
						unknown: { signal: 0, clock: 0, format: 0 },
					},
				},
			],
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? OPERATOR_SESSION : job,
	);
	renderWithQuery(
		<FileQcDetailClient id={id} assetOrganizationId={org} />,
		"ja",
	);
	expect(
		await screen.findByText(
			"有効映像領域 · 映像 0 · 検出20件（うち判定外3件） · クロップのサンプル17件",
		),
	).toBeVisible();
	expect(
		screen.getByText(
			"有効映像領域 · 映像 1 · 検出10件 · クロップのサンプル10件",
		),
	).toBeVisible();
	expect(screen.getByRole("link", { name: "VMAF ラボ" })).toHaveAttribute(
		"href",
		"/qc",
	);
	expect(
		screen.getByText(/オブジェクトのバージョンを特定できません/),
	).toBeVisible();
	expect(
		screen.getAllByText("画質評価の結果がありません").length,
	).toBeGreaterThan(0);
});
