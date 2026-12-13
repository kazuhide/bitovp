import {
	createPerTitleQcKeyMatcher,
	hasPerTitleDirectoryVariable,
	perTitleVariantFromPath,
} from "@bitovp/core";
import {
	type BrowserCredential,
	createBrowserForCredential,
} from "@bitovp/storage";
import { z } from "zod";
import type { ResolvedCredential } from "../orchestrator/executor";

/**
 * Per-title QC-mirror key resolution (P4 fix; over-counting fix).
 *
 * STANDARD renditions need no resolution here: the compiler's `qc/<key>.mp4`
 * mirror  lands at a LITERAL path (no placeholders), so `buildKeyMatcher` returns
 * null and `resolveDistortedKeys` hands back that one key verbatim — no listing,
 * no wildcard, nothing to over-count. For PER-TITLE renditions the muxing output
 * path carries `{height}`/`{bitrate}`/`{uuid}` placeholders (constraint C4); the
 * mirror inherits them, so `enumerateQcTargets` produces a path with LITERAL
 * `{…}` segments while Bitmovin wrote the file at the RESOLVED path — and
 * per-title writes one mirror per rung. The runner can't predict those values,
 * so it lists the bucket under the placeholder-free prefix and matches the real
 * key(s) by expanding only the encoder's directory variables.
 *
 * SCOPE GUARANTEE (over-counting fix, per-title only): the template can match
 * multiple runs' rungs written under that prefix — a re-run,
 * or a different job pointed at the same output base, leaves stale mirrors there
 * that the regex would happily score too. Bitmovin exposes no resolved per-rung
 * path for a per-title muxing (the muxing list/get returns the TEMPLATE; the
 * muxing "information" endpoint returns codec/track metadata, no path), so there
 * is no definitive resolved-paths source to scope by id in a legacy listing.
 * This also applies to a fixed-resolution or literal mirror. We scope by time:
 * `resolveDistortedKeys` takes a `modifiedSince` lower bound (this
 * encoding's createdAt) and drops any matched object written BEFORE it — a prior
 * run's mirrors were written earlier, and a re-run-as-new gets a later createdAt,
 * so the old job's files fall outside the window. Honest about its limits: it is
 * a time window, not an identity match (documented at the call site). Unresolved
 * templates historically kept matches without timestamps. For a literal key,
 * require positive evidence of a write inside the window.
 */

/** A resolved distorted object: its real key + a per-title rung discriminator. */
export type ResolvedDistorted = { key: string; variant?: string };

type KeyMatcher = {
	/** List prefix: the leading path before the first placeholder segment. */
	prefix: string;
	/** True when an actual object key matches the template's shape. */
	matches: (key: string) => boolean;
	/** The resolved value(s) of the placeholder segment(s), for the result row. */
	variant: (key: string) => string | undefined;
};

/** The directory before the first actual encoder variable is literal, even
 * when an uploaded filename contains braces or regular expression syntax. */
export function buildKeyMatcher(template: string): KeyMatcher | null {
	const segments = template.split("/");
	const placeholderIdx = segments.flatMap((segment, index) =>
		hasPerTitleDirectoryVariable(segment) ? [index] : [],
	);
	const firstPlaceholder = placeholderIdx[0];
	if (firstPlaceholder === undefined) return null;
	const prefix =
		firstPlaceholder > 0
			? `${segments.slice(0, firstPlaceholder).join("/")}/`
			: "";
	const match = createPerTitleQcKeyMatcher(template);
	return {
		prefix,
		matches: (key) => {
			const result = match(key);
			if (result === "UNVERIFIED")
				throw new Error("Could not verify Per-Title QC object path");
			return result === "MATCH";
		},
		variant: (key) => perTitleVariantFromPath(key, template),
	};
}

/** One listed object: its key plus the write time the scope filter reads. */
export type ListedObject = { key: string; lastModified?: string };

/**
 * Lists objects (key + lastModified) under a prefix — injectable so tests run
 * without storage. Carries `lastModified` so `resolveDistortedKeys` can drop
 * mirrors a PRIOR run wrote (the over-counting scope filter); a previous
 * signature returned bare keys, which discarded the write time.
 */
