import type {
	ExpectedArtefacts,
	ExpectedDrm,
	ExpectedMuxing,
	PathPattern,
} from "@bitovp/core";
import { aesProbeSkip } from "./drm-delivery";
import type { EngineDeps, MediaProbe } from "./engine-contracts";
import { verifyMediaProperties } from "./media-properties";
import { MAX_SUBTITLE_XML_BYTES, validateSubtitleXml } from "./subtitle-xml";
import type { ReportBuilder } from "./verification-report";
import { SEGMENT_COUNT_EXTRA_ALLOWED } from "./verification-thresholds";
import {
	initPathMatcher,
	muxingDestinationPath,
	PER_TITLE_PATH_VARIABLE,
	segmentPathMatcher,
	type vodDestinationPath,
} from "./vod-destination-path";

type ListedMuxingObject = {
	outputKey: string;
	key: string;
	size?: number;
	isInit: boolean;
	isSegment: boolean;
	isFile: boolean;
	resolvedDirectory?: string;
	rung?: string;
};

type MuxingDirectory = {
	outputKey: string;
	prefix: string;
	pattern: string;
	directoryOf: ReturnType<typeof vodDestinationPath>["directoryOf"];
};

/** Resolve the directories a muxing may have written into. */
function directoriesFor(
	muxing: ExpectedMuxing,
	drm: ExpectedDrm[],
): MuxingDirectory[] {
	const destination = (
		outputKey: string,
		dir: PathPattern,
	): MuxingDirectory => ({
		outputKey,
		pattern: dir.pattern,
		...muxingDestinationPath(dir.pattern, muxing),
	});
	if (muxing.outputKey !== "") {
		return [destination(muxing.outputKey, muxing.dir)];
	}
	// A DRM'd muxing has no destination of its own: it writes through the DRM rows
	// that target it, and a row may point at a different output entirely.
	return drm.flatMap((row) =>
		muxing.viaDrmKeys?.includes(row.drmKey) && row.dir && row.outputKey
			? [destination(row.outputKey, row.dir)]
			: [],
	);
}

