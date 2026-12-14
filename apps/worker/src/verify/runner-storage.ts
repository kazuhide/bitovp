import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { EncodingPlan } from "@bitovp/core";
import { cipherFromEnv, isObjectStorageInput } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { createCredentialStore } from "@bitovp/db";
import { createBrowserForCredential } from "@bitovp/storage";
import { pickByLabel } from "./harness-rails";
import { browsable } from "./job";
import { listLiveOutputObjects } from "./live-storage-list";
import { videoSeconds } from "./preflight";
import type { RunnerConfig, RunReport } from "./runner-contracts";
import {
	type S3RoleVerificationBinding,
	type S3VerificationStorage,
	s3VerificationStorageEnv,
	verificationAssetPrefix,
} from "./s3-verification-storage";

/**
 * Where the harness's storage lives, read from the environment ONCE.
 *
 * Shared because the smoke command duplicated it with different variable names AND a
 * different default source object — so the smoke reported "the source object does not
 * exist" about a name the runner never uses, i.e. a FAIL that was true of the smoke and
 * false of the harness. Two spellings of one configuration is the disagreement class this
 * project keeps paying for; the smoke exists to be believed, so it has to be reading the
 * same values the corpus will.
 */
export function storageEnv(
	env: NodeJS.ProcessEnv = process.env,
): S3VerificationStorage & {
	genericS3SourceObject: string;
	assetPrefix: string;
	longSourceObject: string;
} {
	const storage = s3VerificationStorageEnv(env);
	return {
		...storage,
		/**
		 * The source object in the GenericS3 input bucket, which is a DIFFERENT object.
		 *
		 * One global source object was the wrong model. `generic-s3-akamai-io` read from
		 * `bitmovin-api-jp-osa-1-input`, which holds no `big_buck_bunny_1080p_h264_short.mov` —
		 * and I concluded the bucket needed the file copied in, right up to writing (and deleting)
		 * a staging command and recording an owner task. The owner then pointed out
		 * `input/AWOLNATION_muxed_30s.mkv`, which had been sitting there the whole time along with
		 * a 10-minute mezzanine and a whole `fujitv/` tree.
		 *
		 * The harness could not see any of it because its absence check reported only absence.
		 * Saying WHAT IS THERE was one extra call and it answered the question immediately — an
		 * instrument that reports "not found" should report what it found instead.
		 */
		genericS3SourceObject:
			env.VERIFY_GENERIC_S3_SOURCE_OBJECT ?? "input/AWOLNATION_muxed_30s.mkv",
		/**
		 * Where the corpus's DECLARED asset paths live in the input bucket.
		 *
		 * The fixtures name real relative paths and the bucket has them one prefix down: of the 34
		 * paths the corpus declares, `sintel/subtitles_en.vtt` and `sintel/Sintel.2010.1080p.mkv`
		 * resolve under `general/`, and the other 32 are placeholders or assets that are not here.
		 * Measured by listing all 108 objects and matching, not assumed.
		 *
		 * Used for TYPED sources only. Video and audio still collapse to the one staged mezzanine,
		 * because resolving those would point 21 fixtures at a 1.17 GB, ~15-minute Sintel and
		 * multiply the encoder bill for no extra coverage. A typed source is different: a WebVTT
		 * stream cannot be satisfied by a video file at any price, which is why it was gated.
		 */
		assetPrefix: verificationAssetPrefix(storage, env.VERIFY_ASSET_PREFIX),
		/**
		 * A LONGER mezzanine, for the scenarios the short one cannot satisfy.
		 *
		 * Two scenarios declare a window the 9-second default cannot cover — `trimming-time-based`
		 * wants `offset 10 + duration 30` and `…thumbnail-on-aws` samples at 10s — and the duration
		 * gate correctly refused to submit them. Correct, and a permanent hole: a standard corpus
		 * run would SKIP them forever.
		 *
		 * So the run stages BOTH and picks per scenario from the measured requirement. The short
		 * one stays the default because it is 8 MB against 725 MB and 9s of video against ~10
		 * minutes — using the long one everywhere would multiply the encoder bill for 64 scenarios
		 * that do not need it.
		 */
		longSourceObject:
			env.VERIFY_LONG_SOURCE_OBJECT ??
			(storage.outputPrefixRoot === undefined
				? "big_buck_bunny_1080p_h264.mov"
				: ""),
	};
}

