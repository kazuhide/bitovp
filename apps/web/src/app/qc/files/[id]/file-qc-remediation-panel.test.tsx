import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import type { FileQcDetail } from "../file-qc-shared";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

import { ApiError } from "@/lib/api";
import { FileQcDetailClient } from "./file-qc-detail-client";
import { FileQcRemediationPanel } from "./file-qc-remediation-panel";

const id = "60000000-0000-4000-8000-000000000001";
const remediationId = "60000000-0000-4000-8000-000000000002";
const verificationId = "60000000-0000-4000-8000-000000000003";
const finishedId = "60000000-0000-4000-8000-000000000004";
const endpoint = `/api/file-qc/jobs/${id}/remediations`;
const media = {
	id: remediationId,
	status: "VERIFYING",
	dstKey: "remediation/first.mov",
	outputQcJobId: verificationId,
	createdAt: "2026-12-10T05:00:00.000Z",
	finishedAt: null,
	error: null,
};
const complete = {
	...media,
	id: finishedId,
	status: "FINISHED",
	dstKey: "remediation/complete.mov",
	finishedAt: "2026-12-10T05:12:00.000Z",
};
const pending: FileQcDetail = {
	id,
	status: "ANALYZING",
	direction: "INTAKE",
	verdict: null,
	bucket: "fixture",
	objectKey: "master.mov",
	progressPct: 60,
	encodingJobId: null,
	referenceQcJobId: null,
	createdAt: media.createdAt,
	finishedAt: null,
	cancelRequestedAt: null,
	profileSnapshot: null,
	provenance: null,
	structuralProbe: { audio: [{ index: 3 }, { index: 7 }] },
	signalSummary: null,
	recommendedActions: null,
	findingCounts: null,
	error: null,
	targetBytes: null,
	sourceIdentity: null,
	findings: [],
};

beforeEach(() => vi.resetAllMocks());

function starts() {
	return apiFetch.mock.calls.flatMap(([url, init]) =>
		url === endpoint && init?.method === "POST"
			? [JSON.parse(String(init.body))]
			: [],
	);
}

it("presents remediation only once the source QC has finished and keeps read-only viewers in the history", async () => {
	let job = pending;
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session")
			return { ...OPERATOR_SESSION, role: "VIEWER" };
		if (url === `/api/file-qc/jobs/${id}`) return job;
		if (url === endpoint) return { jobs: [media, complete] };
		throw new Error(`Unexpected request ${url}`);
	});
	const user = userEvent.setup();
	renderWithQuery(<FileQcDetailClient id={id} />, "ja");
	expect(await screen.findByText("映像・音声を解析中")).toBeInTheDocument();
	expect(
		screen.queryByRole("heading", { name: "自動前処理" }),
	).not.toBeInTheDocument();
	job = {
		...pending,
		status: "FINISHED",
		verdict: "FAIL",
		finishedAt: media.createdAt,
	};
	await user.click(screen.getByRole("button", { name: "更新" }));
	expect(await screen.findByText("修正後の QC を実行中")).toBeInTheDocument();
	expect(screen.getByText("修正後の QC は Pass")).toBeInTheDocument();
	expect(
		screen.getAllByRole("link", { name: "修正後の QC 結果を開く" })[0],
	).toHaveAttribute("href", `/qc/files/${verificationId}`);
	expect(
		screen.queryByRole("button", { name: "自動前処理を実行" }),
	).not.toBeInTheDocument();
	expect(
		screen.queryByRole("button", { name: "前処理をキャンセル" }),
	).not.toBeInTheDocument();
});

it.each([
	{ standardProfile: "STANDARD_FULL_GUARD", canStart: true },
	{ standardProfile: "STRICT_DUAL_FULL", canStart: false },
	{ standardProfile: "OUTPUT_FOCUSED", canStart: false },
])("keeps historical remediation evidence while applying $standardProfile to new actions", async ({
	standardProfile,
	canStart,
}) => {
	const job: FileQcDetail = {
		...pending,
		status: "FINISHED",
		verdict: "NEEDS_REMEDIATION",
		finishedAt: media.createdAt,
		profileSnapshot: {
			formatVersion: 1,
			rules: { formatVersion: 1, standardProfile },
		},
		recommendedActions: [
			{
				ruleIds: ["AUDIO_LOUDNESS_TARGET"],
				recipe: { kind: "LOUDNESS_2PASS_NORMALIZE", audioStreamIndex: 7 },
			},
		],
	};
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === `/api/file-qc/jobs/${id}`) return job;
		if (url === endpoint) return { jobs: [media, complete] };
		throw new Error(`Unexpected request ${url}`);
	});
	renderWithQuery(<FileQcDetailClient id={id} />);
	await screen.findByRole("button", { name: "Cancel remediation" });
	expect(screen.getByText("remediation/complete.mov")).toBeVisible();
	const user = userEvent.setup();
	await user.click(screen.getByText("Recommended actions"));
	expect(screen.getByText(/LOUDNESS_2PASS_NORMALIZE/)).toBeVisible();
	expect(
		screen.queryAllByRole("button", { name: "Run remediation" }),
	).toHaveLength(canStart ? 1 : 0);
	expect(starts()).toEqual([]);
});