export async function verifyMuxing(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	muxing: ExpectedMuxing,
): Promise<void> {
	const id = `muxing:${muxing.muxingKey}`;
	const dirs = directoriesFor(muxing, expected.drm);
	if (dirs.length === 0) {
		report.fail(
			id,
			"muxing",
			`no destination and no DRM route resolves for ${muxing.muxingKey} — nothing knows where to look`,
		);
		return;
	}

	// Which output each key came from. `dirs` can hold more than one — `directoriesFor`'s
	// own comment says a DRM row "may point at a different output entirely" — and every
	// fetch below used `dirs[0].outputKey`, so a key listed from the second output would
	// have been downloaded from the FIRST bucket: either a 404 reported as a probe
	// failure, or, worse, a same-named object in the wrong bucket probed as if it were
	// this one. No fixture routes a muxing to two outputs today (I checked all 66), so it
	// is latent — but a latent wrong-bucket read is not something to leave in a verifier.
	// PAIRS, not a Map keyed by the key string. A map collides when the same basename
	// exists under two outputs, which is the very case that makes a wrong-bucket read
	// dangerous rather than merely broken: a same-named object in the wrong bucket gets
	// probed as though it were the artefact, and reports a confident PASS about a file
	// that is not the one under test. My first attempt used a Map and a test could not
	// tell the difference — last write won.
	const listedKeys: ListedMuxingObject[] = [];
	const matchesInit = initPathMatcher(muxing);
	const matchesSegment = segmentPathMatcher(muxing);
	for (const dir of dirs) {
		const listed = await deps.listAll(dir.outputKey, dir.prefix);
		let kept = 0;
		for (const o of listed) {
			const resolvedDirectory = dir.directoryOf(o.key, muxing.perTitle);
			if (resolvedDirectory === undefined) continue;
			const relativeKey = o.key.slice(resolvedDirectory.length);
			if (!relativeKey) continue;
			const isInit = matchesInit?.(relativeKey) === true;
			const isSegment = matchesSegment?.(relativeKey) === true;
			const isFile = relativeKey === muxing.filename;
			// Ignore unrelated nested files when identifying segments or rungs.
			// A standalone file still reports the missing exact name below.
			if (
				(muxing.perTitle || !muxing.filename) &&
				!isInit &&
				!isSegment &&
				!isFile &&
				relativeKey.includes("/")
			)
				continue;
			if (deps.foreignKeyFilter?.(o.key, o, dir.outputKey) === true) continue;
			listedKeys.push({
				outputKey: dir.outputKey,
				key: o.key,
				...(o.size !== undefined ? { size: o.size } : {}),
				isInit,
				isSegment,
				isFile,
				resolvedDirectory,
				rung: muxing.perTitle
					? resolvedDirectory.slice(dir.prefix.length, -1)
					: undefined,
			});
			if (!muxing.filename || isFile) kept += 1;
		}
		// EACH destination must have received something. `keys` is the union across dirs,
		// so without this a muxing writing to two outputs passed every check on ONE
		// output's artefacts while the other produced nothing at all — a false PASS, and
		// the more dangerous half of the wrong-bucket finding it came in with (review
		// catch). Only emitted when there is more than one destination, so single-output
		// muxings keep their existing `id` FAIL for an empty prefix and no report shape
		// changes.
		if (dirs.length > 1 && kept === 0) {
			report.fail(
				`${id}:dest:${dir.outputKey}`,
				"muxing",
				`this muxing writes to ${dirs.length} destinations and ${dir.outputKey}:${dir.pattern} received nothing — another destination's artefacts cannot stand in for it`,
			);
		}
	}
	if (listedKeys.length === 0) {
		report.fail(
			id,
			"muxing",
			`expected artefacts under ${dirs.map((d) => `${d.outputKey}:${d.pattern}`).join(", ")} — the prefix is empty`,
		);
		return;
	}

	// ---- per-title: one rung per directory, not one file seen seven times ------
	// Segmented per-title, init segment or not. Gating on `initSegment` left the TS leg
	// of every dual-leg per-title fixture on the shared-prefix path, where its segments
	// were summed across all rungs — half of `pertitle-h264-fmp4-ts-*`.
	if (muxing.perTitle && (muxing.segmentNaming || muxing.filename)) {
		await verifyPerTitleRungs(
			report,
			deps,
			expected,
			muxing,
			dirs,
			listedKeys,
			id,
		);
		return;
	}

	// ---- the container family decides which files must be there ---------------
	/**
	 * The whole-file kinds (one `.ts` / `.mov` / `.webm` per rendition, never a
	 * manifest leg). `PROGRESSIVE_WEBM` here is the plan kind of that name; a
	 * `WEBM` muxing marked progressive is `WEBM_PROGRESSIVE`, the arm below.
	 *
	 * Match a whole file against its declared output and complete object key,
	 * including the resolved directory of a captured Per-Title result.
	 */
	const wholeFile =
		muxing.container === "PROGRESSIVE_TS" ||
		muxing.container === "PROGRESSIVE_MOV" ||
		muxing.container === "PROGRESSIVE_WAV" ||
		muxing.container === "BROADCAST_TS" ||
		muxing.container === "MP3" ||
		muxing.container === "MXF" ||
		(muxing.container === "MP4_PROGRESSIVE" &&
			muxing.audio?.singleTrackFile === true) ||
		muxing.container === "PROGRESSIVE_WEBM";
	const single =
		wholeFile ||
		muxing.container === "TEXT_SINGLE" ||
		muxing.container === "WEBM_PROGRESSIVE" ||
		muxing.container === "MP4_PROGRESSIVE" ||
		muxing.container === "MP4_FRAGMENTED";
	if (single) {
		const name = muxing.filename;
		// Directory expansion has already happened with the writer's policy.
		// A whole-file name is literal, even if it looks like a template.
		const hit = listedKeys.find((object) => object.isFile);
		report.assert(
			`${id}:file`,
			"muxing",
			hit !== undefined,
			`${muxing.container} must write ${name ?? "(unnamed)"} — ${hit?.key ?? "absent"}`,
		);
		if (!hit) return;
		if (muxing.container === "WEBM_PROGRESSIVE") {
			if (hit.size === undefined)
				report.skip(
					`${id}:file-bytes`,
					"muxing",
					"Object size unavailable for the progressive WebM file",
				);
			else
				report.assert(
					`${id}:file-bytes`,
					"muxing",
					hit.size > 0,
					"Progressive WebM file must contain bytes",
				);
		}
		if (wholeFile) {
			// Same reason as the WebM arm: a zero-byte object is an origin write
			// failure, and without this it surfaces only as an ffprobe complaint
			// that reads like a corrupt encode.
			if (hit.size === undefined)
				report.skip(
					`${id}:file-bytes`,
					"muxing",
					`Object size unavailable for the ${muxing.container} file`,
				);
			else
				report.assert(
					`${id}:file-bytes`,
					"muxing",
					hit.size > 0,
					`${muxing.container} file must contain bytes`,
				);
		}
		if (muxing.container === "TEXT_SINGLE") {
			if (hit.size === undefined)
				report.skip(`${id}:file-bytes`, "muxing", "Object size unavailable");
			else
				report.assert(
					`${id}:file-bytes`,
					"muxing",
					hit.size > 0,
					`Subtitle file contains ${hit.size} bytes`,
				);
			const webVtt = muxing.text?.codec === "WEBVTT";
			const check = `${id}:file-${webVtt ? "webvtt" : "xml"}`;
			if (hit.size !== undefined && hit.size > MAX_SUBTITLE_XML_BYTES) {
				report.fail(
					check,
					"muxing",
					"Subtitle file exceeds the 8 MiB verification limit",
				);
			} else {
				try {
					const content = await deps.readText(hit.outputKey, hit.key);
					if (webVtt) {
						const header = content.split(/[\r\n]/, 1)[0] ?? "";
						const valid =
							Buffer.byteLength(content, "utf8") <= MAX_SUBTITLE_XML_BYTES &&
							/^\uFEFF?WEBVTT(?:[ \t].*)?$/u.test(header) &&
							!header.includes("-->");
						report.assert(
							check,
							"muxing",
							valid,
							valid
								? "Subtitle file has a WebVTT signature"
								: "Expected a WebVTT signature within the 8 MiB limit",
						);
					} else {
						const validation = validateSubtitleXml(content);
						report.assert(check, "muxing", validation.valid, validation.detail);
					}
				} catch {
					report.fail(check, "muxing", "Subtitle file could not be read");
				}
			}
			return;
		}
		const protectedMedia = aesProbeSkip(muxing);
		if (protectedMedia) {
			report.skip(
				`rendition:${muxing.renditionKey}`,
				"rendition",
				protectedMedia,
			);
			return;
		}
		// A progressive WebM, MP4, TS or MOV is self-contained: one key, no init to
		// prepend.
		await verifyMediaProperties(report, deps, muxing, hit.outputKey, [hit.key]);
		return;
	}

	// Segmented: an init segment where the family has one, plus segments matching
	// the naming pattern — and the count must match the duration.
	/**
	 * The init segment's EXISTENCE, always; its media properties only as a FALLBACK.
	 *
	 * Now that the segment probe assembles `[init, segment]`, an init-only probe reports the
	 * same `rendition:*` check ids a second time with strictly less information — and duplicate
	 * ids are not free: they double-count in `report.counts`, which is exactly what the run
	 * report's `skipped ÷ evaluated` ranking divides by. A real re-verification printed
	 * `rendition:v540:height` twice and reported PASS 38 where 30 checks had been made.
	 *
	 * It is still the only signal when there is nothing to assemble, so it runs exactly then: a
	 * broken encode that wrote an init and no segments still gets its codec and geometry read,
	 * instead of one bare `:segments` FAIL and silence.
	 */
	const initCandidates = listedKeys.filter((object) => object.isInit);
	const initForMuxing =
		initCandidates.length === 1 ? initCandidates[0] : undefined;
	if (matchesInit) {
		report.assert(
			`${id}:init`,
			"muxing",
			initForMuxing !== undefined,
			`init segment ${muxing.initSegmentNameTemplate ?? muxing.initSegment} — ${initForMuxing?.key ?? `expected one match, found ${initCandidates.length}`}`,
		);
	}
	if (matchesSegment) {
		const segments = listedKeys.filter((object) => object.isSegment);

		/**
		 * The segments must contain BYTES.
		 *
		 * `:segments` and `:segment-count` count FILES, so an origin write failure that
		 * truncates every segment to zero bytes reads as a perfectly healthy encode. §9b has
		 * recorded this as a known VOD gap since phase A — "nothing reads
		 * `ObjectEntry.size`, so a 0-byte segment still passes" — and the live tier got the
		 * check while VOD never did. A reviewer pointed out that with a real corpus in flight
		 * that gap is live ammunition, and it is a false GREEN, which is the worst kind.
		 *
		 * `size` is a value the world supplies, so an absent one SKIPs rather than gating —
		 * the rule at the top of this file.
		 */
		const sized = segments.filter((object) => object.size !== undefined);
		if (segments.length > 0 && sized.length === 0) {
			report.skip(
				`${id}:segment-bytes`,
				"muxing",
				`the listing reported no object sizes, so ${segments.length} segment(s) could not be checked for content`,
			);
		} else if (segments.length > 0) {
			const empty = sized.filter((x) => (x.size ?? 0) === 0);
			report.assert(
				`${id}:segment-bytes`,
				"muxing",
				empty.length === 0,
				`segments must carry bytes — ${empty.length} of ${sized.length} are zero-length${empty.length > 0 ? ` (${empty[0]?.key})` : ""}`,
			);
		}
		/**
		 * Probe a real SEGMENT, not only the init.
		 *
		 * The segmented path probed the init segment and nothing else, so `fps` and `bitrate`
		 * — the two properties an init segment cannot carry — were structurally unverifiable
		 * for every segmented muxing in the corpus. The first real run made that visible from
		 * the other side: it reported `fps 25 — 25000`, the track TIMESCALE read off an init
		 * segment, and the honest fix is both to stop asking the init segment and to start
		 * asking a segment that has frames.
		 *
		 * `initOnly` is absent here on purpose: this file has media in it.
		 */
		const firstSegment = segments.sort((a, b) => a.key.localeCompare(b.key))[0];
		const protectedMedia = aesProbeSkip(muxing);
		if (protectedMedia && (firstSegment !== undefined || initForMuxing)) {
			report.skip(
				`rendition:${muxing.renditionKey}`,
				"rendition",
				protectedMedia,
			);
		} else if (firstSegment !== undefined) {
			/**
			 * With the init segment IN FRONT of it, where the family has one.
			 *
			 * This is exactly what a player does with `EXT-X-MAP` / DASH's
			 * `<Initialization>`, so it is the format's own assembly rather than a workaround.
			 * Probing the segment alone was the previous version, and it turned a correct
			 * encode into a FAIL on 19 of 38 scenarios: `moof`+`mdat` with no `moov` is not
			 * something ffprobe can read, and its complaint —
			 * `Invalid data found when processing input` — reads exactly like a corrupt file.
			 *
			 * A TS segment needs no init and there is none in the plan, so it stays a
			 * single-key probe and keeps working.
			 */
			const init =
				initForMuxing?.outputKey === firstSegment.outputKey &&
				initForMuxing.resolvedDirectory === firstSegment.resolvedDirectory
					? initForMuxing
					: undefined;
			await verifyMediaProperties(
				report,
				deps,
				muxing,
				firstSegment.outputKey,
				init ? [init.key, firstSegment.key] : [firstSegment.key],
			);
		} else if (initForMuxing) {
			// Nothing to assemble, so the init is all there is: fewer facts, honestly labelled.
			await verifyMediaProperties(
				report,
				deps,
				muxing,
				initForMuxing.outputKey,
				[initForMuxing.key],
				{ initOnly: true },
			);
		}
		if (
			!report.assert(
				`${id}:segments`,
				"muxing",
				segments.length > 0,
				`segments matching ${muxing.segmentNaming} — found ${segments.length}`,
			)
		) {
			return;
		}
		/**
		 * The OUTPUT's duration, not one source's.
		 *
		 * A concatenation's output is the sum of its parts, and the engine's only reference is
		 * the single object it probed. `concatenation-two-sources` FAILed a real run with
		 * `ceil(10.04s / 6s) = 2, so [2, 3] segments — found 4`, and 4 was right: the run points
		 * both sources at the same 10.04s mezzanine, so the output is 20.08s.
		 */
		const refDuration = outputDurationSec(expected, deps, muxing);
		const segLen = muxing.segmentLengthSec;
		if (refDuration !== undefined && segLen !== undefined) {
			/**
			 * The floor is the LOWER bound, because an encoder may absorb a short tail.
			 *
			 * `input/AWOLNATION_muxed_30s.mkv` is 30.03s at a 6s segment length. `ceil` says 6;
			 * Bitmovin wrote 5 and folded the trailing 0.03s into the last segment rather than
			 * emitting a 0.03-second fragment. The band `[ceil, ceil+1]` failed a correct encode
			 * for 30 milliseconds of content.
			 *
			 * Two real observations bracket it: 30.03s/6s → floor 5, ceil 6, observed **5**; and
			 * 10.04s/6s → floor 1, ceil 2, observed **2**. Both sit inside `[floor, ceil+1]`, and
			 * the band still catches gross truncation — 2 segments where 6 belong is far outside
			 * it. The upper tolerance is unchanged and has its own reason (a flushed final
			 * fragment) recorded at `SEGMENT_COUNT_EXTRA_ALLOWED`.
			 */
			const want = Math.ceil(refDuration / segLen);
			const least = Math.max(1, Math.floor(refDuration / segLen));
			const most = want + SEGMENT_COUNT_EXTRA_ALLOWED;
			const ok = segments.length >= least && segments.length <= most;
			report.add(
				`${id}:segment-count`,
				"muxing",
				ok ? "PASS" : "FAIL",
				`${refDuration.toFixed(2)}s / ${segLen}s allows [${least}, ${most}] segments — a short tail may be absorbed into the last one — found ${segments.length}`,
			);
		} else {
			report.skip(
				`${id}:segment-count`,
				"muxing",
				"no reference duration available, so the segment count cannot be derived",
			);
		}
	}
}

