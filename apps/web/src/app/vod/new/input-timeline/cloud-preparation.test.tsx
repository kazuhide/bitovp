import type { VodInputTimelinePrepareRequest } from "@bitovp/core/vod-input-timeline";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { apiFetch } from "@/lib/api";
import { renderLocalized } from "@/test/render";
import { PrepareTimelineControl } from "./prepare-timeline-control";
import {
	clipA,
	clipB,
	cloudFacts,
	cloudTask,
	credentialId,
	facts,
	cloudFiller as filler,
	previewTask,
	sequenceId,
	taskB,
	taskId,
} from "./test-fixtures";
import { cloudTimelinePreparationKey } from "./timeline-preparation";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});
const request: VodInputTimelinePrepareRequest = {
	kind: "TIMELINE_PREPARE",
	mode: "CLOUD_CONCATENATION",
	probeId: taskId,
	document: {
		schemaVersion: 2,
		id: sequenceId,
		durationMs: 8000,
		audioEnabled: true,
		videoClips: [
			{ id: clipA, sourceKey: "a", startMs: 0, inMs: 0, outMs: 8000 },
		],
		audioClips: [
			{ id: clipB, sourceKey: "b", startMs: 0, inMs: 0, outMs: 8000 },
		],
	},
	output: { credentialId, bucket: "output", prefix: "test-only" },
};
const props = {
	document: request.document,
	output: request.output,
	probeId: taskId,
	settings: {
		encoderVersion: "3.0.0",
		outputKind: "S3" as const,
		cloudSupported: true,
	},
	facts: cloudFacts,
	preparationKey: "current",
	ready: true,
	disabled: false,
};
const gap = {
	...request,
	document: { ...request.document, durationMs: 9000 },
};
const cloudKey = cloudTimelinePreparationKey(
	props.preparationKey,
	props.settings,
);
const cloudButton = () =>
	screen.getByRole("button", { name: "Prepare cloud concatenation" });
const bakeButton = () =>
	screen.getByRole("button", { name: "Prepare encoding input" });

it("prepares a gapless edit only after an explicit click, and forgets that click on edit and undo", async () => {
	const task = cloudTask(request);
	vi.mocked(apiFetch).mockResolvedValue({ task });
	const onChange = vi.fn();
	const control = <PrepareTimelineControl {...props} onChange={onChange} />;
	const { rerender } = renderLocalized(control);
	expect(screen.getByText(/preparation creates no media/)).toBeVisible();
	expect(apiFetch).not.toHaveBeenCalled();
	fireEvent.click(cloudButton());
	await screen.findByRole("button", { name: "Cloud concatenation ready" });
	// The parent receives the result in an effect after the button renders.
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith({ key: cloudKey, task }),
	);
	expect(
		JSON.parse(String(vi.mocked(apiFetch).mock.calls[0]?.[1]?.body)),
	).toEqual(request);
	rerender(
		<PrepareTimelineControl
			{...props}
			document={gap.document}
			preparationKey="edited"
			onChange={onChange}
		/>,
	);
	expect(onChange).toHaveBeenLastCalledWith(null);
	rerender(control);
	expect(cloudButton()).toBeEnabled();
	await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
	expect(apiFetch).toHaveBeenCalledOnce();
	expect(onChange).toHaveBeenLastCalledWith(null);
});

it("accepts the expected black and silent filler and can switch back to the original manual request", async () => {
	const task = cloudTask(gap, { result: { cloudConcatenation: { filler } } });
	const file = previewTask({
		kind: "TIMELINE_PREPARE",
		result: {
			preparation: {
				...filler,
				durationMs: 9000,
				profile: "H264_CRF12_AAC320_SDR8_V1",
			},
		},
	});
	vi.mocked(apiFetch)
		.mockResolvedValueOnce({ task })
		.mockResolvedValueOnce({ task: file });
	const onChange = vi.fn();
	renderLocalized(
		<PrepareTimelineControl
			{...props}
			document={gap.document}
			onChange={onChange}
		/>,
	);
	expect(screen.getByText(/only a black and silent clip/)).toBeVisible();
	fireEvent.click(cloudButton());
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith({ key: cloudKey, task }),
	);
	fireEvent.click(bakeButton());
	expect(onChange).toHaveBeenLastCalledWith(null);
	await waitFor(() =>
		expect(onChange).toHaveBeenLastCalledWith({ key: "current", task: file }),
	);
	const { mode: _mode, ...manual } = gap;
	expect(
		JSON.parse(String(vi.mocked(apiFetch).mock.calls[1]?.[1]?.body)),
	).toEqual(manual);
	expect(cloudButton()).toBeEnabled();
});

