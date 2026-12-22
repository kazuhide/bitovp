import { providersForIoKind } from "../credentials/io-kind-providers";
import type { CredentialProviderId } from "../credentials/schemas";
import { CREDENTIAL_PROVIDER_BROWSABLE } from "../credentials/schemas";
import {
	hasOutputVariable,
	hasPerTitleDirectoryVariable,
} from "../live/filename-language";
import { collectDestinationPaths } from "./destinations";
import { outputFileCollisions } from "./output-file-collisions";
import { planHasPerTitle } from "./per-title-results";
import { checkRetiredEncodingOptions } from "./retired-options";
import {
	type EncodingPlan,
	encodingPlanSchema,
	planInputSchema,
} from "./schema";
import { rebaseDestinations } from "./template-instantiate";

/**
 * Watch-folder plan instantiation  — pure.
 *
 * A rule's FULL_PLAN preset is the job TEMPLATE; this module turns it into
 * a submittable plan for one discovered object:
 *   1. the single input's bucket/credential become the rule's (the watched
 *      bucket IS the input), and every ingest path pointing at that input
 *      becomes the discovered key;
 *   2. every destination path is REBASED under the rendered
 *      outputPrefixTemplate — the preset's internal layout (video/360p …)
 *      survives beneath a per-object prefix, which is the hot-folder idiom;
 *   3. name = the object's basename; labels = rule labels + watch:<rule>.
 *
 * The exactly-one-input rule is checked HERE and at rule save (PR3's
 * validator calls watchTemplateIssues): a multi-input preset has no
 * unambiguous substitution target, and guessing would encode the wrong
 * source (design §4's "exactly one substitutable input").
 */

export type WatchTemplateIssue = {
	code:
		| "NOT_A_PLAN"
		| "PLAN_RETIRED_AUDIO_CODEC"
		| "PLAN_RETIRED_OUTPUT"
		| "INPUT_COUNT"
		| "NO_INGEST"
		| "HDR10_PLUS_SIDECAR"
		| "CAPTION_SOURCE"
		| "VERIFIED_AUDIO_SOURCE"
		| "UNSUPPORTED_SOURCE"
		| "OUTPUT_PATH"
		| "WATCH_RULE_CYCLE"
		| "SELF_INTERSECTION"
		| "INPUT_KIND"
		| "CREDENTIAL_PROVIDER";
	reason?: "PER_TITLE_VARIABLE";
	message: string;
};

