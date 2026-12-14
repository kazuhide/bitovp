import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FileQcMediaError } from "./media-job";

const spawnFile = promisify(execFile);

export async function ffmpegVersion(path: string, signal?: AbortSignal) {
	const { stdout } = await spawnFile(path, ["-version"], {
		signal,
		timeout: 10_000,
		killSignal: "SIGKILL",
		maxBuffer: 64 * 1_024,
	});
	const version = /^ffmpeg version ([A-Za-z0-9.+_-]{1,100})\s/m.exec(
		stdout,
	)?.[1];
	if (!version)
		throw new FileQcMediaError("FILE_QC_FFMPEG_VERSION_UNAVAILABLE");
	return version;
}