export type KeyLister = (args: {
	credential: ResolvedCredential;
	bucket: string;
	prefix: string;
}) => Promise<ListedObject[]>;

/** Page cap; a per-title qc/ tree is tiny, so hitting it means something is off. */
const MAX_LIST_PAGES = 2000;

/**
 * Default lister: pages browser.listObjects RECURSIVELY (no `/` delimiter) under
 * the prefix, so the per-title `…/<rung>/qc/<key>.mp4` objects nested below the
 * placeholder-free prefix actually come back (a delimited list would only return
 * the rung folders as prefixes). Throws if the page cap is hit while more pages
 * remain — a silent truncation would score a SUBSET of rungs.
 */
export const defaultKeyLister: KeyLister = async (args) => {
	const browser = createBrowserForCredential({
		provider: args.credential.provider as BrowserCredential["provider"],
		config: args.credential.config,
		secret: args.credential.secret,
	});
	try {
		const objects: ListedObject[] = [];
		let cursor: string | undefined;
		let exhausted = false;
		for (let page = 0; page < MAX_LIST_PAGES; page++) {
			const res = await browser.listObjects({
				bucket: args.bucket,
				prefix: args.prefix,
				cursor,
				limit: 100,
				recursive: true,
			});
			for (const o of res.objects) {
				// Carry lastModified through (it was discarded before) so the scope
				// filter in resolveDistortedKeys can exclude a prior run's mirrors.
				objects.push({ key: o.key, lastModified: o.lastModified });
			}
			if (!res.nextCursor) {
				exhausted = true;
				break;
			}
			cursor = res.nextCursor;
		}
		if (!exhausted) {
			throw new Error(
				`qc-mirror listing under "${args.prefix}" exceeded ${MAX_LIST_PAGES} pages — too many objects to scan`,
			);
		}
		return objects;
	} finally {
		browser.dispose?.();
	}
};

/**
 * A literal STANDARD output is read directly. A Per-Title mirror can also
 * become literal when its dimensions are fixed or the operator specified a
 * literal override. Its rendition may have been omitted, so require a listing
 * of that exact key and a valid timestamp at or after this run's lower bound.
 * Unresolved legacy templates keep their existing missing-timestamp policy.
 */
export async function resolveDistortedKeys(
	lister: KeyLister,
	credential: ResolvedCredential,
	bucket: string,
	template: string,
	modifiedSince?: string,
	population?: "PER_TITLE",
): Promise<ResolvedDistorted[]> {
	const matcher = buildKeyMatcher(template);
	if (!matcher && population !== "PER_TITLE") return [{ key: template }];
	const timestamp = z.iso.datetime({ offset: true });
	const floor =
		modifiedSince === undefined ? undefined : Date.parse(modifiedSince);
	if (
		!matcher &&
		(!timestamp.safeParse(modifiedSince).success || !Number.isFinite(floor))
	)
		throw new Error(
			"Per-Title QC mirror lookup requires a valid encoding time",
		);
	const prefix = matcher?.prefix ?? template;
	const objects = await lister({ credential, bucket, prefix });
	const inScope = (o: ListedObject): boolean => {
		if (floor === undefined) return true;
		if (o.lastModified === undefined) return matcher !== null;
		if (!matcher && !timestamp.safeParse(o.lastModified).success) return false;
		return Date.parse(o.lastModified) >= floor;
	};
	const matched = objects
		.filter((o) => (matcher ? matcher.matches(o.key) : o.key === template))
		.filter(inScope)
		.sort((a, b) => a.key.localeCompare(b.key))
		.map((o) => ({ key: o.key, variant: matcher?.variant(o.key) }));
	if (matched.length === 0) {
		throw new Error(
			`per-title qc mirror: no object under "${prefix}" matched the template "${template}"${
				modifiedSince ? ` and was written at/after ${modifiedSince}` : ""
			} — the encoding did not write the mirror (or wrote it elsewhere)`,
		);
	}
	return matched;
}