it("prefills the measured loudness correction and waits for an operator to submit it", async () => {
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === endpoint) return { jobs: [] };
		throw new Error(`Unexpected request ${url}`);
	});
	renderWithQuery(
		<FileQcRemediationPanel
			id={id}
			allowStart
			audioIndexes={[3, 7]}
			recommendedActions={[
				{
					recipe: {
						kind: "LOUDNESS_2PASS_NORMALIZE",
						audioStreamIndex: 7,
						targetLufs: -23,
						truePeakDbtp: -1,
					},
				},
			]}
		/>,
	);
	expect(await screen.findByLabelText("Audio stream index")).toHaveValue("7");
	expect(screen.getByLabelText("Target (LUFS)")).toHaveValue(-23);
	expect(screen.getByLabelText("True peak (dBTP)")).toHaveValue(-1);
	expect(starts()).toEqual([]);
});

it("submits core loudness defaults, retains a chosen track and edited value on failure, and reuses the request identity", async () => {
	let records: (typeof media)[] = [];
	let failed = false;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url !== endpoint) throw new Error(`Unexpected request ${url}`);
		if (init?.method === "POST") {
			if (!failed) {
				failed = true;
				throw new ApiError(503, "Simulated temporary failure");
			}
			records = [media];
			return media;
		}
		return { jobs: records };
	});
	const user = userEvent.setup();
	renderWithQuery(
		<FileQcRemediationPanel id={id} allowStart audioIndexes={[3, 7]} />,
	);
	await user.selectOptions(
		await screen.findByLabelText("Remediation recipe"),
		"LOUDNESS_2PASS_NORMALIZE",
	);
	const track = screen.getByLabelText("Audio stream index");
	const target = screen.getByLabelText("Target (LUFS)");
	expect(target).toHaveValue(-24);
	expect(screen.getByLabelText("True peak (dBTP)")).toHaveValue(-2);
	expect(screen.getByLabelText("Loudness range (LU)")).toHaveValue(7);
	await user.selectOptions(track, "7");
	await user.clear(target);
	await user.type(target, "-23");
	await user.click(screen.getByRole("button", { name: "Run remediation" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Remediation could not be queued.",
	);
	expect(track).toHaveValue("7");
	expect(target).toHaveValue(-23);
	await user.click(screen.getByRole("button", { name: "Run remediation" }));
	expect(await screen.findByText("Verifying with QC")).toBeInTheDocument();
	const requests = starts();
	expect(requests).toHaveLength(2);
	expect(requests[0]).toEqual({
		recipe: {
			kind: "LOUDNESS_2PASS_NORMALIZE",
			audioStreamIndex: 7,
			targetLufs: -23,
			truePeakDbtp: -2,
			targetLra: 7,
		},
		requestId: expect.any(String),
	});
	expect(requests[1]).toEqual(requests[0]);
});

const otherRecipes = [
	{
		recipe: { kind: "INVERSE_TELECINE", order: "bff" },
		select: ["Field order", "bff"],
	},
	{ recipe: { kind: "HARD_TELECINE" } },
	{
		recipe: { kind: "PILLARBOX_SCALE_PAD", width: 1280, height: 720 },
		values: [
			["Canvas width (px)", "1280"],
			["Canvas height (px)", "720"],
		],
	},
	{
		recipe: { kind: "REMUX_TIMECODE", timecode: "01:00:00;00" },
		values: [["Start timecode", "01:00:00;00"]],
	},
	{
		recipe: { kind: "REMUX_AUDIO_PASSTHROUGH", audioStreamIndexes: [7, 3] },
		values: [["Audio stream indices (comma-separated)", "7, 3"]],
	},
	{
		recipe: { kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_10BIT" },
		select: ["Intermediate codec", "H264_INTRA_10BIT"],
	},
];

it.each(otherRecipes)("posts only the fields for $recipe.kind", async ({
	recipe,
	select,
	values,
}) => {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url !== endpoint) throw new Error(`Unexpected request ${url}`);
		return init?.method === "POST" ? media : { jobs: [] };
	});
	const user = userEvent.setup();
	renderWithQuery(
		<FileQcRemediationPanel id={id} allowStart audioIndexes={[3, 7]} />,
	);
	await user.selectOptions(
		await screen.findByLabelText("Remediation recipe"),
		recipe.kind,
	);
	if (select)
		await user.selectOptions(
			screen.getByLabelText(select[0] as string),
			select[1] as string,
		);
	for (const [label, value] of values ?? []) {
		const field = screen.getByLabelText(label as string);
		await user.clear(field);
		await user.type(field, value as string);
	}
	await user.click(screen.getByRole("button", { name: "Run remediation" }));
	await waitFor(() =>
		expect(starts()).toEqual([{ recipe, requestId: expect.any(String) }]),
	);
});