/**
 * What the plan's sources ARE, in bytes — folded over EVERY ingest entry.
 *
 * The first cut read `plan.ingest[0]` only (re-audit BLOCKER-3), which is a resume
 * identity for exactly the single-source scenarios. `concatenation-two-sources`
 * ingests `part-a.mp4` AND `part-b.mp4` from the same input, so replacing the
 * SECOND object left the identity untouched and `--resume-from` would have
 * handed out the prior PASS for a plan that now reads different bytes (review
 * of this PR).
 *
 * Fail-closed in three places, because an identity that cannot be established
 * must refuse rather than assume: no ingest at all, an ingest whose input is
 * not a credentialed bucket (an HTTP or RTMP source has nothing to HEAD), and
 * ANY entry the driver could not HEAD all collapse the whole plan to
 * "unavailable", which `resumeEligibility` refuses on either side. The order
 * is the plan's own `ingest` order, which is deterministic for a given plan —
 * and a reordering changes `planSha256`, so it cannot silently pass either.
 */
export async function planSourceIdentity(
	plan: Pick<EncodingPlan, "ingest" | "inputs">,
	identityOf: (
		credentialId: string,
		bucket: string,
		key: string,
	) => Promise<string>,
	s3RoleBinding?: S3RoleVerificationBinding,
): Promise<string> {
	if (plan.ingest.length === 0) {
		return "unavailable";
	}
	const parts: string[] = [];
	for (const ingest of plan.ingest) {
		const input = plan.inputs.find((i) => i.key === ingest.inputKey);
		if (
			!input ||
			!isObjectStorageInput(input.kind) ||
			!("credentialId" in input) ||
			!("bucket" in input) ||
			typeof input.bucket !== "string"
		) {
			return "unavailable";
		}
		let credentialId = input.credentialId;
		if (input.kind === "S3_ROLE_BASED") {
			const source = browsable(input, "the reference input", s3RoleBinding);
			if (!source.ok || source.bucket !== s3RoleBinding?.inputBucket) {
				return "unavailable";
			}
			credentialId = source.credentialId;
		}
		// Probe the literal key carried by the compiled ingest request.
		const key = ingest.inputPath;
		const identity = await identityOf(credentialId, input.bucket, key);
		if (identity === "unavailable") {
			return "unavailable";
		}
		parts.push(`${key}=${identity}`);
	}
	return parts.join(" | ");
}

