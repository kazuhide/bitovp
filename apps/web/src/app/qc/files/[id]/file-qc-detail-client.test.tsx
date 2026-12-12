import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";

const apiFetch = vi.fn();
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

it("requests the verified interval on demand and restores focus when the viewer closes it", async () => {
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
		sourceIdentity: { size: 32, versionId: "version-one" },
		provenance: {
			target: {
				namespaceId: "s3:aws",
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
	expect((await screen.findAllByText("未確定")).length).toBeGreaterThan(0);
	expect(screen.getByText("信号検査中")).toBeInTheDocument();
	expect(screen.queryByText("合格")).not.toBeInTheDocument();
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
	expect(await screen.findByText("不合格")).toBeInTheDocument();
	expect(screen.getByText("必須項目の測定なし")).toBeInTheDocument();
	expect(screen.getByText("任意項目の測定なし")).toBeInTheDocument();
	expect(
		screen.getByRole("link", { name: "JSON レポートをダウンロード" }),
	).toHaveAttribute(
		"href",
		`/api/file-qc/jobs/${id}/report?format=json&expectedOrganizationId=${org}`,
	);
	expect(
		screen.getByRole("link", { name: "不備連絡の下書きをダウンロード" }),
	).toHaveAttribute("href", expect.stringContaining("format=notice-ja"));
	expect(screen.getByRole("img", { name: "証拠サムネイル" })).toHaveAttribute(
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
	expect(screen.getByText("Fail")).toBeInTheDocument();
});
