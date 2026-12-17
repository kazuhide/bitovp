// Construct tenant-specific, content-addressed packages without ambient credentials.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (file, ...args) =>
	execFileSync(file, args, {
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
	});
const root = "deploy/aws-cpu-demo";
const inputs = [
	".dockerignore",
	".npmrc",
	"LICENSE",
	"SOURCE_REVISION",
	"Dockerfile",
	"Dockerfile.web",
	"docker-compose.yml",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"tsconfig.base.json",
	"turbo.json",
	"apps",
	"packages",
	"scripts",
	"patches",
	"docker",
	// The Web server imports the generated option catalog even on CPU hosts.
	"native/nvenc-experiments/catalog/sdk-13.0.json",
	"native/nvenc-experiments/catalog/LICENSE.nvEncodeAPI.txt",
	root,
	"tools/s3-watch-folder",
];
const functions = [
	`${root}/bootstrap/index.mjs`,
	`${root}/lambda-client.mjs`,
	`${root}/launcher/index.mjs`,
	`${root}/launcher/launcher.html`,
	`${root}/watch-forwarder/index.mjs`,
	"tools/s3-watch-folder/index.mjs",
];

export function verifyUploadPath(path) {
	if (
		!path ||
		path.startsWith("/") ||
		path.includes("\\") ||
		/[\r\n]/.test(path) ||
		!inputs.some((p) => p === path || path.startsWith(`${p}/`)) ||
		/(^|\/)(\.{1,2}|\.env[^/]*|node_modules|\.git|\.aws|\.ssh|.*\.(pem|key|p12|pfx))($|\/)/i.test(
			path,
		)
	)
		throw new Error(`Unexpected file in deployment inputs: ${path}`);
}
function archiveLocal(destination) {
	const listing = run(
		"git",
		"ls-files",
		"-z",
		"--cached",
		"--others",
		"--exclude-standard",
		"--",
		...inputs,
	);
	const paths = listing.split("\0").filter(Boolean);
	if (!paths.length) throw new Error("Empty source tree");
	for (const path of paths) {
		verifyUploadPath(path);
		if (!lstatSync(path).isFile())
			throw new Error("Expected regular source files only");
	}
	if (/_auth|password|\$\{/i.test(readFileSync(".npmrc", "utf8")))
		throw new Error("Private npm settings cannot be deployed");
	execFileSync(
		"tar",
		["-czf", destination, "--no-xattrs", "--null", "-T", "-"],
		{
			input: listing,
			env: { ...process.env, COPYFILE_DISABLE: "1" },
		},
	);
}

// Build the ZIP without the workstation's node_modules. Lambda provides AWS SDK v3.
export function lambdaBundle(destination, revision) {
	if (revision) {
		run(
			"git",
			"archive",
			"--format=zip",
			"--output",
			destination,
			revision,
			"--",
			...functions,
		);
	} else run("zip", "-q", "-X", destination, ...functions);
}

export function stackTemplate(revision, file) {
	if (
		!/^[a-f0-9]{40}$/.test(revision) ||
		![
			"shared-cert-us-east-1.yaml",
			"tenant-stack-ap-northeast-1.yaml",
		].includes(file)
	)
		throw new Error("Unexpected setup template or revision");
	return run("git", "show", `${revision}:${root}/${file}`);
}

export function commitFor(ref) {
	return run(
		"git",
		"rev-parse",
		"--verify",
		"--end-of-options",
		`${ref}^{commit}`,
	).trim();
}
export function releaseBundle(destination, args) {
	if (args.length === 0 || (args[0] === "--local" && args.length === 1)) {
		archiveLocal(destination);
		return ["unknown"]; // A worktree may contain changes beyond its last commit.
	}
	let revision, images;
	if (args[0] === "--branch" && args.length === 2) {
		revision = commitFor(args[1]);
	} else if (args[0] === "--prebuilt" && args.length === 3) {
		revision = run("git", "rev-parse", "--verify", "HEAD").trim();
		const override = run(
			process.execPath,
			"scripts/verified-images.mjs",
			...args.slice(1),
		);
		images = [
			...override.matchAll(
				/^ {4}image: (ghcr\.io\/[a-zA-Z0-9_-]+\/bitovp-(web|worker)@sha256:[a-f0-9]{64})$/gm,
			),
		];
		if (
			images.length !== 3 ||
			images[0][2] !== "web" ||
			images[1][2] !== "worker" ||
			images[1][1] !== images[2][1] ||
			(override.match(/^ {4}platform: linux\/arm64$/gm) ?? []).length !== 3
		)
			throw new Error("Signed linux/arm64 images required");
	} else
		throw new Error(
			"Expected --local, --branch <git-ref> or --prebuilt <web-digest> <worker-digest>",
		);
	if (!/^[a-f0-9]{40}$/.test(revision))
		throw new Error("Invalid source revision");
	run(
		"git",
		"archive",
		"--format=tar.gz",
		`--output=${destination}`,
		revision,
		"--",
		...inputs,
	);
	return images ? [images[0][1], images[1][1]] : [revision];
}

export async function withArtifact(tenant, releaseArgs, use, lambdaRevision) {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-pack-"));
	try {
		const ext = releaseArgs ? ".tgz" : ".zip";
		const file = join(dir, `payload${ext}`);
		const installArgs = releaseArgs
			? releaseBundle(file, releaseArgs)
			: lambdaBundle(file, lambdaRevision);
		const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
		const key = `bitovp/${tenant}/${releaseArgs ? "releases/" : ""}${sha}${ext}`;
		return await use({ file, key, sha, installArgs });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
