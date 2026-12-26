import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../../../..");
const rules = readFileSync(join(root, ".dockerignore"), "utf8")
	.split(/\r?\n/)
	.map((line) => line.trim())
	.filter((line) => line !== "" && !line.startsWith("#"));

// COPY . . includes ignored/untracked Git files too. Keep an explicit policy
// for local evidence and agent worktrees; verify real image contents at release.
describe("release Docker context", () => {
	it.each([
		".codex",
		".claude",
		"verify-runs",
		"_to_delete",
	])("excludes local-only %s without deleting the owner's originals", (directory) => {
		expect(rules).toContain(directory);
	});

	it("does not re-include private paths through a later exception", () => {
		expect(rules.filter((rule) => rule.startsWith("!"))).toEqual([
			"!.env.example",
		]);
		expect(rules).toEqual(expect.arrayContaining([".env", ".env.*"]));
	});
});

describe("security maintenance images", () => {
	it("pins the same patched Node 24 base by digest for Web and Worker", () => {
		const bases = ["Dockerfile", "Dockerfile.web"].map(
			(file) =>
				readFileSync(join(root, file), "utf8").match(
					file === "Dockerfile" ? /^FROM (\S+)$/m : /^FROM (\S+) AS web-base$/m,
				)?.[1],
		);
		expect(bases[0]).toMatch(
			/^node:24\.\d+\.\d+-bookworm-slim@sha256:[a-f0-9]{64}$/,
		);
		expect(bases[1]).toBe(bases[0]);
		const version = bases[0]?.match(/^node:24\.(\d+)\./);
		expect(Number(version?.[1])).toBeGreaterThanOrEqual(24);

		for (const [file, pattern] of [
			["scripts/local-cpu.sh", /^node_image='([^']+)'$/m],
			["scripts/local-cpu.ps1", /^\$NodeImage = '([^']+)'$/m],
			["Dockerfile", /^FROM (\S+) AS ffmpeg-toolchain$/m],
			["docs/FFMPEG-BUILD.md", /^(node:\S+)$/m],
		] as const) {
			const pin = readFileSync(join(root, file), "utf8").match(pattern)?.[1];
			expect(pin, file).toBe(bases[0]);
		}
	});

	it("ships only the production web workspace and compiled output", () => {
		const source = readFileSync(join(root, "Dockerfile.web"), "utf8");
		const [build, runtime] = source.split(
			"FROM web-manifests AS web-runtime\n",
		);
		expect(build).toContain("FROM web-base AS web-manifests");
		expect(build).toContain("FROM web-manifests AS web-build");
		expect(build).toContain("rm -rf apps/web/.next/cache");
		expect(runtime).toContain(
			'pnpm install --prod --ignore-scripts --frozen-lockfile --filter "@bitovp/web..."',
		);
		expect(runtime).not.toContain("COPY . .");
		for (const path of ["apps/web/.next", "packages/db/generated/client"]) {
			expect(runtime).toContain(`COPY --from=web-build /app/${path}/ ${path}/`);
		}
		const web = JSON.parse(
			readFileSync(join(root, "apps/web/package.json"), "utf8"),
		);
		for (const tool of ["tsx", "typescript"])
			expect(web.dependencies[tool]).toBeDefined();
		expect(runtime).toContain("USER node\nRUN --network=none");
	});

	it.each([
		"Dockerfile",
		"Dockerfile.web",
	])("%s upgrades installed OS packages before adding runtime dependencies", (file) => {
		const source = readFileSync(join(root, file), "utf8").replace(
			/\\\s*\n\s*/g,
			" ",
		);
		expect(source).toMatch(
			/RUN apt-get update\s+&& apt-get upgrade -y\s+&& apt-get install /,
		);
	});

	it("keeps PostgreSQL and Redis pins identical in standard, customer and editing Compose", () => {
		const images = [
			"docker-compose.yml",
			"docker-compose.customer.yml",
			"docker-compose.editing.yml",
		].map((file) => readFileSync(join(root, file), "utf8"));
		for (const [image, pattern, minimumMinor, minimumPatch] of [
			[
				"postgres",
				/^image: postgres:17\.(\d+)-alpine@sha256:[a-f0-9]{64}$/,
				12,
				0,
			],
			[
				"redis",
				/^image: redis:8\.(\d+)\.(\d+)-alpine@sha256:[a-f0-9]{64}$/,
				12,
				2,
			],
		] as const) {
			const pinned = images.map((text) =>
				text
					.split("\n")
					.find((line) => line.trim().startsWith(`image: ${image}:`))
					?.trim(),
			);
			expect(pinned[0]).toMatch(pattern);
			for (const mirror of pinned.slice(1)) expect(mirror).toBe(pinned[0]);
			const version = pinned[0]?.match(pattern);
			const minor = Number(version?.[1]);
			const patch = Number(version?.[2] ?? 0);
			expect(
				minor > minimumMinor ||
					(minor === minimumMinor && patch >= minimumPatch),
			).toBe(true);
		}
	});

	it.each([
		["deploy/observability/compose.archive.yaml", /^ +image: (postgres:\S+)$/m],
		[
			".github/workflows/monitoring-typography.yml",
			/^ +image: (postgres:\S+)$/m,
		],
		["deploy/observability/sql/test.sh", /^image='(postgres:[^']+)'$/m],
		[
			"deploy/observability/tests/with-broadcast-summary.sh",
			/^ +'(postgres:[^']+)'\)$/m,
		],
	] as const)("uses the deployed PostgreSQL image in %s", (file, pattern) => {
		const expected = readFileSync(
			join(root, "docker-compose.yml"),
			"utf8",
		).match(/^ +image: (postgres:\S+)$/m)?.[1];
		expect(expected).toBeDefined();
		expect(readFileSync(join(root, file), "utf8").match(pattern)?.[1]).toBe(
			expected,
		);
	});

	it("pins the same cloudflared image for both optional tunnel modes", () => {
		const images = readFileSync(join(root, "docker-compose.yml"), "utf8")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.startsWith("image: cloudflare/cloudflared:"));
		expect(images).toHaveLength(2);
		expect(images[0]).toMatch(
			/^image: cloudflare\/cloudflared:\d{4}\.\d+\.\d+@sha256:[a-f0-9]{64}$/,
		);
		expect(images[1]).toBe(images[0]);
	});

	it.each([
		"ci.yml",
		"pages.yml",
		"installed-gui.yml",
		"offline-media.yml",
		"ffmpeg-source-build.yml",
	])("%s installs the committed package-manager identity with Corepack", (file) => {
		const workflow = readFileSync(
			join(root, ".github/workflows", file),
			"utf8",
		);
		expect(workflow).not.toContain("pnpm/action-setup");
		expect(workflow).not.toContain("actions/setup-node@");
		expect(workflow).toContain("uses: ./.github/actions/setup-workspace");
		const setup = readFileSync(
			join(root, ".github/actions/setup-workspace/action.yml"),
			"utf8",
		);
		expect(setup).toMatch(/corepack enable\n\s+corepack install\n/);
		expect(setup).toContain('mktemp -d "$RUNNER_TEMP/corepack-bitovp.XXXXXX"');
		expect(setup).toContain(
			`printf 'COREPACK_HOME=%s\\n' "$COREPACK_HOME" >> "$GITHUB_ENV"`,
		);
		expect(setup).toContain("workspace) pnpm install --frozen-lockfile ;;");
	});

	it("exports the source archive directory separately from the package-manager cache", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/installed-gui.yml"),
			"utf8",
		);
		expect(workflow).toMatch(
			/setup-workspace\n\s+with:\n\s+directory: \$\{\{ env\.BITOVP_ARCHIVE_DIR \}\}/,
		);
		expect(workflow).toContain('git archive HEAD | tar -x -C "$archive_dir"');
		expect(workflow).toContain('test ! -e "$archive_dir/.git"');
		expect(
			workflow.match(
				/printf 'BITOVP_ARCHIVE_DIR=%s\\n' "\$archive_dir" >> "\$GITHUB_ENV"/g,
			)?.length,
		).toBe(1);
		expect(workflow).toMatch(
			/working-directory: \$\{\{ env\.BITOVP_ARCHIVE_DIR \}\}/,
		);
	});
});

