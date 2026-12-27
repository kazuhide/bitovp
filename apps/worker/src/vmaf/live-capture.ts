import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	beforeLiveAdmission,
	eligibleLiveSegment,
	type LiveCaptureTarget,
	type LiveChannelPlan,
	newestContiguousRun,
	vmafSourceFor,
} from "@bitovp/core";
import {
	type BrowserCredential,
	createBrowserForCredential,
	type ObjectStorageBrowser,
	type StorageObject,
} from "@bitovp/storage";
import {
	initSegmentCandidates,
	segmentNamePattern,
} from "../bitmovin/filename-template";
import type { ResolvedCredential } from "../orchestrator/executor";

import { captureManifestBounds } from "./live-capture-manifest";
import {
	type CaptureCoverage,
	type CapturedObject,
	type CaptureProbe,
	type CaptureTiming,
	measurePresentation,
	sealCaptureTiming,
} from "./live-capture-timing";
import {
	type FrozenObject,
	freezeObject,
	verifyCurrent,
} from "./live-capture-version";

export { segmentNamePattern } from "../bitmovin/filename-template";
export { liveAlignmentGrid, liveCaptureMask } from "./live-capture-timing";

/**
 * Live segment capture (P4-PR6b). Reconstructs the "distorted" clip for a
 * pseudo-live VMAF run from the live encoder's OUTPUT segments — there is no
 * `qc/<key>.mp4` mirror for live, only the HLS/DASH segments the encoder keeps
 * writing. The capture window is the most-recent `windowSeconds` of segments
 * (the DVR/timeshift tail), discovered by listing the rendition's segment
 * prefix and filtering by object `lastModified`.
 *
 * STORAGE DEPENDENCY. This needs `listObjects` (recursive, paginated — the
 * default browser list uses a "/" delimiter and returns folders, so we list
 * RECURSIVELY here by paging Contents under the prefix) plus `getObject`. Both
 * exist on every browser the factory returns — the S3 family, GCS AND Azure;
 * other providers fail loud. That sentence used to read "S3-family + GCS (the
 * only providers the feeder + VMAF download already require)", which was an
 * accurate description of the world on the day it was written: this file
 * landed 2026-06-18 and `createAzureBrowser` did not exist until 2026-08-06.
 * Seven weeks made it stale, and it read as a capability limit rather than a
 * date — it is why AZURE was left out of the gate this file sits behind.
 * The browser is injected
 * via `makeBrowser` so the worker test can fake the whole listing.
 *
 * CONCAT STRATEGY mirrors the container:
 * - fMP4: the init segment (`init.mp4`) followed by the ordered `.m4s` media
 * fragments, BYTE-concatenated into one `.mp4` — that is the fMP4 contract
 * (a player does exactly this). The first cut handed init + fragments to
 * ffmpeg's concat DEMUXER as a list, which opens every entry as a
 * standalone container: a bare `.m4s` has no `moov`, so each fragment fails
 * with "trun track id unknown, no tfhd was found" and the clip decodes to
 * ZERO frames. That is the paid audit's Live A/E result
 * while every
 * segment was individually probe-able; reproduced locally on 2026-08-28
 * against a 75-frame testsrc (concat demuxer: cannot open segment_0.m4s;
 * byte-concat: 75/75 frames).
 * - TS: MPEG-TS segments are self-framing and legally byte-concatenate, so we
 * stream them into a single.ts in order (no init).
 * The worker then probes/decodes the concatenated clip for signatures + libvmaf.
 */

/** A discovered segment: storage key + parsed sequence number + mtime. */
export type DiscoveredSegment = {
	key: string;
	/** %number% value parsed from the name (for deterministic ordering). */
	number: number;
	lastModified?: string;
};

/**
 * How the captured window was chosen . "window" is the real DVR
 * tail `[now − windowSeconds, now]` by mtime; the two tail modes are the
 * fallbacks the old code took silently — named here so a result can say
 * which frames it scored and why.
 */
export type CaptureSelectionMode =
	| "window"
	| "tail-no-mtimes"
	| "tail-empty-window";

