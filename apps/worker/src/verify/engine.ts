/**
 * The verification engine: `ExpectedArtefacts` + a bucket → a `VerificationReport`.
 *
 * This is the half that touches the world. It takes what the expectation compiler
 * derived from the plan (`packages/core/src/verify/expected.ts`, pure) and checks it
 * against the files the encoder actually wrote.
 *
 * Every side effect arrives through `EngineDeps`, and that is not decoration: the
 * self-test drives this same code against locally synthesized artefacts with planted
 * defects, which is the only way to know the checks fire. A verifier whose failure has
 * never been observed is not evidence .
 *
 * THE RULE, learned across five instances and two independent sweeps:
 *
 *   **Never gate an assertion on a value the artefact under test supplies.**
 *
 * A guard on a PLAN field is fine — `drm.kid`, `sprite.vttName`, `muxing.initSegment`,
 * `manifest.dashOnDemand`. When the plan does not state an expectation, nothing is owed
 * and no check is missing. Most guards in this file are that kind.
 *
 * A guard on a MEASURED value is the bug. `probe.videoCodec`, `probe.fps`,
 * `probe.audioSampleRate`, `probe.bitrateBps`, `deps.reference.durationSec` — gating on
 * those lets the artefact decide whether it gets checked, and the odd file that returns
 * less than usual is exactly the one you wanted checked hardest. At its worst it was
 * self-cancelling: a truthiness test on `bitrateBps` meant a **zero-bitrate file deleted
 * its own bitrate check**. If a measured value is missing, that is a finding, or at
 * minimum a SKIP that names it. Never silence.
 *
 * `engine-no-silence.test.ts` enforces this by property: for one plan and one set of
 * artefacts, the set of check IDs must be identical whether the probe returns rich facts
 * or almost none.
 *
 * Verdicts, per  §5:
 *   PASS    the assertion held
 *   WARN    a heuristic tripped — a human should look, the build is not wrong
 *   FAIL    a contract was violated
 *   SKIP    not checkable here, with the reason named
 * There is deliberately no fifth, quieter state.
 */

import type {
	ExpectedArtefacts,
	ExpectedDrm,
	ExpectedManifest,
	PerTitleActualQcUnit,
} from "@bitovp/core";
import { bindHlsAesChildWriters } from "@bitovp/core";
import {
	AES128_SAMPLE_REQUIRED,
	aesMediaPaths,
	SAMPLE_AES_SAMPLE_REQUIRED,
	verifyDrm,
} from "./drm-delivery";
import type { EngineDeps, ParsedDash, ParsedHls } from "./engine-contracts";
import {
	checkHlsReferenceObjects,
	type HlsVideoReferences,
	referencedObjectKey,
	storageObjectUrl,
} from "./hls-video-reference-binding";
import {
	collectHlsReferenceChecks,
	selectedHlsAudioGroups,
} from "./manifest-reference-checks";
import {
	bindDashTopology,
	bindDefaultHlsTopology,
	bindHlsTopology,
	hasHlsVideoMetadata,
	hlsVideoGroupMatcher,
	matchHlsVariants,
} from "./manifest-topology";
import { verifyMuxing } from "./muxing-verification";
import {
	bindPerTitleDelivery,
	matchesPerTitleQcLeg,
	type PerTitleDeliveryBinding,
} from "./per-title-delivery";
import { perTitleMediaExpectation } from "./per-title-media";
import {
	scopedPerTitleResults,
	scopedPerTitleVideoFamilies,
} from "./per-title-selection";
import { smoothClientQualityLevels, smoothServerTracks } from "./smooth-xml";
import { ReportBuilder, type VerificationReport } from "./verification-report";
import { FOREIGN_KEYS_NAMED } from "./verification-thresholds";
import { imagePathMatcher, vodDestinationPath } from "./vod-destination-path";

export type {
	BoxFacts,
	EngineDeps,
	MediaProbe,
	ObjectEntry,
	ParsedDash,
	ParsedHls,
} from "./engine-contracts";
export {
	bindDashTopology,
	bindHlsTopology,
	type TopologyContext,
} from "./manifest-topology";

export {
	appendCheck,
	type Check,
	perTitleUnverifiedChecks,
	ReportBuilder,
	type Verdict,
	type VerificationReport,
} from "./verification-report";

