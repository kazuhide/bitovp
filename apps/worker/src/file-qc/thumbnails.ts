import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FileQcFindingData } from "@bitovp/db";
import type { ProcessRunner } from "../feeder/supervisor";
import { FILE_QC_SINGLE_FILE_DEMUXERS } from "./filter-graph";
import { FILE_QC_LOCAL_ID } from "./scratch";

const exec = promisify(execFile);
const MAX_THUMBNAILS = 16;
const MAX_BYTES = 512 * 1024;
export function fileQcEvidenceTenantDirectory(
	root: string,
	organizationId: string,
) {
	if (!FILE_QC_LOCAL_ID.test(organizationId))
		throw new Error("Invalid File QC evidence organization");
	return join(root, "file-qc", organizationId);
}

export function fileQcEvidenceDirectory(
	root: string,
	organizationId: string,
	jobId: string,
	leaseToken: string,
) {
	if (![jobId, leaseToken].every((id) => FILE_QC_LOCAL_ID.test(id))) {
		throw new Error("Invalid File QC evidence ownership");
	}
	return join(
		fileQcEvidenceTenantDirectory(root, organizationId),
		jobId,
		leaseToken,
	);
}

export async function captureFileQcThumbnails(options: {
	findings: FileQcFindingData[];
	directory: string;
	leaseToken: string;
	path: string;
	videoStreamIndex: number;
	ffmpegPath: string;
	signal: AbortSignal;
	assertOwned?: () => Promise<void>;
	supervisedRunner?: ProcessRunner;
}) {
	const {
		findings,
		directory,
		leaseToken,
		path,
		videoStreamIndex,
		ffmpegPath,
		signal,
	} = options;
	const targets = findings
		.filter(
			({ category, startSec, ignoredByRegion }) =>
				category === "VIDEO_DEFECT" &&
				typeof startSec === "number" &&
				!ignoredByRegion,
		)
		.slice(0, MAX_THUMBNAILS);
	if (targets.length === 0) return;
	await mkdir(directory, { recursive: true, mode: 0o700 });
	for (const finding of targets) {
		signal.throwIfAborted();
		const start = finding.startSec;
		if (typeof start !== "number" || !Number.isFinite(start) || start < 0)
			continue;
		const end =
			typeof finding.endSec === "number" && finding.endSec > start
				? finding.endSec
				: start;
		const at = start + (end - start) / 2;
		const id = randomUUID();
		const target = join(directory, `${id}.jpg`);
		await options.assertOwned?.();
		try {
			const args = [
				"-nostdin",
				"-v",
				"error",
				"-n",
				"-threads",
				"1",
				"-filter_threads",
				"1",
				"-protocol_whitelist",
				"file",
				"-format_whitelist",
				FILE_QC_SINGLE_FILE_DEMUXERS,
				"-ss",
				at.toFixed(3),
				"-i",
				path,
				"-map",
				`0:${videoStreamIndex}`,
				"-frames:v",
				"1",
				"-vf",
				"scale=320:180:force_original_aspect_ratio=decrease,setsar=1",
				"-an",
				"-map_metadata",
				"-1",
				"-c:v",
				"mjpeg",
				"-threads",
				"1",
				"-q:v",
				"5",
				"-f",
				"image2",
				"-update",
				"1",
				target,
			];
			if (options.supervisedRunner) {
				const result = await options.supervisedRunner.run(ffmpegPath, args, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
					onStdoutChunk: () => {},
					onStderrChunk: () => {},
				});
				if (result.code !== 0)
					throw new Error("Could not render File QC thumbnail");
			} else {
				await exec(ffmpegPath, args, {
					signal,
					timeout: 15_000,
					killSignal: "SIGKILL",
					maxBuffer: 65_536,
				});
			}
			const info = await stat(target);
			if (!info.isFile() || info.size <= 0 || info.size > MAX_BYTES) {
				throw new Error("Invalid File QC thumbnail");
			}
			finding.id = id;
			finding.evidenceThumbnailKey = `${leaseToken}/${id}.jpg`;
		} catch {
			await rm(target, { force: true });
			signal.throwIfAborted();
		}
	}
}