export type CaptureSelection = {
	/** Set only after the full ladder has been captured. */
	timing?: CaptureTiming;
	mode: CaptureSelectionMode;
	/** The bounds applied (ISO-8601), present in "window" mode. */
	from?: string;
	to?: string;
	/** True when the selected segments' numbers are consecutive. */
	contiguous: boolean;
	segmentCount: number;
	/** In-window segments left out because a gap separated them from the newest run. */
	droppedForGap: number;
	/**
	 * Listed segments whose mtime lies AFTER the sealed `now` — a storage clock
	 * running ahead of the worker shifts the window older by that skew; this
	 * count makes it visible (0 in the tail modes).
	 */
	droppedAfterNow: number;
};

/** What `selectWindowSegments` answers: the segments and how they were chosen. */
export type WindowSelection = {
	uncertainSequence?: boolean;
	segments: DiscoveredSegment[];
	selection: CaptureSelection;
};

function isContiguous(sorted: DiscoveredSegment[]): boolean {
	for (let i = 1; i < sorted.length; i++) {
		if (
			(sorted[i] as DiscoveredSegment).number !==
			(sorted[i - 1] as DiscoveredSegment).number + 1
		) {
			return false;
		}
	}
	return true;
}

export type CaptureBrowserFactory = (
	credential: ResolvedCredential,
) => ObjectStorageBrowser;

/** Default browser factory — the same mapping the VMAF download uses. */
export const defaultCaptureBrowserFactory: CaptureBrowserFactory = (
	credential,
) =>
	createBrowserForCredential(
		{
			provider: credential.provider as BrowserCredential["provider"],
			config: credential.config,
			secret: credential.secret,
		},
		{ requireCredentialEndpoint: true },
	);

/** Muxing paths are relative to the storage root, with optional outer slashes. */
function directoryPrefix(path: string): string {
	const trimmed = path.replace(/^\/+|\/+$/g, "");
	return trimmed ? `${trimmed}/` : "";
}

/** Only this container's own files; another container may use a child folder. */
function ownFilename(key: string, prefix: string): string | undefined {
	if (!key.startsWith(prefix)) return undefined;
	const name = key.slice(prefix.length);
	return name && !/[\\/]/.test(name) ? name : undefined;
}

/**
 * Recursively lists every object under `prefix` (no delimiter — the default
 * browser list collapses folders; for capture we want the leaf segment
 * objects). Paginates with the cursor (C6: limit ≤ 100, always paginate).
 */
export async function listAllUnderPrefix(
	browser: ObjectStorageBrowser,
	bucket: string,
	prefix: string,
	signal?: AbortSignal,
): Promise<StorageObject[]> {
	/**
	 * SCOPE the prefix to a directory before listing .
	 *
	 * `segmentPrefix` is the muxing destination path verbatim, so it does not
	 * end in "/". Without a delimiter that makes it a plain string prefix, and
	 * `out/v1080` then also matches `out/v1080p/...` — a DIFFERENT rendition of
	 * the same ladder. `selectWindowSegments` cannot separate them: it matches
	 * basenames against `segmentNaming`, and every rung shares one template. So
	 * two renditions' segments interleave into one concatenated clip and are
	 * scored as one.
	 *
	 * That is worse than the bug this function just fixed. Before the recursion
	 * flag the same topology failed LOUDLY ("no segments"); after it, and
	 * without this line, it returns a wrong VMAF number and says nothing — the
	 * exact trade this repo refused on  (routing a kind through so
	 * the failure changes shape rather than going away). Review caught it in
	 * the same round that confirmed the recursion fix.
	 *
	 * An empty prefix stays empty: "" means the whole container, and turning it
	 * into "/" would silently scope to a root directory that does not exist.
	 * `destinationSchema.path` has no `min(1)`, so "" is reachable.
	 */
	const scoped = directoryPrefix(prefix);
	const all: StorageObject[] = [];
	let cursor: string | undefined;
	// Guard against a pathological unbounded listing (a huge DVR window); the
	// most-recent window is what we keep anyway, but we must terminate.
	//
	// 2000 × 100 = 200k objects, comfortably above a DVR tail (3h at 6s ≈ 1800
	// segments per rendition). The hazard is not the number, it is the SILENCE:
	// keys come back lexicographically, so hitting the cap drops the LAST ones
	// — which for time-ordered segment names are the most recent, i.e. exactly
	// the tail this function exists to find.  recorded that a
	// truncated listing should say so rather than return a quietly short list;
	//  (paid audit MODERATE-15) decides what the caller does with a
	// partial window: nothing. A window this function could not finish
	// listing is not a window, and a VMAF over a guessed tail is the false
	// green this pipeline exists to refuse — so the cap THROWS, by name.
	const MAX_PAGES = 2000;
	for (let page = 0; page < MAX_PAGES; page++) {
		signal?.throwIfAborted();
		const res = await browser.listObjects({
			includeEtag: true,
			...(signal ? { signal } : {}),
			bucket,
			prefix: scoped,
			cursor,
			limit: 100,
			// REQUIRED, and its absence made this function return nothing at all
			// against any real browser . Both drivers apply a "/"
			// delimiter unless asked not to — `s3.ts:110` sets
			// `Delimiter: input.recursive ? undefined : "/"`, `azure.ts:96`
			// branches to `listBlobsFlat` only when it is set. `segmentPrefix` is
			// the muxing destination path with NO trailing slash
			// (`live-targets.ts:116` takes `destination.path` verbatim), so every
			// `<prefix>/seg-N.ts` collapsed into a CommonPrefix and `objects` came
			// back EMPTY. The docblock above already said "no delimiter"; the call
			// did not implement it.
			//
			// Invisible because the test double ignored its input entirely and
			// replayed canned pages, and because its one prefix ("a/") carried a
			// trailing slash the real caller never has.
			recursive: true,
		});
		all.push(...res.objects);
		if (!res.nextCursor) {
			return all;
		}
		cursor = res.nextCursor;
	}
	throw new Error(
		`live capture listing under "${scoped}" was truncated at ${MAX_PAGES * 100} objects — the window would be a partial guess, so this rendition is not scored (narrow the prefix or clean the DVR tail; ledger #213)`,
	);
}

