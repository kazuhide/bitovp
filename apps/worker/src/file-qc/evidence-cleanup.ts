import { readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { requireAbsoluteFileQcPath } from "./filter-graph";
import { FILE_QC_LOCAL_ID, isPrivateFileQcDirectory } from "./scratch";
import { fileQcEvidenceTenantDirectory } from "./thumbnails";

const EVIDENCE_BATCH_SIZE = 32;

/** The preview volume is writable by the Worker and read-only in Web. */
export function createFileQcEvidenceReclaimer(
	configuredRoot: string,
	findRetainedReports: (
		organizationId: string,
		ids: string[],
	) => Promise<string[]>,
) {
	const positions = new Map<string, string>();
	return async (organizationId: string, signal: AbortSignal) => {
		signal.throwIfAborted();
		let root: string;
		try {
			root = await realpath(requireAbsoluteFileQcPath(configuredRoot));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return;
		}
		const location = fileQcEvidenceTenantDirectory(root, organizationId);
		if (
			!(await isPrivateFileQcDirectory(dirname(location))) ||
			!(await isPrivateFileQcDirectory(location))
		)
			return;

		const after = positions.get(organizationId) ?? "";
		const names = (await readdir(location))
			.filter((name) => name > after && FILE_QC_LOCAL_ID.test(name))
			.sort();
		const batch = names.slice(0, EVIDENCE_BATCH_SIZE);
		const last = batch.at(-1);
		if (last && names.length > batch.length)
			positions.set(organizationId, last);
		else positions.delete(organizationId);
		if (!last) return;

		// Batch the database reads and advance past retained reports on every sweep.
		const owned: string[] = [];
		for (const id of batch) {
			signal.throwIfAborted();
			if (await isPrivateFileQcDirectory(join(location, id))) owned.push(id);
		}
		if (owned.length === 0) return;
		const retained = new Set(await findRetainedReports(organizationId, owned));
		for (const id of owned) {
			signal.throwIfAborted();
			const path = join(location, id);
			if (!retained.has(id) && (await isPrivateFileQcDirectory(path)))
				await rm(path, { recursive: true, force: true });
		}
	};
}