// Source contract only: an offline image-start test must still prove that the
// prepared package manager is usable as node, without a runtime download.
describe("non-root Docker package-manager cache", () => {
	it.each([
		"Dockerfile",
		"Dockerfile.web",
	])("%s prepares the pinned pnpm in a shared readable cache before dropping privileges", (file) => {
		const instructions = readFileSync(join(root, file), "utf8")
			.split(/\r?\n/)
			.filter((line) => !line.trim().startsWith("#"))
			.join("\n")
			.replace(/\\\s*\n\s*/g, " ")
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		const { packageManager } = JSON.parse(
			readFileSync(join(root, "package.json"), "utf8"),
		) as { packageManager: string };
		const pinnedPnpm = packageManager;
		expect(pinnedPnpm).toMatch(/^pnpm@\d+\.\d+\.\d+\+sha512\.[a-f0-9]{128}$/);
		const cache = instructions.indexOf("ENV COREPACK_HOME=/corepack");
		const prepare = instructions.findIndex((line) =>
			line.startsWith("RUN corepack enable"),
		);
		const dropPrivileges = instructions.lastIndexOf("USER node");
		expect(cache).toBeGreaterThanOrEqual(0);
		expect(prepare).toBeGreaterThan(cache);
		expect(instructions[prepare]).toContain(
			`corepack prepare ${pinnedPnpm} --activate`,
		);
		expect(instructions[prepare]).toContain("&& chmod -R a+rX /corepack");
		expect(dropPrivileges).toBeGreaterThan(prepare);
		expect(
			instructions.filter((line) => line.startsWith("ENV COREPACK_HOME=")),
		).toEqual(["ENV COREPACK_HOME=/corepack"]);
		expect(instructions.filter((line) => line.startsWith("USER "))).toEqual([
			"USER node",
		]);
	});
});
