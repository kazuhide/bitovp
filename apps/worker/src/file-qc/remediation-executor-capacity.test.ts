import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ProcessRunner } from "../feeder/supervisor";
import { executeRemediation } from "./remediation-executor";
import * as scratch from "./scratch";
import { normalizeFileQcStructure } from "./structure";

const directoryFault = vi.hoisted(() => ({
	error: undefined as Error | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		mkdtemp(prefix: string) {
			return prefix.endsWith("/remediation-") && directoryFault.error
				? Promise.reject(directoryFault.error)
				: actual.mkdtemp(prefix);
		},
	};
});

const original = "staged test media";
const timecode = { kind: "REMUX_TIMECODE", timecode: "01:00:00:00" } as const;
const loudness = {
	kind: "LOUDNESS_2PASS_NORMALIZE",
	audioStreamIndex: 1,
	targetLufs: -24,
	truePeakDbtp: -2,
	targetLra: 7,
} as const;
const progress = Buffer.from("out_time_us=1000000\nprogress=end\n");
const pass1 = Buffer.from(
	'[loudnorm@remediation @ 0x1] [info]\n{\n  "input_i": -33, "input_tp": -4, "input_lra": 2, "input_thresh": -43, "target_offset": 0\n}\n',
);

async function withFixture(
	run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
	const root = await mkdtemp(join(tmpdir(), "file-qc-render-capacity-"));
	try {
		const f = await fixture(root);
		await run(f);
		expect(await readFile(f.input.path, "utf8")).toBe(original);
		expect((await readdir(root)).sort()).toEqual([
			"fixture-ffmpeg",
			"input.mov",
		]);
		expect(f.consume).not.toHaveBeenCalled();
	} finally {
		directoryFault.error = undefined;
		vi.restoreAllMocks();
		await rm(root, { recursive: true, force: true });
	}
}

async function fixture(root: string) {
	const path = join(root, "input.mov");
	const binary = join(root, "fixture-ffmpeg");
	await writeFile(path, original);
	await writeFile(binary, "#!/bin/sh\nprintf 'ffmpeg version fixture\\n'\n", {
		mode: 0o700,
	});
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "mov", size: String(original.length) },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "h264",
					avg_frame_rate: "25/1",
				},
				{
					index: 1,
					id: "2",
					codec_type: "audio",
					codec_name: "pcm_s24le",
					channels: 1,
					sample_rate: "48000",
				},
			],
		},
		{ media: { track: [{ "@type": "Audio", ID: "2", Format: "PCM" }] } },
	);
	const events: string[] = [];
	const run = vi.fn<ProcessRunner["run"]>(async (_bin, _args, options) => {
		events.push("native pass");
		options?.onStdoutChunk?.(progress);
		options?.onStderrChunk?.(pass1);
		return { code: 0, stdout: "", stderr: "" };
	});
	return {
		input: { path, structure },
		scratchDir: root,
		tools: { ffmpegPath: binary },
		consume: vi.fn(),
		beforeNativeWork: vi.fn(async () => {
			events.push("charged");
		}),
		supervisedRunner: {
			run,
			spawn() {
				throw new Error("Unexpected streaming process");
			},
		},
		events,
	};
}

it.each([
	"ENOSPC",
	"EDQUOT",
] as const)("defers %s creating output scratch before taking a native attempt", async (code) => {
	await withFixture(async (f) => {
		directoryFault.error = Object.assign(
			new Error("Directory creation failed"),
			{ code },
		);
		await expect(
			executeRemediation({ ...f, recipes: [timecode] }),
		).rejects.toMatchObject({
			code: "FILE_QC_SCRATCH_FULL",
			retry: true,
		});
		expect(f.events).toEqual([]);
	});
});

it("keeps noncapacity directory failures on the existing error path", async () => {
	await withFixture(async (f) => {
		const error = Object.assign(new Error("Directory creation denied"), {
			code: "EACCES",
		});
		directoryFault.error = error;
		await expect(
			executeRemediation({ ...f, recipes: [timecode] }),
		).rejects.toBe(error);
		expect(f.events).toEqual([]);
	});
});

it.each([
	{
		recipe: timecode,
		sequence: ["read budget"],
		result: "FILE_QC_SCRATCH_FULL",
	},
	{
		recipe: loudness,
		sequence: ["charged", "native pass", "read budget"],
		result: "REMEDIATION_SCRATCH_FULL",
	},
])("reports local output budget failure as $result at the native boundary", async ({
	recipe,
	sequence,
	result,
}) => {
	await withFixture(async (f) => {
		vi.spyOn(scratch, "readFileQcScratchBudget").mockImplementationOnce(
			async () => {
				f.events.push("read budget");
				throw Object.assign(new Error("Output scratch quota exhausted"), {
					code: "EDQUOT",
				});
			},
		);
		await expect(
			executeRemediation({
				...f,
				recipes: [recipe],
				maximumOutputBytes: 1024,
			}),
		).rejects.toMatchObject({ code: result, retry: true });
		expect(f.events).toEqual(sequence);
	});
});
