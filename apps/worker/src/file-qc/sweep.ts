import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, parseStorageEndpointAllowlist } from "@bitovp/core";
import { createSweepLoop } from "../lifecycle";
import type { createWorkerTenantContext } from "../tenant/worker-context";
import { createRemediationWorker } from "./remediation-worker";
import { createFileQcWorker, FILE_QC_SWEEP_INTERVAL_MS } from "./worker";

export function startOwnedFileQcSweep({
	env,
	forEachOrganization,
	owns,
	allowNewWork,
	...deps
}: Pick<ReturnType<typeof createWorkerTenantContext>, "forEachOrganization"> &
	Pick<
		Parameters<typeof createFileQcWorker>[0],
		"prisma" | "resolveCredential" | "allowNewWork" | "qualityWork"
	> & {
		env: Env;
		owns: () => Promise<boolean>;
	}) {
	const bin = env.FILE_QC_BIN_DIR;
	const localQcOptions = {
		...deps,
		allowNewWork: async () => (await owns()) && (await allowNewWork()),
		scratchRoot: env.FILE_QC_WORKDIR ?? join(tmpdir(), "bitovp-file-qc"),
		ffmpegPath: bin ? join(bin, "ffmpeg") : env.FFMPEG_PATH,
		ffprobePath: bin ? join(bin, "ffprobe") : env.FFPROBE_PATH,
		mediaInfoPath: bin
			? join(bin, "bitovp-file-qc-mediainfo")
			: env.MEDIAINFO_PATH,
		endpointAllowlist:
			process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
				? undefined
				: parseStorageEndpointAllowlist(
						process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
					),
	};
	const fileQcWorker = createFileQcWorker({
		...localQcOptions,
		evidenceRoot:
			process.env.VOD_INPUT_PREVIEW_DIR ??
			join(tmpdir(), "bitovp-vod-input-previews"),
	});
	const remediationWorker = createRemediationWorker(localQcOptions);
	let running = false;
	const sweep = createSweepLoop(
		async () => {
			if (running) return;
			running = true;
			try {
				if (await owns())
					await forEachOrganization(async () => {
						await fileQcWorker.tick();
						await remediationWorker.tick();
					});
			} finally {
				running = false;
			}
		},
		() => console.error("[file-qc] background tick failed; next tick retries"),
	);
	const timer = setInterval(sweep.run, FILE_QC_SWEEP_INTERVAL_MS).unref();
	sweep.run();
	return async () => {
		clearInterval(timer);
		sweep.stop();
		fileQcWorker.stop();
		remediationWorker.stop();
		await sweep.drain();
	};
}
