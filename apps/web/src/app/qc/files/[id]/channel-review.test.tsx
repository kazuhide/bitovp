import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import type { FileQcDetail } from "../file-qc-shared";
import { auditionWave } from "./channel-audition";
import { IntegratedBand } from "./channel-band";
import { AudioCorrection } from "./channel-correction";
import { channelData, channelLimits } from "./channel-data";
import { projectGain } from "./channel-gain";
import { ChannelReview } from "./channel-review";

const org = "20000000-0000-4000-8000-000000000011";
const id = "20000000-0000-4000-8000-000000000012";
const profile = {
	formatVersion: 1,
	rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
};
const src = {
	index: 1,
	startMs: 0,
	channels: 2,
	channelLayout: "stereo",
	skipAudioAnalysis: false,
	isDolbyE: false,
};
const selected = { ordinal: 0, stream: 1, loudness: null };
const times = { startMs: 0, durationMs: 2000 };
const structuralProbe = {
	container: { formats: ["mov", "mp4"], ...times },
	video: [{ index: 0, codec: "h264", attachedPicture: false, ...times }],
	audio: [src],
};
const signal = {
	track: { stream: 1, isDolbyE: false },
	observedEndMs: 2000,
	loudnessSampleCount: 2,
	phaseSampleCount: 2,
	loudness: {
		integratedCentiLufs: -1850,
		truePeakCentiDbTp: 60,
		truePeakIsNegativeInfinity: false,
	},
	channels: [1, 2].map((channel) => ({
		channel,
		stats: {
			peakCentiDb: -channel * 10,
			rmsCentiDb: -1600 - channel * 100,
			peakIsNegativeInfinity: false,
			rmsIsNegativeInfinity: false,
		},
	})),
	channelReview: {
		firstEndMs: 100,
		lastEndMs: 2000,
		windows: 20,
		stride: 1,
		channels: [
			{
				peakCentiDbTp: 60,
				peakEndMs: 600,
				quietMs: 0,
				quietEndMs: null,
				envelope: Array.from({ length: 20 }, (_, i) => (i === 5 ? 60 : -1000)),
			},
			{
				peakCentiDbTp: -10,
				peakEndMs: 100,
				quietMs: 300,
				quietEndMs: 2000,
				envelope: Array.from({ length: 20 }, (_, i) => (i >= 17 ? null : -10)),
			},
		],
		phase: [
			{
				left: 0,
				right: 1,
				windows: 2,
				minimumMilli: -800,
				minimumAtMs: 1000,
				meanMilli: -200,
			},
		],
	},
};
const summary = {
	completed: true,
	progress: { ended: true },
	processErrors: { count: 0 },
	decodeErrors: { count: 0 },
	truncated: { stderrLines: 0, samples: 0 },
	audio: [signal],
};
const job = {
	id,
	structuralProbe,
	profileSnapshot: profile,
	signalSummary: summary,
	objectKey: "input.mp4",
	canPreviewFindings: true,
} as unknown as FileQcDetail;
const props = {
	job,
	org,
	track: selected,
	cursor: 1234,
	canPreview: true,
	priority: true,
	seek: vi.fn(),
	beforeListen: vi.fn(),
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("respects both limits and no larger centi-dB gain is feasible", () => {
	fc.assert(
		fc.property(
			fc.record({
				integrated: fc.integer({ min: -6999, max: 0 }),
				peak: fc.integer({ min: -6000, max: 600 }),
				target: fc.integer({ min: -3600, max: -500 }),
				maximum: fc.integer({ min: -1200, max: 0 }),
			}),
			(input) => {
				const value = projectGain(input);
				if (!value) throw new Error("Missing projection");
				expect(value.integrated).toBe(input.integrated + value.gain);
				expect(value.peak).toBe(input.peak + value.gain);
				expect(value.integrated).toBeLessThanOrEqual(input.target);
				expect(value.peak).toBeLessThanOrEqual(input.maximum);
				expect(
					value.integrated === input.target || value.peak === input.maximum,
				).toBe(true);
			},
		),
	);
	for (const integrated of [null, -7000, -10000, NaN])
		expect(
			projectGain({ integrated, peak: -100, target: -2400, maximum: -200 }),
		).toBeNull();
	expect(
		projectGain({
			integrated: -2800,
			peak: null,
			target: -2400,
			maximum: -200,
		}),
	).toBeNull();
});

it("uses only a recognized profile and honors disabled and custom thresholds", () => {
	expect(channelLimits(null)).toBeNull();
	expect(channelLimits(profile)).toEqual({
		target: -2400,
		tolerance: 200,
		maximum: -200,
	});
	const track = {
		id: "AUDIO_LOUDNESS_TARGET",
		thresholds: { targetCentiLufs: -2300, toleranceCentiLu: 100 },
	};
	const configured = {
		...profile,
		rules: {
			...profile.rules,
			rules: [track, { id: "AUDIO_TRUE_PEAK", enabled: false }],
		},
	};
	expect(channelLimits(configured)).toEqual({
		target: -2300,
		tolerance: 100,
		maximum: null,
	});
	const { rerender } = renderLocalized(
		<IntegratedBand profile={configured} low={-6000} high={0} legend />,
	);
	expect(screen.getByText("Integrated -23 ± 1 LUFS")).toBeVisible();
	rerender(<IntegratedBand profile={null} low={-6000} high={0} legend />);
	expect(screen.queryByText(/Integrated/)).toBeNull();
});

it("keeps true peak blocks separate from sample peaks and links quiet and phase windows", async () => {
	const user = userEvent.setup();
	renderLocalized(<ChannelReview {...props} />, "ja");
	expect(screen.getByText("サンプルピーク -0.1 dBFS")).toBeVisible();
	await user.click(button(/L · \+0.6 dBTP · 00:00:00.500 – 00:00:00.600/u));
	expect(props.seek).toHaveBeenLastCalledWith(550);
	await user.click(button(/静音 0.3 s/u));
	expect(props.seek).toHaveBeenLastCalledWith(1700);
	expect(screen.getByText("+1 dB")).toBeVisible();
	await user.click(button(/最小 -0.800/u));
	expect(props.seek).toHaveBeenLastCalledWith(1000);
	expect(screen.getByText("補正予測 (-5.5 dB)")).toBeVisible();
});

it("keeps the partial FTPK range visible beside the full waveform when only the tail has sound in one channel", async () => {
	const user = userEvent.setup();
	const length = 2250;
	const sample = [-900000, 900000];
	const measured = {
		...signal,
		observedEndMs: length,
		signedWave: {
			startMs: 0,
			endMs: length,
			stepMs: 1000,
			columns: [
				[sample, sample, sample],
				[
					[0, 0],
					[0, 0],
					[-100000, 100000],
				],
			],
		},
		channels: signal.channels.map((c) =>
			c.channel === 2 ? { ...c, stats: { ...c.stats, peakCentiDb: -2000 } } : c,
		),
		channelReview: {
			firstEndMs: 100,
			lastEndMs: 2200,
			windows: 22,
			stride: 1,
			phase: [],
			channels: [
				{
					peakCentiDbTp: 60,
					peakEndMs: 600,
					quietMs: 0,
					quietEndMs: null,
					envelope: Array.from({ length: 22 }, (_, i) => (i === 5 ? 60 : -120)),
				},
				{
					peakCentiDbTp: null,
					peakEndMs: null,
					quietMs: 2200,
					quietEndMs: 2200,
					envelope: Array.from({ length: 22 }, () => null),
				},
			],
		},
	};
	const report = { ...job, signalSummary: { ...summary, audio: [measured] } };
	renderLocalized(<ChannelReview {...props} job={report} />);
	const coverage =
		"True peak coverage 00:00:00.000 – 00:00:02.200 · last 50 ms not covered";
	const waveform = "Waveform 00:00:00.000 – 00:00:02.250";
	expect(screen.getByText(coverage)).toBeVisible();
	expect(screen.getByText(waveform)).toBeVisible();
	expect(screen.getByText("Sample Peak -20 dBFS")).toBeVisible();
	expect(screen.getByText("True Peak unavailable")).toBeVisible();
	expect(screen.queryByText(/−∞ dBTP/u)).toBeNull();
	expect(button(/L · Window peak \+0.6 dBTP/u)).toBeVisible();
	await user.click(button("True Peak"));
	expect(screen.getByText(coverage)).toBeVisible();
	expect(screen.queryByText(waveform)).toBeNull();
	expect(screen.queryByText(/−∞ dBTP/u)).toBeNull();
	expect(button(/Quiet 2.2 s · 00:00:00.000 – 00:00:02.200/u)).toBeVisible();
	await user.click(button("Audio channels · stereo"));
	expect(screen.getByText(coverage)).toBeVisible();
});

it("uses the measured block edges for offset tracks without a stored waveform", () => {
	const review = signal.channelReview;
	const shift = 140;
	const measured = {
		...signal,
		observedEndMs: 2150,
		channelReview: {
			...review,
			firstEndMs: 100 + shift,
			lastEndMs: 2000 + shift,
			channels: review.channels.map((c) => ({
				...c,
				peakEndMs: c.peakEndMs + shift,
				quietEndMs: c.quietEndMs == null ? null : c.quietEndMs + shift,
			})),
		},
	};
	renderLocalized(
		<ChannelReview
			{...props}
			job={{ ...job, signalSummary: { ...summary, audio: [measured] } }}
		/>,
		"ja",
	);
	expect(
		screen.getByText(
			"トゥルーピーク測定範囲 00:00:00.140 – 00:00:02.140 · 末尾 10 ms は範囲外",
		),
	).toBeVisible();
	expect(button(/L · 区間最大 \+0.6 dBTP/u)).toBeVisible();
});

it("keeps historical stats without claiming a peak timestamp and hides incomplete streams", () => {
	const read = (signalSummary: FileQcDetail["signalSummary"]) =>
		channelData({ structuralProbe, signalSummary }, selected);
	const legacy = { ...summary, audio: [{ ...signal, channelReview: null }] };
	expect(read(legacy)?.rows[0]?.stats?.peakCentiDb).toBe(-10);
	expect(read(legacy)?.rows[0]?.levels).toBeUndefined();
	expect(
		read({
			...summary,
			audio: [
				{ ...signal, channelReview: { ...signal.channelReview, windows: 19 } },
			],
		})?.rows[0]?.levels,
	).toBeUndefined();
	expect(
		read({ ...summary, truncated: { ...summary.truncated, phaseLines: 1 } }),
	).toBeNull();
	expect(read({ ...summary, completed: false })).toBeNull();
	expect(channelData(job, { ordinal: 0, stream: 5 })).toBeNull();
	const { rerender } = renderLocalized(
		<ChannelReview {...props} job={{ ...job, signalSummary: legacy }} />,
	);
	expect(screen.getByText(/Recheck the file/)).toBeVisible();
	expect(screen.queryByRole("img")).toBeNull();
	rerender(<ChannelReview {...props} job={{ ...job, signalSummary: null }} />);
	expect(
		screen.getByText("Channel measurements are unavailable."),
	).toBeVisible();
});

it("compares the measured output with the fixed gain estimate from the selected input", () => {
	const output = {
		...job,
		signalSummary: {
			...summary,
			audio: [
				{
					...signal,
					loudness: {
						...signal.loudness,
						integratedCentiLufs: -2390,
						truePeakCentiDbTp: -340,
					},
					channelReview: null,
				},
			],
		},
	};
	renderLocalized(<AudioCorrection input={job} output={output} />);
	expect(screen.getByText("Measured output")).toBeVisible();
	expect(screen.getByText("Output − prediction")).toBeVisible();
	expect(screen.getByText("+0.1 LU")).toBeVisible();
	expect(screen.getByText("+1.5 dB")).toBeVisible();
});

it("switches from a signed waveform to the peak envelope and discards mismatched columns", async () => {
	const user = userEvent.setup();
	const row = [
		[-100_000, 200_000],
		[-300_000, -100_000],
	];
	const signedWave = {
		startMs: 0,
		endMs: 2000,
		stepMs: 1000,
		columns: [row, row],
	};
	const withWave = {
		...job,
		signalSummary: { ...summary, audio: [{ ...signal, signedWave }] },
	};
	renderLocalized(<ChannelReview {...props} job={withWave} />);
	expect(screen.getByRole("img", { name: "L · Audio waveform" })).toBeVisible();
	await user.click(button("True Peak"));
	expect(
		screen.getByRole("img", { name: "L · True peak envelope" }),
	).toBeVisible();
	expect(
		channelData(
			{
				...withWave,
				signalSummary: {
					...summary,
					audio: [{ ...signal, signedWave: { ...signedWave, columns: [row] } }],
				},
			},
			selected,
		)?.signedWave,
	).toBeUndefined();
});

function wav() {
	const body = new ArrayBuffer(44 + 9600);
	const b = new DataView(body);
	const bytes = new Uint8Array(body);
	const tag = (i: number, s: string) =>
		bytes.set(new TextEncoder().encode(s), i);
	tag(0, "RIFF");
	b.setUint32(4, body.byteLength - 8, true);
	tag(8, "WAVEfmt ");
	b.setUint32(16, 16, true);
	b.setUint16(20, 1, true);
	b.setUint16(22, 1, true);
	b.setUint32(24, 48000, true);
	b.setUint32(28, 96000, true);
	b.setUint16(32, 2, true);
	b.setUint16(34, 16, true);
	tag(36, "data");
	b.setUint32(40, 9600, true);
	b.setInt16(44, -32768, true);
	b.setInt16(46, 16384, true);
	return body;
}

it("draws signed PCM extrema and rejects truncated, mismatched or malformed WAV bodies", () => {
	const data = wav();
	const graph = auditionWave(data);
	expect(graph?.durationMs).toBe(100);
	expect(graph?.path.startsWith("M0.5 25.00V100.00")).toBe(true);
	fc.assert(
		fc.property(fc.integer({ min: 0, max: data.byteLength - 1 }), (length) => {
			expect(auditionWave(data.slice(0, length))).toBeNull();
		}),
	);
	for (const offset of [0, 8, 12, 16, 20, 22, 24, 30, 32, 34, 36, 40]) {
		const altered = data.slice(0);
		new DataView(altered).setUint8(offset, 99);
		expect(auditionWave(altered)).toBeNull();
	}
});

it("auditions a selected channel only on request and aborts the request across organization changes", async () => {
	const user = userEvent.setup();
	const load = vi.fn(
		(_url: string, _options: RequestInit) => new Promise<Response>(() => {}),
	);
	vi.stubGlobal("fetch", load);
	const { rerender } = renderLocalized(<ChannelReview {...props} />);
	expect(load).not.toHaveBeenCalled();
	await user.click(button("Audition R"));
	expect(props.beforeListen).toHaveBeenCalledOnce();
	expect(load).toHaveBeenCalledWith(
		`/api/file-qc/jobs/${id}/preview?series=audition&audioStream=1&channel=1&atMs=1234&expectedOrganizationId=${org}`,
		expect.objectContaining({
			cache: "no-store",
			credentials: "same-origin",
			headers: { "X-QC-Audition": "1" },
		}),
	);
	const signal = load.mock.calls[0]?.[1].signal;
	expect(signal?.aborted).toBe(false);
	rerender(<ChannelReview {...props} org={id} />);
	expect(signal?.aborted).toBe(true);
	expect(load).toHaveBeenCalledOnce();
	expect(screen.queryByText("Preparing audio…")).toBeNull();
	rerender(<ChannelReview {...props} canPreview={false} />);
	expect(button("Audition R")).toBeDisabled();
});

it("retries a rejected channel and revokes its waveform and media on close", async () => {
	const user = userEvent.setup();
	const revoke = vi.fn();
	class MediaURL extends URL {
		static override createObjectURL = () => "blob:audition";
		static override revokeObjectURL = revoke;
	}
	vi.stubGlobal("URL", MediaURL);
	const body = wav();
	const load = vi
		.fn()
		.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockResolvedValueOnce(
			new Response(body, {
				headers: {
					"Content-Type": "audio/wav",
					"Content-Length": String(body.byteLength),
				},
			}),
		);
	vi.stubGlobal("fetch", load);
	renderLocalized(<ChannelReview {...props} />);
	await user.click(button("Audition L"));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Could not load the channel",
	);
	await user.click(button("Audition L"));
	expect(
		await screen.findByRole("img", { name: "Audition waveform" }),
	).toBeVisible();
	expect(screen.getByLabelText("L · Audition")).toHaveAttribute(
		"src",
		"blob:audition",
	);
	await user.click(button("Close"));
	expect(screen.queryByLabelText("L · Audition")).toBeNull();
	expect(revoke).toHaveBeenCalledWith("blob:audition");
});
