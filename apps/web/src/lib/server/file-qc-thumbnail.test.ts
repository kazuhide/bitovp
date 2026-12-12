import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileQcThumbnail } from "./file-qc-thumbnail";

const org = "40000000-0000-4000-8000-000000000001";
const job = "40000000-0000-4000-8000-000000000002";
const finding = "40000000-0000-4000-8000-000000000003";
const lease = "40000000-0000-4000-8000-000000000004";
const unrelated = "40000000-0000-4000-8000-000000000005";
const key = `${lease}/${finding}.jpg`;
// 16 × 16 lavfi red color, encoded as a single JPEG.
const jpeg = Buffer.from(
	"/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z",
	"base64",
);
let root: string;
let leasePath: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "file-qc-thumbnail-test-"));
	vi.stubEnv("VOD_INPUT_PREVIEW_DIR", root);
	leasePath = join(root, "file-qc", org, job, lease);
	await mkdir(leasePath, { recursive: true });
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it("reads an exact bounded JPEG inside the recorded tenant, job and lease", async () => {
	await writeFile(join(leasePath, `${finding}.jpg`), jpeg);
	expect(await readFileQcThumbnail(org, job, finding, key)).toEqual({
		bytes: jpeg,
		width: 16,
		height: 16,
		channels: 3,
	});
	expect(await readFileQcThumbnail(unrelated, job, finding, key)).toBeNull();
	expect(await readFileQcThumbnail(org, job, unrelated, key)).toBeNull();
	expect(await readFileQcThumbnail(org, job, finding, `../${key}`)).toBeNull();
});

it("refuses symlinked parents, symlinked files and non-JPEG evidence", async () => {
	const outside = join(root, "outside");
	await mkdir(outside);
	await writeFile(join(outside, `${finding}.jpg`), jpeg);
	const path = join(leasePath, `${finding}.jpg`);
	await symlink(join(outside, `${finding}.jpg`), path);
	expect(await readFileQcThumbnail(org, job, finding, key)).toBeNull();
	await rm(path);
	await writeFile(path, "<svg><script /></svg>");
	expect(await readFileQcThumbnail(org, job, finding, key)).toBeNull();
	await rm(leasePath, { recursive: true });
	await symlink(outside, leasePath);
	expect(await readFileQcThumbnail(org, job, finding, key)).toBeNull();
});