/** The worker cannot infer an airing from a sequence number or a later tail. */
type AttemptWindow = {
	runStartedAt: number;
	connectedAt: number;
};

/**
 * Discovers the segments to capture for ONE rendition: lists the prefix,
 * keeps the objects whose basename matches the segment template, parses each
 * one's sequence number, then selects the MOST-RECENT window. Selection is by
 * `lastModified` when present (the true DVR tail), falling back to the highest
 * sequence numbers when storage omits mtimes (e.g. some S3-compatible stores).
 *
 * `windowSeconds` × an assumed segment cadence is NOT used to count segments;
 * instead the window is taken as [now − windowSeconds, now] over lastModified
 * — BOTH bounds (: an object written after the sealed `now` is not
 * part of the sealed window), and only the newest CONTIGUOUS run by sequence
 * number (a gap means a missing segment, and a clip concatenated across it
 * would score a jump the encoder never emitted). With no mtimes we
 * approximate by keeping the last `fallbackCount` segments. Every path names
 * itself in `selection` so the result can say what it scored.
 */
export function selectWindowSegments(
	objects: StorageObject[],
	target: LiveCaptureTarget,
	opts: {
		windowSeconds: number;
		now: number;
		fallbackCount: number;
		attempt?: AttemptWindow;
	},
): WindowSelection {
	const pattern = segmentNamePattern(
		target.segmentNaming,
		target.segmentNamingIsTemplate === true,
	);
	const prefix = directoryPrefix(target.segmentPrefix);
	const matched: DiscoveredSegment[] = [];
	for (const obj of objects) {
		const name = ownFilename(obj.key, prefix);
		if (!name) continue;
		const m = pattern.exec(name);
		if (!m) {
			continue;
		}
		const number = Number.parseInt(m[1] as string, 10);
		if (!Number.isSafeInteger(number)) {
			continue;
		}
		matched.push({ key: obj.key, number, lastModified: obj.lastModified });
	}
	// Order by sequence number (the playback order) — stable regardless of how
	// the store returned the list.
	matched.sort((a, b) => a.number - b.number);

	const haveMtimes = matched.some((s) => s.lastModified);
	if (haveMtimes) {
		const cutoff = Math.max(
			opts.now - opts.windowSeconds * 1000,
			opts.attempt?.connectedAt ?? -Infinity,
		);
		const mtimeOf = (s: { lastModified?: string }): number =>
			s.lastModified ? Date.parse(s.lastModified) : Number.NaN;
		const recent = matched.filter((s) => {
			const t = mtimeOf(s);
			if (!Number.isFinite(t) || t < cutoff) return false;
			if (!opts.attempt) return t <= opts.now;
			return eligibleLiveSegment(t, {
				now: opts.now,
				windowSeconds: opts.windowSeconds,
				connectedAt: opts.attempt.connectedAt,
				segmentLengthSec: target.segmentLengthSec,
			});
		});
		const droppedAfterNow = matched.filter((s) => {
			const t = mtimeOf(s);
			return Number.isFinite(t) && t > opts.now;
		}).length;
		// If the window caught nothing (clock skew / a paused encoder), fall back
		// to the tail so a capture still has frames to align.
		if (recent.length > 0) {
			const run = newestContiguousRun(recent);
			return {
				segments: run,
				...(matched.some(
					(segment, index) =>
						!Number.isFinite(mtimeOf(segment)) ||
						segment.number === matched[index - 1]?.number ||
						(index > 0 &&
							mtimeOf(segment) <
								mtimeOf(matched[index - 1] as DiscoveredSegment)),
				)
					? { uncertainSequence: true }
					: {}),
				selection: {
					mode: "window",
					from: new Date(cutoff).toISOString(),
					to: new Date(opts.now).toISOString(),
					contiguous: true,
					segmentCount: run.length,
					droppedForGap: recent.length - run.length,
					droppedAfterNow,
				},
			};
		}
	}
	if (opts.attempt)
		throw Error(
			"Live capture found no dated segments within the admitted push attempt",
		);
	const tail = matched.slice(Math.max(0, matched.length - opts.fallbackCount));
	return {
		segments: tail,
		selection: {
			mode: haveMtimes ? "tail-empty-window" : "tail-no-mtimes",
			contiguous: isContiguous(tail),
			segmentCount: tail.length,
			droppedForGap: 0,
			droppedAfterNow: 0,
		},
	};
}

