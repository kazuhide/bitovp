import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EncodingPlan, ExpectedArtefacts } from "@bitovp/core";
import { encodingPlanSchema, mapDestinationPaths } from "@bitovp/core";
import type { S3RoleVerificationBinding } from "./s3-verification-storage";

/** Where one provider family's io gets repointed. */
export type RepointTarget = {
	/**
	 * Separate credentials per DIRECTION, because they are separate rows.
	 *
	 * The first version used the output credential for input io too, on the reasoning that "one
	 * credential id can only be one row". That was a shortcut, not a reason: `verify-akamai-input`
	 * and `verify-akamai-output` are two registered credentials with their own key pairs, and
	 * handing Bitmovin the output pair to READ the input bucket is not what an operator would
	 * configure. Whether it is the cause of the 404 is unproven — but shipping a knowingly wrong
	 * pairing while investigating that 404 makes the investigation worthless.
	 */
	inputCredentialId: string;
	outputCredentialId: string;
	inputBucket: string;
	outputBucket: string;
};

/**
 * What a DRY RUN counts as "this plan produces something" (E2E 2026-08-14,
 * I-05): delivery muxings + manifests + QC mirrors. The mirrors term exists
 * because a `qc.only` plan legitimately compiles to zero of the first two —
 * counting only those misjudged vmaf-only-h264 as "NO expected artefacts".
 */
export function dryRunArtefactCount(expected: ExpectedArtefacts): number {
	return (
		expected.muxings.length +
		expected.manifests.length +
		(expected.qc?.mirrorRenditionKeys.length ?? 0)
	);
}

/**
 * Customer use-case number for a verification scenario. The colocated data
 * file is an executable runner input, not documentation. Its numbers are
 * stable run labels; add a mapping for each new scenario rather than
 * renumbering existing ones. Missing file or unmapped scenario → "uc00" — a
 * VISIBLE unmapped marker, never a throw (naming must not fail a run).
 */
let ucMapCache: Record<string, number> | undefined;
export function ucNameFor(scenario: string): string {
	if (ucMapCache === undefined) {
		try {
			ucMapCache = JSON.parse(
				readFileSync(
					join(import.meta.dirname, "data/fixture-to-uc.json"),
					"utf8",
				),
			) as Record<string, number>;
		} catch {
			ucMapCache = {};
		}
	}
	const no = ucMapCache[scenario];
	return `uc${String(no ?? 0).padStart(2, "0")}-${scenario}`;
}

