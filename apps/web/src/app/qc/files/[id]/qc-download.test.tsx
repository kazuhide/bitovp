import { createHash } from "node:crypto";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiFetch } from "@/lib/api";
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import { ORGANIZATION_CHANGE_KEY } from "@/lib/tenant-fetch";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import type { FileQcDetail } from "../file-qc-shared";
import { FileQcDetailClient } from "./file-qc-detail-client";
import { QcDownload } from "./qc-download";
import {
	blobLimit,
	type DeliveryRequest,
	deliveryLimit,
	downloadVerified,
} from "./qc-download-transfer";

vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const organizationId = "20000000-0000-4000-8000-000000000001";
const id = "20000000-0000-4000-8000-000000000002";
const inputId = "20000000-0000-4000-8000-000000000003";
const userId = "20000000-0000-4000-8000-000000000004";
const session = {
	...OPERATOR_SESSION,
	organizationId,
	isImpersonating: false,
	actorUserId: userId,
	effectiveUserId: userId,
};
const bytes = Uint8Array.of(1, 2, 3, 4);
const hash = (data: Uint8Array) =>
	createHash("sha256").update(data).digest("hex");
const receipt = "a".repeat(64);
const target = {
	organizationId,
	inputId,
	sha256: hash(bytes),
	size: bytes.length,
};
const container = {
	formats: ["mov", "mp4"],
	mediaInfoFormat: "MPEG-4",
	formatProfile: "Base Media",
};
const structure = {
	container,
	video: [{ codec: "h264", attachedPicture: false }],
	audio: [{ codec: "aac" }],
};
const version = {
	versionId: "immutable",
	etag: '"strong"',
	size: bytes.length,
};
const job: FileQcDetail = {
	id,
	direction: "OUTPUT",
	status: "FINISHED",
	verdict: "PASS",
	stageGate: "PASSED",
	progressPct: 100,
	encodingJobId: null,
	referenceQcJobId: inputId,
	bucket: "media",
	objectKey: "demo/movie.mp4",
	createdAt: "2026-12-15T03:00:00Z",
	finishedAt: "2026-12-15T04:00:00Z",
	cancelRequestedAt: null,
	profileSnapshot: { rules: { standardProfile: "FULL_SIGNAL_REVIEW" } },
	provenance: {
		target: {
			orgId: organizationId,
			bucket: "media",
			key: "demo/movie.mp4",
			sha256: target.sha256,
		},
	},
	sourceIdentity: version,
	structuralProbe: structure,
	signalSummary: null,
	recommendedActions: null,
	findingCounts: null,
	error: null,
	targetBytes: String(bytes.length),
	findings: [],
};
const props = { job, organizationId, pending: false };
const action = "Download delivery file";
const post = vi.fn<typeof fetch>();
function download(
	parts: Uint8Array[] = [bytes],
	size = bytes.length,
	extra: Record<string, string> = {},
) {
	return new Response(
		new ReadableStream({
			start(c) {
				for (const chunk of parts) c.enqueue(chunk);
				c.close();
			},
		}),
		{
			headers: {
				"content-type": "application/octet-stream",
				"content-length": String(size),
				"x-qc-receipt": receipt,
				...extra,
			},
		},
	);
}
const authorized = () => Response.json({ authorized: true, receipt });
function destination() {
	const write = vi.fn(async (_chunk: Uint8Array) => {});
	const abort = vi.fn(async () => {});
	const close = vi.fn(async () => {});
	const getFile = vi.fn(async () => ({ size: 0, lastModified: 1 }));
	const createWritable = vi.fn(async () => ({ write, abort, close }));
	const picker = vi.fn(async () => ({ getFile, createWritable }));
	vi.stubGlobal("showSaveFilePicker", picker);
	return { picker, getFile, createWritable, write, abort, close };
}