/**
 * Downloads a single object to a local path, streaming via getObject. Mirrors
 * the VMAF download's failure discipline (destroy both ends + remove the
 * partial). Throws when the provider cannot stream.
 */
async function downloadObject(
	browser: ObjectStorageBrowser,
	bucket: string,
	object: FrozenObject,
	destPath: string,
): Promise<number> {
	if (!browser.getObject) {
		throw new Error(
			"live capture needs a download-capable storage credential (the S3 family, GCS or Azure — `vmafSourceFor` in core holds the authoritative set) for the output segments",
		);
	}
	const stream = await browser.getObject({
		bucket,
		key: object.key,
		...object.pinned,
	});
	const sink = createWriteStream(destPath);
	try {
		await pipeline(stream, sink);
		if (object.pinned && sink.bytesWritten !== object.pinned.expectSize)
			throw Error("Live capture object length changed during transfer");
		return sink.bytesWritten;
	} catch (err) {
		(stream as { destroy?(error?: Error): void }).destroy?.();
		sink.destroy();
		await rm(destPath, { force: true }).catch(() => {});
		throw err;
	}
}

/** Result of capturing one rendition's window. */
export type CapturedClip = {
	/** Transient decoded [start,end) pairs, discarded once all clocks are known. */
	decodedIntervals?: Float64Array;
	/** Known coverage still constrains alignment on a reference-only ladder. */
	alignmentWindow?: { start: number; end: number };
	bucket: string;
	objects: CapturedObject[];
	/**
	 * Local path to ONE playable clip: init + fragments byte-concatenated
	 * (`.mp4`) or the TS segments byte-concatenated (`.ts`). A plain `-i` for
	 * ffmpeg either way — never a concat-demuxer list .
	 */
	clipPath: string;
	container: "FMP4" | "TS";
	/** Ordered local segment paths (init first for fMP4); for cleanup. */
	localPaths: string[];
	/** How many media segments (excludes the init) made it into the clip. */
	segmentCount: number;
	/**
	 * Ordered STORAGE keys byte-concatenated into the clip — the fMP4 init first
	 * when there is one, then the media segments in sequence order. The distorted
	 * side's provenance: a live score is over N
	 * objects assembled at read time, so "which object" is a list, not a key.
	 */
	keys: string[];
	/**
	 * SHA-256 of the ASSEMBLED clip — the exact bytes ffmpeg decodes, not a
	 * per-segment digest. Taken from the concatenation as it is written, so it
	 * costs no second pass over the file.
	 */
	sha256: string;
	/** Byte length of the assembled clip. */
	bytes: number;
	/** How the window was chosen  — recorded on the result. */
	selection: CaptureSelection & { timing: CaptureTiming };
};