/** `dir/../x` → the key a player would request; keys never start with "/". */
export function resolveReferencedKey(dir: string, uri: string): string {
	const parts: string[] = [];
	for (const part of `${dir}${uri}`.split("/")) {
		if (part === "" || part === ".") {
			continue;
		}
		if (part === "..") {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return parts.join("/");
}

/**
 * Media-byte CLOSURE . The walk
 * used to COUNT `#EXTINF` lines and never touch what they named, so a
 * missing or empty init/media object behind a correct playlist stayed green.
 * Every object a playlist references must exist under the manifest's prefix
 * with bytes, must not be foreign (older than this job / outside the declared
 * population), and the ORDERED assembly a player would make must decode.
 * Assemblies beyond MAX_FULL_ASSEMBLY objects are sampled (init + first,
 * middle, last) and the detail says so — bounded, never silent.
 */
const MAX_FULL_ASSEMBLY = 200;
async function verifyMediaClosure(
	report: ReportBuilder,
	deps: EngineDeps,
	outputKey: string,
	listing: Map<string, number | undefined>,
	idPrefix: string,
	referenced: { mapKey?: string; segmentKeys: string[]; aesProbeSkip?: string },
): Promise<void> {
	const keys = [
		...(referenced.mapKey ? [referenced.mapKey] : []),
		...referenced.segmentKeys,
	];
	const missing = keys.filter((k) => !listing.has(k));
	const empty = keys.filter(
		(k) => listing.has(k) && (listing.get(k) ?? 0) === 0,
	);
	const foreign = keys.filter(
		(k) =>
			listing.has(k) &&
			deps.foreignKeyFilter?.(
				k,
				{ key: k, size: listing.get(k) },
				outputKey,
			) === true,
	);
	const closed =
		keys.length > 0 &&
		missing.length === 0 &&
		empty.length === 0 &&
		foreign.length === 0;
	const first = (list: string[]) => (list[0] ? ` (first ${list[0]})` : "");
	report.assert(
		`${idPrefix}:media-closure`,
		"manifest",
		closed,
		`${keys.length} referenced object(s) (${referenced.mapKey ? "init + " : ""}${referenced.segmentKeys.length} segment(s)) — ${missing.length} missing${first(missing)}, ${empty.length} empty${first(empty)}, ${foreign.length} foreign${first(foreign)}`,
	);
	if (!closed) {
		report.skip(
			`${idPrefix}:media-decodes`,
			"manifest",
			"not assembled — the closure above failed, so the assembly would be of the wrong objects",
		);
		return;
	}
	if (referenced.aesProbeSkip) {
		report.skip(
			`${idPrefix}:media-decodes`,
			"manifest",
			referenced.aesProbeSkip,
		);
		return;
	}
	const sampled = keys.length > MAX_FULL_ASSEMBLY;
	const segs = referenced.segmentKeys;
	const assembly = sampled
		? [
				...(referenced.mapKey ? [referenced.mapKey] : []),
				...[
					segs[0],
					segs[Math.floor(segs.length / 2)],
					segs[segs.length - 1],
				].filter((k): k is string => k !== undefined),
			]
		: keys;
	try {
		const path = await deps.fetchConcatenated(outputKey, assembly);
		const probe = await deps.probe(path);
		// Decoded = ffprobe saw frames, a duration or a frame rate — or, for an
		// audio-only assembly, a codec with a sample rate (audio segments carry
		// no frame rate).
		const decodes =
			(probe.nbFrames ?? 0) > 0 ||
			(probe.durationSec ?? 0) > 0 ||
			(probe.fps ?? 0) > 0 ||
			(probe.audioCodec !== undefined && (probe.audioSampleRate ?? 0) > 0);
		report.assert(
			`${idPrefix}:media-decodes`,
			"manifest",
			decodes,
			`the ordered assembly of ${assembly.length} referenced object(s)${sampled ? ` (sampled of ${keys.length})` : ""} decodes — ${decodes ? "frames present" : "no frames, duration or fps"}`,
		);
	} catch (err) {
		report.fail(
			`${idPrefix}:media-decodes`,
			"manifest",
			`could not fetch or probe the referenced assembly: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

async function listDeclaredManifestMedia(
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	manifest: ExpectedManifest,
): Promise<Map<string, number | undefined>> {
	const mirrored = expected.deliveryMirrorOutputKeys?.includes(
		manifest.outputKey,
	);
	const aesDrmKeys = new Set([
		...(manifest.hlsAes?.children ?? []).flatMap(({ aesDrmKey }) =>
			aesDrmKey ? [aesDrmKey] : [],
		),
		...(manifest.hlsAes?.perTitle ?? []),
	]);
	const declared = new Set([
		manifest.dir.prefix,
		...expected.muxings
			.filter((row) => row.outputKey === manifest.outputKey || mirrored)
			.map((row) => row.dir.prefix),
		...expected.drm.flatMap((row) =>
			row.dir &&
			(row.outputKey === manifest.outputKey ||
				mirrored ||
				aesDrmKeys.has(row.drmKey))
				? [row.dir.prefix]
				: [],
		),
		// These references come from the validated plan, never from parsed MPD text.
		...(manifest.dashProgressiveFiles ?? [])
			.filter((file) => !/^https?:/i.test(file))
			.map((file) => resolveReferencedKey(manifest.dir.prefix, file)),
	]);
	const candidates = [...declared];
	const prefixes = candidates.filter(
		(prefix) =>
			!candidates.some((other) => other !== prefix && prefix.startsWith(other)),
	);
	const listing = new Map<string, number | undefined>();
	for (const prefix of prefixes)
		for (const object of await deps.listAll(manifest.outputKey, prefix))
			listing.set(object.key, object.size);
	return listing;
}

async function verifyManifest(
	report: ReportBuilder,
	deps: EngineDeps,
	manifest: ExpectedManifest,
	expected: ExpectedArtefacts,
): Promise<void> {
	const base = `manifest:${manifest.manifestKey}`;
	for (const [index, file] of manifest.files.entries()) {
		// The FILE is part of the id when a manifest has more than one. A Smooth manifest
		// writes `stream.ism` and `stream.ismc`, and both used to emit `…:exists` and
		// `…:smooth` under identical ids — against `Check.id`'s own contract ("stable id so
		// a report diff is readable across runs"), and a report where two rows share an id
		// cannot be diffed or pointed at (review catch). Single-file manifests keep their
		// original ids, so no existing report shape changes.
		const id =
			manifest.files.length > 1 ? `${base}:${file.replace(/\W+/g, "-")}` : base;
		const key = `${manifest.dir.prefix}${file}`;
		let text: string;
		try {
			text = await deps.readText(manifest.outputKey, key);
		} catch (err) {
			report.fail(
				id,
				"manifest",
				`${manifest.kind} manifest ${key} is not readable: ${err instanceof Error ? err.message : String(err)}`,
			);
			continue;
		}
		report.pass(`${id}:exists`, "manifest", `${key} present (${text.length}B)`);

		if (manifest.kind === "HLS") {
			let parsed: ParsedHls;
			try {
				parsed = await deps.parseHls(text);
			} catch (err) {
				report.fail(
					`${id}:parse`,
					"manifest",
					`a real HLS parser rejected ${key}: ${err instanceof Error ? err.message : String(err)}`,
				);
				continue;
			}
			// Empty on every axis ⇒ the parser did not reject it, it found nothing in
			// it. That is a rejection for our purposes.
			const hasContent =
				parsed.variants.length > 0 ||
				parsed.media.length > 0 ||
				(parsed.segments ?? 0) > 0;
			if (
				!report.assert(
					`${id}:parse`,
					"manifest",
					hasContent,
					`a real HLS parser must find a playlist in ${key} — ${parsed.variants.length} variant(s), ${parsed.media.length} media, ${parsed.segments ?? 0} segment(s)`,
				)
			) {
				continue;
			}
			/*
			 * RAW-TEXT checks on the master
			 * — deliberately NOT through the parser. `m3u8-parser` stores
			 * media entries as `mediaGroup[NAME] = rendition`, so two EXT-X-MEDIA
			 * lines with one NAME collapse to one in the parsed structure: the
			 * duplicate-NAME defect the audit reproduced on five real masters was
			 * structurally invisible to a parsed-count check. So the counts and
			 * the uniqueness below come from the lines themselves.
			 */
			const isMasterText =
				/#EXT-X-STREAM-INF/.test(text) || /#EXT-X-MEDIA:/.test(text);
			if (isMasterText) {
				const attr = (line: string, name: string): string | undefined => {
					// `:` as well as `,`: the first attribute follows the tag's colon
					// (`#EXT-X-MEDIA:TYPE=AUDIO,…`), and the first cut of this regex
					// missed exactly that one — every TYPE read as undefined and the
					// healthy control failed its own audio-media count.
					const m = new RegExp(`(?:^|[,:])${name}=("([^"]*)"|[^,]*)`).exec(
						line,
					);
					return m === null ? undefined : (m[2] ?? m[1]);
				};
				const mediaLines = text
					.split("\n")
					.filter((l) => l.startsWith("#EXT-X-MEDIA:"));
				const audioMedia = mediaLines.filter(
					(l) => attr(l, "TYPE") === "AUDIO",
				);
				const audioGroups = new Set(audioMedia.map((l) => attr(l, "GROUP-ID")));
				// NAME unique within (TYPE, GROUP-ID) — RFC 8216 §4.3.4.1.1.
				const seen = new Map<string, number>();
				for (const l of mediaLines) {
					const k = `${attr(l, "TYPE")}\u0000${attr(l, "GROUP-ID")}\u0000${attr(l, "NAME")}`;
					seen.set(k, (seen.get(k) ?? 0) + 1);
				}
				const dupes = [...seen.entries()].filter(([, n]) => n > 1);
				report.assert(
					`${id}:media-names-unique`,
					"manifest",
					dupes.length === 0,
					dupes.length === 0
						? `every EXT-X-MEDIA NAME is unique within its group (${mediaLines.length} entr${mediaLines.length === 1 ? "y" : "ies"})`
						: `duplicate EXT-X-MEDIA NAME within a group: ${dupes
								.map(([k, n]) => `${k.split("\u0000").join("/")} ×${n}`)
								.join(
									", ",
								)} — a player keys renditions by NAME, and so does the parser this verifier used to trust`,
				);
				const unnamed = mediaLines.filter((l) => attr(l, "NAME") === undefined);
				report.assert(
					`${id}:media-named`,
					"manifest",
					unnamed.length === 0,
					`every EXT-X-MEDIA carries a NAME (required by RFC 8216 §4.3.4.1) — ${unnamed.length} without`,
				);
				// The AUDIO attribute on every variant: absent (self-contained) or
				// naming an audio GROUP-ID that exists. `AUDIO=""` was the paid
				// audit's cases 3/4 — an attribute the API doc says MUST match a
				// group, sent empty, on a master the old checks passed.
				const variantLines = text
					.split("\n")
					.filter((l) => l.startsWith("#EXT-X-STREAM-INF:"));
				const badAudio = variantLines
					.map((l) => attr(l, "AUDIO"))
					.filter((a): a is string => a !== undefined)
					.filter((a) => a === "" || !audioGroups.has(a));
				report.assert(
					`${id}:variant-audio-groups`,
					"manifest",
					badAudio.length === 0,
					badAudio.length === 0
						? `every variant's AUDIO attribute names an existing group or is absent (${variantLines.length} variant(s), groups: ${[...audioGroups].join(", ") || "none"})`
						: `variant AUDIO attribute(s) that name no audio group: ${badAudio.map((a) => JSON.stringify(a)).join(", ")} — an empty or dangling GROUP-ID plays silent`,
				);
				// Counted from the LINES, not the parser: the parser collapses.
				// Per-title too (review-325 I2): audio is never per-title, so the
				// audio-media count is exact on every master.
				if (!manifest.hlsDefault)
					report.assert(
						`${id}:audio-media-count`,
						"manifest",
						audioMedia.length === manifest.audioEntries,
						`${manifest.audioEntries} audio media entr${manifest.audioEntries === 1 ? "y" : "ies"} — ${audioMedia.length} (counted from EXT-X-MEDIA lines)`,
					);
			}
			// An audio-only master (3 fixtures: `audio-only-aac-fmp4-hls-dash` and the two
			// Atmos ones) has `videoEntries: 0` and carries its renditions as
			// EXT-X-STREAM-INF entries anyway, so counting variants against videoEntries
			// fails a correct artefact. Review catch, and it failed BOTH ways: whichever
			// branch the parser took, one of `:variants` and `:endlist` was guaranteed to
			// fire on a healthy file.
			const audioOnly = manifest.videoEntries === 0;
			const audioVariantUris = new Set(
				manifest.manifestRenditions?.hlsVariants?.flatMap((row) =>
					row.kind === "audio" ? [row.uri] : [],
				),
			);
			// Use the planned media URI to classify the playlist. A VIDEO group
			// contributes its codecs and dimensions to the variant's metadata.
			const videoVariants = parsed.variants.filter(
				(row) => !audioVariantUris.has(row.uri),
			);
			const videoVariantUris = new Set(videoVariants.map(({ uri }) => uri));
			if (manifest.hlsDefault) {
				// Provider-selected identities are bound after the ordinary child byte/decoding checks.
			} else if (audioOnly) {
				report.assert(
					`${id}:variants`,
					"manifest",
					parsed.variants.length > 0 || parsed.media.length > 0,
					`audio-only master must still declare renditions — ${parsed.variants.length} variant(s), ${parsed.media.length} media`,
				);
			} else if (manifest.perTitle) {
				// Per-title: the plan's `videoEntries` is a TEMPLATE count, and the encoder
				// chooses the real ladder. Asserting equality here failed a CORRECT per-title
				// encode — a reviewer measured `7 video variant(s) — 3` against a manifest
				// honestly describing the three rungs that were produced. The muxing side
				// already reasoned this way (`expected.ts` even emits a note saying so); the
				// manifest side had not, so "per-title cannot go green" was fixed for muxings
				// and still true for manifests.
				//
				/**
				 * What is knowable is the FLOOR. The ceiling was wrong here too.
				 *
				 * This block used to assert "never MORE than the template count — per-title
				 * selects from the ladder the templates describe, it does not invent rungs
				 * beyond them". The artefacts refute it, exactly as they refuted the same claim
				 * on the muxing side: `pertitle-av1-fmp4-dash-on-aws` declares 2 per-title
				 * muxings and its manifest honestly enumerates 4 video rungs, because the plan's
				 * own `forcedRenditionAboveHighestFixedRepresentation` and `minBitrate` produce
				 * two of them (the arithmetic is in `verifyPerTitleRungs`).
				 *
				 * So the same split: at least one variant is a FAIL if missing, and more
				 * variants than templates is a WARN that names why it can legitimately happen.
				 */
				report.assert(
					`${id}:variants`,
					"manifest",
					videoVariants.length > 0,
					`a per-title master declares at least one video variant — the encoder chooses the ladder — ${videoVariants.length}`,
				);
				if (videoVariants.length > manifest.videoEntries) {
					report.warn(
						`${id}:variants-above-templates`,
						"manifest",
						`${videoVariants.length} variants from ${manifest.videoEntries} per-title template(s) — more than the templates alone explain, which the plan's perTitle config can legitimately produce (forcedRenditionAboveHighestFixedRepresentation, a minBitrate floor rung, autoRepresentations)`,
					);
				}
			} else {
				const selection = manifest.hlsAudioGroups
					? selectedHlsAudioGroups(manifest.hlsAudioGroups, parsed)
					: undefined;
				const videoEntries = selection?.dropStream ? 0 : manifest.videoEntries;
				report.assert(
					`${id}:variants`,
					"manifest",
					videoVariants.length === videoEntries,
					`${videoEntries} video variant(s) — ${videoVariants.length}`,
				);
			}
			if (manifest.hlsMasterVersion) {
				const want = Number(manifest.hlsMasterVersion.replace(/^HLS_V/, ""));
				report.assert(
					`${id}:version`,
					"manifest",
					parsed.version === want,
					`EXT-X-VERSION ${want} — ${parsed.version ?? "absent"}`,
				);
			}
			// A VOD MEDIA playlist must be closed or a player waits forever. A MASTER
			// carries no ENDLIST, so the check applies only when this file is not one
			// (variants present ⇒ master).
			// …and a master is identified by declaring renditions of ANY kind, not by
			// having video variants — otherwise an audio-only master is mistaken for a
			// media playlist and required to carry an ENDLIST it never has.
			const isMaster = parsed.variants.length > 0 || parsed.media.length > 0;
			report.checks.push(
				...(await collectHlsReferenceChecks(deps, id, manifest, parsed)),
			);
			if (!isMaster) {
				report.assert(
					`${id}:endlist`,
					"manifest",
					/#EXT-X-ENDLIST/.test(text),
					"a VOD media playlist must end with #EXT-X-ENDLIST",
				);
			}
			/*
			 * THE CHILD WALK . The engine used to read the master
			 * only; every media playlist — the files a player actually fetches —
			 * went unread, which is how `EXT-X-VERSION:4` beside `EXT-X-MAP` and
			 * a master whose children were all empty passed. Every URI the master
			 * references is read, must parse, must close (VOD), must carry at
			 * least one segment, must carry EXT-X-MAP when the leg is fMP4, and
			 * must carry the pinned media version when the plan pinned one.
			 */
			const hlsVariantMatches = manifest.manifestRenditions
				? matchHlsVariants(
						manifest.manifestRenditions,
						parsed,
						manifest.hlsAudioGroups,
					)
				: undefined;
			const storageRoot = new URL("https://objects.invalid/");
			const masterUrl = storageObjectUrl(storageRoot, key);
			const resolveChild = (uri: string) =>
				referencedObjectKey(uri, masterUrl, storageRoot);
			const hasConfiguredVideoGroup = hlsVideoGroupMatcher(
				parsed,
				manifest.hlsAdditionalMedia,
				resolveChild,
				[
					...audioVariantUris,
					...(manifest.manifestRenditions?.audio.flatMap(({ uri }) =>
						uri === undefined ? [] : [uri],
					) ?? []),
				],
			);
			// Per-title masters walk too (review-325 I2): the child URIs come
			// from the PARSED master at verify time, so the ladder's size is
			// never needed in advance — only the exact-count checks are.
			if (isMaster) {
				const listing = await listDeclaredManifestMedia(
					deps,
					expected,
					manifest,
				);
				const aes = manifest.hlsAes;
				const clearPackedAudio = new Set(
					manifest.hlsClearPackedAudio?.map(resolveChild),
				);
				const { encrypted: encryptedChildren, ambiguous } =
					bindHlsAesChildWriters(aes?.children ?? [], resolveChild);
				const plannedChildren = new Set(
					manifest.hlsChildFiles?.map(resolveChild),
				);
				if (aes && manifest.perTitle && hlsVariantMatches) {
					const { variants } = hlsVariantMatches;
					// Generated variants are separate playlist writers. AUDIO attributes
					// merely link to their media groups, even when many variants share one.
					const generated = [
						...variants.unmatchedObserved.filter(
							(row) => hasHlsVideoMetadata(row) || row.codecs === undefined,
						),
						...variants.pairs.flatMap(({ expected, observed }) =>
							expected.kind === "audio" &&
							hasHlsVideoMetadata(observed) &&
							!hasConfiguredVideoGroup(observed)
								? [observed]
								: [],
						),
					];
					for (const { uri } of generated) {
						const object = resolveChild(uri);
						if (
							object !== undefined &&
							plannedChildren.has(object) &&
							(aes.perTitle.length > 0 || encryptedChildren.has(object))
						)
							ambiguous.add(object);
					}
				}
				if (ambiguous.size > 0)
					report.fail(
						`${id}:aes-child-routes`,
						"manifest",
						`HLS AES playlist objects assigned to different media writers include ${[...ambiguous].join(", ")}`,
					);
				const uris = [
					...parsed.variants.map((v) => v.uri),
					...parsed.media.flatMap((m) => (m.uri ? [m.uri] : [])),
				].filter((u) => u !== "" && !/^https?:/.test(u));
				report.assert(
					`${id}:children-referenced`,
					"manifest",
					uris.length > 0,
					`the master references ${uris.length} child playlist(s)`,
				);
				for (const uri of new Set(uris)) {
					const cid = `${id}:child:${uri.replace(/\W+/g, "-")}`;
					const childKey = resolveChild(uri);
					if (childKey === undefined) {
						report.fail(
							cid,
							"manifest",
							"The child playlist URI is malformed or outside the manifest storage root",
						);
						continue;
					}
					if (ambiguous.has(childKey)) continue;
					let child: string;
					try {
						child = await deps.readText(manifest.outputKey, childKey);
					} catch (err) {
						report.fail(
							cid,
							"manifest",
							`child playlist ${childKey} is not readable: ${err instanceof Error ? err.message : String(err)}`,
						);
						continue;
					}
					const segmentCount = (child.match(/#EXTINF:/g) ?? []).length;
					report.assert(
						`${cid}:segments`,
						"manifest",
						segmentCount > 0,
						`${childKey} lists ${segmentCount} segment(s)`,
					);
					report.assert(
						`${cid}:endlist`,
						"manifest",
						/#EXT-X-ENDLIST/.test(child),
						`${childKey} must end with #EXT-X-ENDLIST (VOD)`,
					);
					// Closure of THIS child's references .
					const childParsed = await deps.parseHls(child).catch(() => undefined);
					if (clearPackedAudio.has(childKey)) {
						const segments = childParsed?.mediaSegments;
						report.assert(
							`${cid}:clear-packed-audio`,
							"manifest",
							!!segments?.length &&
								segments.every(
									({ encrypted, aes128, identityAesKey }) =>
										!encrypted && !aes128 && !identityAesKey,
								),
							"Clear Packed Audio must declare media segments without active encryption",
						);
					}
					const aesDrmKey = encryptedChildren.get(childKey);
					const candidates = aesDrmKey
						? [aesDrmKey]
						: manifest.perTitle &&
								!plannedChildren.has(childKey) &&
								videoVariantUris.has(uri)
							? (aes?.perTitle ?? [])
							: [];
					const requiresAes =
						!!aesDrmKey ||
						(candidates.length > 0 && aes?.allPerTitleEncrypted === true);
					const routes = expected.drm
						.filter((drm) => candidates.includes(drm.drmKey))
						.flatMap((drm) => {
							const paths = aesMediaPaths(drm, expected);
							return paths ? [{ drm, ...paths }] : [];
						});
					const sampleAes = routes.some(({ drm }) => drm.sampleAesFmp4);
					const method = sampleAes ? "SAMPLE-AES" : "AES-128";
					const signalingId = `${cid}:${method.toLowerCase()}`;
					if (
						manifest.hlsAdditionalMedia?.some(
							(media) => media.uri === uri && media.vttUrl !== undefined,
						)
					) {
						report.skip(
							`${cid}:media-closure`,
							"manifest",
							"External WebVTT references are checked separately; remote bytes were not fetched",
						);
						report.skip(
							`${cid}:media-decodes`,
							"manifest",
							"External WebVTT bytes were not fetched",
						);
					} else if (childParsed?.segmentUris === undefined) {
						if (requiresAes) {
							report.fail(
								signalingId,
								"manifest",
								`${method} signaling requires parsed media segments`,
							);
						}
						report.skip(
							`${cid}:reference-bytes`,
							"manifest",
							"The parser exposed no media references, so their byte ranges cannot be checked",
						);
						report.skip(
							`${cid}:media-closure`,
							"manifest",
							"the parser exposed no segment URIs for this child — its referenced bytes cannot be checked",
						);
						report.skip(
							`${cid}:media-decodes`,
							"manifest",
							"nothing to assemble — no segment URIs were exposed",
						);
					} else {
						const relative = (u: string) => !/^https?:/.test(u);
						const playlistUrl = storageObjectUrl(storageRoot, childKey);
						const parsedReferences = childParsed.mediaSegments?.flatMap(
							(segment) => [
								...(segment.map ? [{ ...segment.map, init: true }] : []),
								{ ...segment, init: false },
							],
						) ?? [
							...(childParsed.mapUri
								? [{ uri: childParsed.mapUri, init: true }]
								: []),
							...childParsed.segmentUris.map((uri) => ({ uri, init: false })),
						];
						const objects: HlsVideoReferences["objects"] = [];
						let unresolved = false;
						for (const reference of parsedReferences) {
							const key = referencedObjectKey(
								reference.uri,
								playlistUrl,
								storageRoot,
							);
							if (key === undefined) unresolved = true;
							else
								objects.push({
									key,
									reference: reference.uri,
									init: reference.init,
									...("byteRange" in reference && reference.byteRange
										? { range: reference.byteRange }
										: {}),
								});
						}
						const targetSegments = objects.filter((object) => !object.init);
						const matchesAesTargets = routes.some(({ segmentDirectory }) =>
							targetSegments.some(
								(object) => segmentDirectory(object.key) !== undefined,
							),
						);
						const protectedMedia = requiresAes || matchesAesTargets;
						if (protectedMedia) {
							const segments = childParsed.mediaSegments ?? [];
							const keyObjects = routes
								.map(({ drm, segmentDirectory }) => {
									const objects = new Set<string>();
									const matches = segments.every((segment) => {
										if (!drm.hlsKeyFileUri) return segment.aes128 === true;
										const key = segment.identityAesKey;
										if (key?.method !== method) return false;
										const media = referencedObjectKey(
											segment.uri,
											playlistUrl,
											storageRoot,
										);
										if (media === undefined) return false;
										const directory = segmentDirectory(media);
										const keyObject = referencedObjectKey(
											key.uri,
											playlistUrl,
											storageRoot,
										);
										if (
											directory === undefined ||
											keyObject === undefined ||
											keyObject !== `${directory}${drm.hlsKeyFileUri}`
										)
											return false;
										objects.add(keyObject);
										return true;
									});
									return matches ? objects : undefined;
								})
								.find((objects) => objects !== undefined);
							report.assert(
								signalingId,
								"manifest",
								segments.length > 0 && keyObjects !== undefined,
								`${method} and the configured key reference are required for every media segment`,
							);
							if (keyObjects?.size) {
								report.assert(
									`${cid}:aes-key-object`,
									"manifest",
									[...keyObjects].every((object) => {
										const size = listing.get(object);
										return (
											listing.has(object) && (size === undefined || size === 16)
										);
									}),
									"Each referenced AES key object must exist and report 16 bytes when its size is available",
								);
							}
							report.assert(
								`${cid}:aes-segment-target`,
								"manifest",
								targetSegments.length > 0 &&
									!unresolved &&
									routes.some(
										({ drm, segmentDirectory, initDirectory }) =>
											targetSegments.every(
												(object) => segmentDirectory(object.key) !== undefined,
											) &&
											(!drm.sampleAesFmp4 ||
												segments.every(({ uri, map }) => {
													const media = referencedObjectKey(
														uri,
														playlistUrl,
														storageRoot,
													);
													const init =
														map &&
														referencedObjectKey(
															map.uri,
															playlistUrl,
															storageRoot,
														);
													if (media === undefined || init === undefined)
														return false;
													const directory = segmentDirectory(media);
													return (
														directory !== undefined &&
														initDirectory(init) === directory
													);
												})),
									),
								"Media references must match the selected encrypted output folder and object names",
							);
						}
						const byteCheck = unresolved
							? {
									id: `${cid}:reference-bytes`,
									area: "manifest" as const,
									verdict: "FAIL" as const,
									detail:
										"A child media URI is malformed or outside the manifest storage root",
								}
							: checkHlsReferenceObjects(
									`${cid}:reference-bytes`,
									objects,
									[...listing].map(([key, size]) => ({
										key,
										...(size !== undefined ? { size } : {}),
									})),
								);
						report.checks.push(byteCheck);
						const hasMap =
							childParsed.mapUri !== undefined && relative(childParsed.mapUri);
						const references = [
							...(hasMap && childParsed.mapUri ? [childParsed.mapUri] : []),
							...childParsed.segmentUris.filter(relative),
						];
						const keys = references.map((reference) =>
							referencedObjectKey(reference, playlistUrl, storageRoot),
						);
						if (keys.some((object) => object === undefined)) {
							report.fail(
								`${cid}:media-closure`,
								"manifest",
								"A child media URI is malformed or outside the manifest storage root",
							);
							report.skip(
								`${cid}:media-decodes`,
								"manifest",
								"Unresolved media references cannot be assembled",
							);
						} else {
							const resolved = keys.filter(
								(object): object is string => object !== undefined,
							);
							const mapKey = hasMap ? resolved.shift() : undefined;
							await verifyMediaClosure(
								report,
								deps,
								manifest.outputKey,
								listing,
								cid,
								{
									...(mapKey ? { mapKey } : {}),
									segmentKeys: resolved,
									...(protectedMedia
										? {
												aesProbeSkip: sampleAes
													? SAMPLE_AES_SAMPLE_REQUIRED
													: AES128_SAMPLE_REQUIRED,
											}
										: {}),
								},
							);
						}
					}
					if (
						videoVariantUris.has(uri) &&
						(manifest.hlsVideoLeg === "FMP4" || manifest.hlsVideoLeg === "CMAF")
					) {
						report.assert(
							`${cid}:map`,
							"manifest",
							/#EXT-X-MAP:/.test(child),
							`${childKey} is an fMP4 media playlist and must carry EXT-X-MAP (the init segment)`,
						);
					}
					if (manifest.hlsMediaVersion) {
						const want = Number(manifest.hlsMediaVersion.replace(/^HLS_V/, ""));
						const got = /#EXT-X-VERSION:(\d+)/.exec(child);
						report.assert(
							`${cid}:version`,
							"manifest",
							got !== null && Number(got[1]) === want,
							`${childKey} EXT-X-VERSION ${want} — ${got?.[1] ?? "absent"}`,
						);
					}
					if (/#EXT-X-MAP:/.test(child)) {
						const got = /#EXT-X-VERSION:(\d+)/.exec(child);
						const v = got ? Number(got[1]) : 0;
						if (v > 0 && v < 6) {
							report.warn(
								`${cid}:map-version`,
								"manifest",
								`${childKey} carries EXT-X-MAP at EXT-X-VERSION:${v} — RFC 8216 §7 places EXT-X-MAP at version 6 (players tolerate it; strict validators do not)`,
							);
						}
					}
				}
			}
			// Bind each child to its planned rendition (row 272). Run whether or not
			// the file parsed AS a master: if it did not, its variants/media are
			// empty and each planned rendition's `:present` FAILs — the right verdict
			// for a manifest that never enumerated them.
			if (manifest.hlsDefault) {
				await bindDefaultHlsTopology(
					report,
					id,
					manifest,
					parsed,
					deps,
					expected.muxings,
				);
			} else if (manifest.manifestRenditions) {
				bindHlsTopology(
					report,
					id,
					manifest.manifestRenditions,
					parsed,
					{
						perTitle: manifest.perTitle,
						hasConfiguredVideoGroup,
						...(manifest.hlsAudioGroups
							? { hlsAudioGroups: manifest.hlsAudioGroups }
							: {}),
						...(deps.perTitleActual
							? { perTitleActual: deps.perTitleActual }
							: {}),
					},
					hlsVariantMatches,
				);
			}
		}

		if (manifest.kind === "DASH") {
			let parsed: ParsedDash;
			try {
				parsed = await deps.parseDash(text);
			} catch (err) {
				report.fail(
					`${id}:parse`,
					"manifest",
					`a real DASH parser rejected ${key}: ${err instanceof Error ? err.message : String(err)}`,
				);
				continue;
			}
			report.pass(
				`${id}:parse`,
				"manifest",
				`accepted by mpd-parser: ${parsed.representations.length} representation(s), ${parsed.periods} period(s)`,
			);
			// Same per-title reasoning as HLS above: `videoEntries` is a TEMPLATE count and
			// the encoder picks the ladder, so equality failed a correct encode
			// (`8 representation(s) — 4` against an honest MPD). Audio is NOT per-title, so
			// its count still holds exactly and stays the floor.
			/*
			 * Per KIND, not per total . Paid case 8 shipped an MPD with
			 * two audio representations and zero video beside four encoded WebM
			 * ladders; a total-only check can be satisfied by the wrong mix, and
			 * "4 video + 0 audio" passes "expected 4" as readily as "2 + 2".
			 */
			if (manifest.dashPeriods) {
				verifyDefaultDashPeriods(report, id, manifest, parsed, deps);
			} else {
				const videoReps = parsed.representations.filter(
					(r) => r.kind === "video",
				).length;
				const audioReps = parsed.representations.filter(
					(r) => r.kind === "audio",
				).length;
				const textReps = parsed.representations.filter(
					(r) => r.kind === "text",
				).length;
				const unknownReps = parsed.representations.filter(
					(r) => r.kind === "unknown",
				).length;
				// Per-title (review-325 I2): the template count is a FLOOR, as the
				// pre-existing total check already reasons — at least one video
				// representation, or paid case 8's audio-only MPD passes again.
				report.assert(
					`${id}:video-representations`,
					"manifest",
					manifest.perTitle
						? videoReps > 0
						: videoReps === manifest.videoEntries,
					manifest.perTitle
						? `per-title: at least one video representation — ${videoReps}`
						: `${manifest.videoEntries} video representation(s) — ${videoReps}`,
				);
				report.assert(
					`${id}:audio-representations`,
					"manifest",
					audioReps === manifest.audioEntries,
					`${manifest.audioEntries} audio representation(s) — ${audioReps}`,
				);
				report.assert(
					`${id}:text-representations`,
					"manifest",
					textReps === (manifest.textEntries ?? 0),
					`${manifest.textEntries ?? 0} text representation(s) — ${textReps}`,
				);
				if (manifest.imageEntries !== undefined)
					report.assert(
						`${id}:image-representations`,
						"manifest",
						parsed.representations.filter((row) => row.kind === "image")
							.length === manifest.imageEntries,
						`${manifest.imageEntries} image representation(s)`,
					);
				if (unknownReps > 0) {
					report.warn(
						`${id}:unclassified-representations`,
						"manifest",
						`${unknownReps} representation(s) declare neither contentType, mimeType, nor geometry — not counted toward either kind`,
					);
				}
			}
			await verifyDashFileReferences(report, deps, id, manifest, parsed, key);
			// Closure of every resolved playlist's references : the
			// parser expands the template/timeline/list into the objects a player
			// requests; without that expansion nothing can be checked, and the
			// report says so rather than passing.
			if (parsed.playlists && parsed.playlists.length > 0) {
				const listing = await listDeclaredManifestMedia(
					deps,
					expected,
					manifest,
				);
				const mpdDir = key.slice(0, key.lastIndexOf("/") + 1);
				const relative = (u: string) => !/^https?:/.test(u);
				const playlistIds = parsed.playlists.map((playlist, index) =>
					(playlist.id ?? `${playlist.kind}-${index}`).replace(/\W+/g, "-"),
				);
				const counts = new Map<string, number>();
				for (const value of playlistIds)
					counts.set(value, (counts.get(value) ?? 0) + 1);
				for (const [index, playlist] of parsed.playlists.entries()) {
					const name = playlistIds[index] as string;
					const pid = `${id}:playlist:${name}${(counts.get(name) ?? 0) > 1 ? `:period-${playlist.periodIndex ?? playlist.periodIndices?.join("-") ?? "unknown"}:entry-${index}` : ""}`;
					await verifyMediaClosure(
						report,
						deps,
						manifest.outputKey,
						listing,
						pid,
						{
							...(playlist.mapUri && relative(playlist.mapUri)
								? { mapKey: resolveReferencedKey(mpdDir, playlist.mapUri) }
								: {}),
							segmentKeys: playlist.segmentUris
								.filter(relative)
								.map((u) => resolveReferencedKey(mpdDir, u)),
						},
					);
				}
			} else {
				report.skip(
					`${id}:media-closure`,
					"manifest",
					"the parser exposed no resolved playlists — the referenced bytes cannot be checked",
				);
			}
			const textEntries = manifest.textEntries ?? 0;
			const imageEntries = manifest.imageEntries ?? 0;
			const wantTotal =
				manifest.videoEntries +
				manifest.audioEntries +
				textEntries +
				imageEntries;
			if (manifest.dashPeriods) {
				// Default counts and topology are checked against each declared period above.
			} else if (manifest.perTitle) {
				// Floor FAILS, ceiling WARNS — see the HLS branch above and
				// `verifyPerTitleRungs`. A real MPD enumerated 5 representations against a
				// ceiling of 3 and was right.
				const floor = Math.max(
					1,
					manifest.audioEntries + textEntries + imageEntries + 1,
				);
				if (parsed.representations.length > wantTotal) {
					report.warn(
						`${id}:representations-above-templates`,
						"manifest",
						`${parsed.representations.length} representations from ${manifest.audioEntries} audio + ${textEntries} text + ${manifest.videoEntries} per-title video template(s) — more than the templates alone explain, which the plan's perTitle config can legitimately produce`,
					);
				}
				report.assert(
					`${id}:representations`,
					"manifest",
					parsed.representations.length >= floor,
					`a per-title MPD declares at least ${floor} representations (${manifest.audioEntries} audio + ${textEntries} text + at least 1 encoder-chosen video) — ${parsed.representations.length}`,
				);
			} else {
				report.assert(
					`${id}:representations`,
					"manifest",
					parsed.representations.length === wantTotal,
					`${wantTotal} representation(s) — ${parsed.representations.length}`,
				);
			}
			// The dash-segment-timeline fixture exists for exactly this: TEMPLATE and
			// TIMELINE are different addressing modes and a plan pins one per manifest.
			if (manifest.dashRepresentationType && !manifest.dashOnDemand) {
				const want = manifest.dashRepresentationType;
				const wrong = parsed.representations.filter(
					(r) =>
						// IMSC references a complete TTML file through BaseURL;
						// segmented subtitles still obey the manifest's addressing mode.
						!(r.kind === "text" && r.addressing === "BASE") &&
						r.kind !== "image" &&
						!(
							r.addressing === "BASE" &&
							r.baseUrl &&
							manifest.dashProgressiveFiles?.includes(
								resolveReferencedKey(
									key.slice(0, key.lastIndexOf("/") + 1),
									r.baseUrl,
								),
							)
						) &&
						r.addressing !== want &&
						r.addressing !== "UNKNOWN",
				);
				report.assert(
					`${id}:addressing`,
					"manifest",
					wrong.length === 0,
					`every segmented representation addressed by ${want} — ${wrong.length} use(s) something else (${[...new Set(wrong.map((r) => r.addressing))].join(", ") || "none"})`,
				);
			}
			if (manifest.dashOnDemand) {
				const media = parsed.representations.filter(
					(row) => row.kind !== "image",
				);
				const base = media.filter((r) => r.addressing === "BASE");
				report.assert(
					`${id}:ondemand`,
					"manifest",
					base.length === media.length,
					`ON_DEMAND means SegmentBase for every media representation — ${base.length}/${media.length}`,
				);
			}
			// Bind codec↔AdaptationSet and each video representation to the plan
			// (row 272). Always run when the plan declares a topology, so a missing
			// representation FAILs rather than vanishing.
			if (manifest.manifestRenditions && !manifest.dashPeriods) {
				bindDashTopology(report, id, manifest.manifestRenditions, parsed, {
					perTitle: manifest.perTitle,
					...(deps.perTitleActual
						? { perTitleActual: deps.perTitleActual }
						: {}),
				});
			}
		}

		if (manifest.kind === "SMOOTH") {
			// The expectation stores the server name first and the client name second.
			const server = manifest.files.length > 1 && index === 0;
			const counts = server
				? smoothServerTracks(text)
				: smoothClientQualityLevels(text);
			const perTitleVideo = manifest.perTitle && manifest.videoEntries > 0;
			const valid =
				counts !== undefined &&
				(counts.video > 0 || counts.audio > 0) &&
				(perTitleVideo
					? counts.video > 0
					: counts.video === manifest.videoEntries) &&
				counts.audio === manifest.audioEntries;
			const wanted = `${perTitleVideo ? "at least 1" : manifest.videoEntries} video, ${manifest.audioEntries} audio`;
			const found = counts
				? `${counts.video} video, ${counts.audio} audio`
				: "invalid XML or manifest structure";
			const detail = `expected ${wanted} — ${found}`;
			if (server) {
				report.assert(
					`${id}:smooth`,
					"manifest",
					valid,
					`${key} SMIL media references (${detail})`,
				);
				continue;
			}
			report.assert(
				`${id}:smooth`,
				"manifest",
				counts !== undefined,
				`${key} must be a SmoothStreamingMedia client manifest`,
			);
			report.assert(
				`${id}:quality-levels`,
				"manifest",
				valid,
				`QualityLevel elements (${detail})`,
			);
		}
	}
}

/** A generated representation must reference its captured RESULT, not an alias of another rung. */
function verifyDefaultDashPerTitleCoverage(
	report: ReportBuilder,
	id: string,
	manifest: ExpectedManifest,
	parsed: ParsedDash,
	periodIndex: number,
	deps: EngineDeps,
	selected: ReturnType<typeof scopedPerTitleResults>,
): void {
	if (selected.status !== "complete") return;
	const population = deps.perTitlePopulations;
	const outputId = deps.providerOutputIds?.[manifest.outputKey];
	const covered = new Set<string>();
	let unresolved = !outputId || !parsed.playlists?.length;
	if (population?.status === "complete" && outputId) {
		const root = new URL("https://manifest-storage.invalid/");
		const mpdUrl = storageObjectUrl(
			root,
			`${manifest.dir.prefix}${manifest.files[0] ?? "stream.mpd"}`,
		);
		for (const playlist of parsed.playlists ?? []) {
			if (playlist.kind !== "video") continue;
			const periods =
				playlist.periodIndices ??
				(playlist.periodIndex === undefined ? [] : [playlist.periodIndex]);
			if (parsed.periods > 1 && !periods.length) {
				unresolved = true;
				continue;
			}
			if (periods.length && !periods.includes(periodIndex)) continue;
			const refs = [
				...(playlist.mapUri ? [playlist.mapUri] : []),
				...playlist.segmentUris,
			];
			const keys = refs.map((uri) => referencedObjectKey(uri, mpdUrl, root));
			if (
				!playlist.segmentUris.length ||
				keys.some((key) => key === undefined)
			) {
				unresolved = true;
				continue;
			}
			const matches = selected.results.filter((result) =>
				population.deliveryMuxings.some(
					(muxing) =>
						muxing.streamId === result.streamId &&
						muxing.templateRendition === result.templateRendition &&
						(manifest.dashOnDemand
							? ["MP4", "PROGRESSIVE_WEBM"]
							: ["FMP4", "CMAF", "WEBM"]
						).includes(muxing.muxingType.toUpperCase()) &&
						muxing.legs.some((leg) => {
							if (leg.outputId !== outputId || leg.streamId !== result.streamId)
								return false;
							const directory = leg.resolvedPath.replace(/^\/+|\/+$/g, "");
							return (
								directory.length > 0 &&
								keys.every((key) => key?.startsWith(`${directory}/`))
							);
						}),
				),
			);
			if (matches.length === 1 && matches[0]) covered.add(matches[0].streamId);
			else if (matches.length > 1 || periods.length > 1) unresolved = true;
		}
	}
	for (const result of selected.results) {
		const cid = `${id}:pertitle-result:${result.streamId}:present`;
		if (!covered.has(result.streamId) && unresolved)
			report.skip(
				cid,
				"manifest",
				`UNVERIFIED — resolved period/media identities cannot establish whether RESULT ${result.streamId} is present`,
			);
		else
			report.assert(
				cid,
				"manifest",
				covered.has(result.streamId),
				`Selected RESULT ${result.streamId} must be referenced in this period; alternative representations cannot replace another RESULT`,
			);
	}
}

function verifyDefaultDashPeriods(
	report: ReportBuilder,
	id: string,
	manifest: ExpectedManifest,
	parsed: ParsedDash,
	deps: EngineDeps,
): void {
	const periods = manifest.dashPeriods ?? [];
	report.assert(
		`${id}:period-count`,
		"manifest",
		parsed.periods === periods.length,
		`${periods.length} configured period(s) — ${parsed.periods}`,
	);
	const identified =
		parsed.periods === 1 ||
		parsed.representations.every((row) => row.periodIndex !== undefined);
	for (const [index, period] of periods.entries()) {
		const pid = `${id}:period:${index}`;
		if (!identified) {
			report.skip(
				`${pid}:selection-metadata`,
				"manifest",
				"The parser did not expose period identity; per-period selection cannot be verified",
			);
			continue;
		}
		const representations = parsed.representations.filter(
			(row) => (row.periodIndex ?? 0) === index,
		);
		const selected = scopedPerTitleResults(
			deps.perTitlePopulations,
			period.perTitleSelection,
		);
		const population = deps.perTitlePopulations;
		if (
			population?.status === "complete" &&
			population.results.every(
				(result) => result.templateRendition !== undefined,
			)
		)
			for (const template of (period.perTitleSelection ?? []).filter(
				(row) => !row.optional && !row.conditional,
			))
				report.assert(
					`${pid}:pertitle-required:${template.renditionKey}`,
					"manifest",
					population.results.some(
						(result) => result.templateRendition === template.renditionKey,
					),
					`Selected fixed Per-Title template ${template.renditionKey} must produce a captured RESULT`,
				);
		for (const kind of ["video", "audio", "text"] as const) {
			const seen = representations.filter((row) => row.kind === kind).length;
			const { min: configuredMinimum, max } = period.counts[kind];
			const min =
				kind === "video" && selected.status === "complete"
					? Math.max(
							configuredMinimum,
							selected.results.length +
								period.topology.video.filter((row) => !row.optional).length,
						)
					: configuredMinimum;
			report.assert(
				`${pid}:${kind}-representations`,
				"manifest",
				seen >= min && (max === undefined || seen <= max),
				`${kind} representation count in [${min}, ${max ?? "runtime-defined"}] — ${seen}`,
			);
		}
		verifyDefaultDashPerTitleCoverage(
			report,
			pid,
			manifest,
			parsed,
			index,
			deps,
			selected,
		);
		report.assert(
			`${pid}:representation-kinds`,
			"manifest",
			representations.every(
				(row) => row.kind !== "unknown" && row.kind !== "image",
			),
			"Every Default representation belongs to a selected video, audio or subtitle family",
		);
		if (period.unverified.length)
			report.skip(
				`${pid}:selection-metadata`,
				"manifest",
				`Default selection is partially unverified: ${period.unverified.join("; ")}`,
			);
		bindDashTopology(
			report,
			pid,
			period.topology,
			{
				...parsed,
				representations,
				adaptationSets: parsed.adaptationSets?.filter(
					(row) => (row.periodIndex ?? 0) === index,
				),
			},
			{
				perTitle: period.perTitle,
				...(period.perTitle
					? {
							perTitleActual: scopedPerTitleVideoFamilies(
								deps.perTitlePopulations,
								period.perTitleSelection,
							),
						}
					: {}),
			},
		);
	}
	if (!identified) {
		for (const kind of ["video", "audio", "text"] as const) {
			const seen = parsed.representations.filter(
				(row) => row.kind === kind,
			).length;
			const min = periods.reduce(
				(sum, period) => sum + period.counts[kind].min,
				0,
			);
			const max = periods.some(
				(period) => period.counts[kind].max === undefined,
			)
				? undefined
				: periods.reduce(
						(sum, period) => sum + (period.counts[kind].max ?? 0),
						0,
					);
			report.assert(
				`${id}:${kind}-representations`,
				"manifest",
				seen >= min && (max === undefined || seen <= max),
				`Combined ${kind} count in [${min}, ${max ?? "runtime-defined"}] — ${seen}; period assignment remains unverified`,
			);
		}
	}
}

async function verifyDashFileReferences(
	report: ReportBuilder,
	deps: EngineDeps,
	id: string,
	manifest: ExpectedManifest,
	parsed: ParsedDash,
	key: string,
): Promise<void> {
	const available = [...parsed.representations];
	for (const [index, subtitle] of (
		manifest.dashExternalSubtitles ?? []
	).entries()) {
		const sid = `${id}:external-subtitle:${index}`;
		const match = available.findIndex(
			(row) =>
				row.kind === "text" &&
				row.baseUrl === subtitle.url &&
				(row.language === undefined || row.language === subtitle.language),
		);
		const representation =
			match >= 0 ? available.splice(match, 1)[0] : undefined;
		report.assert(
			`${sid}:reference`,
			"manifest",
			representation !== undefined,
			"External subtitle representation must reference its configured URL and language",
		);
		if (representation?.language === undefined)
			report.skip(
				`${sid}:language`,
				"manifest",
				"The parser exposed no language for the configured external subtitle",
			);
		else
			report.assert(
				`${sid}:language`,
				"manifest",
				representation.language === subtitle.language,
				`External subtitle language is ${subtitle.language}`,
			);
		report.skip(
			`${sid}:content`,
			"manifest",
			"External subtitle bytes were not fetched; URL binding does not prove remote availability or WebVTT validity",
		);
	}
	const directory = key.slice(0, key.lastIndexOf("/") + 1);
	for (const [index, file] of (manifest.dashProgressiveFiles ?? []).entries()) {
		const match = available.findIndex(
			(row) =>
				row.addressing === "BASE" &&
				row.baseUrl !== undefined &&
				resolveReferencedKey(directory, row.baseUrl) === file,
		);
		report.assert(
			`${id}:progressive-file:${index}`,
			"manifest",
			match >= 0,
			"Progressive representation must reference its configured complete media file",
		);
		if (match >= 0) available.splice(match, 1);
	}
	for (const [index, sprite] of (manifest.dashSprites ?? []).entries()) {
		const sid = `${id}:sprite:${index}`;
		const matches = imagePathMatcher(sprite.dir, sprite.filename, "sprite");
		const references = (row: ParsedDash["representations"][number]) =>
			row.imageUris?.length ? row.imageUris : row.baseUrl ? [row.baseUrl] : [];
		const match = available.findIndex(
			(row) =>
				row.kind === "image" &&
				references(row).length > 0 &&
				references(row).every(
					(uri) =>
						!/^[a-z][a-z\d+.-]*:/i.test(uri) &&
						matches(resolveReferencedKey(directory, uri)),
				),
		);
		const image = match >= 0 ? available.splice(match, 1)[0] : undefined;
		if (
			!image &&
			available.some(
				(row) => row.kind === "image" && references(row).length === 0,
			)
		) {
			report.skip(
				`${sid}:reference`,
				"manifest",
				"The image representation was observed, but its generated image references were not exposed by the parser",
			);
			continue;
		}
		report.assert(
			`${sid}:reference`,
			"manifest",
			image !== undefined,
			"Sprite representation must reference the configured image path and filename",
		);
		if (!image) continue;
		const keys = [
			...new Set(
				references(image).map((uri) => resolveReferencedKey(directory, uri)),
			),
		];
		const listing = new Map(
			(await deps.listAll(sprite.outputKey, sprite.dir.prefix)).map((row) => [
				row.key,
				row,
			]),
		);
		report.assert(
			`${sid}:file`,
			"manifest",
			keys.every((key) => listing.has(key)),
			`Every sprite image referenced by the MPD must exist in its declared output (${keys.length} referenced)`,
		);
		if (keys.some((key) => listing.get(key)?.size === undefined))
			report.skip(
				`${sid}:bytes`,
				"manifest",
				"The storage listing exposed no size for one or more referenced sprite images",
			);
		else
			report.assert(
				`${sid}:bytes`,
				"manifest",
				keys.every((key) => (listing.get(key)?.size ?? 0) > 0),
				"Every referenced sprite image must contain bytes",
			);
	}
}

function sameStringSet(
	left: readonly string[],
	right: readonly string[],
): boolean {
	const a = [...new Set(left)].sort();
	const b = [...new Set(right)].sort();
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Verify each captured provider delivery leg once, at its resolved path. */
async function verifyPerTitleDeliveryPopulation(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
): Promise<void> {
	const population = deps.perTitlePopulations;
	if (population === undefined) {
		return;
	}
	// Only QC evidence is expected for an explicitly measurement-only plan.
	// Never infer this from missing provider legs or an empty RESULT set.
	if (expected.qc?.only && expected.muxings.length === 0) {
		if (
			population.status === "complete" &&
			population.deliveryMuxings.length > 0
		)
			report.fail(
				"pertitle:delivery:unexpected",
				"muxing",
				"QC-only results include unexpected delivery muxings",
			);
		return;
	}
	const binding = bindPerTitleDelivery(
		expected,
		population,
		deps.providerOutputIds ?? {},
	);
	if (binding.status === "unverified") {
		report.skip(
			"pertitle:population",
			"muxing",
			`UNVERIFIED per-title RESULT population: ${binding.reason}`,
		);
		return;
	}

	for (const template of binding.templates) {
		const id = `pertitle:template:${template.templateRendition}`;
		if (template.outcome === "missing") {
			report.fail(
				id,
				"muxing",
				`fixed template ${template.templateRendition} has no attributed provider RESULT`,
			);
		} else if (template.outcome === "unverified") {
			report.skip(
				id,
				"muxing",
				`UNVERIFIED flexible template ${template.templateRendition}: one or more provider RESULTs remain unattributed, so pruning cannot be asserted`,
			);
		} else {
			report.pass(
				id,
				"muxing",
				template.outcome === "notGenerated"
					? `flexible template ${template.templateRendition}: notGenerated (the provider legitimately pruned it)`
					: `${template.templateRendition}: attributed provider RESULT generated`,
			);
		}
	}
	for (const [index, issue] of binding.issues.entries()) {
		report.add(
			`pertitle:issue:${issue.code}:${index}`,
			"muxing",
			issue.verdict,
			issue.detail,
		);
	}

	const ids = binding.bindings.map(({ id }) => id);
	report.assert(
		"pertitle:delivery:check-ids-unique",
		"muxing",
		new Set(ids).size === ids.length,
		`delivery check identities are unique — ${new Set(ids).size}/${ids.length}`,
	);
	report.assert(
		"pertitle:delivery:reuse",
		"muxing",
		binding.reusedLegIds.length === 0,
		binding.reusedLegIds.length === 0
			? "artefact reuse 0: no provider material leg satisfies two templates"
			: `provider material legs reused: ${binding.reusedLegIds.join(", ")}`,
	);
	// Every issue blocks a full-population closure: an unattributed RESULT has
	// material legs that cannot enter the template-bound checked set. Restricting
	// this to path/muxing issues let the attributed subset close while a same-run
	// RESULT remained outside it.
	const closureIssueRows = binding.issues;
	const nonVacuous =
		binding.eligibleLegIds.length > 0 && binding.checkedLegIds.length > 0;
	const closure =
		nonVacuous &&
		sameStringSet(binding.eligibleLegIds, binding.checkedLegIds) &&
		closureIssueRows.length === 0;
	const unboundMirrors = new Set(
		binding.bindings.flatMap(({ outputKey }) =>
			deps.unboundDeliveryMirrorOutputKeys?.has(outputKey) ? [outputKey] : [],
		),
	);
	const closureGaps = closureIssueRows
		.filter(({ verdict }) => verdict === "SKIP")
		.map(({ detail }) => detail);
	if (closure) {
		for (const outputKey of unboundMirrors)
			closureGaps.push(`No storage reader for delivery mirror "${outputKey}"`);
	}
	if (
		closureGaps.length > 0 &&
		!closureIssueRows.some((issue) => issue.verdict === "FAIL")
	) {
		report.skip(
			"pertitle:delivery:closure",
			"muxing",
			`UNVERIFIED output-leg closure — ${closureGaps.join("; ")}`,
		);
	} else {
		report.assert(
			"pertitle:delivery:closure",
			"muxing",
			closure,
			nonVacuous
				? `eligible provider output-leg set ${closure ? "equals" : "does not equal"} checked set — eligible [${binding.eligibleLegIds.join(", ")}], checked [${binding.checkedLegIds.join(", ")}]`
				: "provider output-leg closure is empty — no eligible material leg was checked",
		);
	}

	// Never emit the same delivery check id twice, even when corrupt evidence
	// itself carries a duplicate. The duplicate is already a FAIL above.
	const uniqueBindings = new Map<string, PerTitleDeliveryBinding>();
	for (const row of binding.bindings) {
		if (!uniqueBindings.has(row.id)) {
			uniqueBindings.set(row.id, row);
		}
	}
	for (const row of uniqueBindings.values()) {
		if (unboundMirrors.has(row.outputKey)) {
			report.skip(
				`pertitle:delivery:${row.id}`,
				"muxing",
				`No storage reader for delivery mirror "${row.outputKey}"`,
			);
			continue;
		}
		report.pass(
			`pertitle:delivery:${row.id}`,
			"muxing",
			`provider material leg ${row.actual.outputId}:${row.actual.resolvedPath} is bound once to ${row.expectedMuxing.muxingKey}`,
		);
		const { muxing, checks } = perTitleMediaExpectation(row);
		for (const check of checks) {
			report.add(check.id, "rendition", check.verdict, check.detail);
		}
		try {
			await verifyMuxing(report, deps, expected, muxing);
		} catch (error) {
			report.fail(
				`muxing:${muxing.muxingKey}:read`,
				"muxing",
				`could not inspect provider material leg ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (row.expectedDrm) {
			const drmKey = `${muxing.muxingKey}:drm`;
			const drm: ExpectedDrm = {
				...row.expectedDrm,
				drmKey,
				muxingKeys: [muxing.muxingKey],
				outputKey: row.outputKey,
				dir: muxing.dir,
			};
			try {
				await verifyDrm(
					report,
					deps,
					{
						...expected,
						muxings: [muxing],
						drm: [drm],
						// The captured provider binding verifies one physical output at a time.
						deliveryMirrorOutputKeys: undefined,
					},
					drm,
				);
			} catch (error) {
				report.fail(
					`drm:${drmKey}:read`,
					"drm",
					`could not inspect provider DRM leg ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}
}

function resultStreamCounts(population: {
	results: Array<{ streamId: string }>;
}): Map<string, number> {
	const counts = new Map<string, number>();
	for (const result of population.results) {
		counts.set(result.streamId, (counts.get(result.streamId) ?? 0) + 1);
	}
	return counts;
}

/** Verify one decodable QC score unit per provider RESULT, not per output mirror. */
async function verifyPerTitleQcPopulation(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
): Promise<void> {
	const population = deps.perTitlePopulations;
	const qc = expected.qc;
	if (qc === undefined) {
		return;
	}
	const perTitleKeys = new Set(
		qc.perTitleRenditionKeys ??
			expected.muxings
				.filter((muxing) => muxing.perTitle)
				.map((muxing) => muxing.renditionKey),
	);
	if (![...perTitleKeys].some((key) => qc.mirrorRenditionKeys.includes(key))) {
		return;
	}
	if (population?.status !== "complete") {
		report.skip(
			"qc:pertitle:population",
			"qc",
			`UNVERIFIED per-title QC population: ${population?.reason ?? "no provider RESULT evidence"}`,
		);
		return;
	}

	const resultCounts = resultStreamCounts(population);
	const resultIdentityKeys: string[] = [];
	const populationIssues: string[] = [];
	if (population.results.length === 0) {
		populationIssues.push("provider RESULT population is empty");
	}
	for (const [streamId, count] of resultCounts) {
		if (count !== 1) {
			populationIssues.push(
				`provider RESULT ${streamId} occurs ${count} times`,
			);
		}
	}
	for (const result of population.results) {
		if (resultCounts.get(result.streamId) !== 1) {
			continue;
		}
		if (result.templateRendition === undefined) {
			populationIssues.push(
				`provider RESULT ${result.streamId} is unattributed`,
			);
			continue;
		}
		if (!perTitleKeys.has(result.templateRendition)) {
			populationIssues.push(
				`provider RESULT ${result.streamId} names unknown template ${result.templateRendition}`,
			);
			continue;
		}
		resultIdentityKeys.push(`${result.templateRendition}:${result.streamId}`);
	}
	const eligibleResults = population.results.filter(
		(result) =>
			resultCounts.get(result.streamId) === 1 &&
			result.templateRendition !== undefined &&
			perTitleKeys.has(result.templateRendition),
	);
	for (const required of qc.requiredPerTitleRenditionKeys ?? []) {
		if (!eligibleResults.some((row) => row.templateRendition === required))
			populationIssues.push(
				`fixed template ${required} has no attributed provider RESULT`,
			);
	}
	const qcByStream = new Map<string, PerTitleActualQcUnit[]>();
	for (const unit of population.qc) {
		qcByStream.set(unit.streamId, [
			...(qcByStream.get(unit.streamId) ?? []),
			unit,
		]);
	}
	const qcIdentityKeys: string[] = [];
	for (const [streamId, units] of qcByStream) {
		if (units.length !== 1) {
			populationIssues.push(
				`provider RESULT ${streamId} has ${units.length} QC population rows`,
			);
			continue;
		}
		const unit = units[0] as PerTitleActualQcUnit;
		if (unit.templateRendition === undefined) {
			populationIssues.push(`QC unit for RESULT ${streamId} is unattributed`);
			continue;
		}
		if (!perTitleKeys.has(unit.templateRendition)) {
			populationIssues.push(
				`QC unit for RESULT ${streamId} names unknown template ${unit.templateRendition}`,
			);
			continue;
		}
		qcIdentityKeys.push(`${unit.templateRendition}:${streamId}`);
	}
	const resultSetClosed =
		populationIssues.length === 0 &&
		resultIdentityKeys.length > 0 &&
		sameStringSet(resultIdentityKeys, qcIdentityKeys) &&
		resultIdentityKeys.length === qcIdentityKeys.length;
	const expectedUnits: string[] = [];
	const checkedUnits: string[] = [];
	for (const result of eligibleResults) {
		const template = result.templateRendition as string;
		const units = qcByStream.get(result.streamId) ?? [];
		if (units.length !== 1) {
			report.fail(
				`qc:pertitle:result:${template}:${result.streamId}`,
				"qc",
				`RESULT ${result.streamId} must contribute exactly one QC score unit — found ${units.length}`,
			);
			continue;
		}
		const unit = units[0] as PerTitleActualQcUnit;
		const unitKey = `${template}:${unit.variant}`;
		expectedUnits.push(unitKey);
		const mirror = qc.mirrors.find(
			(candidate) => candidate.renditionKey === template,
		);
		if (!mirror) {
			report.fail(
				`qc:pertitle:unit:${template}:${result.streamId}`,
				"qc",
				`RESULT ${result.streamId} is attributed to ${template}, which has no planned QC mirror`,
			);
			continue;
		}
		// The scorer reads the primary mirror on this exact provider output.
		// A copy cannot stand in for missing primary evidence.
		const outputKey = mirror.outputKey;
		const primaryId = deps.providerOutputIds?.[outputKey];
		if (
			!primaryId ||
			Object.values(deps.providerOutputIds ?? {}).filter(
				(id) => id === primaryId,
			).length !== 1
		) {
			report.skip(
				`qc:pertitle:unit:${template}:${result.streamId}`,
				"qc",
				`UNVERIFIED: no unique provider output id is recorded for QC output ${outputKey}`,
			);
			continue;
		}
		const candidates = unit.mirrors.filter(
			(candidate) => candidate.outputId === primaryId,
		);
		const [selected] = candidates;
		if (!selected) {
			report.fail(
				`qc:pertitle:unit:${template}:${result.streamId}`,
				"qc",
				`RESULT ${result.streamId} has no decodable QC mirror on provider output ${primaryId}`,
			);
			continue;
		}
		const id = `qc:pertitle:unit:${template}:${result.streamId}:${unit.variant}`;
		const key = selected.resolvedPath + mirror.filename;
		const metadataOk = matchesPerTitleQcLeg(selected, mirror, result.streamId);
		report.assert(
			id,
			"qc",
			metadataOk,
			`QC score unit ${unitKey}: ${selected.outputId}:${selected.resolvedPath}${selected.filename ?? "(filename absent)"}; expected ${mirror.dir.pattern}${mirror.filename}`,
		);
		const candidateUnique = candidates.length === 1;
		if (!candidateUnique) {
			report.fail(
				`${id}:duplicate`,
				"qc",
				`the primary output contains ${candidates.length} candidate QC mirrors`,
			);
		}
		if (!metadataOk || !candidateUnique) continue;
		const listed = await deps.listAll(outputKey, selected.resolvedPath);
		const hit = listed.find(
			(object) =>
				object.key === key && !deps.foreignKeyFilter?.(key, object, outputKey),
		);
		if (
			!report.assert(
				`${id}:present`,
				"qc",
				hit !== undefined,
				`${key} — ${hit ? "present" : "absent"}`,
			) ||
			!hit
		) {
			continue;
		}
		const bytesOk = hit.size !== undefined && hit.size > 0;
		if (hit.size === undefined) {
			report.skip(
				`${id}:bytes`,
				"qc",
				`the listing reported no size for ${key}`,
			);
		} else {
			report.assert(
				`${id}:bytes`,
				"qc",
				hit.size > 0,
				`QC mirror must carry bytes — ${hit.size}`,
			);
		}
		try {
			const local = await deps.fetchConcatenated(outputKey, [key]);
			const probe = await deps.probe(local);
			const videoOk = (probe.height ?? 0) > 0;
			report.assert(
				`${id}:video`,
				"qc",
				videoOk,
				`the QC score unit must carry video — height ${probe.height ?? "none"}`,
			);
			if (metadataOk && candidateUnique && bytesOk && videoOk) {
				checkedUnits.push(unitKey);
			}
		} catch (error) {
			report.fail(
				`${id}:video`,
				"qc",
				`could not probe ${key}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const qcUnitKeys = population.qc
		.filter(
			(unit) =>
				resultCounts.get(unit.streamId) === 1 &&
				unit.templateRendition !== undefined &&
				perTitleKeys.has(unit.templateRendition),
		)
		.map((unit) => `${unit.templateRendition}:${unit.variant}`);
	report.assert(
		"qc:pertitle:result-set",
		"qc",
		resultSetClosed &&
			resultIdentityKeys.length === resultCounts.size &&
			sameStringSet(expectedUnits, qcUnitKeys) &&
			expectedUnits.length === qcUnitKeys.length,
		`provider RESULT/QC identity set equality — RESULT [${resultIdentityKeys.sort().join(", ")}], QC [${qcIdentityKeys.sort().join(", ")}]; score units RESULT [${expectedUnits.sort().join(", ")}], QC [${qcUnitKeys.sort().join(", ")}]${populationIssues.length ? `; ${populationIssues.join("; ")}` : ""}`,
	);
	report.assert(
		"qc:pertitle:closure",
		"qc",
		resultSetClosed &&
			expectedUnits.length > 0 &&
			sameStringSet(expectedUnits, checkedUnits) &&
			expectedUnits.length === checkedUnits.length,
		`QC expected/result set equality — expected [${expectedUnits.sort().join(", ")}], checked [${checkedUnits.sort().join(", ")}]`,
	);
}

/** The engine's entry point. */
export async function verifyArtefacts(
	expected: ExpectedArtefacts,
	deps: EngineDeps,
): Promise<VerificationReport> {
	const report = new ReportBuilder();
	if (expected.storageConflict) {
		report.fail(
			"hygiene:storage-conflict",
			"hygiene",
			expected.storageConflict,
		);
		return report.build(expected.planName);
	}
	const usesActualPerTitlePopulation = deps.perTitlePopulations !== undefined;
	await verifyPerTitleDeliveryPopulation(report, deps, expected);

	for (const muxing of expected.muxings) {
		if (usesActualPerTitlePopulation && muxing.perTitle) {
			continue;
		}
		await verifyMuxing(report, deps, expected, muxing);
	}
	for (const manifest of expected.manifests) {
		await verifyManifest(report, deps, manifest, expected);
	}
	for (const drm of expected.drm) {
		if (
			usesActualPerTitlePopulation &&
			expected.muxings.some(
				(muxing) =>
					muxing.perTitle && drm.muxingKeys.includes(muxing.muxingKey),
			)
		) {
			continue;
		}
		await verifyDrm(report, deps, expected, drm);
	}

	for (const thumb of expected.thumbnails) {
		const listed = await deps.listAll(thumb.outputKey, thumb.dir.prefix);
		const matches = imagePathMatcher(thumb.dir, thumb.pattern, "thumbnail");
		const hits = listed.filter(
			(object) =>
				(object.size === undefined || object.size > 0) &&
				matches(object.key) &&
				deps.foreignKeyFilter?.(object.key, object, thumb.outputKey) !== true,
		);
		const check = `thumbnails:${thumb.thumbnailKey}`;
		if (
			thumb.count === undefined &&
			hits.length > 0 &&
			hits.every(({ size }) => size === undefined)
		) {
			report.skip(check, "thumbnails", "Thumbnail sizes are unavailable");
			continue;
		}
		const expectedCount = thumb.count ?? "at least one";
		report.assert(
			check,
			"thumbnails",
			thumb.count === undefined ? hits.length > 0 : hits.length === thumb.count,
			`${expectedCount} thumbnail(s) matching ${thumb.pattern} — found ${hits.length}`,
		);
	}

	for (const sprite of expected.sprites) {
		const listed = (
			await deps.listAll(sprite.outputKey, sprite.dir.prefix)
		).filter(
			(o) => deps.foreignKeyFilter?.(o.key, o, sprite.outputKey) !== true,
		);
		const { directoryOf } = vodDestinationPath(
			sprite.dir.pattern,
			sprite.dir.templated,
		);
		const matches = sprite.spriteName
			? imagePathMatcher(sprite.dir, sprite.spriteName, "sprite")
			: undefined;
		const images = listed.filter(({ key }) => {
			if (matches) return matches(key);
			const folder = directoryOf(key);
			return (
				folder !== undefined &&
				/^[^/]+\.(jpe?g|png)$/i.test(key.slice(folder.length))
			);
		});
		report.assert(
			`sprites:${sprite.spriteKey}:images`,
			"sprites",
			images.length > 0,
			`at least one sprite image under ${sprite.dir.pattern} — found ${images.length}`,
		);
		if (sprite.vttName) {
			const vtt = listed.find(({ key }) => {
				const folder = directoryOf(key);
				return (
					folder !== undefined && key.slice(folder.length) === sprite.vttName
				);
			});
			report.assert(
				`sprites:${sprite.spriteKey}:vtt`,
				"sprites",
				vtt !== undefined,
				`sprite index ${sprite.vttName} — ${vtt?.key ?? "absent"}`,
			);
		}
	}

	/**
	 * ---- QC mirrors -------------------------------------------------------------
	 *
	 * The mirror MP4 the compiler creates for every video rendition, which NOTHING verified.
	 * `expected.qc` carried `mirrorRenditionKeys` and `mirrorDirSuffix` and the engine never
	 * read either field, so a `qc.only` plan verified nothing at all — and worse, it FAILed,
	 * because the expectation demanded delivery segments the compiler deliberately never emits.
	 * A real run reported `vmaf-only-h264` as `PASS 0 · FAIL 2` on an encoding that had written
	 * exactly what it should: `output/vmaf-only-h264/video/540p/qc/v540.mp4`.
	 *
	 * The mirror is a progressive MP4, so it is probed as a single self-contained file — no init
	 * to assemble.
	 */
	await verifyPerTitleQcPopulation(report, deps, expected);
	const perTitleRenditionKeys = new Set(
		expected.qc?.perTitleRenditionKeys ??
			expected.muxings
				.filter((muxing) => muxing.perTitle)
				.map((muxing) => muxing.renditionKey),
	);
	for (const mirror of expected.qc?.mirrors ?? []) {
		if (perTitleRenditionKeys.has(mirror.renditionKey)) continue;
		// STANDARD mirror directories are literal even when a watched basename
		// contains braces. Recursive listings may include a same-named delivery.
		const key = mirror.dir.pattern + mirror.filename;
		const listed = await deps.listAll(mirror.outputKey, mirror.dir.pattern);
		const hit = listed.find(
			(object) =>
				object.key === key &&
				!deps.foreignKeyFilter?.(key, object, mirror.outputKey),
		);
		const present = report.assert(
			`qc:mirror:${mirror.renditionKey}`,
			"muxing",
			hit !== undefined,
			`QC mirror ${mirror.dir.pattern}${mirror.filename} — ${hit?.key ?? "absent"}`,
		);
		if (!present || hit === undefined) {
			continue;
		}
		// It must carry BYTES. A zero-length mirror scores no VMAF and would otherwise read as
		// a healthy QC run — the same false green `:segment-bytes` exists for.
		if (hit.size === undefined) {
			report.skip(
				`qc:mirror:${mirror.renditionKey}:bytes`,
				"muxing",
				`the listing reported no size for ${hit.key}, so its content could not be checked`,
			);
		} else {
			report.assert(
				`qc:mirror:${mirror.renditionKey}:bytes`,
				"muxing",
				hit.size > 0,
				`QC mirror must carry bytes — ${hit.size}`,
			);
		}
		try {
			const path = await deps.fetchConcatenated(mirror.outputKey, [hit.key]);
			const probe = await deps.probe(path);
			report.assert(
				`qc:mirror:${mirror.renditionKey}:video`,
				"rendition",
				(probe.height ?? 0) > 0,
				`the QC mirror must carry a video stream — height ${probe.height ?? "none"}`,
			);
		} catch (err) {
			report.fail(
				`qc:mirror:${mirror.renditionKey}:video`,
				"rendition",
				`could not probe the QC mirror ${hit.key}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	/**
	 * ---- hygiene: nothing but this run's artefacts may be under the prefixes ---
	 *
	 * This is the check that would have caught a shared output prefix holding
	 * another run's manifests and 50+ stale segments .
	 *
	 * THE RULE, stated here because it is the rule the report gates on and it has
	 * been wrong once . An object under this plan's prefixes is
	 * FOREIGN when — and only when — one of two things is true of WHERE or WHEN it
	 * was written:
	 *
	 *   it predates the run   `lastModified` earlier than the job row's own
	 *                         creation: pre-existing debris, whatever it is called.
	 *   it is out of place    the key sits in no directory this plan can write
	 *                         into (`makeForeignKeyFilter` builds that set from the
	 *                         expectation's muxing / DRM / manifest / thumbnail /
	 *                         sprite / QC directories, placeholders intact).
	 *
	 * Never "the expectation does not name this file". A per-title run NAMES ITS
	 * OWN ARTEFACTS — the manifest generator resolves `video_{avgBitrate}.m3u8`
	 * from the rungs the encoder chose — so a name-based population is missing
	 * exactly the files the encoder produced, and this check reported six of them
	 * as somebody else's on the billed re-audit run `pertitle-h264-fmp4-ts-dash-
	 * hls-on-aws` (481 PASS, this one FAIL). Calling a run's own bytes foreign is
	 * the same class of false verdict as calling a missing rung present.
	 *
	 * The detail NAMES the offenders. It reported a bare count, and a count is the
	 * one thing that cannot be argued with or diagnosed: the paid run's "6" cost a
	 * separate investigation to turn into "the six per-title variant playlists".
	 */
	if (deps.foreignKeyFilter) {
		const prefixes = new Set(
			[
				...expected.muxings.map((m) => `${m.outputKey}\0${m.dir.prefix}`),
				...expected.manifests.map((m) => `${m.outputKey}\0${m.dir.prefix}`),
				...expected.thumbnails.map((t) => `${t.outputKey}\0${t.dir.prefix}`),
			].filter((p) => !p.startsWith("\0")),
		);
		const foreign = new Set<string>();
		for (const combined of prefixes) {
			const [outputKey, prefix] = combined.split("\0") as [string, string];
			for (const o of await deps.listAll(outputKey, prefix)) {
				if (deps.foreignKeyFilter(o.key, o, outputKey)) {
					foreign.add(o.key);
				}
			}
		}
		// FAIL, not WARN: design §8 makes foreign objects in the prefix a phase-A exit
		// failure, and this check only runs when `--strict-prefix` was passed — a flag
		// whose whole purpose is to make contamination fatal. A WARN here is what let the
		// stale-artefact incident read as a healthy run with a note (review catch).
		const named = [...foreign].sort().slice(0, FOREIGN_KEYS_NAMED);
		report.add(
			"hygiene:foreign-objects",
			"hygiene",
			foreign.size === 0 ? "PASS" : "FAIL",
			`objects under this plan's prefixes that this run did not write (written before the job, or in a directory the plan never writes to) — ${foreign.size}${
				named.length > 0
					? `: ${named.join(", ")}${foreign.size > named.length ? `, and ${foreign.size - named.length} more` : ""}`
					: ""
			}`,
		);
	}

	return report.build(expected.planName);
}