// A provider or URL layer may normalize dot segments, encoded separators or
// a backslash. Never rely on the literal prefix check for such a path.
function safeWatchPath(path: string) {
	return (
		!/^[a-z][a-z0-9+.-]*:|[\p{Cc}\\?#]|%(?:00|25|2e|2f|5c)/iu.test(path) &&
		path.split("/").every((segment) => segment !== "." && segment !== "..")
	);
}

function outputPathIssue(): WatchTemplateIssue {
	return {
		code: "OUTPUT_PATH",
		message:
			"Watch outputs must stay under the per-object prefix. Use relative paths without traversal or encoded separators.",
	};
}

export function hasUnsafeWatchOutput(plan: EncodingPlan) {
	// A destination is a directory. The encoder also appends filenames,
	// segment patterns and child playlists from the surrounding plan.
	const directories = [
		...collectDestinationPaths(plan),
		plan.qc?.mirrorPath ?? "",
	];
	if (directories.some((path) => !safeWatchPath(path))) return true;
	const files = [
		...plan.muxings,
		...plan.manifests,
		...plan.thumbnails,
		...plan.sprites,
		...plan.renditions,
		...plan.renditions.flatMap((r) => (r.hlsMedia ? [r.hlsMedia] : [])),
		plan.aiSceneAnalysis?.assetDescription ?? {},
	];
	const names = new Set([
		"filename",
		"pattern",
		"spriteName",
		"vttName",
		"segmentNaming",
		"segmentNamingTemplate",
		"initSegmentName",
		"initSegmentNameTemplate",
		"manifestName",
		"serverManifestName",
		"clientManifestName",
		"audioMediaUri",
		"audioGroupId",
		"uri",
		"hlsVariantLabel",
		"groupId",
	]);
	return files.some((file) =>
		Object.entries(file).some(
			([key, value]) =>
				names.has(key) &&
				typeof value === "string" &&
				(value.startsWith("/") || !safeWatchPath(value)),
		),
	);
}

/**
 * The rendered output is a directory. Its child paths always follow a slash.
 * Never apply this transformation to the raw object listing prefix.
 */
function asDir(prefix: string): string {
	const trimmed = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
	return trimmed === "" ? "" : `${trimmed}/`;
}

/**
 * The fixed head of a token template — everything before the first `{`.
 *
 * `outputPrefixTemplate` must carry `{basename}` or `{uuid}`, so its tail is
 * unknowable at save time. The head is not: every rendering of the template
 * starts with it, which is enough to decide overlap in both directions.
 */
function literalHead(template: string): string {
	const brace = template.indexOf("{");
	// A token can finish a path segment, e.g. in{basename}/.
	return (brace === -1 ? template : template.slice(0, brace))
		.replace(/\/{2,}/g, "/")
		.replace(/^\//, "");
}

/**
 * Would this rule's OWN outputs land where it is watching?

 *
 * Nothing rejected a rule whose preset writes back into the watched
 * credential+bucket+prefix. The sweep enumerates that prefix recursively, so
 * the encoder's own outputs are discovered as new source objects, encoded, and
 * their outputs discovered in turn. `outputPrefixTemplate` requires a
 * uniquifying token, so each generation gets a FRESH prefix and nothing
 * overwrites — the loop does not converge, it multiplies, and every generation
 * is billable. `maxConcurrentJobs` bounds the rate, not the total.
 *
 * The check is deliberately conservative in both directions: an output head
 * under the watched prefix is an overlap, and a watched prefix under the output
 * head is one too, because the template's unknown tail can render into it
 * (rule prefix `out/x/`, template `out/{basename}/` → `out/x/…` is reachable).
 * An extension allowlist is NOT accepted as a defence: the common hot-folder
 * setup watches `mp4` and produces `mp4`.
 *
 * Outputs with no bucket/container of their own (SFTP, Akamai NetStorage — the
 * credential IS the location) match on credential alone; in practice a watch
 * rule's credential is an object-storage one, so that arm rarely fires.
 */
export type WatchOutputOverride = {
	outputCredentialId?: string | null;
	outputBucket?: string | null;
	outputBasePrefix?: string | null;
	outputAzureAccountName?: string | null;
	outputCredential?: { provider: string } | null;
};

type WatchedStorage = WatchOutputOverride & {
	credentialId: string;
	bucket: string;
	prefix: string;
	azureAccountName?: string | null;
	azureOutputAccounts?: ReadonlyMap<string, string>;
};

// Preserve every output key and therefore every muxing/manifest binding. Never
// let a missing snapshot silently fall back to a template's destination.
function bindDestinations(
	plan: EncodingPlan,
	rule: WatchOutputOverride,
): EncodingPlan | null {
	if (!rule.outputCredentialId && !rule.outputBucket) return plan;
	const { outputCredentialId: credentialId, outputBucket: bucket } = rule;
	if (!credentialId || !bucket) return null;
	const provider = rule.outputCredential?.provider;
	const kind =
		provider === "AWS_S3"
			? "S3"
			: provider === "AWS_S3_ROLE_BASED"
				? "S3_ROLE_BASED"
				: provider === "GCS_SERVICE_ACCOUNT"
					? "GCS_SERVICE_ACCOUNT"
					: provider === "GCS_HMAC"
						? "GCS"
						: provider === "AZURE_BLOB"
							? "AZURE"
							: [
										"OCI_OBJECT_STORAGE",
										"AKAMAI_OBJECT_STORAGE",
										"GENERIC_S3",
									].includes(provider ?? "")
								? "GENERIC_S3"
								: null;
	if (!kind || (kind === "AZURE" && !rule.outputAzureAccountName)) return null;
	const parsed = encodingPlanSchema.safeParse({
		...plan,
		outputs: plan.outputs.map(({ key, name }) => ({
			key,
			name,
			credentialId,
			kind,
			...(kind === "AZURE"
				? {
						container: bucket,
						expectedAccountName: rule.outputAzureAccountName,
					}
				: { bucket }),
		})),
	});
	return parsed.success ? parsed.data : null;
}

function watchDestinationTemplate(
	rule: WatchOutputOverride & { outputPrefixTemplate: string },
) {
	return (
		asDir(rule.outputBasePrefix ?? "") +
		rule.outputPrefixTemplate.replace(/^\/+/, "")
	);
}

/** Approve the worker's resolved output bindings without exposing a preset body. */
export function watchReplayDestinations(
	presetBody: unknown,
	rule: WatchOutputOverride & { outputPrefixTemplate: string },
) {
	const parsed = encodingPlanSchema.safeParse(presetBody);
	if (!parsed.success) return null;
	const plan = bindDestinations(parsed.data, rule);
	if (!plan?.outputs.length) return null;
	// A credential ID alone can point at a different storage host tomorrow.
	// Replay requires a bucket in a global namespace or the Azure account
	// pin that the worker enforces. This also applies to every mirror.
	for (const output of plan.outputs) {
		switch (output.kind) {
			case "S3":
			case "S3_ROLE_BASED":
			case "GCS":
			case "GCS_SERVICE_ACCOUNT":
				break;
			case "AZURE":
				if (!output.expectedAccountName) return null;
				break;
			default:
				return null;
		}
	}
	return plan.outputs.map((output) => ({
		key: output.key,
		kind: output.kind,
		credentialId: output.credentialId,
		...("bucket" in output && { bucket: output.bucket }),
		...(output.kind === "AZURE" && {
			container: output.container,
			expectedAccountName: output.expectedAccountName,
		}),
		prefixTemplate: watchDestinationTemplate(rule),
	}));
}

function invalidDestination(): WatchTemplateIssue {
	return {
		code: "CREDENTIAL_PROVIDER",
		message: "Choose an available output storage location.",
	};
}

export type WatchGraphRule = WatchedStorage & {
	id: string;
	presetBody: unknown;
	outputPrefixTemplate: string;
};

/** Detect multi-rule cycles even across credentials for the same bucket. */
export function watchRuleGraphCycleIssues(
	rules: readonly WatchGraphRule[],
): WatchTemplateIssue[] {
	const nodes = rules.flatMap((rule) => {
		const parsed = encodingPlanSchema.safeParse(rule.presetBody);
		if (!parsed.success) return [];
		const plan = bindDestinations(parsed.data, rule);
		return plan
			? [{ rule, plan, head: literalHead(watchDestinationTemplate(rule)) }]
			: [];
	});
	const edges = nodes.map(({ rule, plan, head }) =>
		nodes.flatMap(({ rule: other, plan: source }, index) => {
			if (other.id === rule.id) return [];
			const intersection = watchOutputIntersectionIssues(
				{ ...plan, inputs: source.inputs },
				{ ...other, azureOutputAccounts: rule.azureOutputAccounts },
				head,
			);
			return intersection.some((issue) => issue.code === "SELF_INTERSECTION")
				? [index]
				: [];
		}),
	);
	const incoming = edges.map(() => 0);
	for (const children of edges)
		for (const child of children) incoming[child] = (incoming[child] ?? 0) + 1;
	const pending = incoming.flatMap((count, index) =>
		count === 0 ? [index] : [],
	);
	for (const index of pending) {
		for (const child of edges[index] ?? []) {
			incoming[child] = (incoming[child] ?? 0) - 1;
			if (incoming[child] === 0) pending.push(child);
		}
	}
	return pending.length === nodes.length
		? []
		: [
				{
					code: "WATCH_RULE_CYCLE",
					message:
						"These watch folders send output back to a watched input. Choose a separate output bucket or folder.",
				},
			];
}

export function watchSelfIntersectionIssues(
	presetBody: unknown,
	rule: WatchedStorage & { outputPrefixTemplate: string },
): WatchTemplateIssue[] {
	const parsed = encodingPlanSchema.safeParse(presetBody);
	if (!parsed.success) {
		// NOT_A_PLAN is watchTemplateIssues' to report; do not double-report.
		return [];
	}
	const plan = bindDestinations(parsed.data, rule);
	if (!plan) return [invalidDestination()];
	const template = watchDestinationTemplate(rule);
	if (
		!safeWatchPath(template) ||
		!safeWatchPath(rule.outputPrefixTemplate) ||
		/[{}]/.test(rule.outputBasePrefix ?? "")
	)
		return [outputPathIssue()];
	if (hasInjectedDirectoryToken(plan, template.replace(TEMPLATE_TOKEN, "-")))
		return [watchTokenIssue()];
	const issues = watchOutputIntersectionIssues(
		plan,
		rule,
		literalHead(template),
	);
	if (issues.length) return issues;
	return watchOutputIssues({
		...plan,
		outputs: boundWatchOutputs(plan, rule),
	});
}

// This runs only after validating the supplied pins. New credentials can
// resolve to the same account even when the preset's output keys differ.
function boundWatchOutputs(plan: EncodingPlan, rule: WatchedStorage) {
	return plan.outputs.map((output) => {
		if (output.kind !== "AZURE" || output.expectedAccountName) return output;
		const expectedAccountName = rule.azureOutputAccounts?.get(
			output.credentialId,
		);
		return expectedAccountName ? { ...output, expectedAccountName } : output;
	});
}

function watchOutputIssues(plan: EncodingPlan): WatchTemplateIssue[] {
	return outputFileCollisions(plan)
		.filter((issue) => issue.level === "error")
		.map(({ message }) => ({ code: "OUTPUT_PATH", message }));
}

// The watch prefix is always literal. A recognized variable here could let
// the provider expand part of an uploaded object's name into another job.
function hasInjectedDirectoryToken(plan: EncodingPlan, prefix: string) {
	return hasPerTitleDirectoryVariable(prefix) && planHasPerTitle(plan);
}

function watchTokenIssue(): WatchTemplateIssue {
	return {
		code: "OUTPUT_PATH",
		reason: "PER_TITLE_VARIABLE",
		message:
			"A watched Per-Title output prefix cannot include an encoder variable. Use a generated job ID in the prefix.",
	};
}

// GCS has two authentication methods, as does S3. A generic S3 endpoint can
// alias a native bucket, so keep the same-name guard when either side uses it.
function namespace(kind: string) {
	switch (kind) {
		case "S3":
		case "S3_ROLE_BASED":
			return "s3";
		case "GCS":
		case "GCS_SERVICE_ACCOUNT":
			return "gcs";
		case "AZURE":
			return "azure";
		default:
			return undefined;
	}
}

function watchOutputIntersectionIssues(
	plan: EncodingPlan,
	rule: WatchedStorage,
	head: string,
): WatchTemplateIssue[] {
	// LIST uses the literal prefix (e.g. "out" also selects "outtakes/").
	// Event rules already store their folder's trailing slash.
	const watched = rule.prefix;
	const overlaps = head.startsWith(watched) || watched.startsWith(head);
	const source = namespace(plan.inputs[0]?.kind ?? "");
	const issues: WatchTemplateIssue[] = [];
	const accounts: WatchTemplateIssue[] = [];
	const input = plan.inputs[0];
	if (
		input?.kind === "AZURE" &&
		input.expectedAccountName &&
		input.expectedAccountName !== rule.azureAccountName
	) {
		accounts.push({
			code: "CREDENTIAL_PROVIDER",
			message:
				"The watched Azure input must match the storage account pinned by its preset.",
		});
	}
	for (const output of plan.outputs) {
		// Bind every Azure destination, including fan-out mirrors. Cross-cloud
		// and disjoint-prefix jobs still need the account held through dispatch.
		if (output.kind === "AZURE") {
			const account = rule.azureOutputAccounts?.get(output.credentialId);
			if (
				!account ||
				!/^[a-z0-9]{3,24}$/.test(account) ||
				(output.expectedAccountName &&
					output.expectedAccountName !== account) ||
				(output.credentialId === rule.credentialId &&
					account !== rule.azureAccountName)
			) {
				accounts.push({
					code: "CREDENTIAL_PROVIDER",
					message: `Azure output "${output.key}" needs a resolved storage account matching its credential and preset.`,
				});
			}
		}
		if (!overlaps) continue;
		const target = namespace(output.kind);
		if (source && target && source !== target) continue;
		if ("bucket" in output) {
			if (source === "azure" || output.bucket !== rule.bucket) continue;
		} else if (output.kind === "AZURE") {
			if (source !== "azure" || output.container !== rule.bucket) continue;
			// Two vault entries can address one account. Only distinct, pinned
			// accounts prove that identically named containers are independent.
			const destination = rule.azureOutputAccounts?.get(output.credentialId);
			if (
				destination &&
				rule.azureAccountName &&
				destination !== rule.azureAccountName &&
				output.credentialId !== rule.credentialId
			)
				continue;
		} else if (output.credentialId !== rule.credentialId) {
			continue;
		}
		issues.push({
			code: "SELF_INTERSECTION",
			message: `Output "${output.key}" writes to the same storage this rule watches (${rule.bucket}/${watched || "<whole bucket>"}), so every encode's own output would be discovered as a new source and encoded again — an unbounded, billable loop. Point the preset's output at a different bucket or prefix.`,
		});
	}
	return issues.length ? issues : accounts;
}

/** Each event mode must support a strong object identity check via HEAD. */
export function watchEventTriggerFor(provider?: string) {
	switch (provider) {
		case "AWS_S3":
			return "AWS_S3_EVENT";
		case "GCS_SERVICE_ACCOUNT":
			return "GCS_PUBSUB";
		case "AZURE_BLOB":
			return "AZURE_EVENT_GRID";
		default:
			return null;
	}
}

function watchInputLocation(kind: string, bucket: string) {
	return kind === "AZURE" ? { container: bucket } : { bucket };
}

/**
 * Can substitution actually TARGET this input kind?
 *
 * Each input must accept the same location fields used when rendering a plan.
 * Azure uses a container. HTTPS and Akamai have no bucket or container field.
 *
 * DERIVED from the schema rather than listed: a new input kind classifies
 * itself, and one whose shape changes reclassifies itself. A hand-written
 * allowlist here would be a second place to forget.
 */
export function isWatchSubstitutableInputKind(kind: string): boolean {
	return planInputSchema.safeParse({
		key: "probe",
		kind,
		credentialId: "00000000-0000-4000-8000-000000000000",
		...watchInputLocation(kind, "probe-bucket"),
		name: "probe",
	}).success;
}

/** What a watch rule brings to the template, for the compatibility checks. */
export type WatchRuleBinding = {
	/**
	 * Provider of the rule's credential; omit when it cannot be resolved.
	 *
	 * Typed as the union rather than `string`: a caller typo ("AWS_s3") would
	 * otherwise be indistinguishable from a genuine mismatch and would
	 * manufacture a refusal.
	 */
	credentialProvider?: CredentialProviderId;
};

/** Structural pre-checks a preset must pass to serve as a watch template. */
export function watchTemplateIssues(
	presetBody: unknown,
	binding: WatchRuleBinding = {},
): WatchTemplateIssue[] {
	const parsed = encodingPlanSchema.safeParse(presetBody);
	if (!parsed.success) {
		return [
			{
				code: "NOT_A_PLAN",
				message: "Preset body is not a valid encoding plan",
			},
		];
	}
	const issues: WatchTemplateIssue[] = [];
	if (parsed.data.inputs.length !== 1) {
		issues.push({
			code: "INPUT_COUNT",
			message: `Watch templates need exactly ONE input (found ${parsed.data.inputs.length}) — substitution has no unambiguous target otherwise`,
		});
	}
	const plan = parsed.data;
	// Legacy plans remain readable, but rebinding the input never changes the
	// output provider or audio codec. Reject them before a rule claims a file.
	for (const { code, message } of checkRetiredEncodingOptions(plan)) {
		if (!issues.some((issue) => issue.message === message))
			issues.push({
				code:
					code === "PLAN_RETIRED_OUTPUT" || code === "PLAN_RETIRED_AUDIO_CODEC"
						? code
						: "NOT_A_PLAN",
				message,
			});
	}
	// Substitution only covers media ingest and captions embedded in that
	// same object. Moving the storage input would leave the other paths
	// pointing at old assets in the watched location.
	if (
		(plan.inputs.length === 1 &&
			plan.ingest.some(
				(stream) =>
					stream.inputKey !== plan.inputs[0]?.key ||
					stream.inputPath !== plan.ingest[0]?.inputPath,
			)) ||
		plan.inputTimelinePreparation ||
		plan.fileStreams.length ||
		plan.dolbyStreams.length ||
		plan.filters.some((filter) => "inputKey" in filter) ||
		plan.renditions.some((r) => "burnInSrt" in r && r.burnInSrt) ||
		plan.supplements?.some((item) => "inputKey" in item) ||
		plan.manifests.some(
			(manifest) =>
				(manifest.kind === "HLS" &&
					manifest.detailed?.additionalMedia?.some(
						(media) => media.type === "VTT",
					)) ||
				(manifest.kind === "DASH" &&
					manifest.detailed?.additionalRepresentations?.some(
						(media) => media.type === "VTT",
					)),
		)
	) {
		issues.push({
			code: "UNSUPPORTED_SOURCE",
			message:
				"Watch discovery can replace one media object and its embedded captions. Submit templates with fixed, prepared or additional sources as VOD jobs.",
		});
	}
	if (hasUnsafeWatchOutput(plan)) issues.push(outputPathIssue());
	if (parsed.data.hdr10PlusStreams.length) {
		issues.push({
			code: "HDR10_PLUS_SIDECAR",
			message:
				"Watch discovery supplies a single object. Submit HDR10+ video and its matching metadata JSON together in a VOD job.",
		});
	}
	if (parsed.data.renditions.some((r) => r.codec === "AUDIO_PASSTHROUGH")) {
		issues.push({
			code: "VERIFIED_AUDIO_SOURCE",
			message:
				"Audio copy requires an inspection of the exact discovered object. Use a VOD file job.",
		});
	}
	if (
		parsed.data.captionStreams.some(
			(caption) =>
				!parsed.data.ingest.some(
					(stream) =>
						stream.inputKey === caption.inputKey &&
						stream.inputPath === caption.inputPath,
				),
		)
	) {
		issues.push({
			code: "CAPTION_SOURCE",
			message:
				"Watch discovery supplies one object. Embedded captions must be extracted from the same media object as an ingest stream.",
		});
	}
	if (parsed.data.ingest.length === 0) {
		issues.push({
			code: "NO_INGEST",
			message: "Watch templates need at least one ingest stream",
		});
	}
	const soleInput =
		parsed.data.inputs.length === 1 ? parsed.data.inputs[0] : undefined;
	if (soleInput) {
		const allowed = providersForIoKind(soleInput.kind);
		if (!isWatchSubstitutableInputKind(soleInput.kind)) {
			const usable = planInputSchema.options
				.map((o) => o.shape.kind.value)
				.filter(isWatchSubstitutableInputKind);
			issues.push({
				code: "INPUT_KIND",
				message: `Watch templates cannot use an input of kind ${soleInput.kind} — this kind has no replaceable bucket or container. Use ${usable.join(", ")}`,
			});
		} else if (
			allowed &&
			!allowed.some((provider) => CREDENTIAL_PROVIDER_BROWSABLE[provider])
		) {
			issues.push({
				code: "INPUT_KIND",
				message: `Watch templates require an input that the storage browser can list. Use a browsable input instead of ${soleInput.kind}.`,
			});
		} else if (binding.credentialProvider !== undefined) {
			// Only when the caller RESOLVED a provider. An unknown capability
			// must not manufacture a refusal — the same rule the deployment
			// profile's provider half follows.
			// NOT `?? []`: core returns undefined for "I do not know this kind",
			// and coercing that to an empty list turns it into "no provider is
			// allowed" — manufacturing exactly the refusal the paragraph above
			// forbids. Unreachable today (all four substitutable kinds are in
			// the table) and it bites the moment a kind is added to the schema
			// but not the table, which is the case the doctrine exists for.
			if (
				allowed !== undefined &&
				!allowed.includes(binding.credentialProvider)
			) {
				issues.push({
					code: "CREDENTIAL_PROVIDER",
					message: `A ${binding.credentialProvider} credential cannot back a ${soleInput.kind} input — the object would be claimed and then fail when the worker maps the credential. Expected ${allowed.join(" or ")}`,
				});
			}
		}
	}
	return issues;
}

/**
 * Lowercased extension of an object key ("" when none) — THE allowlist
 * comparison, shared by the sweep's scan and the re-arm route so the two
 * can never drift (review-87b C-2: a re-arm that recomputed extensions
 * differently laundered SKIPPED sidecar files into paid encodings).
 */
export function watchObjectExtension(key: string): string {
	const file = key.split("/").pop() ?? key;
	const dot = file.lastIndexOf(".");
	return dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
}

const TEMPLATE_TOKEN = /\{(basename|ext|date|uuid|rule)\}/g;

/** Render {basename} {ext} {date} {uuid} {rule}; unknown tokens are LEFT. */
export function renderWatchOutputPrefix(
	template: string,
	ctx: {
		objectKey: string;
		ruleName: string;
		now: Date;
		uuid: string;
	},
): string {
	const file = ctx.objectKey.split("/").pop() ?? ctx.objectKey;
	const dot = file.lastIndexOf(".");
	const basename = dot > 0 ? file.slice(0, dot) : file;
	const ext = dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
	const date = ctx.now.toISOString().slice(0, 10);
	const values: Record<string, string> = {
		basename,
		ext,
		date,
		uuid: ctx.uuid,
		rule: ctx.ruleName,
	};
	return template
		.replace(TEMPLATE_TOKEN, (_, token: string) => values[token] ?? "")
		.replace(/\/{2,}/g, "/")
		.replace(/^\//, "")
		.replace(/\/$/, "");
}

export type InstantiateWatchPlanInput = {
	presetBody: unknown;
	objectKey: string;
	rule: WatchedStorage & {
		name: string;
		outputPrefixTemplate: string;
		labels: string[];
		/**
		 * Provider of the rule's credential, when the caller can resolve it.
		 *
		 * The save routes always can, so this is the worker's BACKSTOP: without
		 * it the sweep re-checks the template but not the credential, and the
		 * save-time guard is then load-bearing on its own. It is safe today only
		 * because provider happens to be immutable in the credential routes —
		 * a property of a different module, which is the kind of coupling that
		 * quietly stops holding .
		 */
		credentialProvider?: CredentialProviderId;
	};
	now: Date;
	uuid: string;
};

export type InstantiateWatchPlanResult =
	| { ok: true; plan: EncodingPlan; outputPrefix: string }
	| { ok: false; issues: WatchTemplateIssue[] };

export function instantiateWatchPlan(
	input: InstantiateWatchPlanInput,
): InstantiateWatchPlanResult {
	const issues = watchTemplateIssues(input.presetBody, {
		credentialProvider: input.rule.credentialProvider,
	});
	if (issues.length > 0) {
		return { ok: false, issues };
	}
	const template = bindDestinations(
		encodingPlanSchema.parse(input.presetBody),
		input.rule,
	);
	if (!template) return { ok: false, issues: [invalidDestination()] };
	if (/[{}]/.test(input.rule.outputBasePrefix ?? ""))
		return { ok: false, issues: [outputPathIssue()] };
	const soleInput = template.inputs[0];
	if (!soleInput) {
		// watchTemplateIssues guarantees one input; belt for the type.
		return {
			ok: false,
			issues: [{ code: "INPUT_COUNT", message: "No input" }],
		};
	}
	if (soleInput.kind === "AZURE" && !input.rule.azureAccountName) {
		return {
			ok: false,
			issues: [
				{
					code: "CREDENTIAL_PROVIDER",
					message: "The Azure watch rule has no bound storage account.",
				},
			],
		};
	}
	const outputPrefix = renderWatchOutputPrefix(
		watchDestinationTemplate(input.rule),
		{
			objectKey: input.objectKey,
			ruleName: input.rule.name,
			now: input.now,
			uuid: input.uuid,
		},
	);
	if (!outputPrefix || !safeWatchPath(outputPrefix))
		return { ok: false, issues: [outputPathIssue()] };
	if (hasInjectedDirectoryToken(template, outputPrefix))
		return { ok: false, issues: [watchTokenIssue()] };
	const outputIssues = watchOutputIntersectionIssues(
		template,
		input.rule,
		asDir(outputPrefix),
	);
	if (outputIssues.length > 0) return { ok: false, issues: outputIssues };
	// A literal source name such as "clip{height}" can resemble a
	// provider template. Check the original destinations too, so the
	// rendered prefix cannot hide two writes to the same object.
	if (hasOutputVariable(outputPrefix)) {
		const collisions = watchOutputIssues({
			...template,
			outputs: boundWatchOutputs(template, input.rule),
		});
		if (collisions.length) return { ok: false, issues: collisions };
	}
	const file = input.objectKey.split("/").pop() ?? input.objectKey;
	const rebased = rebaseDestinations(
		template,
		outputPrefix,
	) as unknown as EncodingPlan;
	// The compiler derives QC mirror files from this optional override
	// instead of a destination object, so the structural rebase misses it.
	if (rebased.qc?.mirrorPath !== undefined)
		rebased.qc.mirrorPath = `${outputPrefix}/${rebased.qc.mirrorPath.replace(/^\/+/, "")}`;
	const candidate = {
		...rebased,
		name: file,
		bitmovin: {
			...rebased.bitmovin,
			// Encoding.labels (statistics grouping) AND — via the submit
			// pipeline's row copy — the jobs list's ?label= filter: the
			// design's "watch:<name> gives per-rule job views for free".
			labels: [
				...new Set([
					...(template.bitmovin.labels ?? []),
					...(input.rule.labels ?? []),
					`watch:${input.rule.name}`,
				]),
			],
		},
		inputs: [
			{
				...soleInput,
				...watchInputLocation(soleInput.kind, input.rule.bucket),
				credentialId: input.rule.credentialId,
				...(soleInput.kind === "AZURE"
					? { expectedAccountName: input.rule.azureAccountName }
					: {}),
			},
		],
		outputs: boundWatchOutputs(rebased, input.rule),
		captionStreams: template.captionStreams.map((caption) => ({
			...caption,
			inputPath: input.objectKey,
		})),
		ingest: template.ingest.map((stream) =>
			stream.inputKey === soleInput.key
				? { ...stream, inputPath: input.objectKey }
				: stream,
		),
	};
	// Re-parse: the instantiated plan must satisfy the SAME schema any
	// wizard-authored plan does — substitution cannot mint an unparseable
	// plan without failing loudly here.
	const parsed = encodingPlanSchema.safeParse(candidate);
	if (!parsed.success) {
		return {
			ok: false,
			issues: [
				{
					code: "NOT_A_PLAN",
					message: `Instantiated plan failed to parse: ${parsed.error.issues[0]?.message ?? "unknown"}`,
				},
			],
		};
	}
	const collisions = watchOutputIssues(parsed.data);
	if (collisions.length) return { ok: false, issues: collisions };
	return { ok: true, plan: parsed.data, outputPrefix };
}