/** Probe one artefact and check geometry/codec/bitrate against the plan. */
/**
 * Per-title muxings, one rung at a time.
 *
 * `pathPattern` cuts a templated path at its FIRST placeholder, so every rung of a
 * per-title ladder resolves to the same listing prefix — in `pertitle-h264-openapi`,
 * seven FMP4 muxings all carry `…/video/dash/`. A review drove the shipped engine
 * against a CORRECT 3-rung result and got seven failures: `keys.find(k =>
 * k.endsWith("init.mp4"))` returned the same file every time, and the segment count
 * summed all rungs and compared the total against one rendition's expectation
 * (`found 6` where 2 were wanted).
 *
 * The honest model is that per-title rungs are chosen by the ENCODER: the plan cannot
 * name their heights or how many there will be. So this asserts what is actually
 * knowable — that the placeholder expanded (C4), that each rung carries an init
 * segment and its own segments in the right number, that the codec is right, and that
 * the rungs are distinct — and never asserts a template value the plan deliberately
 * left out.
 */
async function verifyPerTitleRungs(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	muxing: ExpectedMuxing,
	dirs: MuxingDirectory[],
	listedKeys: ListedMuxingObject[],
	id: string,
): Promise<void> {
	const rungs = new Map<string, ListedMuxingObject[]>();
	for (const object of listedKeys) {
		const { rung } = object;
		if (!rung) continue;
		const files = rungs.get(rung);
		if (files) files.push(object);
		else rungs.set(rung, [object]);
	}

	const literal = [...rungs.keys()].filter((rung) =>
		PER_TITLE_PATH_VARIABLE.test(rung),
	);
	report.assert(
		`${id}:rung-placeholders`,
		"muxing",
		literal.length === 0,
		literal.length === 0
			? `every rung directory expanded its {…} placeholders (C4)`
			: `rung directories still contain literal placeholders (C4): ${literal.join(", ")}`,
	);

	for (const rung of literal) rungs.delete(rung);

	/**
	 * How many rungs must be here, at minimum.
	 *
	 * `rungs.size > 0` was the only check, and it was not enough: a 7-rung ladder that
	 * collapsed to ONE produced 0 FAILs and 104 PASSes, because the loop below only ever
	 * iterates the rungs that DO exist. A missing rung is invisible to per-rung checks by
	 * construction, so the count has to be asserted separately.
	 *
	 * A fixed template contributes one rung to the population for its output and
	 * directory pattern. Flexible templates can be pruned or produce more rungs.
	 * A shared listing prefix can contain several independent populations.
	 */
	const here = new Set(dirs.map((d) => `${d.outputKey}\0${d.pattern}`));
	const siblings = expected.muxings.filter(
		(m) =>
			m.perTitle &&
			m.container === muxing.container &&
			// A muxing without a clear destination uses its DRM writer's output and path.
			directoriesFor(m, expected.drm).some((d) =>
				here.has(`${d.outputKey}\0${d.pattern}`),
			),
	);
	/**
	 * A BAND, and the two ends come from different guarantees.
	 *
	 * Bitmovin's per-title semantics, confirmed against the encoding API rather than
	 * inferred from the fixtures:
	 *
	 *   FIXED     `PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE` pins its resolution
	 *             and bitrate, and the algorithm never prunes it — exactly one rung,
	 *             whatever the source complexity. So the count of FIXED siblings is a
	 *             hard floor.
	 *   TEMPLATE  plain `PER_TITLE_TEMPLATE` is a CANDIDATE for the convex hull, and the
	 *             algorithm routinely drops it: no perceptual gain on low-motion content,
	 *             a target height above the source's, `maxBitrate`/step-size pruning, or
	 *             redundancy against a fixed rung. **Zero rungs from a template is
	 *             correct behaviour**, so it contributes to the ceiling and nothing to
	 *             the floor.
	 *
	 * My previous bound was `fixed + templates`, which asserts the opposite of that — and
	 * a review measured the cost: on `pertitle-h264-openapi` a legitimate 4-rung result
	 * (Bitmovin's own stated minimum for 4 fixed + 3 template) produced **14 FAILs**, and
	 * the same across four other per-title fixtures. I had gone from a false green
	 * (`> 0`, which passed a collapsed ladder) straight past the answer to a false red, in
	 * the round whose whole purpose is removing false reds.
	 *
	 * `[fixed, siblings.length]` still catches the collapse this check exists for: one
	 * rung where four are fixed fails, and the ceiling bites too — 8 rungs against 7
	 * declared muxings fails, because per-title selects from the declared streams and
	 * never instantiates new ones. When every sibling is FIXED the band closes to an
	 * equality on its own, so there is no separate `exact` branch to go stale — the
	 * previous one never fired on any of the 66 fixtures, since all 14 per-title plans
	 * carry at least one flexible template.
	 *
	 * Two things the floor deliberately does NOT use, both raised in review:
	 *
	 *   `forcedRenditionAboveHighestFixedRepresentation: 1` (which `pertitle-h264-openapi`
	 *   sets) would justify `fixed + 1`, and Bitmovin puts that fixture's range at 5..7.
	 *   But that guarantee is CONDITIONAL on the source resolution permitting a rung above
	 *   the highest fixed one, and this engine has no source height — `reference` carries
	 *   duration/fps/frames only. Tightening to `fixed + 1` would therefore reintroduce a
	 *   false red on a 720p source, which is the mistake this band exists to undo.
	 *
	 *   `siblings` filters on `m.container === muxing.container`, so if two containers ever
	 *   shared one resolved prefix the CEILING would under-count and produce a false red.
	 *   No fixture does that today — the dual-leg fixtures separate `video/dash/` from
	 *   `video/hls/` — so it is latent and recorded rather than guessed at.
	 */
	const fixed = siblings.filter((m) => m.perTitleMode === "FIXED").length;
	const templates = siblings.length - fixed;
	const atLeast = Math.max(1, fixed);
	const atMost = Math.max(atLeast, siblings.length);
	/**
	 * The FLOOR fails; the CEILING only warns. They are not equally knowable.
	 *
	 * The floor is sound: each FIXED template is guaranteed a rung, and a ladder that collapsed
	 * below it is the real defect this check exists for.
	 *
	 * The ceiling was `siblings.length`, and a real run refuted it. `pertitle-av1-fmp4-dash-on-aws`
	 * declares TWO per-title video muxings and the encoder wrote FOUR rung directories:
	 *
	 *   360p_128000   360p_415163   720p_1346567   720p_1615880
	 *
	 * Both extras are explained by the plan's own per-title configuration, which the ceiling did
	 * not consult. `forcedRenditionAboveHighestFixedRepresentation: 1` with
	 * `…Factor: 1.2` and `…CalculationMode: LAST_CALCULATED_BITRATE` predicts a rung at
	 * 1346567 × 1.2 = 1615880.4 — the observed 720p_1615880, to the rounding. And `minBitrate:
	 * 128000` matches 360p_128000 exactly. So the encoder was doing what it was asked.
	 *
	 * Bitmovin's own docs agent, asked directly, says the template count IS a strict upper bound
	 * and four directories from two templates "indicates a misconfiguration". The bucket says
	 * otherwise and names the arithmetic. When a documented claim and the artefact disagree, the
	 * artefact wins — that is the whole premise of this harness — but the disagreement is real
	 * enough that suppressing it entirely would be dishonest too.
	 *
	 * So: WARN, with the arithmetic in the message. It keeps the signal for a human without
	 * reporting a correct encode as broken, which is the failure mode that cost this run 19 of
	 * its 32 FAILs elsewhere. Tightening it to `siblings + forced` would need the per-title
	 * config threaded into the expectation (66 goldens) — recorded in STATUS.md, not guessed at.
	 */
	if (
		!report.assert(
			`${id}:rungs`,
			"muxing",
			rungs.size >= atLeast,
			`at least ${atLeast} rung director${atLeast === 1 ? "y" : "ies"} under ${dirs.map((d) => d.pattern).join(", ")} — ${fixed} fixed muxing(s) are guaranteed a rung each, ${templates} flexible template(s) may be pruned by the convex hull — found ${rungs.size}`,
		)
	) {
		return;
	}
	if (rungs.size > atMost) {
		report.warn(
			`${id}:rungs-above-templates`,
			"muxing",
			`${rungs.size} rung directories from ${siblings.length} per-title muxing(s) — more than the templates alone explain. Legitimate causes are in the plan's own perTitle config: forcedRenditionAboveHighestFixedRepresentation, a minBitrate floor rung, or autoRepresentations. Not failed, because a real run produced exactly this from a correct encode (see the comment above).`,
		);
	}

	// C4: the placeholders have to have been EXPANDED. A literal `{height}` directory
	// means Bitmovin wrote the template as a name, which produced a plausible-looking
	// tree and would otherwise pass every check below.

	// Same correction on the per-title path — see the note at the segmented site.
	const refDuration = outputDurationSec(expected, deps, muxing);
	const segLen = muxing.segmentLengthSec;

	for (const [rung, rungKeys] of [...rungs.entries()].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const rid = `${id}:${rung}`;
		// Three container shapes, three places to look:
		//   FMP4/WebM  the init segment
		//   TS         the first segment (no init exists), so its codec and geometry are
		//              checked rather than skipped — half of every dual-leg fixture
		//   MP4        the single file the muxing names
		// The MP4 case is why `filename` opens this branch at all: the four MP4 muxings of
		// `pertitle-h264-mp4-smooth-drm-on-aws` all resolve to ONE prefix and all name
		// `video.ismv`, so the single-file path probed the same file four times and
		// reported it as four renditions — the aliasing bug this branch exists to remove,
		// still live for single-file containers until now (second review's priority 2).
		const hasInit = Boolean(
			muxing.initSegment || muxing.initSegmentNameTemplate,
		);
		const initCandidates = rungKeys.filter((object) => object.isInit);
		const segments = rungKeys.filter((object) => object.isSegment);
		const probeObject = hasInit
			? initCandidates.length === 1
				? initCandidates[0]
				: undefined
			: muxing.filename
				? rungKeys.find((object) => object.isFile)
				: segments[0];
		const probeKey = probeObject?.key;
		if (!hasInit && muxing.filename) {
			report.assert(
				`${rid}:file`,
				"muxing",
				probeKey !== undefined,
				`rung ${rung}: ${muxing.container} must write ${muxing.filename} — ${probeKey ?? "absent"}`,
			);
		}
		if (hasInit) {
			report.assert(
				`${rid}:init`,
				"muxing",
				probeKey !== undefined,
				`rung ${rung}: init segment ${muxing.initSegmentNameTemplate ?? muxing.initSegment} — ${probeKey ?? `expected one match, found ${initCandidates.length}`}`,
			);
		}
		const protectedMedia = aesProbeSkip(muxing);
		if (probeKey && protectedMedia) {
			report.skip(`${rid}:probe`, "rendition", protectedMedia);
		} else if (probeObject) {
			const firstRungSegment = hasInit
				? segments
						.filter(
							(object) =>
								object.outputKey === probeObject.outputKey &&
								object.resolvedDirectory === probeObject.resolvedDirectory,
						)
						.sort((a, b) => a.key.localeCompare(b.key))[0]
				: undefined;
			await probeRung(
				report,
				deps,
				muxing,
				probeObject.outputKey,
				firstRungSegment
					? [probeObject.key, firstRungSegment.key]
					: [probeObject.key],
				rid,
			);
		}
		if (muxing.segmentNaming) {
			if (
				report.assert(
					`${rid}:segments`,
					"muxing",
					segments.length > 0,
					`rung ${rung}: segments matching ${muxing.segmentNaming} — found ${segments.length}`,
				)
			) {
				if (refDuration !== undefined && segLen !== undefined) {
					const want = Math.ceil(refDuration / segLen);
					report.add(
						`${rid}:segment-count`,
						"muxing",
						segments.length >= want &&
							segments.length <= want + SEGMENT_COUNT_EXTRA_ALLOWED
							? "PASS"
							: "FAIL",
						`rung ${rung}: ceil(${refDuration.toFixed(2)}s / ${segLen}s) = ${want}, so [${want}, ${want + SEGMENT_COUNT_EXTRA_ALLOWED}] segments — found ${segments.length}`,
					);
				} else {
					// A SKIP, never silence. The non-per-title path already had this `else`
					// and the per-rung path did not, so with no reference duration **56
					// per-rung checks simply vanished** and a broken ladder reported zero
					// FAILs — while `verifyJob` had logged "reference unavailable …
					// duration-derived checks will SKIP", a promise this path did not keep.
					//
					// This file's own header says there is "deliberately no fifth, quieter
					// state". A check that disappears IS that state, and it is the fourth
					// time in this branch it has been the defect (review catch).
					report.skip(
						`${rid}:segment-count`,
						"muxing",
						`rung ${rung}: no reference duration available, so the segment count cannot be derived — ${segments.length} segment(s) present, unchecked`,
					);
				}
			}
		}
	}

	/**
	 * There is deliberately NO distinct-geometry check here.
	 *
	 * I wrote one — "per-title rungs must differ in geometry" — and it failed a correct
	 * ladder on the first run: `pertitle-h264-openapi` legitimately carries two rungs at
	 * height 360 with different bitrates (`{height}p_{bitrate}` is why the directory name
	 * has both). The invariant I reached for was distinctness of the DIRECTORY, which is
	 * already guaranteed — they are map keys — while distinctness of (height, bitrate)
	 * needs a bitrate an init segment does not carry. So the check had no content it could
	 * honestly assert, and shipping it would have added exactly the kind of false FAIL
	 * this whole round exists to remove.
	 */
}