export type CaptureDeps = {
	resolveCredential(credentialId: string): Promise<ResolvedCredential>;
	makeBrowser?: CaptureBrowserFactory;
	probe?: CaptureProbe;
	signal?: AbortSignal;
};

type CaptureRequest = {
	deps: CaptureDeps;
	jobDir: string;
	windowSeconds: number;
	now: number;
	requestedAt?: string;
	attempt?: AttemptWindow;
	fallbackCount: number;
};

type FrozenRendition = {
	target: LiveCaptureTarget;
	browser: ObjectStorageBrowser;
	bucket: string;
	objects: FrozenObject[];
	selection: CapturedClip["selection"];
};

async function freezeRendition(
	args: CaptureRequest,
	target: LiveCaptureTarget,
	browser: ObjectStorageBrowser,
	bucket: string,
): Promise<FrozenRendition> {
	const startedAt = new Date().toISOString();
	const prefix = directoryPrefix(target.segmentPrefix);
	const listed = (
		await listAllUnderPrefix(browser, bucket, prefix, args.deps.signal)
	).filter((item) => ownFilename(item.key, prefix));
	const { segments, selection, uncertainSequence } = selectWindowSegments(
		listed,
		target,
		args,
	);
	if (!segments.length)
		throw Error(
			`live capture found no segments under "${target.segmentPrefix}" for rendition ${target.renditionKey}`,
		);
	const wanted: { key: string; number?: number }[] = [...segments];
	if (target.kind === "FMP4") {
		const candidates = target.initSegmentNameTemplate
			? initSegmentCandidates(
					listed.map((item) => item.key),
					undefined,
					target.initSegmentNameTemplate,
				)
			: target.initSegmentName
				? [joinKey(prefix, target.initSegmentName)]
				: [];
		if (candidates.length !== 1 || !candidates[0])
			throw Error(
				`live capture ${target.kind} init segment requires exactly one match; found ${candidates.length}`,
			);
		wanted.unshift({ key: candidates[0] });
	}
	const byKey = new Map(listed.map((item) => [item.key, item]));
	// A paginated listing can straddle a rewrite. A last-wins lookup could
	// otherwise pin a different row than the one admitted by its write time.
	if (args.attempt && byKey.size !== listed.length)
		throw Error(
			"Live capture found a repeated object key across listing pages",
		);
	const objects: FrozenObject[] = [];
	const reasons: string[] = [];
	if (uncertainSequence) reasons.push("capture-ambiguous-sequence");
	let versionVerified = true;
	for (const { key, number } of wanted) {
		args.deps.signal?.throwIfAborted();
		const entry = byKey.get(key);
		const frozen = await freezeObject(
			browser,
			bucket,
			entry,
			key,
			number,
			!!args.attempt,
		);
		if (!frozen.pinned || !entry?.etag) versionVerified = false;
		if (number === undefined) {
			const initTime = Date.parse(frozen.lastModified ?? "");
			const firstTime = Date.parse(segments[0]?.lastModified ?? "");
			// An encoder may write init before the first media arrives, but
			// an older airing's init or a later replacement is never valid.
			if (
				args.attempt &&
				(!(initTime >= args.attempt.runStartedAt) ||
					!beforeLiveAdmission(initTime, args.now) ||
					initTime > firstTime)
			)
				throw Error(
					"Live capture initialization falls outside the admitted airing",
				);
			if (!Number.isFinite(initTime)) reasons.push("capture-init-time-unknown");
			else if (initTime > args.now || initTime > firstTime)
				reasons.push("capture-late-init");
		}
		objects.push(frozen);
	}
	return {
		target,
		browser,
		bucket,
		objects,
		selection: {
			...selection,
			timing: {
				requestedAt: args.requestedAt,
				startedAt,
				completedAt: startedAt,
				versionVerified,
				commonDurationSec: 0,
				retainedShare: 0,
				comparable: false,
				disjoint: false,
				reasons,
			},
		},
	};
}