beforeEach(() => {
	vi.mocked(apiFetch).mockResolvedValue(session);
	vi.stubGlobal("fetch", post);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

it("commits only the verified, authorized bytes of this version and organization", async () => {
	const file = destination();
	const pending = Promise.withResolvers<Response>();
	post
		.mockResolvedValueOnce(download([bytes.slice(0, 1), bytes.slice(1)]))
		.mockReturnValueOnce(pending.promise);
	vi.mocked(apiFetch).mockImplementation(async (url) =>
		url === "/api/auth/session" ? session : job,
	);
	renderWithQuery(
		<FileQcDetailClient
			id={id}
			assetOrganizationId={organizationId}
			canPreviewEvidence
		/>,
		"ja",
	);
	const user = userEvent.setup();
	await user.click(
		await screen.findByRole("button", { name: "納品ファイルを取得" }),
	);
	expect(await screen.findByText("保存前に QC 結果を再確認中")).toBeVisible();
	expect(file.close).not.toHaveBeenCalled();
	expect(file.write.mock.calls.map(([part]) => Array.from(part))).toEqual([
		[1],
		[2, 3, 4],
	]);
	expect(post).toHaveBeenCalledTimes(2);
	for (const [i, [url, request]] of post.mock.calls.entries()) {
		expect(url).toBe(`/api/file-qc/jobs/${id}/delivery`);
		expect(request).toMatchObject({
			method: "POST",
			mode: "same-origin",
			redirect: "error",
			cache: "no-store",
			credentials: "same-origin",
		});
		expect(new Headers(request?.headers).get("x-bitovp-expected-org")).toBe(
			organizationId,
		);
		expect(JSON.parse(String(request?.body))).toEqual(
			i === 0
				? { ...target, action: "DOWNLOAD" }
				: { ...target, action: "CONFIRM", receipt },
		);
	}
	pending.resolve(authorized());
	expect(
		await screen.findByText("検証したファイルをこの端末に保存しました。"),
	).toBeVisible();
	expect(file.close).toHaveBeenCalledOnce();
	expect(file.abort).not.toHaveBeenCalled();
});

it("hides the action from other actors and ineligible job classes and explains missing evidence", async () => {
	const view = renderWithQuery(<QcDownload {...props} />);
	const button = () => screen.getByRole("button", { name: action });
	expect(await screen.findByRole("button", { name: action })).toBeEnabled();
	for (const patch of [
		{ referenceQcJobId: id },
		{ referenceQcJobId: null },
		{ stageGate: "REVIEW_REQUIRED" as const },
		{ mode: "FAST_STRUCTURAL" as const },
		{ targetBytes: "04" },
		{ sourceIdentity: { size: 4, versionId: "v1" } },
		{ sourceIdentity: { ...version, generation: "1" } },
		{ sourceIdentity: { ...version, versionId: "null" } },
		{ sourceIdentity: { ...version, size: 8 } },
		{ provenance: null },
		{ profileSnapshot: null },
		{
			structuralProbe: {
				...structure,
				container: { ...container, formatProfile: "QuickTime" },
			},
		},
		{ structuralProbe: { ...structure, audio: [] } },
		{ structuralProbe: { ...structure, audio: [{ codec: "ac3" }] } },
		{
			structuralProbe: {
				...structure,
				video: [{ codec: "hevc", attachedPicture: false }],
			},
		},
	]) {
		view.rerender(<QcDownload {...props} job={{ ...job, ...patch }} />);
		expect(button()).toBeDisabled();
	}
	expect(screen.getByText(/Link the input report/u)).toBeInTheDocument();
	view.rerender(<QcDownload {...props} pending />);
	expect(button()).toBeDisabled();
	for (const patch of [
		{ direction: "INTAKE" as const },
		{ fullRemediationScan: true as const },
		{ encodingJobId: id },
		{ status: "CANCELED" as const },
	]) {
		view.rerender(<QcDownload {...props} job={{ ...job, ...patch }} />);
		expect(screen.queryByRole("button", { name: action })).toBeNull();
	}
	view.rerender(<QcDownload {...props} />);
	for (const patch of [
		{ role: "VIEWER" },
		{ organizationId: id },
		{ isImpersonating: true },
		{ actorUserId: id },
		{ mode: "password" },
	]) {
		act(() => {
			view.client.setQueryData(SESSION_QUERY_KEY, session);
		});
		expect(await screen.findByRole("button", { name: action })).toBeEnabled();
		act(() => {
			view.client.setQueryData(SESSION_QUERY_KEY, { ...session, ...patch });
		});
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: action })).toBeNull(),
		);
	}
	expect(post).not.toHaveBeenCalled();
});