export function rewriteForRun(
	plan: EncodingPlan,
	options: {
		credentialId: string;
		inputBucket: string;
		outputBucket: string;
		sourceObject: string;
		prefix: string;
		bitmovinAccountId?: string;
		/**
		 * The GenericS3 family's target, when one is registered.
		 *
		 * Absent means "no Akamai/OCI credential" — the io then stays as authored and the
		 * capability gate reports it, which is the honest outcome.
		 */
		genericS3?: RepointTarget;
		s3RoleBinding?: S3RoleVerificationBinding;
		/** The source object in the GenericS3 input bucket, when the plan reads from one. */
		genericS3SourceObject?: string;
		/** UC-numbered job name (uc{NN}-{scenario}); overrides the fixture name. */
		jobName?: string;
		/**
		 * The GCS family's target, when a `verify-gcs-*` credential is registered.
		 *
		 *  harness follow-up (found by the 2026-08-23 billed run):
		 * multi-output-s3-gcs's GCS MIRROR output kept the
		 * fixture's placeholder credential and failed its real run with `Storage credential no
		 * longer exists` — the exact "product-shaped message for a harness omission" this file's
		 * GenericS3 comment PREDICTED would hit GCS. Absent means no GCS credential is registered,
		 * and the GCS io then stays as authored and is gated by its capability.
		 */
		gcs?: RepointTarget;
		/**
		 * Declared asset path → the key that actually exists, or `undefined`.
		 *
		 * Injected rather than looked up here, so this function stays pure and testable; the runner
		 * builds it from ONE recursive listing of the input bucket.
		 */
		resolveAsset?: (declaredPath: string) => string | undefined;
		/**
		 * Override `qc.model` on any plan that measures VMAF.
		 *
		 * The corpus's one VMAF fixture OMITS `qc.model`, so it takes the schema
		 * default — now `vmaf_v1.0.16_3d0h`, a file-only VMAF v1 model (ledger
		 * #104). The un-overridden run therefore exercises `model=path=`, and
		 * this override's remaining use is the opposite one: pinning a BUILT-IN
		 * (`--vmaf-model vmaf_v0.6.1`) to reach `model=version=` without forking
		 * a fixture. review-234 I3 caught this comment still claiming the
		 * reverse — the sentence stopped being true in the same commit that
		 * changed the default, today, not months ago.
		 */
		vmafModel?: string;
	},
): EncodingPlan {
	const next = structuredClone(plan) as unknown as Record<string, unknown>;

	// Only when the plan already measures VMAF: adding `qc` to a plan that has
	// none would change what the scenario verifies.
	if (options.vmafModel) {
		const qc = next.qc as Record<string, unknown> | undefined;
		if (qc && qc.vmaf === true) {
			qc.model = options.vmafModel;
		}
	}

	/**
	 * S3-KIND ONLY. Repointing everything at the S3 credential broke C10.
	 *
	 * `generic-s3-akamai-io` failed its real run with `step "input:main" needs an
	 * Akamai/OCI/GenericS3 credential but got provider "AWS_S3"` — because this loop
	 * overwrote its GenericS3 credential with the S3 one. The same would happen to the GCS
	 * and Azure scenarios the moment their capabilities are satisfied, so the fix is not
	 * "special-case Akamai": a rewrite may only repoint a credential at one of the SAME
	 * provider family. Anything else stays as authored and is gated by its capability.
	 *
	 * Found by the first real corpus run. No fixture test could: every runner test asserts
	 * the credential WAS replaced, which is exactly the wrong assertion for these kinds.
	 */
	/**
	 * One repoint target per PROVIDER FAMILY, because a family with no target must stay as
	 * authored.
	 *
	 * The S3-only rule above fixed a real C10 violation but left the other half undone:
	 * `generic-s3-akamai-io` kept the fixture's PLACEHOLDER credential id and failed its next
	 * real run with `Storage credential no longer exists` — another product-shaped message for a
	 * harness omission. The Akamai credentials were registered the whole time
	 * (`verify-akamai-input (…)` / `verify-akamai-output (…)`); nothing pointed the scenario at
	 * them.
	 *
	 * Akamai Object Storage IS GenericS3 with V4 signing (C10), so GENERIC_S3 io repoints to an
	 * `AKAMAI_OBJECT_STORAGE` credential and its own buckets — never to the S3 ones, which is
	 * the mistake that started this.
	 */
	const family = (kind: string): RepointTarget | undefined => {
		if (kind === "S3") {
			// One S3 credential covers both directions for this harness; the shape still carries
			// them separately so no family is special-cased.
			return {
				inputCredentialId: options.credentialId,
				outputCredentialId: options.credentialId,
				inputBucket: options.inputBucket,
				outputBucket: options.outputBucket,
			};
		}
		if (kind === "S3_ROLE_BASED") {
			const binding = options.s3RoleBinding;
			if (!binding)
				throw new Error(
					"S3 role verification requires a configured role and separate S3 observer",
				);
			return {
				inputCredentialId: binding.roleCredentialId,
				outputCredentialId: binding.roleCredentialId,
				inputBucket: binding.inputBucket,
				outputBucket: binding.outputBucket,
			};
		}
		if (kind === "GENERIC_S3") {
			return options.genericS3;
		}
		if (kind === "GCS") {
			return options.gcs;
		}
		return undefined;
	};
	const repoint = (
		io: { kind: string; [k: string]: unknown },
		which: "inputBucket" | "outputBucket",
	): void => {
		const target = family(io.kind);
		const credentialFor =
			which === "inputBucket" ? "inputCredentialId" : "outputCredentialId";
		if (!target) {
			// No registered credential of this family: leave it exactly as authored, so the
			// capability gate is what reports it rather than a confusing runtime error.
			return;
		}
		if ("credentialId" in io) {
			io.credentialId = target[credentialFor];
		}
		if ("bucket" in io) {
			io.bucket = target[which];
		}
		if ("container" in io) {
			io.container = target[which];
		}
	};
	for (const input of next.inputs as { kind: string; [k: string]: unknown }[]) {
		repoint(input, "inputBucket");
	}
	for (const output of next.outputs as {
		kind: string;
		[k: string]: unknown;
	}[]) {
		repoint(output, "outputBucket");
	}

	/**
	 * Every source object becomes the one asset we know the shape of — and this now REFUSES
	 * rather than trusting that preflight got there first.
	 *
	 * The previous version of this comment said a scenario needing distinct sources "is gated
	 * by preflight, so it never reaches here with the wrong asset". That was a promise, not a
	 * mechanism, and it was false: preflight matched only literal placeholder spellings, so
	 * REAL-VOD-4 collapsed five Dolby masters and two WebVTT sidecars into an H.264 `.mov`,
	 * billed for seven encodings that could not succeed, and reported each as a product FAIL.
	 *
	 * A gate somewhere else cannot be relied on by the code that depends on it. So the
	 * substitution that is unsound is refused HERE, where it would happen — an exception costs
	 * one INVALID row, and the alternative costs encoder minutes and a wrong verdict.
	 */
	/**
	 * Which source object THIS plan reads, chosen by the provider it reads FROM.
	 *
	 * Each provider's input bucket holds its own mezzanine; one global object was a wrong model
	 * that cost a whole round of misdiagnosis. Falls back to the S3 object when no GenericS3
	 * source is configured, so an install with only S3 behaves exactly as before.
	 */
	const readsGenericS3 = (next.inputs as { kind: string }[]).some(
		(io) => io.kind === "GENERIC_S3",
	);
	const sourceObjectForRun =
		readsGenericS3 && options.genericS3SourceObject
			? options.genericS3SourceObject
			: options.sourceObject;

	const fileStreams = (next.fileStreams ?? []) as {
		key?: string;
		fileType?: string;
	}[];
	/**
	 * A typed source is RESOLVED to its real asset when one exists, and refused otherwise.
	 *
	 * The refusal was right — pointing a WEBVTT stream at an H.264 `.mov` submits an encoding that
	 * cannot succeed — but it was the whole answer, and it should not have been. The fixtures
	 * declare real paths and the bucket has them one prefix down, so the honest first move is to
	 * LOOK. `resolveAsset` returns the key that exists, or `undefined`, and only then does the
	 * refusal stand.
	 */
	for (const stream of fileStreams.filter(
		(x) => typeof x.fileType === "string",
	)) {
		const declared = (stream as { inputPath?: unknown }).inputPath;
		const resolved =
			typeof declared === "string"
				? options.resolveAsset?.(declared)
				: undefined;
		if (!resolved) {
			throw new Error(
				`refusing to rewrite: fileStream "${stream.key}" declares fileType ${stream.fileType} and no asset for "${typeof declared === "string" ? declared : "(no path)"}" is in the input bucket — pointing it at ${options.sourceObject} would submit an encoding that cannot succeed (needs TYPED_SOURCE_ASSETS)`,
			);
		}
		(stream as { inputPath?: unknown }).inputPath = resolved;
	}
	const dolbyStreams = (next.dolbyStreams ?? []) as unknown[];
	const hdr10PlusStreams = (next.hdr10PlusStreams ?? []) as unknown[];
	if (hdr10PlusStreams.length > 0) {
		throw new Error(
			"refusing to rewrite: HDR10+ requires its declared HDR10 video and matching JSON metadata (needs HDR10_ASSET and TYPED_SOURCE_ASSETS)",
		);
	}
	if (dolbyStreams.length > 0) {
		throw new Error(
			`refusing to rewrite: the plan has ${dolbyStreams.length} dolbyStream(s), whose masters and sidecars ${options.sourceObject} cannot stand in for — this scenario needs DOLBY_ASSETS`,
		);
	}
	for (const key of ["ingest", "fileStreams", "dolbyStreams"] as const) {
		for (const stream of (next[key] ?? []) as Record<string, unknown>[]) {
			// A typed stream was resolved above to a real asset; collapsing it now would undo that
			// and hand the encoder the mezzanine again.
			if (typeof stream.fileType === "string") {
				continue;
			}
			// All THREE source fields. A review found `sourcesOf` was reading only
			// `inputPath`, and fixing that immediately exposed this: the rewrite left
			// `videoInputPath` and `metadataInputPath` pointing at the original DV
			// mezzanine and metadata sidecar, so a Dolby scenario would have been
			// submitted still reading `<REDACTED_DV_MEZZANINE>.mxf` from a bucket the run
			// never staged — the "verify the wrong place" hazard this function's own doc
			// comment warns about, caught by a corpus-wide assertion rather than by luck.
			for (const field of [
				"inputPath",
				"videoInputPath",
				"metadataInputPath",
			] as const) {
				if (typeof stream[field] === "string") {
					stream[field] = sourceObjectForRun;
				}
			}
		}
	}

	if (options.bitmovinAccountId) {
		const bitmovin = next.bitmovin as Record<string, unknown>;
		bitmovin.accountId = options.bitmovinAccountId;
	}
	// Test-job naming (owner item 3, 2026-08-23): fixture display names were
	// mixed-case and inconsistent in the Bitmovin console. The caller passes
	// the UC-numbered form (uc{NN}-{scenario}, lowercase, from the use-case
	// table's fixture map); absent (unit tests, unmapped) falls back to the
	// fixture name so nothing breaks silently.
	next.name = `${options.jobName ?? plan.name} [verify ${options.prefix.split("/").at(-3) ?? ""}]`;
	// Destinations move under the run namespace, keeping their internal structure so
	// per-rendition folders, {uuid}/{bitrate} placeholders and qc/ suffixes survive.
	// Expressed over the shared structural walk (review-284 N1): the hand-listed
	// five-array loop this replaces was blind to any destination site off its list.
	return encodingPlanSchema.parse(
		mapDestinationPaths(
			next,
			(path) => `${options.prefix}${path.replace(/^\/+/, "")}`,
		),
	);
}

export type RewriteOptions = Parameters<typeof rewriteForRun>[1];

/**
 * What a scenario's verdict is a verdict OF — independent of the run that
 * produced it .
 *
 * The real rewrite embeds the run id twice: in the job name and in every
 * destination path (`verify/<runId>/<scenario>/…`). A run never reuses an id,
 * so a digest of the real rewrite could never equal a prior run's, and
 * `--resume-from` — whose whole purpose is to not re-spend on an unchanged
 * scenario — honoured nothing. This digest is taken over the SAME rewrite
 * (credentials, buckets, source, repoints, VMAF model, asset resolution) under
 * a placeholder run id, so it changes when anything that changes the encoding
 * changes, and only then.
 */
export function planIdentitySha256(
	plan: EncodingPlan,
	options: RewriteOptions,
	scenario: string,
): string {
	const canonical = rewriteForRun(plan, {
		...options,
		// Only the final run and scenario components are replaced. The scoped
		// destination is part of the evidence identity.
		prefix: `${options.prefix.split("/").slice(0, -3).join("/")}/RUN/${scenario}/`,
	});
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