async function downloadRendition(
	args: CaptureRequest,
	frozen: FrozenRendition,
	keepParts: boolean,
): Promise<CapturedClip> {
	const { target, browser, bucket, selection } = frozen;
	const prefix = `cap-${target.renditionKey}`;
	const fmp4 = target.kind === "FMP4";
	const objects: CapturedObject[] = [];
	const parts: string[] = [];
	let part = 0;
	for (const object of frozen.objects) {
		args.deps.signal?.throwIfAborted();
		const suffix =
			object.number === undefined
				? "init.mp4"
				: `${part++}.${fmp4 ? "m4s" : "ts"}`;
		const path = join(args.jobDir, `${prefix}-${suffix}`);
		const bytes = await downloadObject(browser, bucket, object, path);
		parts.push(path);
		objects.push({
			key: object.key,
			number: object.number,
			...object.pinned?.expect,
			lastModified: object.lastModified,
			bytes,
			fetchedAt: new Date().toISOString(),
		});
	}
	selection.timing.completedAt = new Date().toISOString();
	const localPaths = keepParts ? [...parts] : [];
	// ONE clip, bytes appended in order — the fMP4 contract and the TS one.
	const clipPath = join(args.jobDir, `${prefix}.${fmp4 ? "mp4" : "ts"}`);
	const sink = createWriteStream(clipPath);
	localPaths.push(clipPath);
	/**
	 * The clip's digest rides one concatenation pipeline: a second pass over a
	 * two-minute multi-rendition capture would double the disk read for a value
	 * the bytes are already streaming past. Hashing the ASSEMBLED clip — not
	 * each segment — is deliberate: the clip is what ffmpeg decodes and what
	 * the score is of, and a per-segment list could not detect a mis-ordered
	 * or half-written concatenation.
	 */
	const hash = createHash("sha256");
	let bytes = 0;
	const tap = new Transform({
		transform(chunk, _enc, done) {
			hash.update(chunk);
			bytes += chunk.length;
			done(null, chunk);
		},
	});
	// Reusing one sink across per-part pipelines retains their listeners.
	// A single pipeline preserves byte order/backpressure and owns completion.
	await pipeline(
		async function* ({ signal }: { signal?: AbortSignal } = {}) {
			for (const part of parts) {
				// Downstream failure must also abort the currently open file read.
				yield* createReadStream(part, { signal });
			}
		},
		tap,
		sink,
	);
	if (!keepParts)
		await Promise.all(parts.map((path) => rm(path, { force: true })));
	return {
		bucket,
		objects,
		clipPath,
		container: fmp4 ? "FMP4" : "TS",
		localPaths,
		segmentCount: selection.segmentCount,
		keys: objects.map((object) => object.key),
		sha256: hash.digest("hex"),
		bytes,
		selection,
	};
}
/** Joins a prefix and a name with exactly one slash. */
function joinKey(prefix: string, name: string): string {
	return `${directoryPrefix(prefix)}${name}`;
}

/**
 * No rendition is scored while another is still being selected. The first
 * barrier fixes every ordered object list and selector. The second rechecks
 * media and init versions after every rendition's manifest has been pinned.
 * One failed rung leaves diagnostic scores available but invalidates comparison.
 */
