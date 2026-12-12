import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, parseStorageEndpointAllowlist } from "@bitovp/core";
import { createSweepLoop } from "../lifecycle";
import type { createWorkerTenantContext } from "../tenant/worker-context";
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
	const worker = createFileQcWorker({
		...deps,
		allowNewWork: async () => (await owns()) && (await allowNewWork()),
		scratchRoot: env.FILE_QC_WORKDIR ?? join(tmpdir(), "bitovp-file-qc"),
		evidenceRoot:
			process.env.VOD_INPUT_PREVIEW_DIR ??
			join(tmpdir(), "bitovp-vod-input-previews"),
		ffmpegPath: env.FFMPEG_PATH,
		ffprobePath: env.FFPROBE_PATH,
		mediaInfoPath: env.MEDIAINFO_PATH,
		endpointAllowlist:
			process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
				? undefined
				: parseStorageEndpointAllowlist(
						process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
					),
	});
	let running = false;
	const sweep = createSweepLoop(
		async () => {
			if (running) return;
			running = true;
			try {
				if (await owns()) await forEachOrganization(worker.tick);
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
		worker.stop();
		await sweep.drain();
	};
}