/**
 * The duration the OUTPUT should have, from the reference the runner probed.
 *
 * For most plans that is the source duration. For a concatenation it is the sum of the parts,
 * and the expectation carries the part COUNT because only the engine has a duration and only
 * for the one object it measured — which, under the verify rewrite, is every part.
 *
 * Returns `undefined` when there is no reference at all, so the caller SKIPs rather than
 * inventing a number: the rule at the top of this file.
 */
function outputDurationSec(
	expected: ExpectedArtefacts,
	deps: EngineDeps,
	/**
	 * The muxing whose count is being derived, when there is one.
	 *
	 * A VIDEO muxing runs for as long as the VIDEO does, and that is not the container's
	 * duration when the audio track is longer. `generic-s3-akamai-io` on a 30.03s source wrote
	 * 6 audio segments and 5 video ones, and the engine failed the video with
	 * `ceil(30.03s / 6s) = 6 … found 5` — the encoder was right and the divisor was wrong.
	 *
	 * The same distinction already bit the thumbnail gate one commit earlier (a position at 10s
	 * on a container that says 10.04s but whose video ends at 9.04s), which is what makes this
	 * the second confirming instance rather than a guess.
	 */
	muxing?: ExpectedMuxing,
): number | undefined {
	const container = deps.reference?.durationSec;
	const fps = deps.reference?.fps;
	const frames = deps.reference?.nbFrames;
	/**
	 * The stream's own duration FIRST, frames ÷ fps second.
	 *
	 * Matroska usually omits `nb_frames`, and `input/AWOLNATION_muxed_30s.mkv` does — so the
	 * frames route alone fell straight back to the container and the fix changed nothing.
	 */
	const video =
		deps.reference?.videoDurationSec ??
		(frames !== undefined && fps !== undefined && fps > 0
			? frames / fps
			: undefined);
	// Video muxings measure video; everything else measures the container. An unmeasurable
	// video duration falls back rather than skipping the check entirely.
	/**
	 * The video stream's duration when it is known, the container's otherwise.
	 *
	 * The distinction is real — a container is as long as its LONGEST track, and the thumbnail
	 * gate needed exactly this — but it was NOT the cause of the count mismatch it was reached
	 * for. On `input/AWOLNATION_muxed_30s.mkv` the video's own `tags.DURATION` is 30.03s, the
	 * same as the container, and 5 segments were still written. Falling back keeps the check
	 * running instead of SKIPping on a theory the data refuted.
	 */
	/**
	 * A TRIM overrides the source entirely: the output is exactly as long as the trim says.
	 *
	 * Checked before the source duration, because it is the more specific fact. Running
	 * `trimming-time-based` against the full 596.46s Big Buck Bunny had the engine demand
	 * `[99, 101]` segments of an encode that correctly wrote 5 — the plan trims to 30 seconds.
	 */
	if (expected.trimmedToSeconds !== undefined) {
		return expected.trimmedToSeconds;
	}
	const base = muxing?.video ? (video ?? container) : container;
	if (base === undefined) {
		return undefined;
	}
	return base * Math.max(1, expected.concatenatedSources ?? 1);
}