it.each([
	[
		"stale probe",
		cloudTask(
			{ ...gap, probeId: taskB },
			{ result: { cloudConcatenation: { filler } } },
		),
	],
	["missing filler", cloudTask(gap)],
	[
		"wrong destination",
		cloudTask(gap, {
			result: {
				cloudConcatenation: {
					filler: { ...filler, source: { ...filler.source, bucket: "other" } },
				},
			},
		}),
	],
	[
		"wrong duration",
		cloudTask(gap, {
			result: {
				cloudConcatenation: { filler: { ...filler, durationMs: 1000 } },
			},
		}),
	],
	[
		"manual result",
		cloudTask(gap, {
			result: {
				preparation: {
					...filler,
					durationMs: 9000,
					profile: "H264_CRF12_AAC320_SDR8_V1",
				},
			},
		}),
	],
	[
		"unsupported cloud job",
		cloudTask(gap, {
			status: "FAILED",
			result: undefined,
			error: { code: "TIMELINE_CLOUD_UNSUPPORTED", message: "fixture" },
		}),
	],
] as const)("withholds a %s and offers a manual fallback without retrying", async (_, task) => {
	vi.mocked(apiFetch).mockResolvedValue({ task });
	const onChange = vi.fn();
	renderLocalized(
		<PrepareTimelineControl
			{...props}
			document={gap.document}
			onChange={onChange}
		/>,
	);
	fireEvent.click(cloudButton());
	expect(await screen.findByRole("status")).toHaveTextContent(
		"Use Prepare encoding input",
	);
	expect(onChange).toHaveBeenLastCalledWith(null);
	expect(apiFetch).toHaveBeenCalledOnce();
	expect(bakeButton()).toBeEnabled();
});

it.each([
	"probe",
	"eligibility",
])("cancels a cloud task after a %s change and never restarts it or adopts its late create response", async (change) => {
	let finish: (() => void) | undefined;
	vi.mocked(apiFetch).mockImplementation((_url, init) => {
		if (init?.method === "DELETE") return Promise.resolve(undefined);
		return new Promise((resolve) => {
			finish = () =>
				resolve({
					task: cloudTask(request, { status: "RUNNING", result: undefined }),
				});
		});
	});
	const onChange = vi.fn();
	const original = <PrepareTimelineControl {...props} onChange={onChange} />;
	const { rerender } = renderLocalized(original);
	fireEvent.click(cloudButton());
	await waitFor(() => expect(finish).toBeDefined());
	expect(bakeButton()).toBeDisabled();
	rerender(
		<PrepareTimelineControl
			{...props}
			onChange={onChange}
			{...(change === "probe"
				? { probeId: taskB, preparationKey: "next-probe" }
				: { settings: { ...props.settings, cloudSupported: false } })}
		/>,
	);
	rerender(original);
	await act(async () => finish?.());
	expect(apiFetch).toHaveBeenCalledWith(`/api/vod/input-previews/${taskB}`, {
		method: "DELETE",
	});
	expect(apiFetch).toHaveBeenCalledTimes(2);
	expect(onChange).toHaveBeenLastCalledWith(null);
	expect(cloudButton()).toBeEnabled();
});

it("shows the explicit 3.0.0 pinning instructions in Japanese and withholds ineligible media or graphs", () => {
	const { rerender } = renderLocalized(
		<PrepareTimelineControl
			{...props}
			settings={{ ...props.settings, encoderVersion: "STABLE" }}
		/>,
		"ja",
	);
	expect(screen.getByText(/バージョンを固定.*3.0.0/)).toBeVisible();
	const cloud = () =>
		screen.queryByRole("button", { name: "クラウド連結を準備" });
	expect(cloud()).toBeNull();
	rerender(
		<PrepareTimelineControl
			{...props}
			settings={{ ...props.settings, cloudSupported: false }}
		/>,
	);
	expect(cloud()).toBeNull();
	expect(screen.getByText(/クラウド連結を使えません/)).toBeVisible();
	rerender(<PrepareTimelineControl {...props} facts={facts} />);
	expect(cloud()).toBeNull();
	rerender(<PrepareTimelineControl {...props} />);
	expect(cloud()).toBeEnabled();
	expect(apiFetch).not.toHaveBeenCalled();
});