it("applies the two byte ceilings before opening a file or starting a request", async () => {
	const sized = (size: number) => (
		<QcDownload
			{...props}
			job={{
				...job,
				targetBytes: String(size),
				sourceIdentity: { ...version, size },
			}}
		/>
	);
	const view = renderWithQuery(sized(blobLimit));
	const button = () => screen.getByRole("button", { name: action });
	expect(await screen.findByRole("button", { name: action })).toBeEnabled();
	view.rerender(sized(blobLimit + 1));
	expect(button()).toBeDisabled();
	expect(screen.getByText(/up to 128 MiB/u)).toBeInTheDocument();
	const file = destination();
	view.rerender(sized(deliveryLimit));
	expect(button()).toBeEnabled();
	view.rerender(sized(deliveryLimit + 1));
	expect(button()).toBeDisabled();
	expect(file.picker).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
});

it.each([
	403, 409, 412, 503,
])("discards staged bytes when confirmation returns %i", async (status) => {
	const file = destination();
	post
		.mockResolvedValueOnce(download())
		.mockResolvedValueOnce(new Response(null, { status }));
	renderWithQuery(<QcDownload {...props} />);
	fireEvent.click(await screen.findByRole("button", { name: action }));
	const info = await screen.findByRole("alert");
	expect(info).toHaveTextContent(
		status === 403
			? "denied"
			: status === 409
				? "on hold"
				: status === 412
					? "version changed"
					: "Could not download",
	);
	expect(file.abort).toHaveBeenCalledOnce();
	expect(file.close).not.toHaveBeenCalled();
});

it.each([
	"cancel",
	"pagehide",
	"hidden",
	"organization",
	"report",
	"actor",
	"unmount",
] as const)("stops before a late confirmation on %s", async (change) => {
	const file = destination();
	const pending = Promise.withResolvers<Response>();
	post.mockResolvedValueOnce(download()).mockReturnValueOnce(pending.promise);
	const view = renderWithQuery(<QcDownload {...props} />);
	fireEvent.click(await screen.findByRole("button", { name: action }));
	await screen.findByText("Rechecking QC before saving");
	if (change === "cancel")
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	if (change === "pagehide") window.dispatchEvent(new Event("pagehide"));
	if (change === "hidden") {
		vi.spyOn(document, "hidden", "get").mockReturnValueOnce(true);
		document.dispatchEvent(new Event("visibilitychange"));
	}
	if (change === "organization")
		window.dispatchEvent(
			new StorageEvent("storage", { key: ORGANIZATION_CHANGE_KEY }),
		);
	if (change === "report")
		view.rerender(
			<QcDownload {...props} job={{ ...job, stageGate: "FAILED" }} />,
		);
	if (change === "actor")
		act(() => {
			view.client.setQueryData(SESSION_QUERY_KEY, {
				...session,
				actorUserId: id,
				effectiveUserId: id,
			});
		});
	if (change === "unmount") view.unmount();
	await act(async () => {
		pending.resolve(authorized());
	});
	await waitFor(() => expect(file.abort).toHaveBeenCalledOnce());
	expect(file.close).not.toHaveBeenCalled();
});

it("cancels an outstanding save picker before an outdated job can request any bytes", async () => {
	const file = destination();
	const selection = Promise.withResolvers<{
		getFile: typeof file.getFile;
		createWritable: typeof file.createWritable;
	}>();
	file.picker.mockReturnValueOnce(selection.promise);
	const view = renderWithQuery(<QcDownload {...props} />);
	fireEvent.click(await screen.findByRole("button", { name: action }));
	expect(file.picker).toHaveBeenCalledOnce();
	view.rerender(
		<QcDownload {...props} job={{ ...job, referenceQcJobId: userId }} />,
	);
	await act(async () => {
		selection.resolve(file);
	});
	expect(file.createWritable).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
});
it("allows cancellation while the stream awaits its next byte", async () => {
	const file = destination();
	const canceled = vi.fn();
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(bytes.slice(0, 2));
		},
		cancel: canceled,
	});
	post.mockResolvedValueOnce(
		new Response(body, { headers: download().headers }),
	);
	renderWithQuery(<QcDownload {...props} />);
	fireEvent.click(await screen.findByRole("button", { name: action }));
	await waitFor(() =>
		expect(screen.getByRole("progressbar")).toHaveAttribute("value", "50"),
	);
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(await screen.findByText("Download canceled.")).toBeVisible();
	expect(canceled).toHaveBeenCalledOnce();
	expect(file.abort).toHaveBeenCalledOnce();
	expect(file.close).not.toHaveBeenCalled();
	expect(post).toHaveBeenCalledOnce();
});