it("rejects duplicate passthrough indices locally and only cancels a still-active remediation", async () => {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === endpoint && !init) return { jobs: [media, complete] };
		if (
			url === `${endpoint}/${remediationId}/cancel` &&
			init?.method === "POST"
		)
			return { id: remediationId, status: "VERIFYING" };
		throw new Error(`Unexpected request ${url}`);
	});
	const user = userEvent.setup();
	renderWithQuery(
		<FileQcRemediationPanel id={id} allowStart audioIndexes={[3, 7]} />,
	);
	await user.selectOptions(
		await screen.findByLabelText("Remediation recipe"),
		"REMUX_AUDIO_PASSTHROUGH",
	);
	await user.type(
		screen.getByLabelText("Audio stream indices (comma-separated)"),
		"3, 3",
	);
	await user.click(screen.getByRole("button", { name: "Run remediation" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Check the selected recipe settings.",
	);
	expect(starts()).toHaveLength(0);
	const ready = screen
		.getAllByRole("listitem")
		.find((row) => within(row).queryByText(complete.dstKey));
	if (!ready) throw new Error("Expected completed job");
	expect(
		within(ready).queryByRole("button", { name: "Cancel remediation" }),
	).not.toBeInTheDocument();
	await user.click(screen.getByRole("button", { name: "Cancel remediation" }));
	expect(await screen.findByText("Cancellation requested")).toBeInTheDocument();
	expect(apiFetch).toHaveBeenCalledWith(`${endpoint}/${remediationId}/cancel`, {
		method: "POST",
	});
	expect(
		screen.queryByRole("button", { name: "Cancel remediation" }),
	).not.toBeInTheDocument();
});

it("distinguishes the generated file from failed verification and absent measurements", async () => {
	const fail = {
		...media,
		status: "ERROR",
		verification: {
			verdict: "FAIL",
			findings: 3,
			loudness: [{ stream: 1, centiLufs: -2400 }],
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? OPERATOR_SESSION
			: {
					jobs: [
						fail,
						{ ...media, id: "no-report", status: "ERROR" },
						{
							...fail,
							id: "unsealed",
							verification: { ...fail.verification, verdict: "PASS" },
						},
						{
							...media,
							id: "processing-failure",
							status: "ERROR",
							outputQcJobId: null,
						},
					],
				},
	);
	renderWithQuery(
		<FileQcRemediationPanel id={id} audioIndexes={[1]} allowStart={false} />,
	);
	expect(await screen.findByText("Verification did not pass")).toBeVisible();
	expect(screen.getByText("Output file created")).toBeVisible();
	expect(screen.getByText("Audio 1 · -24.00 LUFS")).toBeVisible();
	expect(
		screen.getByText("Verification QC · Failure · 3 findings"),
	).toBeVisible();
	expect(
		screen.getAllByText("Verification incomplete or unmatched"),
	).toHaveLength(2);
	expect(screen.queryByText(/Verification QC · Pass/)).toBeNull();
	expect(screen.getByText("Remediation failed.")).toBeVisible();
	expect(screen.queryByText("Verification passed")).toBeNull();
});

it.each([
	["VERIFYING", "Verifying with QC"],
	["CANCELED", "Canceled"],
	["ERROR", "Verification incomplete or unmatched"],
	["FINISHED", "Verification passed"],
])("shows a raw QC pass only after the remediation is committed (%s)", async (status, label) => {
	const job = {
		...media,
		status,
		verification: {
			verdict: "PASS",
			findings: 0,
			loudness: [{ stream: 1, centiLufs: -2400 }],
		},
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? OPERATOR_SESSION : { jobs: [job] },
	);
	renderWithQuery(
		<FileQcRemediationPanel id={id} audioIndexes={[1]} allowStart={false} />,
	);
	expect(await screen.findByText(label)).toBeVisible();
	if (status === "FINISHED") {
		expect(
			screen.getByText("Verification QC · Pass · 0 findings"),
		).toBeVisible();
		expect(screen.getByText("Audio 1 · -24.00 LUFS")).toBeVisible();
	} else {
		expect(screen.queryByText(/Verification QC · Pass/)).toBeNull();
		expect(screen.queryByText("Output file created")).toBeNull();
		expect(screen.queryByText(/LUFS/)).toBeNull();
	}
});

it("CPU-only lists exactly the three remediations that leave video unchanged", async () => {
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? OPERATOR_SESSION : { jobs: [] },
	);
	renderWithQuery(
		<FeatureFlagsProvider flags={{}} localGpuEnabled={false}>
			<FileQcRemediationPanel id={id} allowStart audioIndexes={[3]} />
		</FeatureFlagsProvider>,
	);
	const select =
		await screen.findByLabelText<HTMLSelectElement>("Remediation recipe");
	expect(
		Array.from(select.options)
			.map((option) => option.value)
			.filter(Boolean)
			.sort(),
	).toEqual([
		"LOUDNESS_2PASS_NORMALIZE",
		"REMUX_AUDIO_PASSTHROUGH",
		"REMUX_TIMECODE",
	]);
});
