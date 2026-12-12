import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileQcEvidenceReclaimer } from "./evidence-cleanup";
import { fileQcEvidenceDirectory } from "./thumbnails";

const jpeg = "fixture.jpg";

describe("File QC evidence reclamation", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "bitovp-file-qc-evidence-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	async function evidence(organizationId: string, id: string) {
		const directory = fileQcEvidenceDirectory(
			root,
			organizationId,
			id,
			randomUUID(),
		);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const path = join(directory, jpeg);
		await writeFile(path, "evidence");
		return { path, directory: dirname(directory) };
	}

	it("walks bounded batches and preserves existing reports, symlinks, and other tenants", async () => {
		const organizationId = randomUUID();
		const originalIds = Array.from(
			{ length: 32 },
			(_, index) =>
				`00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
		);
		const retained = await Promise.all(
			originalIds.map((id) => evidence(organizationId, id)),
		);
		const orphanId = "ffffffff-ffff-4fff-8fff-fffffffffff0";
		const orphan = await evidence(organizationId, orphanId);
		const foreign = await evidence(randomUUID(), randomUUID());
		const symlinkId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
		const link = join(dirname(orphan.directory), symlinkId);
		await symlink(foreign.directory, link);
		const findReports = vi.fn(async (_orgId: string, ids: string[]) =>
			ids.filter((id) => originalIds.includes(id)),
		);
		const sweep = createFileQcEvidenceReclaimer(root, findReports);
		const { signal } = new AbortController();

		await sweep(organizationId, signal);
		expect(findReports).toHaveBeenCalledExactlyOnceWith(
			organizationId,
			originalIds,
		);
		await expect(readFile(orphan.path, "utf8")).resolves.toBe("evidence");
		await sweep(organizationId, signal);
		expect(findReports).toHaveBeenLastCalledWith(organizationId, [orphanId]);
		await expect(stat(orphan.directory)).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(readFile(foreign.path, "utf8")).resolves.toBe("evidence");
		await expect(stat(link)).resolves.toBeDefined();
		await expect(
			Promise.all(retained.map(({ path }) => readFile(path, "utf8"))),
		).resolves.toEqual(originalIds.map(() => "evidence"));
	});

	it("does not traverse a tenant path redirected through a symlink", async () => {
		const foreign = await evidence(randomUUID(), randomUUID());
		const organizationId = randomUUID();
		const redirected = join(root, "file-qc", organizationId);
		await symlink(dirname(foreign.directory), redirected);
		const findReports = vi.fn(async () => []);
		const sweep = createFileQcEvidenceReclaimer(root, findReports);
		await sweep(organizationId, new AbortController().signal);
		expect(findReports).not.toHaveBeenCalled();
		await expect(readFile(foreign.path, "utf8")).resolves.toBe("evidence");
	});
});