/** I-08: commit + latest-migration on both sides, plus the drift verdict. */
export async function collectRunFingerprint(
	prisma: AppPrismaClient,
): Promise<RunReport["fingerprint"]> {
	let commit = "unknown";
	// Re-audit BLOCKER-3 : the container has no `.git`, so the
	// image's own commit — `ARG GIT_COMMIT` → `ENV BITOVP_COMMIT` at build —
	// is the identity; git is the checkout fallback for a dev run.
	const fromImage = process.env.BITOVP_COMMIT?.trim();
	if (fromImage && fromImage !== "unknown") {
		commit = fromImage;
	}
	try {
		if (commit === "unknown") {
			const { execFileSync } = await import("node:child_process");
			commit = execFileSync("git", ["rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim();
		}
	} catch {
		// Outside a checkout (a container) the commit is honestly unknown.
	}
	let checkoutLatestMigration = "unknown";
	try {
		const { readdirSync } = await import("node:fs");
		const { join } = await import("node:path");
		const dir = join(
			import.meta.dirname,
			"../../../../packages/db/prisma/migrations",
		);
		const names = readdirSync(dir).filter((n) => /^\d{14}_/.test(n));
		checkoutLatestMigration = names.sort().at(-1) ?? "none";
	} catch {
		// Migrations dir unreadable — say so rather than guess.
	}
	let dbLatestMigration = "unknown";
	try {
		const rows = await prisma.$queryRawUnsafe<{ migration_name: string }[]>(
			"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1",
		);
		dbLatestMigration = rows[0]?.migration_name ?? "none";
	} catch {
		// No migrations table (fresh DB) — also worth saying.
	}
	return {
		commit,
		checkoutLatestMigration,
		dbLatestMigration,
		drift:
			checkoutLatestMigration !== "unknown" &&
			dbLatestMigration !== "unknown" &&
			checkoutLatestMigration !== dbLatestMigration,
	};
}

/**
 * Point a fixture at the harness's own credential, bucket and namespace.
 *
 * The fixtures carry placeholder credentials and paths on purpose — they are the
 * encoding examples scenarios, not a deployment. Rewriting is therefore part of running
 * them, and it is done structurally (walk the plan, replace the fields) rather than by
 * string substitution on JSON, so a path that happens to contain the same text is not
 * corrupted.
 */
/**
 * The harness's own S3 credential id, or `undefined` when it is not registered.
 *
 * `undefined` rather than a throw: a live scenario with no feed source is still worth
 * running for its provisioning and heartbeat checks, and the engine turns the media
 * assertions into named SKIPs. Throwing here would lose those checks to a missing
 * credential the scenario did not strictly need.
 */
export async function s3CredentialId(
	config: RunnerConfig,
): Promise<string | undefined> {
	const rows = await config.prisma.credential.findMany({
		where: { provider: "AWS_S3" },
		select: { id: true, label: true },
	});
	return pickByLabel(rows, config.s3CredentialLabel, "S3 credential")?.id;
}

/** A browser onto the harness's output bucket. */
type OutputBrowserT = Awaited<ReturnType<typeof browserForCredentialId>>;

export async function outputBrowser(config: RunnerConfig) {
	const credentialId = await s3CredentialId(config);
	if (!credentialId) {
		throw new Error(
			`no credential whose label starts with "${config.s3CredentialLabel}"`,
		);
	}
	return browserForCredentialId(config, credentialId);
}

/**
 * A browser for ANY registered credential by id — the general form
 * `outputBrowser` special-cases to the S3 label. The Akamai live set
 * (2026-08-23) reads GENERIC_S3 origins through their own credential, so the
 * reader can no longer assume the S3 one.
 */
export async function browserForCredentialId(config: RunnerConfig, id: string) {
	const credentials = createCredentialStore(config.prisma, cipherFromEnv());
	const row = await credentials.get(id);
	if (!row) {
		throw new Error(`credential ${id} no longer exists`);
	}
	return createBrowserForCredential({
		provider: row.provider,
		config: (row.config ?? {}) as Record<string, unknown>,
		secret: JSON.parse(await credentials.revealSecret(id)) as Record<
			string,
			string
		>,
	});
}

/**
 * How long the staged mezzanine actually is, measured once per run.
 *
 * Measured, not configured. A scenario that needs a longer source than the run stages will fail
 * at Bitmovin with something that reads like a product fault — `trimming-time-based` asks for a
 * 40-second window and got `Internal encoding error occurred. Please contact support` on a
 * 10.04-second file — and the harness recorded it as the product's. Gating on a value from an
 * env var would repeat the mistake one level up: the number has to come from the file.
 *
 * Returns `undefined` when the source cannot be probed, and the caller then submits rather than
 * skipping: refusing to run because the harness could not measure something would turn a
 * measurement failure into a coverage loss.
 */
export async function stagedSourceSeconds(
	config: RunnerConfig,
	key: string,
): Promise<number | undefined> {
	let dir: string | undefined;
	try {
		const browser = await outputBrowser(config);
		if (!browser.getObject) {
			return undefined;
		}
		const { mkdtemp } = await import("node:fs/promises");
		const { createWriteStream } = await import("node:fs");
		const { pipeline } = await import("node:stream/promises");
		const { tmpdir } = await import("node:os");
		dir = await mkdtemp(join(tmpdir(), "verify-src-"));
		const path = join(dir, "source");
		await pipeline(
			await browser.getObject({ bucket: config.inputBucket, key }),
			createWriteStream(path),
		);
		const { probeFile } = await import("./adapters");
		const probed = await probeFile(config.ffprobePath, path);
		/**
		 * The VIDEO stream's length, not the container's.
		 *
		 * On the staged mezzanine those differ: `217 frames @ 24fps` is 9.04s of video inside a
		 * 10.04s container, because the audio runs longer. A thumbnail at `positions: [10]` has
		 * no frame to grab, and comparing against 10.04 is what let it reach the encoder —
		 * which answered `Setting up encoding configuration failed! No valid thumbnail positions
		 * set!`
		 */
		return videoSeconds(probed);
	} catch {
		return undefined;
	} finally {
		// The measured source is scratch, including partial downloads.
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Is the staged mezzanine actually present in a NON-S3 input bucket?
 *
 * The capability probe lists a bucket with `limit: 1` and counts what comes back, which proves
 * REACH and nothing more. `generic-s3-akamai-io` was declared runnable on that evidence and then
 * failed with `Download of input file failed. File not found on your GENERIC_S3 storage. (404 Not
 * Found)` — because the harness stages the mezzanine in the S3 input bucket and nowhere else. A
 * reachable bucket is not a stocked one, and the difference is a billed encoding.
 *
 * Measured against the specific key the run will ask for, which is the only question that
 * matters. Returns `undefined` when it cannot be measured, and the caller then submits rather
 * than skipping.
 */
/**
 * Does the run's output prefix already hold objects? A reused run id would let
 * a prior run's artefacts stand as this run's evidence (paid
 * audit BLOCKER-3) — so the prefix must be EMPTY before the first submit.
 */
export async function prefixHoldsObjects(
	config: RunnerConfig,
	credentialId: string,
	bucket: string,
	prefix: string,
): Promise<{ holds?: boolean; first?: string; error?: string }> {
	try {
		const credentials = createCredentialStore(config.prisma, cipherFromEnv());
		const row = await credentials.get(credentialId);
		if (!row) {
			return { error: `credential ${credentialId} no longer exists` };
		}
		const browser = createBrowserForCredential({
			provider: row.provider,
			config: (row.config ?? {}) as Record<string, unknown>,
			secret: JSON.parse(
				await credentials.revealSecret(credentialId),
			) as Record<string, string>,
		});
		const page = await browser.listObjects({
			bucket,
			prefix,
			limit: 1,
			recursive: true,
		});
		browser.dispose?.();
		const first = page.objects[0]?.key;
		return { holds: first !== undefined, ...(first ? { first } : {}) };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

export async function sourceStagedIn(
	config: RunnerConfig,
	credentialId: string,
	bucket: string,
	/** The key the plan will actually ask for — per-provider, not the S3 one. */
	key: string,
): Promise<{ present?: boolean; error?: string; found?: string[] }> {
	try {
		const credentials = createCredentialStore(config.prisma, cipherFromEnv());
		const row = await credentials.get(credentialId);
		if (!row) {
			return { error: `credential ${credentialId} no longer exists` };
		}
		const browser = createBrowserForCredential({
			provider: row.provider,
			config: (row.config ?? {}) as Record<string, unknown>,
			secret: JSON.parse(
				await credentials.revealSecret(credentialId),
			) as Record<string, string>,
		});
		// The object's DIRECTORY, because `s3.ts` drops a key equal to the prefix — the same
		// trap `verify smoke` documents at length.
		const slash = key.lastIndexOf("/");
		const dir = slash >= 0 ? key.slice(0, slash + 1) : "";
		const page = await browser.listObjects({ bucket, prefix: dir, limit: 100 });
		const present = page.objects.some((o) => o.key === key);
		/**
		 * When the answer is "not there", say WHAT IS.
		 *
		 * The first version reported only absence, and absence of one name is not absence of a
		 * usable source: this bucket turned out to hold a mezzanine under a different name and
		 * prefix, which the owner knew and the harness could not say. A recursive listing costs
		 * one more call and turns "copy the file" into "here is what you already have".
		 */
		let found: string[] | undefined;
		if (!present && (config.outputPrefixRoot === undefined || dir)) {
			const all = await browser.listObjects({
				bucket,
				prefix: config.outputPrefixRoot === undefined ? "" : dir,
				limit: 100,
				recursive: true,
			});
			found = all.objects.map((o) => o.key).slice(0, 20);
		}
		browser.dispose?.();
		return { present, ...(found ? { found } : {}) };
	} catch (err) {
		/**
		 * NAMED, not swallowed. The first version returned `undefined` on any error and the run
		 * logged `COULD NOT MEASURE` with no way to find out why — the same silent-catch mistake
		 * this file has now made three times, in three different places.
		 */
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * One recursive listing of the input bucket, turned into a declared-path → real-key resolver.
 *
 * The fixtures name real relative paths and the bucket has them one prefix down: of the 34 paths
 * the corpus declares, `sintel/subtitles_en.vtt` and `sintel/Sintel.2010.1080p.mkv` resolve under
 * `general/`, and the other 32 are placeholders or assets that are simply not here. I only know
 * that because I listed all 108 objects and matched — the same move that ended the Akamai hunt,
 * and the same move I should have made before writing a staging command and an owner task.
 *
 * Returns a resolver that reports `undefined` for anything absent, so the caller refuses rather
 * than substituting.
 */
export async function assetResolver(
	config: RunnerConfig,
): Promise<{ resolve: (path: string) => string | undefined; total: number }> {
	const keys = new Set<string>();
	const prefix = verificationAssetPrefix(config, config.assetPrefix);
	if (config.outputPrefixRoot !== undefined && !prefix)
		return { resolve: () => undefined, total: 0 };
	try {
		const browser = await outputBrowser(config);
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = await browser.listObjects({
				bucket: config.inputBucket,
				prefix: config.outputPrefixRoot === undefined ? "" : prefix,
				limit: 1000,
				recursive: true,
				...(cursor ? { cursor } : {}),
			});
			for (const o of page.objects) {
				keys.add(o.key);
			}
			cursor = page.nextCursor;
			pages++;
		} while (cursor && pages < 20);
		browser.dispose?.();
	} catch {
		// An unlistable bucket resolves nothing, and the typed-source refusal then stands with
		// its own message. Better than pretending an asset is there.
	}
	return {
		total: keys.size,
		resolve: (declared) => {
			for (const candidate of [`${prefix}${declared}`, declared]) {
				if (keys.has(candidate)) {
					return candidate;
				}
			}
			return undefined;
		},
	};
}

/** Read one object's text out of the output bucket. */
export async function readOutputText(
	config: RunnerConfig,
	key: string,
	via?: { browser: OutputBrowserT; bucket: string },
): Promise<string> {
	const browser = via?.browser ?? (await outputBrowser(config));
	const bucket = via?.bucket ?? config.outputBucket;
	if (!browser.getObject) {
		throw new Error(
			`the ${config.s3CredentialLabel} driver cannot stream objects, so a live playlist cannot be read`,
		);
	}
	// A live playlist is small. A bounded read rather than an unbounded one, because the
	// wrong key here would otherwise pull a media segment into memory — and the range is
	// generous enough that a 54,000-element DVR manifest still fits.
	const stream = await browser.getObject({
		bucket,
		key,
		range: { start: 0, end: 8 * 1024 * 1024 },
	});
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.from(chunk as Uint8Array));
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** List the output prefix through the live storage collector. */
export async function listOutput(
	config: RunnerConfig,
	prefix: string,
	via?: { browser: OutputBrowserT; bucket: string },
): Promise<{ key: string; size?: number }[]> {
	/**
	 * Paginated, per C6 — and this one is not theoretical.
	 *
	 * A single page of 100 meant that once a muxing prefix passed 100 objects, both samples
	 * returned exactly 100, `advanced` saw `100 → 100`, and `live:segments` FAILed on a
	 * perfectly healthy channel. The runner deliberately never cleans output, so the prefix
	 * accumulates across nightly runs and crosses 100 within a couple of weeks (review
	 * catch). Bounded so a runaway prefix cannot hang the run, and the bound is REPORTED
	 * rather than silently truncating a count the engine then compares.
	 */
	const browser = via?.browser ?? (await outputBrowser(config));
	const bucket = via?.bucket ?? config.outputBucket;
	return listLiveOutputObjects(browser, bucket, prefix);
}
