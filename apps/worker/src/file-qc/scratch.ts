import { lstat, mkdir, opendir, readdir, rm, statfs } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { requireAbsoluteFileQcPath } from "./filter-graph";

type SpoolLease = { id: string; leaseToken: string };
type SpoolKind = "file-qc" | "remediation" | "publication";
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
		`.bitovp-${kind ?? "file-qc"}-spools-${organizationId}`,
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
		const spool = parseSpoolName(name);
		if (!spool) continue;
		const directory = join(location, name);
		if (
			(await isPrivateFileQcDirectory(directory)) &&
			(await canReclaim({ organizationId, ...spool }))
		) {
			signal.throwIfAborted();
			await rm(directory, { recursive: true, force: true });
		}
	}
}

function parseSpoolName(name: string): SpoolLease | null {
	const [id = "", leaseToken = "", extra] = name.split(".");
	return extra === undefined &&
		FILE_QC_LOCAL_ID.test(id) &&
		FILE_QC_LOCAL_ID.test(leaseToken)
		? { id, leaseToken }
		: null;
}

const MAX_PREVIOUS_JOB_SPOOLS = 32;

/** Snapshot prior allocations before checking the attempt that can remove them. */
export async function reclaimPreviousFileQcJobSpools(
	root: string,
	owner: FileQcSpoolOwner,
	ownsAttempt: () => Promise<boolean>,
	signal: AbortSignal,
): Promise<boolean> {
	signal.throwIfAborted();
	if (!FILE_QC_LOCAL_ID.test(owner.id))
		throw new Error("File QC scratch requires a job UUID");
	const location = tenantSpoolRoot(root, owner.organizationId, owner.kind);
	const prior: string[] = [];
	if (await isPrivateFileQcDirectory(location)) {
		for await (const entry of await opendir(location)) {
			signal.throwIfAborted();
			const lease = parseSpoolName(entry.name);
			if (
				!entry.isDirectory() ||
				lease?.id !== owner.id ||
				lease.leaseToken === owner.leaseToken
			)
				continue;
			prior.push(entry.name);
			if (prior.length >= MAX_PREVIOUS_JOB_SPOOLS) break;
		}
	}
	signal.throwIfAborted();
	const owned = await ownsAttempt();
	signal.throwIfAborted();
	if (!owned) return false;
	for (const name of prior) {
		signal.throwIfAborted();
		const path = join(location, name);
		if (await isPrivateFileQcDirectory(path)) {
			signal.throwIfAborted();
			await rm(path, { recursive: true, force: true });
		}
	}
	return true;
}
