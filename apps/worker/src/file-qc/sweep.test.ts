import { loadEnv } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { createRemediationWorker } from "./remediation-worker";
import { startOwnedFileQcSweep } from "./sweep";
import { createFileQcWorker } from "./worker";

vi.mock("./worker", () => ({
	FILE_QC_SWEEP_INTERVAL_MS: 5_000,
	createFileQcWorker: vi.fn(() => ({ stop: vi.fn() })),
}));
vi.mock("./remediation-worker", () => ({
	createRemediationWorker: vi.fn(() => ({ stop: vi.fn() })),
}));

const shared = {
	FFMPEG_PATH: "/gpu/ffmpeg",
	FFPROBE_PATH: "/gpu/ffprobe",
	MEDIAINFO_PATH: "/shared/launcher",
	VMAF_FFMPEG_PATH: "/vmaf/ffmpeg",
};

it.each([
	undefined,
	"",
	"/opt/file qc/bin/",
])("selects tools for both File QC workers without changing shared paths (%s)", async (dir) => {
	const env = loadEnv({ ...shared, FILE_QC_BIN_DIR: dir });
	const stop = startOwnedFileQcSweep({
		env,
		owns: async () => false,
		forEachOrganization: vi.fn(),
		prisma: {} as Parameters<typeof startOwnedFileQcSweep>[0]["prisma"],
		resolveCredential: vi.fn(),
		allowNewWork: vi.fn(),
		qualityWork: { run: vi.fn() },
	});
	await stop();
	const paths = dir
		? {
				ffmpegPath: "/opt/file qc/bin/ffmpeg",
				ffprobePath: "/opt/file qc/bin/ffprobe",
				mediaInfoPath: "/opt/file qc/bin/bitovp-file-qc-mediainfo",
			}
		: {
				ffmpegPath: shared.FFMPEG_PATH,
				ffprobePath: shared.FFPROBE_PATH,
				mediaInfoPath: shared.MEDIAINFO_PATH,
			};
	for (const create of [createFileQcWorker, createRemediationWorker])
		expect(create).toHaveBeenLastCalledWith(expect.objectContaining(paths));
	expect(env).toMatchObject(shared);
});

it("rejects invalid File QC directories at startup", () => {
	for (const value of ["bin", "/invalid\0path", "/parent/../bin"])
		expect(() => loadEnv({ FILE_QC_BIN_DIR: value })).toThrow(
			/FILE_QC_BIN_DIR/,
		);
});