async function captureAll(
	args: CaptureRequest & {
		targets: LiveCaptureTarget[];
		plan?: LiveChannelPlan;
	},
	locate: (
		target: LiveCaptureTarget,
	) => Promise<{ credential: ResolvedCredential; bucket: string }>,
) {
	if (
		new Set(args.targets.map((t) => t.renditionKey)).size !==
		args.targets.length
	)
		throw Error("Ambiguous live capture rendition keys");
	const makeBrowser = args.deps.makeBrowser ?? defaultCaptureBrowserFactory;
	const browsers = new Set<ObjectStorageBrowser>();
	const frozen: FrozenRendition[] = [];
	const results = new Map<string, CapturedClip | Error>();
	const coverage = new Map<string, CaptureCoverage>();
	const fail = (target: LiveCaptureTarget, error: unknown) => {
		args.deps.signal?.throwIfAborted();
		results.set(
			target.renditionKey,
			error instanceof Error ? error : Error(String(error)),
		);
	};
	try {
		for (const target of args.targets) {
			try {
				args.deps.signal?.throwIfAborted();
				const { credential, bucket } = await locate(target);
				const browser = makeBrowser(credential);
				browsers.add(browser);
				frozen.push(await freezeRendition(args, target, browser, bucket));
			} catch (error) {
				fail(target, error);
			}
		}
		for (const [index, rendition] of frozen.entries()) {
			try {
				// Keys can alias other clips or parts (v-0, v-init, V vs v on
				// case-insensitive filesystems). Isolate each rung by ordinal.
				const jobDir = args.plan
					? join(args.jobDir, `capture-${index}`)
					: args.jobDir;
				if (args.plan) await mkdir(jobDir, { recursive: true });
				results.set(
					rendition.target.renditionKey,
					await downloadRendition({ ...args, jobDir }, rendition, !args.plan),
				);
			} catch (error) {
				fail(rendition.target, error);
			}
		}
		for (const { target, browser } of frozen) {
			const clip = results.get(target.renditionKey);
			if (!clip || clip instanceof Error) continue;
			try {
				args.deps.signal?.throwIfAborted();
				if (args.deps.probe) await measurePresentation(clip, args.deps.probe);
				if (args.plan && browser.headObject) {
					try {
						coverage.set(
							target.renditionKey,
							await captureManifestBounds(args.plan, target, clip, browser),
						);
					} catch {
						args.deps.signal?.throwIfAborted();
						clip.selection.timing.reasons.push("capture-manifest-unknown");
					}
				}
				if (args.attempt) {
					// A write at T only gives an upper bound on a segment's start.
					// Restrict both the reference alignment and every reported score
					// to media actually presented within the admitted attempt.
					const range = coverage.get(target.renditionKey);
					const origin = range?.programOriginMs;
					const latestOrigin = range?.latestProgramOriginMs;
					const timing = clip.selection.timing;
					if (
						!range ||
						origin === undefined ||
						!Number.isFinite(origin) ||
						latestOrigin === undefined ||
						!Number.isFinite(latestOrigin) ||
						latestOrigin - origin > 1 ||
						timing.ptsStartSec === undefined
					) {
						timing.reasons.push("capture-attempt-clock-unknown");
					} else {
						timing.programOriginMs = origin;
						const from = Math.max(
							args.attempt.connectedAt,
							args.now - args.windowSeconds * 1000,
						);
						range.start = Math.max(
							range.start ?? -Infinity,
							(from - origin) / 1000,
						);
						range.end = Math.min(
							range.end ?? Infinity,
							(args.now - latestOrigin) / 1000,
						);
					}
				}
			} catch (error) {
				fail(target, error);
			}
		}
		// A key can be reused while probing or fetching a sibling's playlist.
		// Check the bytes against the complete set of pinned publication
		// snapshots. The playlists themselves are allowed to keep rolling.
		for (const { target, objects, browser, bucket } of frozen) {
			if (results.get(target.renditionKey) instanceof Error) continue;
			try {
				for (const object of objects) {
					args.deps.signal?.throwIfAborted();
					await verifyCurrent(browser, bucket, object);
				}
			} catch (error) {
				fail(target, error);
			}
		}
		sealCaptureTiming(results, coverage);
		return results;
	} finally {
		for (const browser of browsers) browser.dispose?.();
	}
}

export function captureRenditionSet(
	args: CaptureRequest & {
		plan: LiveChannelPlan;
		targets: LiveCaptureTarget[];
	},
) {
	return captureAll(args, async (target) => {
		const output = args.plan.outputs.find((o) => o.key === target.outputKey);
		if (!output)
			throw Error(`live plan output "${target.outputKey}" not found`);
		// Use the shared capability table, including Azure containers and mirrors.
		const source = vmafSourceFor(output);
		if (!source.streamable)
			throw Error(
				`live VMAF capture cannot use output "${target.outputKey}" (${output.kind}): ${source.reason}`,
			);
		return {
			credential: await args.deps.resolveCredential(source.credentialId),
			bucket: source.bucket,
		};
	});
}

/** Single-clip diagnostic capture keeps the ordered parts for inspection. */
export async function captureRenditionWindow(
	args: CaptureRequest & {
		target: LiveCaptureTarget;
		bucket: string;
		credential: ResolvedCredential;
	},
): Promise<CapturedClip> {
	const results = await captureAll(
		{ ...args, targets: [args.target] },
		async () => args,
	);
	const clip = results.get(args.target.renditionKey);
	if (!clip || clip instanceof Error) throw clip ?? Error("No capture");
	return clip;
}