/** Probe one per-title rung's init segment (or, for TS, its first segment). */
async function probeRung(
	report: ReportBuilder,
	deps: EngineDeps,
	muxing: ExpectedMuxing,
	outputKey: string,
	/**
	 * The rung's file as the ORDERED assembly a player would make.
	 *
	 * `[init]` alone is right for fMP4 — an `init.mp4` carries `moov` and probes fine — but
	 * NOT for WebM: `pertitle-vp9-webm-fmp4-dash-on-aws` failed a real run with
	 * `init.hdr: End of file`, because a WebM header without any cluster after it is a
	 * truncated file. Passing `[init, firstSegment]` is correct for both, and it also makes
	 * fps and bitrate readable for per-title rungs, which an init-only probe cannot give.
	 */
	keys: string[],
	rid: string,
): Promise<void> {
	const subject = keys[keys.length - 1] ?? "(nothing)";
	let probe: MediaProbe;
	try {
		const path = await deps.fetchConcatenated(outputKey, keys);
		probe = await deps.probe(path);
	} catch (err) {
		report.fail(
			`${rid}:probe`,
			"rendition",
			`could not probe ${subject}${keys.length > 1 ? ` (with ${keys[0]})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
		);
		return;
	}
	if (muxing.video) {
		report.assert(
			`${rid}:height`,
			"rendition",
			(probe.height ?? 0) > 0,
			`rung must carry a real height — ${probe.height ?? "none"}`,
		);
		if (probe.videoCodec) {
			const want = muxing.video.codec;
			const seen = probe.videoCodec.toUpperCase();
			report.assert(
				`${rid}:codec`,
				"rendition",
				(want === "H264" && seen === "H264") ||
					(want === "H265" && (seen === "HEVC" || seen === "H265")) ||
					(want === "VP9" && seen === "VP9") ||
					(want === "AV1" && (seen === "AV1" || seen === "LIBAOM-AV1")),
				`rung ${rid}: video codec ${want} — ffprobe says ${probe.videoCodec}`,
			);
		} else {
			// A missing OBSERVATION is a SKIP, not silence: the expectation exists,
			// so a vanished check is the fifth quiet state this engine forbids.
			report.skip(
				`${rid}:codec`,
				"rendition",
				`ffprobe reported no video codec for this rung, so codec ${muxing.video.codec} could not be checked`,
			);
		}
	}
}
