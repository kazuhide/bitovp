import { lstat, mkdir, readdir, rm, statfs } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { requireAbsoluteFileQcPath } from "./filter-graph";

type SpoolLease = { id: string; leaseToken: string };
type SpoolKind = "file-qc" | "remediation";
export type FileQcSpoolOwner = SpoolLease & {
	organizationId: string;
	kind?: SpoolKind;
};

export const FILE_QC_LOCAL_ID =
	/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const SCRATCH_RESERVE_BYTES = 64n * 1024n * 1024n;

function tenantSpoolRoot(
	root: string,
	organizationId: string,
	kind?: SpoolKind,
) {
	if (!FILE_QC_LOCAL_ID.test(organizationId))
		throw new Error("File QC scratch requires an organization UUID");
	return join(
		requireAbsoluteFileQcPath(root),
		`${kind === "remediation" ? ".bitovp-remediation-spools" : ".bitovp-file-qc-spools"}-${organizationId}`,
	);
}

/** lstat distinguishes a private Worker-owned directory from a symlink. */
export async function isPrivateFileQcDirectory(path: string): Promise<boolean> {
	try {
		const stat = await lstat(path);
		return (
			stat.isDirectory() &&
			(stat.mode & 0o077) === 0 &&
			(!process.getuid || stat.uid === process.getuid())
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export function isFileQcScratchCapacityError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const { code, errno } = error as NodeJS.ErrnoException;
	const quotaErrno = constants.errno.EDQUOT;
	// libuv can expose EDQUOT only as the platform's negative errno.
	return (
		code === "ENOSPC" ||
		code === "EDQUOT" ||
		(quotaErrno !== undefined && errno === -quotaErrno)
	);
}

export async function readFileQcScratchBudget(configuredRoot: string) {
	const root = requireAbsoluteFileQcPath(configuredRoot);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const { bsize, bavail, blocks } = await statfs(root, { bigint: true });
	const usableBytes = (blocks: bigint) => {
		const bytes = bsize * blocks - SCRATCH_RESERVE_BYTES;
		return bytes > 0n ? bytes : 0n;
	};
	return {
		root,
		availableBytes: usableBytes(bavail),
		maximumBytes: usableBytes(blocks),
	};
}

export async function createFileQcSpool(root: string, owner: FileQcSpoolOwner) {
	const { organizationId, id, leaseToken } = owner;
	if (!FILE_QC_LOCAL_ID.test(id) || !FILE_QC_LOCAL_ID.test(leaseToken))
		throw new Error("File QC scratch requires a job and lease UUID");
	const location = tenantSpoolRoot(root, organizationId, owner.kind);
	await mkdir(location, { recursive: true, mode: 0o700 });
	if (!(await isPrivateFileQcDirectory(location)))
		throw new Error("File QC scratch directory is not private");
	const directory = join(location, `${id}.${leaseToken}`);
	await mkdir(directory, { mode: 0o700 });
	return directory;
}

/** Reclaim only directories allocated for this tenant's own known job leases. */
export async function reclaimFileQcSpools(
	root: string,
	organizationId: string,
	canReclaim: (owner: FileQcSpoolOwner) => Promise<boolean>,
	signal: AbortSignal,
	kind?: SpoolKind,
) {
	const location = tenantSpoolRoot(root, organizationId, kind);
	if (!(await isPrivateFileQcDirectory(location))) return;
	for (const name of await readdir(location)) {
		signal.throwIfAborted();
		const [id = "", leaseToken = "", extra] = name.split(".");
		if (
			extra !== undefined ||
			!FILE_QC_LOCAL_ID.test(id) ||
			!FILE_QC_LOCAL_ID.test(leaseToken)
		)
			continue;
		const directory = join(location, name);
		if (
			(await isPrivateFileQcDirectory(directory)) &&
			(await canReclaim({ organizationId, id, leaseToken }))
		) {
			signal.throwIfAborted();
			await rm(directory, { recursive: true, force: true });
		}
	}
}
