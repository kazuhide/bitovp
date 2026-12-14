import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanFileQcSignals } from "./scan";
import { normalizeFileQcStructure } from "./structure";

it("redacts the normalized input path from FFmpeg errors", async () => {
	const root = await mkdtemp(join(tmpdir(), "file-qc-scan-"));
	try {
		const executable = join(root, "ffmpeg-stub");
		await writeFile(
			executable,
			`#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-i" ]; then
    printf '[in#0 @ 0x1] [error] Error opening input %s\\n' "$2" >&2
    exit 1
  fi
  shift
done
exit 2
`,
			{ mode: 0o700 },
		);
		const structure = normalizeFileQcStructure(
			{
				format: { format_name: "matroska" },
				streams: [{ index: 0, codec_type: "video" }],
			},
			null,
		);
		const result = await scanFileQcSignals({
			inputPath: `${root}/./master.mkv`,
			scratchDir: root,
			structure,
			ffmpegPath: executable,
			ffmpegVersion: "fixture",
		});
		expect(result.exitCode).toBe(1);
		expect(JSON.stringify(result.analysis)).toContain(
			"Error opening input [LOCAL_MEDIA]",
		);
		expect(JSON.stringify(result.analysis)).not.toContain(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