it("never overwrites a populated or concurrently modified destination", async () => {
	const file = destination();
	file.getFile.mockResolvedValueOnce({ size: 42, lastModified: 1 });
	const user = userEvent.setup();
	renderWithQuery(<QcDownload {...props} />);
	await user.click(await screen.findByRole("button", { name: action }));
	expect(await screen.findByRole("alert")).toHaveTextContent("new name");
	expect(file.createWritable).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
	file.getFile
		.mockResolvedValueOnce({ size: 0, lastModified: 1 })
		.mockResolvedValueOnce({ size: 7, lastModified: 2 });
	post.mockResolvedValueOnce(download()).mockResolvedValueOnce(authorized());
	await user.click(screen.getByRole("button", { name: action }));
	await waitFor(() => expect(file.abort).toHaveBeenCalledOnce());
	expect(file.close).not.toHaveBeenCalled();
});

it("exposes a browser download only after the exact receipt is confirmed", async () => {
	const link = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => {});
	const create = vi.fn(() => "blob:verified");
	vi.stubGlobal(
		"URL",
		Object.assign(class extends URL {}, {
			createObjectURL: create,
			revokeObjectURL: vi.fn(),
		}),
	);
	post
		.mockResolvedValueOnce(download())
		.mockResolvedValueOnce(
			Response.json({ authorized: true, receipt: "c".repeat(64) }),
		);
	renderWithQuery(<QcDownload {...props} />);
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: action }));
	expect(await screen.findByRole("alert")).toHaveTextContent("on hold");
	expect(create).not.toHaveBeenCalled();
	const pending = Promise.withResolvers<Response>();
	post.mockResolvedValueOnce(download()).mockReturnValueOnce(pending.promise);
	await user.click(screen.getByRole("button", { name: action }));
	expect(create).not.toHaveBeenCalled();
	pending.resolve(authorized());
	expect(
		await screen.findByText(/Check your browser’s downloads/u),
	).toBeVisible();
	expect(create).toHaveBeenCalledWith(
		expect.objectContaining({ size: 4, type: "video/mp4" }),
	);
	expect(link).toHaveBeenCalledOnce();
});

it("commits iff split payload, length, digest, receipt and authorization agree", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 2, maxLength: 512 }),
			fc.nat(),
			fc.constantFrom(
				"ok",
				"truncated",
				"long",
				"tampered",
				"header",
				"mime",
				"receipt",
				"denied",
				"replaced",
			),
			async (data, seed, record) => {
				const file = destination();
				const at = 1 + (seed % (data.length - 1));
				const payload = data.slice();
				if (record === "tampered") payload[0] = (payload[0] ?? 0) ^ 1;
				const parts = [payload.slice(0, at), payload.slice(at)];
				if (record === "truncated") parts.pop();
				if (record === "long") parts.push(Uint8Array.of(1));
				const headers: Record<string, string> = {};
				if (record === "mime") headers["content-type"] = "application/json";
				if (record === "receipt") headers["x-qc-receipt"] = "C".repeat(64);
				const send = vi.fn(async (req: DeliveryRequest) =>
					req.action === "DOWNLOAD"
						? download(
								parts,
								record === "header" ? data.length - 1 : data.length,
								headers,
							)
						: Response.json({
								authorized: record !== "denied",
								receipt: record === "replaced" ? "f".repeat(64) : receipt,
							}),
				);
				const task = downloadVerified({
					name: "out.mp4",
					expected: hash(data),
					size: data.length,
					post: send,
					signal: new AbortController().signal,
					check: () => {},
					progress: () => {},
				});
				if (record === "ok") {
					await expect(task).resolves.toBe("saved");
					expect(file.close).toHaveBeenCalledOnce();
					expect(file.abort).not.toHaveBeenCalled();
					expect(
						hash(Buffer.concat(file.write.mock.calls.map(([part]) => part))),
					).toBe(hash(data));
				} else {
					await expect(task).rejects.toThrow();
					expect(file.abort).toHaveBeenCalledOnce();
					expect(file.close).not.toHaveBeenCalled();
				}
				expect(send).toHaveBeenCalledTimes(
					["ok", "denied", "replaced"].includes(record) ? 2 : 1,
				);
			},
		),
		{ numRuns: 120, seed: 7007 },
	);
});
