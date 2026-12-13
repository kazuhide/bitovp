import type {
	ExpectedManifest,
	ExpectedMuxing,
	ManifestRenditionTopology,
	PerTitleActualVideoFamilies,
} from "@bitovp/core";
import { createFilenameMatcher } from "@bitovp/core";
import type {
	EngineDeps,
	ObjectEntry,
	ParsedDash,
	ParsedHls,
} from "./engine-contracts";
import {
	bindHlsVideoReferences,
	checkHlsReferenceObjects,
	referencedObjectKey,
	storageObjectUrl,
} from "./hls-video-reference-binding";
import { selectedHlsAudioGroups } from "./manifest-reference-checks";
import {
	MAX_NORMALIZED_BITRATE_COST,
	matchOneToOne,
	normalizedBitrateCost,
	UNKNOWN_BITRATE_COST,
} from "./one-to-one";
import {
	scopedPerTitleResults,
	scopedPerTitleVideoFamilies,
} from "./per-title-selection";
import type { Check, ReportBuilder } from "./verification-report";
import {
	AUDIO_BITRATE_HIGH,
	AUDIO_BITRATE_LOW,
	BITRATE_HIGH,
	BITRATE_LOW,
	HLS_BANDWIDTH_HIGH,
	HLS_BANDWIDTH_LOW,
} from "./verification-thresholds";

/**
 * RFC 6381 codec-string prefixes for each plan codec.
 * A manifest declares codecs as `avc1.640028` / `mp4a.40.2`; the plan
 * names a family. Matching is a case-insensitive prefix. An unknown plan codec
 * returns an empty list, and the caller SKIPs rather than inventing a verdict.
 */
function rfcCodecPrefixes(codec: string): string[] {
	switch (codec) {
		case "H264":
			return ["avc1", "avc3"];
		case "H265":
			return ["hev1", "hvc1", "hevc"];
		case "VP9":
			return ["vp09", "vp9"];
		case "AV1":
			return ["av01"];
		case "OPUS":
			return ["opus"];
		case "HE_AAC_V1":
		case "HE_AAC_V2":
		case "AAC":
			return ["mp4a"]; // AAC-LC / HE / HEv2 all mp4a.40.*
		case "DD":
		case "AC3":
			return ["ac-3", "mp4a.a5"];
		case "DDPLUS":
		case "EAC3":
		case "DOLBY_ATMOS":
			return ["ec-3", "mp4a.a6"]; // Atmos rides E-AC-3 (JOC)
		default:
			return [];
	}
}

/** Whether an RFC 6381 codec string belongs to the plan codec's family. */
function rfcCodecMatches(rfc: string, codec: string): boolean {
	// Backward-compatible signaling can advertise the underlying LC/SBR object
	// type. Full HE profile verification uses the decoded stream's profile.
	if (codec === "HE_AAC_V1" || codec === "HE_AAC_V2") {
		const token = rfc.trim().toLowerCase();
		return (
			token === "mp4a.40.2" ||
			token === "mp4a.40.5" ||
			(codec === "HE_AAC_V2" && token === "mp4a.40.29")
		);
	}
	const prefixes = rfcCodecPrefixes(codec);
	if (prefixes.length === 0) {
		return false;
	}
	const lc = rfc.trim().toLowerCase();
	return prefixes.some((p) => lc.startsWith(p));
}

function hlsResolution(resolution: string | undefined) {
	if (resolution === undefined) {
		return undefined;
	}
	const m = /^(\d+)x(\d+)$/.exec(resolution.trim());
	return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined;
}

export function hasHlsVideoMetadata(
	variant: ParsedHls["variants"][number],
): boolean {
	return (
		resolutionHeight(variant.resolution) !== undefined ||
		codecTokens(variant.codecs).some(
			(token) => videoFamilyOf(token) !== undefined,
		)
	);
}

export function hlsVideoGroupMatcher(
	parsed: ParsedHls,
	expectedMedia: ExpectedManifest["hlsAdditionalMedia"],
	resolveChild: (uri: string) => string | undefined,
	audioUris: Iterable<string>,
) {
	const audioObjects = new Set(Array.from(audioUris, resolveChild));
	return (variant: ParsedHls["variants"][number]): boolean => {
		if (!expectedMedia || variant.video === undefined) return false;
		const primary = resolveChild(variant.uri);
		if (primary === undefined) return false;
		const members = parsed.media.filter(
			(row) => row.type === "VIDEO" && row.groupId === variant.video,
		);
		return (
			members.length > 0 &&
			members.every((row) => {
				if (!row.uri) return false;
				const object = resolveChild(row.uri);
				return (
					object !== undefined &&
					object !== primary &&
					!audioObjects.has(object) &&
					expectedMedia.some(
						(media) =>
							media.type === "VIDEO" &&
							media.groupId === row.groupId &&
							media.name === row.name &&
							media.uri === row.uri &&
							media.resource !== undefined,
					)
				);
			})
		);
	};
}

/** `WxH` → H, the height a player selects on. */
function resolutionHeight(resolution: string | undefined): number | undefined {
	return hlsResolution(resolution)?.height;
}

function hlsResolutionMatches(
	expected: { width?: number; height?: number },
	resolution: string | undefined,
): boolean {
	const seen = hlsResolution(resolution);
	return (
		seen !== undefined &&
		(expected.width === undefined || seen.width === expected.width) &&
		(expected.height === undefined || seen.height === expected.height)
	);
}

/** The plan's video families, in the order a token is matched against them. */
const VIDEO_FAMILIES = ["H264", "H265", "VP9", "AV1"] as const;
const AUDIO_FAMILIES = ["AAC", "DD", "DDPLUS", "DOLBY_ATMOS"] as const;

/** The plan video family an RFC 6381 token belongs to, if any. */
function videoFamilyOf(token: string): string | undefined {
	return VIDEO_FAMILIES.find((f) => rfcCodecMatches(token, f));
}
function isAudioToken(token: string): boolean {
	return AUDIO_FAMILIES.some((f) => rfcCodecMatches(token, f));
}
function codecTokens(codecs: string | undefined): string[] {
	return (codecs ?? "")
		.split(",")
		.map((c) => c.trim())
		.filter((c) => c.length > 0);
}

/**
 * A declared-but-wrong attribute must never beat a fully matching row merely
 * because its BANDWIDTH is closer. Missing evidence ranks between exact and
 * contradictory evidence so it can still bind (and produce an explicit SKIP)
 * when it is the only row available.
 */
const ATTRIBUTE_RANK_STRIDE =
	Math.max(MAX_NORMALIZED_BITRATE_COST, UNKNOWN_BITRATE_COST) + 1;
function attributeRankCost(
	checks: { observed: unknown; matches: boolean }[],
): number {
	return checks.reduce(
		(total, check) =>
			total +
			(check.observed === undefined
				? ATTRIBUTE_RANK_STRIDE
				: check.matches
					? 0
					: ATTRIBUTE_RANK_STRIDE * 2),
		0,
	);
}

/**
 * What the engine knows about a manifest beyond its topology (row 284).
 */
export type TopologyContext = {
	hlsAudioGroups?: ExpectedManifest["hlsAudioGroups"];
	hasConfiguredVideoGroup?: ReturnType<typeof hlsVideoGroupMatcher>;
	/** The manifest's video ladder is encoder-chosen (`ExpectedManifest.perTitle`). */
	perTitle: boolean;
	/** The per-title RESULT population's families, when the caller captured them. */
	perTitleActual?: PerTitleActualVideoFamilies;
};

/**
 * The families a manifest's UNBOUND video rows enumerate — the per-title rungs
 * after every fixed node has consumed its row — read as the OBSERVED side of the
 * comparison below. Tokens that name no plan family at all are carried
 * separately: they are a verdict, not a family.
 */
function manifestVideoFamilies(rows: { codecs?: string }[]): {
	families: Set<string>;
	unrecognised: string[];
	rows: number;
	rowsWithCodecs: number;
} {
	const families = new Set<string>();
	const unrecognised: string[] = [];
	let rowsWithCodecs = 0;
	for (const row of rows) {
		if (row.codecs === undefined) {
			continue;
		}
		rowsWithCodecs += 1;
		for (const token of codecTokens(row.codecs)) {
			const family = videoFamilyOf(token);
			if (family !== undefined) {
				families.add(family);
			} else if (!isAudioToken(token)) {
				unrecognised.push(token);
			}
		}
	}
	return { families, unrecognised, rows: rows.length, rowsWithCodecs };
}

/**
 * Per-title manifests: the declared / actual / manifest family comparison.
 * The plan declares which families its
 * templates carry; the provider's RESULT capture says which it produced; the
 * manifest says which it enumerates. All three must agree — and when the
 * capture is absent or incomplete the verdict is an explicit UNVERIFIED (SKIP)
 * that names why, never an empty-set FAIL and never a PASS. The manifest is
 * only ever the observed side: nothing here reads a family off the master or
 * MPD and hands it back as the expectation.
 */
function verifyPerTitleVideoFamilies(
	report: ReportBuilder,
	id: string,
	declared: readonly string[],
	manifest: ReturnType<typeof manifestVideoFamilies>,
	actual: PerTitleActualVideoFamilies | undefined,
): void {
	const cid = `${id}:pertitle-video-families`;
	const fmt = (xs: Iterable<string>) => {
		const sorted = [...xs].sort();
		return sorted.length > 0 ? sorted.join("+") : "none";
	};
	const seen = `declared ${fmt(declared)}; manifest ${fmt(manifest.families)}${
		manifest.unrecognised.length > 0
			? ` (+ unrecognised ${manifest.unrecognised.join(", ")})`
			: ""
	}`;
	if (
		(manifest.unrecognised.length > 0 ||
			[...manifest.families].some((family) => !declared.includes(family))) &&
		(actual?.status !== "complete" || manifest.rowsWithCodecs < manifest.rows)
	) {
		report.fail(
			cid,
			"manifest",
			`The manifest declares a video codec outside the selected templates; ${seen}`,
		);
		return;
	}
	if (actual === undefined) {
		report.skip(
			cid,
			"manifest",
			`UNVERIFIED — no per-title RESULT capture was handed to the verifier, so the actual family set is unknown; ${seen}`,
		);
		return;
	}
	if (actual.status !== "complete") {
		report.skip(cid, "manifest", `UNVERIFIED — ${actual.reason}; ${seen}`);
		return;
	}
	if (manifest.rowsWithCodecs < manifest.rows) {
		report.skip(
			cid,
			"manifest",
			`UNVERIFIED — only ${manifest.rowsWithCodecs} of ${manifest.rows} per-title video row(s) declare codecs, so the full family set cannot be read; RESULT ${fmt(actual.families)}; ${seen}`,
		);
		return;
	}
	const actualSet = new Set(actual.families);
	const withinDeclared = [...actualSet].every((f) => declared.includes(f));
	const equal =
		actualSet.size === manifest.families.size &&
		[...actualSet].every((f) => manifest.families.has(f));
	const why = !equal
		? " — the manifest enumerates a different family set than the provider produced"
		: !withinDeclared
			? " — the provider produced a family the plan never declared"
			: manifest.unrecognised.length > 0
				? " — the manifest carries a video codec no plan family names"
				: "";
	report.assert(
		cid,
		"manifest",
		equal && withinDeclared && manifest.unrecognised.length === 0,
		`per-title video families agree three ways — ${seen}; RESULT ${fmt(actualSet)} (${actual.results} stream(s))${why}`,
	);
}

/** Provider-chosen playlist names are observed identities, bound to declared media writers. */
export async function bindDefaultHlsTopology(
	report: ReportBuilder,
	id: string,
	manifest: ExpectedManifest,
	parsed: ParsedHls,
	deps: EngineDeps,
	muxings: readonly ExpectedMuxing[],
): Promise<void> {
	const selection = manifest.hlsDefault;
	if (!selection) return;
	const root = new URL("https://manifest-storage.invalid/");
	const children = new Map<string, ParsedHls | undefined>();
	const childKeys = new Map<string, string>();
	const child = async (uri: string): Promise<ParsedHls | undefined> => {
		if (!children.has(uri)) {
			try {
				const key = referencedObjectKey(
					uri,
					storageObjectUrl(
						root,
						`${manifest.dir.prefix}${manifest.files[0] ?? "stream.m3u8"}`,
					),
					root,
				);
				if (key === undefined)
					throw new Error("The generated child has no local storage identity");
				childKeys.set(uri, key);
				children.set(
					uri,
					await deps.parseHls(await deps.readText(manifest.outputKey, key)),
				);
			} catch {
				children.set(uri, undefined);
			}
		}
		return children.get(uri);
	};
	type Track = (typeof selection.tracks)[number];
	type Writer = Track["resources"][number] & {
		actualWriterId?: string;
		resultStreamId?: string;
	};
	type WriterBinding = Check & {
		writerIdentity?: string;
		muxingKey?: string;
		resultStreamId?: string;
	};
	const writerListings = new Map<string, Promise<ObjectEntry[]>>();
	const writerObjects = (resource: Writer) => {
		const key = JSON.stringify([manifest.outputKey, resource.directory]);
		let listing = writerListings.get(key);
		if (!listing) {
			listing = deps
				.listAll(manifest.outputKey, resource.directory)
				.then((objects) =>
					objects.filter(
						(object) =>
							deps.foreignKeyFilter?.(
								object.key,
								object,
								manifest.outputKey,
							) !== true,
					),
				);
			writerListings.set(key, listing);
		}
		return listing;
	};
	const resources = (track: Track): Writer[] => {
		if (!track.perTitle) return track.resources;
		const population = deps.perTitlePopulations;
		const outputId = deps.providerOutputIds?.[manifest.outputKey];
		if (population?.status !== "complete" || !outputId) return [];
		return population.deliveryMuxings
			.filter(
				(muxing) =>
					muxing.templateRendition === track.renditionKey &&
					population.results.some(
						(result) =>
							result.streamId === muxing.streamId &&
							result.templateRendition === track.renditionKey,
					),
			)
			.flatMap((muxing) =>
				muxing.legs
					.filter((leg) => leg.outputId === outputId)
					.flatMap((leg) =>
						track.resources
							.filter(
								(resource) =>
									resource.container === muxing.muxingType.toUpperCase() &&
									(resource.drmKey
										? leg.drmId !== undefined
										: leg.drmId === undefined),
							)
							.map((resource) => ({
								...resource,
								directory: leg.resolvedPath,
								actualWriterId: `${muxing.streamId}:${muxing.muxingId}:${leg.drmId ?? "clear"}:${leg.outputId}`,
								resultStreamId: muxing.streamId,
								...(muxing.filename ? { filename: muxing.filename } : {}),
							})),
					),
			);
	};
	const binding = async (
		track: Track,
		uri: string,
		candidate?: Writer,
	): Promise<WriterBinding> => {
		const playlist = await child(uri);
		if (!playlist)
			return {
				id: "",
				area: "manifest" as const,
				verdict: "FAIL" as const,
				detail:
					"The provider-selected child playlist could not be read and parsed",
			};
		const candidates = candidate ? [candidate] : resources(track);
		if (track.perTitle && !candidates.length)
			return {
				id: "",
				area: "manifest" as const,
				verdict: "SKIP" as const,
				detail:
					"UNVERIFIED — selected Per-Title writer identities need attributed RESULT output legs and provider output IDs",
			};
		const checks = await Promise.all(
			candidates.map(async (resource) => {
				const bound = bindHlsVideoReferences("", { resource }, playlist, {
					outputKey: manifest.outputKey,
					playlist: storageObjectUrl(root, childKeys.get(uri) ?? ""),
					storageRoot: root,
				});
				let check = bound.check;
				if (check.verdict === "PASS") {
					try {
						check = checkHlsReferenceObjects(
							"",
							bound.objects,
							await writerObjects(resource),
						);
					} catch {
						check = {
							id: "",
							area: "manifest",
							verdict: "FAIL",
							detail:
								"The selected HLS writer's complete object listing could not be read",
						};
					}
				}
				return {
					...check,
					writerIdentity:
						resource.actualWriterId ??
						JSON.stringify([
							resource.muxingKey,
							resource.drmKey,
							resource.outputKey,
							resource.directory,
						]),
					muxingKey: resource.muxingKey,
					resultStreamId: resource.resultStreamId,
				};
			}),
		);
		const passed = checks.filter((check) => check.verdict === "PASS");
		if (new Set(passed.map((check) => check.writerIdentity)).size > 1)
			return {
				id: "",
				area: "manifest",
				verdict: "SKIP",
				detail:
					"UNVERIFIED — child references match multiple selected writer identities",
			};
		return (
			passed[0] ??
			checks.find((check) => check.verdict === "SKIP") ?? {
				id: "",
				area: "manifest",
				verdict: "FAIL",
				detail:
					"The generated child does not reference a media writer selected by this encoding",
			}
		);
	};
	const unique = <T extends { uri: string }>(rows: T[]) => [
		...new Map(rows.map((row) => [row.uri, row])).values(),
	];
	const hasVideoCodec = (codecs: string | undefined) =>
		codecTokens(codecs).some((token) => videoFamilyOf(token) !== undefined);
	const videoRows = unique(
		parsed.variants.filter(
			(row) =>
				row.resolution !== undefined ||
				hasVideoCodec(row.codecs) ||
				(row.codecs === undefined &&
					selection.tracks.some((track) => track.kind === "video")),
		),
	);
	const audioRows = unique([
		...parsed.media.flatMap((row) =>
			row.type === "AUDIO" && row.uri ? [{ ...row, uri: row.uri }] : [],
		),
		...parsed.variants.filter(
			(row) =>
				row.resolution === undefined &&
				row.codecs !== undefined &&
				codecTokens(row.codecs).every(isAudioToken),
		),
	]);
	const textRows = unique(
		parsed.media.flatMap((row) =>
			row.type === "SUBTITLES" && row.uri ? [{ ...row, uri: row.uri }] : [],
		),
	);
	const actual = scopedPerTitleVideoFamilies(
		deps.perTitlePopulations,
		selection.perTitleSelection,
	);
	const selectedResults = scopedPerTitleResults(
		deps.perTitlePopulations,
		selection.perTitleSelection,
	);
	const population = deps.perTitlePopulations;
	const capturedVideoMaximum =
		selectedResults.status === "complete" && population?.status === "complete"
			? selection.tracks
					.filter((track) => track.kind === "video")
					.reduce(
						(total, track) =>
							total +
							track.resources.length *
								(track.perTitle
									? population.results.filter(
											(result) =>
												result.templateRendition === track.renditionKey,
										).length
									: 1),
						0,
					)
			: undefined;
	for (const [kind, rows] of [
		["audio", audioRows],
		["text", textRows],
	] as const) {
		const bound = selection.counts[kind];
		const minimum = bound.min;
		const maximum = bound.max;
		report.assert(
			`${id}:default-${kind}-count`,
			"manifest",
			rows.length >= minimum &&
				(maximum === undefined || rows.length <= maximum),
			`${kind} playlists from encoding ${selection.encodingKey}: expected ${minimum}${maximum === minimum ? "" : `–${maximum ?? "encoder-selected"}`}, observed ${rows.length}`,
		);
	}
	const variantIdentities = parsed.variants.map((row) =>
		JSON.stringify([
			row.uri,
			row.audio,
			row.resolution,
			row.codecs,
			row.bandwidth,
		]),
	);
	report.assert(
		`${id}:default-variants-duplicate`,
		"manifest",
		new Set(variantIdentities).size === variantIdentities.length,
		"A Default HLS master must not repeat an identical variant row",
	);
	for (const [index, reason] of selection.unverified.entries())
		report.skip(
			`${id}:default-selection:${index}`,
			"manifest",
			`UNVERIFIED — ${reason}`,
		);
	const checkVideoAttributes = (track: Track, cid: string, uri: string) => {
		for (const [index, row] of parsed.variants
			.filter((row) => row.uri === uri)
			.entries()) {
			const vid = `${cid}:row:${index}`;
			if (!track.perTitle && track.height !== undefined) {
				if (row.resolution === undefined)
					report.skip(
						`${vid}:resolution`,
						"manifest",
						"The generated variant declares no resolution",
					);
				else
					report.assert(
						`${vid}:resolution`,
						"manifest",
						resolutionHeight(row.resolution) === track.height,
						`Video height ${track.height} — ${row.resolution}`,
					);
			}
			if (!track.perTitle && track.width !== undefined) {
				if (row.resolution === undefined)
					report.skip(
						`${vid}:width`,
						"manifest",
						"The generated variant declares no resolution",
					);
				else
					report.assert(
						`${vid}:width`,
						"manifest",
						Number(row.resolution.split("x")[0]) === track.width,
						`Video width ${track.width} — ${row.resolution}`,
					);
			}
			if (row.codecs === undefined)
				report.skip(
					`${vid}:codec`,
					"manifest",
					"The generated variant declares no codecs",
				);
			else
				report.assert(
					`${vid}:codec`,
					"manifest",
					codecTokens(row.codecs).some((token) =>
						rfcCodecMatches(token, track.codec),
					),
					`Video codec ${track.codec} — ${row.codecs}`,
				);
			if (!track.perTitle && track.bitrate !== undefined) {
				if (row.bandwidth === undefined)
					report.skip(
						`${vid}:bandwidth`,
						"manifest",
						"The generated variant declares no bandwidth",
					);
				else {
					const ratio = row.bandwidth / track.bitrate;
					report.assert(
						`${vid}:bandwidth`,
						"manifest",
						ratio >= HLS_BANDWIDTH_LOW && ratio <= HLS_BANDWIDTH_HIGH,
						`Variant bandwidth ${row.bandwidth} must match the declared video target ${track.bitrate} plus audio and overhead`,
					);
				}
			}
		}
	};
	const boundWriters = new Map<
		string,
		{ source: WriterBinding; track: Track }
	>();
	const matchTracks = async (
		kind: "video" | "audio",
		rows: { uri: string; language?: string }[],
	) => {
		const tracks = selection.tracks.filter(
			(track) => track.kind === kind && !track.perTitle,
		);
		const nodes = tracks.flatMap((track) =>
			track.resources.map((resource, index) => ({
				key: `${track.renditionKey}:${index}`,
				track,
				resource,
			})),
		);
		const checks = new Map<string, WriterBinding>();
		for (const node of nodes)
			for (const row of rows)
				checks.set(
					`${node.key}\u0000${row.uri}`,
					await binding(node.track, row.uri, node.resource),
				);
		const matched = matchOneToOne({
			expected: nodes,
			observed: rows,
			expectedKey: (node) => node.key,
			observedKey: (row) => row.uri,
			compatible: (node, row) => {
				const check = checks.get(`${node.key}\u0000${row.uri}`);
				return check !== undefined && check.verdict !== "FAIL";
			},
			cost: () => 0,
		});
		for (const track of tracks)
			report.assert(
				`${id}:default-${kind}:${track.renditionKey}:0:present`,
				"manifest",
				matched.pairs.some(
					(pair) => pair.expected.track.renditionKey === track.renditionKey,
				),
				`Selected encoding track ${track.renditionKey} must be referenced by a generated ${kind} playlist`,
			);
		for (const node of nodes) {
			const pair = matched.pairs.find(
				(entry) => entry.expected.key === node.key,
			);
			const cid = `${id}:default-${kind}:${node.key}`;
			if (!pair) continue;
			const source = checks.get(`${node.key}\u0000${pair.observed.uri}`);
			if (source) {
				boundWriters.set(`${kind}:${pair.observed.uri}`, {
					source,
					track: node.track,
				});
				report.add(
					`${cid}:writer`,
					"manifest",
					source.verdict,
					source.detail.replaceAll("VIDEO", kind),
				);
			}
			if (kind === "audio" && node.track.language !== undefined)
				report.assert(
					`${cid}:language`,
					"manifest",
					pair.observed.language === node.track.language,
					`Audio language ${node.track.language} — ${pair.observed.language ?? "absent"}`,
				);
			if (kind === "video")
				checkVideoAttributes(node.track, cid, pair.observed.uri);
		}
		return matched.unmatchedObserved;
	};
	const remainingVideo = await matchTracks("video", videoRows);
	const remainingAudio = await matchTracks("audio", audioRows);
	const perTitleTracks = selection.tracks.filter(
		(track) => track.perTitle && track.kind === "video",
	);
	if (
		population?.status === "complete" &&
		population.results.every((result) => result.templateRendition !== undefined)
	)
		for (const track of perTitleTracks.filter(
			(track) => track.mode !== "PER_TITLE_TEMPLATE",
		))
			report.assert(
				`${id}:default-video-required:${track.renditionKey}`,
				"manifest",
				population.results.some(
					(result) => result.templateRendition === track.renditionKey,
				),
				`Fixed Per-Title template ${track.renditionKey} must produce a captured RESULT`,
			);
	for (const [index, row] of remainingVideo.entries()) {
		const checks = await Promise.all(
			selection.tracks
				.filter((track) => track.kind === "video")
				.map(async (track) => ({
					track,
					source: await binding(track, row.uri),
				})),
		);
		const matched =
			checks.find(({ source }) => source.verdict === "PASS") ??
			checks.find(({ source }) => source.verdict === "SKIP");
		if (matched) {
			boundWriters.set(`video:${row.uri}`, matched);
			report.add(
				`${id}:default-video-result:${index}:writer`,
				"manifest",
				matched.source.verdict,
				matched.source.detail,
			);
			if (!matched.track.perTitle || matched.source.verdict === "PASS")
				checkVideoAttributes(
					matched.track,
					`${id}:default-video-alias:${index}`,
					row.uri,
				);
		} else
			report.fail(
				`${id}:default-video-result:${index}:writer`,
				"manifest",
				"A generated video playlist belongs to no selected fixed or Per-Title media writer",
			);
	}
	const writers = videoRows.map(
		(row) => boundWriters.get(`video:${row.uri}`)?.source,
	);
	const minimum =
		selectedResults.status === "complete"
			? selection.tracks.filter(
					(track) => track.kind === "video" && !track.perTitle,
				).length + selectedResults.results.length
			: selection.counts.video.min;
	const maximum = capturedVideoMaximum ?? selection.counts.video.max;
	if (
		writers.every(
			(writer) =>
				writer?.verdict === "PASS" && writer.writerIdentity !== undefined,
		)
	) {
		const count = new Set(writers.map((writer) => writer?.writerIdentity)).size;
		report.assert(
			`${id}:default-video-count`,
			"manifest",
			count >= minimum && (maximum === undefined || count <= maximum),
			`Selected video writers from encoding ${selection.encodingKey}: expected ${minimum}${maximum === minimum ? "" : `–${maximum ?? "encoder-selected"}`}, observed ${count}`,
		);
	} else if (videoRows.length < selection.counts.video.min)
		report.fail(
			`${id}:default-video-count`,
			"manifest",
			"The generated master omits selected video tracks",
		);
	else
		report.skip(
			`${id}:default-video-count`,
			"manifest",
			"UNVERIFIED — video writer identities are incomplete or ambiguous, so variant aliases cannot establish a rung count",
		);
	if (selectedResults.status === "complete") {
		const covered = new Set(
			writers.flatMap((writer) =>
				writer?.verdict === "PASS" && writer.resultStreamId
					? [writer.resultStreamId]
					: [],
			),
		);
		for (const result of selectedResults.results) {
			const cid = `${id}:default-video-result:${result.streamId}:present`;
			if (
				!covered.has(result.streamId) &&
				writers.some((writer) => writer?.verdict === "SKIP")
			)
				report.skip(
					cid,
					"manifest",
					`UNVERIFIED — generated video writer provenance cannot establish whether RESULT ${result.streamId} is present`,
				);
			else
				report.assert(
					cid,
					"manifest",
					covered.has(result.streamId),
					`Selected RESULT ${result.streamId} must have a generated video playlist; alternative containers cannot replace another RESULT`,
				);
		}
	}
	const associations = new Set<string>();
	let duplicateAssociation = false,
		unverifiedAssociation = false;
	for (const [index, row] of parsed.variants
		.filter((variant) => videoRows.some((video) => video.uri === variant.uri))
		.entries()) {
		const writer = boundWriters.get(`video:${row.uri}`)?.source;
		let audioIdentity: string | undefined = "self-contained";
		let audioCodecs: string[] = [];
		if (row.audio !== undefined) {
			const media = parsed.media.filter(
				(entry) => entry.type === "AUDIO" && entry.groupId === row.audio,
			);
			const audio = media.map((entry) =>
				entry.uri ? boundWriters.get(`audio:${entry.uri}`) : undefined,
			);
			audioIdentity =
				media.length &&
				audio.every(
					(bound) =>
						bound?.source.verdict === "PASS" &&
						bound.source.writerIdentity !== undefined,
				)
					? [...new Set(audio.map((bound) => bound?.source.writerIdentity))]
							.sort()
							.join("|")
					: undefined;
			if (audioIdentity !== undefined)
				audioCodecs = audio.flatMap((bound) =>
					bound ? [bound.track.codec] : [],
				);
		} else if (writer?.verdict === "PASS" && writer.muxingKey !== undefined) {
			const muxing = muxings.find((row) => row.muxingKey === writer.muxingKey);
			if (muxing?.audio) audioCodecs = [muxing.audio.codec];
			else if (selection.tracks.some((track) => track.kind === "audio"))
				report.fail(
					`${id}:default-video-audio:${index}`,
					"manifest",
					"The selected video writer carries no audio and its variant references no selected audio group",
				);
		}
		if (audioCodecs.length) {
			if (row.codecs === undefined)
				report.skip(
					`${id}:default-video-audio:${index}:codecs`,
					"manifest",
					"UNVERIFIED — the generated variant declares no audio codecs",
				);
			else
				report.assert(
					`${id}:default-video-audio:${index}:codecs`,
					"manifest",
					audioCodecs.every((codec) =>
						codecTokens(row.codecs).some((token) =>
							rfcCodecMatches(token, codec),
						),
					),
					`The variant audio codecs must match its selected audio writers (${[...new Set(audioCodecs)].join(", ")}) — ${row.codecs}`,
				);
		}
		if (
			writer?.verdict !== "PASS" ||
			writer.writerIdentity === undefined ||
			audioIdentity === undefined
		) {
			unverifiedAssociation = true;
			continue;
		}
		const identity = `${writer.writerIdentity}\u0000${audioIdentity}`;
		if (associations.has(identity)) duplicateAssociation = true;
		associations.add(identity);
	}
	if (duplicateAssociation)
		report.fail(
			`${id}:default-video-associations`,
			"manifest",
			"A selected video writer and audio-writer association is repeated under multiple variant aliases",
		);
	else if (unverifiedAssociation)
		report.skip(
			`${id}:default-video-associations`,
			"manifest",
			"UNVERIFIED — video or audio-group writer provenance cannot prove distinct variant associations",
		);
	else
		report.pass(
			`${id}:default-video-associations`,
			"manifest",
			"Every video writer and trusted audio-writer association is distinct; separate audio choices remain valid",
		);
	report.assert(
		`${id}:default-audio-unexpected`,
		"manifest",
		remainingAudio.length === 0,
		"Every generated audio playlist must bind to a selected audio writer",
	);
	if (perTitleTracks.length)
		verifyPerTitleVideoFamilies(
			report,
			id,
			[...new Set(perTitleTracks.map((track) => track.codec))],
			manifestVideoFamilies(
				remainingVideo
					.filter((row) => boundWriters.get(`video:${row.uri}`)?.track.perTitle)
					.map((row) => ({
						codecs: parsed.variants.find((variant) => variant.uri === row.uri)
							?.codecs,
					})),
			),
			actual,
		);
	const textTracks = selection.tracks.filter((track) => track.kind === "text");
	const textBindings = new Map<string, Check["verdict"]>();
	for (const track of textTracks)
		for (const row of textRows) {
			const playlist = await child(row.uri);
			const playlistUrl = storageObjectUrl(root, childKeys.get(row.uri) ?? "");
			let verdict: Check["verdict"] = "FAIL";
			if (playlist?.segmentUris?.length && !playlist.mapUri)
				for (const resource of track.textResources ?? []) {
					if (!resource.outputKeys.includes(manifest.outputKey)) continue;
					const match = createFilenameMatcher(resource.filename, {
						policyTokens: true,
						randomTokens: false,
					});
					const observed = playlist.segmentUris.map((reference) => {
						const key = referencedObjectKey(reference, playlistUrl, root);
						return key?.startsWith(resource.directory)
							? match(key.slice(resource.directory.length))
							: "NO_MATCH";
					});
					if (observed.every((result) => result === "MATCH")) {
						verdict = "PASS";
						break;
					}
					if (!observed.includes("NO_MATCH")) verdict = "SKIP";
				}
			textBindings.set(`${track.renditionKey}\u0000${row.uri}`, verdict);
		}
	const text = matchOneToOne({
		expected: textTracks,
		observed: textRows,
		expectedKey: (track) => track.renditionKey,
		observedKey: (row) => row.uri,
		compatible: (track, row) => {
			const verdict = textBindings.get(`${track.renditionKey}\u0000${row.uri}`);
			return verdict !== undefined && verdict !== "FAIL";
		},
		cost: () => 0,
	});
	for (const track of textTracks) {
		const pair = text.pairs.find(
			(row) => row.expected.renditionKey === track.renditionKey,
		);
		const cid = `${id}:default-text:${track.renditionKey}`;
		if (
			!report.assert(
				`${cid}:present`,
				"manifest",
				pair !== undefined,
				`Selected subtitle track ${track.renditionKey} must reference its configured writer`,
			) ||
			!pair
		)
			continue;
		report.add(
			`${cid}:writer`,
			"manifest",
			textBindings.get(`${track.renditionKey}\u0000${pair.observed.uri}`) ??
				"FAIL",
			"Generated subtitle references belong to the selected subtitle writer",
		);
		if (track.language !== undefined)
			report.assert(
				`${cid}:language`,
				"manifest",
				pair.observed.language === track.language,
				`Subtitle language ${track.language} — ${pair.observed.language ?? "absent"}`,
			);
	}
	report.assert(
		`${id}:default-text-unexpected`,
		"manifest",
		text.unmatchedObserved.length === 0,
		"Every generated subtitle playlist must bind to a selected subtitle writer",
	);
}

export function matchHlsVariants(
	topology: ManifestRenditionTopology,
	parsed: ParsedHls,
	audioGroups: TopologyContext["hlsAudioGroups"],
) {
	const selection = audioGroups
		? selectedHlsAudioGroups(audioGroups, parsed)
		: undefined;
	const nodes = selection?.dropStream ? [] : (topology.hlsVariants ?? []);
	const rows = parsed.variants.map((v, index) => ({ ...v, index }));
	const variants = matchOneToOne({
		expected: nodes,
		observed: rows,
		expectedKey: (e) => e.key,
		// URI + AUDIO + RESOLUTION + CODECS + BANDWIDTH: two rows identical on
		// all five are one row listed twice.
		observedKey: (o) =>
			[
				o.uri,
				o.audio ?? "",
				o.resolution ?? "",
				o.codecs ?? "",
				o.bandwidth ?? "",
			].join("\u0000"),
		compatible: (e, o) =>
			o.uri === e.uri &&
			(selection
				? selection.groups.length
					? o.audio !== undefined && selection.groups.includes(o.audio)
					: o.audio === undefined
				: (o.audio ?? undefined) === (e.audioGroup ?? undefined)),
		cost: (e, o) =>
			(e.bitrate !== undefined
				? normalizedBitrateCost(e.bitrate, o.bandwidth)
				: 0) +
			attributeRankCost([
				...(e.kind === "video" &&
				(e.width !== undefined || e.height !== undefined)
					? [
							{
								observed: o.resolution,
								matches: hlsResolutionMatches(e, o.resolution),
							},
						]
					: []),
				{
					observed: o.codecs,
					matches: codecTokens(o.codecs).some((token) =>
						rfcCodecMatches(token, e.codec),
					),
				},
			]),
	});
	return { selection, nodes, rows, variants };
}

/**
 * Bind each HLS master row to its planned node, one-to-one.
 * An EXT-X-STREAM-INF row's
 * IDENTITY is its URI plus its AUDIO group — the two values the compiler wrote
 * into the StreamInfo and the master hands back verbatim — and every expected
 * node consumes the row it binds, so `2 expected / 1 observed` leaves one node
 * MISSING and a row bound to nothing is UNEXPECTED. The bound row's remaining
 * attributes — RESOLUTION, BANDWIDTH, CODECS — are then asserted against the
 * plan. An EXT-X-MEDIA row's identity is (GROUP-ID, NAME), RFC 8216's own; its
 * URI is asserted after binding. Check ids are keyed by the EXPECTED node, so
 * the set is a function of the plan: a node the master fails to carry is a
 * FAIL, and a bound row whose attribute the master omits is an explicit SKIP —
 * never a vanished check.
 */
export function bindHlsTopology(
	report: ReportBuilder,
	id: string,
	topology: ManifestRenditionTopology,
	parsed: ParsedHls,
	ctx: TopologyContext,
	matches = matchHlsVariants(topology, parsed, ctx.hlsAudioGroups),
): void {
	// ---- EXT-X-STREAM-INF rows ------------------------------------------------
	const { selection, nodes, rows, variants } = matches;
	type Row = (typeof rows)[number];
	const rowLabel = (o: Row) =>
		`row ${o.index + 1} ${o.uri}${o.audio !== undefined ? ` AUDIO=${JSON.stringify(o.audio)}` : ""}${o.resolution ? ` ${o.resolution}` : ""}${o.bandwidth !== undefined ? ` ${o.bandwidth}bps` : ""}${o.codecs ? ` ${o.codecs}` : ""}`;
	const boundVariant = new Map(variants.pairs.map((p) => [p.expected.key, p]));
	for (const want of nodes) {
		const cid = `${id}:variant:${want.key}`;
		const pair = boundVariant.get(want.key);
		const audioIdentity = selection
			? selection.groups.length
				? `AUDIO=${JSON.stringify(selection.groups[0])} selected by configured priority`
				: "no AUDIO attribute after audio-group dropping"
			: want.audioGroup !== undefined
				? `AUDIO=${JSON.stringify(want.audioGroup)}`
				: "no AUDIO attribute (self-contained)";
		const identity = `URI ${want.uri} and ${audioIdentity}`;
		const present = report.assert(
			`${cid}:present`,
			"manifest",
			pair !== undefined,
			pair
				? `${want.kind} variant with ${identity} bound to rendition ${want.renditionKey} — ${rowLabel(pair.observed)} (cost ${pair.cost.toFixed(3)})`
				: `no EXT-X-STREAM-INF with ${identity} for rendition ${want.renditionKey} — rows seen: ${rows.map(rowLabel).join("; ") || "none"}`,
		);
		if (!present || pair === undefined) {
			if (want.kind === "video") {
				report.skip(
					`${cid}:resolution`,
					"manifest",
					`no variant bound for ${want.renditionKey}, so its RESOLUTION was not checked`,
				);
			}
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				`no variant bound for ${want.renditionKey}, so its BANDWIDTH was not checked`,
			);
			report.skip(
				`${cid}:codec`,
				"manifest",
				`no variant bound for ${want.renditionKey}, so its CODECS was not checked`,
			);
			continue;
		}
		const variant = pair.observed;
		if (want.kind === "video") {
			const dimensions = [
				...(want.width !== undefined ? [`width ${want.width}`] : []),
				...(want.height !== undefined ? [`height ${want.height}`] : []),
			].join(", ");
			if (!dimensions) {
				report.skip(
					`${cid}:resolution`,
					"manifest",
					"The plan leaves the variant dimensions to the encoder",
				);
			} else if (variant.resolution === undefined) {
				report.skip(
					`${cid}:resolution`,
					"manifest",
					`the variant declares no RESOLUTION, so ${dimensions} could not be checked`,
				);
			} else {
				report.assert(
					`${cid}:resolution`,
					"manifest",
					hlsResolutionMatches(want, variant.resolution),
					`RESOLUTION ${dimensions} — ${variant.resolution}`,
				);
			}
		}
		const audioWithVideo =
			want.kind === "audio" && ctx.hasConfiguredVideoGroup?.(variant) === true;
		if (
			want.kind === "audio" &&
			(variant.video !== undefined || hasHlsVideoMetadata(variant))
		) {
			report.assert(
				`${cid}:video-group`,
				"manifest",
				audioWithVideo,
				"An audio playlist advertising video must reference a group whose members bind to configured video playlists",
			);
		}
		if (want.bitrate === undefined) {
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				"The plan leaves the variant bitrate to the encoder",
			);
		} else if (variant.bandwidth === undefined) {
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				`the variant declares no BANDWIDTH, so ${want.bitrate} bps could not be bound`,
			);
		} else if (audioWithVideo) {
			report.assert(
				`${cid}:bandwidth`,
				"manifest",
				variant.bandwidth >= want.bitrate * HLS_BANDWIDTH_LOW,
				`Combined BANDWIDTH ${variant.bandwidth} must cover the planned ${want.bitrate} bps audio stream within the existing bitrate tolerance`,
			);
		} else {
			const ratio = variant.bandwidth / want.bitrate;
			report.assert(
				`${cid}:bandwidth`,
				"manifest",
				ratio >= HLS_BANDWIDTH_LOW && ratio <= HLS_BANDWIDTH_HIGH,
				`BANDWIDTH within [${HLS_BANDWIDTH_LOW}×, ${HLS_BANDWIDTH_HIGH}×] of ${want.bitrate} (${want.kind === "video" ? "video + audio + overhead" : "audio + overhead"}) — declared ${variant.bandwidth} (${ratio.toFixed(2)}×)`,
			);
		}
		if (variant.codecs === undefined) {
			report.skip(
				`${cid}:codec`,
				"manifest",
				`the variant declares no CODECS, so codec ${want.codec} could not be bound`,
			);
		} else {
			report.assert(
				`${cid}:codec`,
				"manifest",
				codecTokens(variant.codecs).some((t) => rfcCodecMatches(t, want.codec)),
				`CODECS names ${want.codec} — ${variant.codecs}`,
			);
		}
	}
	report.assert(
		`${id}:variants-duplicate`,
		"manifest",
		variants.duplicates.length === 0,
		variants.duplicates.length === 0
			? `no EXT-X-STREAM-INF row is listed twice (${rows.length} row(s))`
			: `EXT-X-STREAM-INF row(s) listed more than once: ${variants.duplicates
					.map((d) => `${rowLabel(d.rows[0] as Row)} ×${d.rows.length}`)
					.join("; ")} — a duplicated row is one rendition, not two`,
	);
	// A row bound to no node. On a per-title master the encoder's rungs are
	// EXPECTED to be unbound (their URIs are run-time values, C1) — provided
	// each carries a declared video family, or declares no codecs at all.
	const perTitleCandidate = (o: Row) =>
		ctx.perTitle &&
		(o.codecs === undefined ||
			codecTokens(o.codecs).some((t) => {
				const family = videoFamilyOf(t);
				return (
					family !== undefined &&
					topology.declaredVideoCodecFamilies.includes(
						family as (typeof topology.declaredVideoCodecFamilies)[number],
					)
				);
			}));
	// An audio-only master (no expected STREAM-INF nodes at all) still carries
	// its renditions as EXT-X-STREAM-INF entries pointing at the media
	// playlists — a real Bitmovin shape the `audioOnly` count branch above
	// already accommodates. Such a row is the master's own restatement of a
	// planned MEDIA entry, not an extra rendition: tolerated only when nothing
	// video was planned, only at a planned media URI, and only with audio-only
	// (or no) CODECS.
	const mediaUris = new Set(
		topology.audio.flatMap((a) => (a.uri !== undefined ? [a.uri] : [])),
	);
	const implicitAudioRow = (o: Row) =>
		nodes.length === 0 &&
		mediaUris.has(o.uri) &&
		(o.codecs === undefined ||
			codecTokens(o.codecs).every(
				(token) =>
					isAudioToken(token) &&
					topology.audio.some(
						(audio) =>
							audio.uri === o.uri && rfcCodecMatches(token, audio.codec),
					),
			));
	const unexpected = variants.unmatchedObserved.filter(
		(o) => !perTitleCandidate(o) && !implicitAudioRow(o),
	);
	const tolerated = variants.unmatchedObserved.length - unexpected.length;
	report.assert(
		`${id}:variants-unexpected`,
		"manifest",
		unexpected.length === 0,
		unexpected.length === 0
			? `every EXT-X-STREAM-INF row is bound to a planned node (${variants.pairs.length} bound${ctx.perTitle ? `, ${tolerated} encoder-chosen per-title row(s) accepted` : ""}${!ctx.perTitle && tolerated > 0 ? `, ${tolerated} audio-only row(s) at planned media URIs accepted` : ""})`
			: `EXT-X-STREAM-INF row(s) the plan never asked for: ${unexpected.map(rowLabel).join("; ")}${ctx.perTitle ? " — on a per-title master a row is accepted only when its CODECS names a declared video family" : ""}`,
	);
	if (ctx.perTitle) {
		verifyPerTitleVideoFamilies(
			report,
			id,
			topology.declaredVideoCodecFamilies,
			manifestVideoFamilies(variants.unmatchedObserved),
			ctx.perTitleActual,
		);
	}

	// ---- EXT-X-MEDIA AUDIO rows — a separate set, its own identity ----------
	const audioMedia = parsed.media
		.map((m, index) => ({ ...m, index }))
		.filter((m) => m.type === "AUDIO");
	type Media = (typeof audioMedia)[number];
	const mediaLabel = (m: Media) =>
		`GROUP-ID=${JSON.stringify(m.groupId ?? null)} NAME=${JSON.stringify(m.name ?? null)}${m.uri ? ` URI=${m.uri}` : ""}`;
	const bindable = topology.audio.filter(
		(a) => a.name !== undefined && a.groupId !== undefined,
	);
	for (const want of topology.audio) {
		if (want.name === undefined || want.groupId === undefined) {
			// The compiler always names and groups an HLS audio rendition; a
			// topology entry without them cannot be bound, and says so.
			report.skip(
				`${id}:media:${want.renditionKey}:present`,
				"manifest",
				`rendition ${want.renditionKey} carries no audio media NAME/GROUP-ID to bind`,
			);
			report.skip(
				`${id}:media:${want.renditionKey}:uri`,
				"manifest",
				`rendition ${want.renditionKey} carries no audio media NAME/GROUP-ID, so its URI was not checked`,
			);
		}
	}
	const media = matchOneToOne({
		expected: bindable,
		observed: audioMedia,
		expectedKey: (a) => a.renditionKey,
		observedKey: (m) =>
			[m.groupId ?? "", m.name ?? "", m.uri ?? ""].join("\u0000"),
		// (GROUP-ID, NAME) is the entry's identity — RFC 8216 §4.3.4.1.1 makes
		// NAME unique within a group, and `:media-names-unique` proves it from
		// the raw text, because the parser collapses a duplicate.
		compatible: (a, m) => m.groupId === a.groupId && m.name === a.name,
		cost: () => 0,
	});
	const boundMedia = new Map(
		media.pairs.map((p) => [p.expected.renditionKey, p]),
	);
	for (const want of bindable) {
		const cid = `${id}:media:${want.renditionKey}`;
		const pair = boundMedia.get(want.renditionKey);
		const present = report.assert(
			`${cid}:present`,
			"manifest",
			pair !== undefined,
			pair
				? `EXT-X-MEDIA AUDIO ${JSON.stringify(want.name)} in group ${JSON.stringify(want.groupId)} bound to rendition ${want.renditionKey}`
				: `no EXT-X-MEDIA AUDIO named ${JSON.stringify(want.name)} in group ${JSON.stringify(want.groupId)} for rendition ${want.renditionKey} — entries seen: ${audioMedia.map(mediaLabel).join("; ") || "none"}`,
		);
		if (!present || pair === undefined) {
			report.skip(
				`${cid}:uri`,
				"manifest",
				`no audio media bound for ${want.renditionKey}, so its URI was not checked`,
			);
			continue;
		}
		if (want.uri === undefined) {
			report.skip(
				`${cid}:uri`,
				"manifest",
				`the expectation carries no media URI for ${want.renditionKey}, so the entry's URI was not checked`,
			);
		} else if (pair.observed.uri === undefined) {
			report.skip(
				`${cid}:uri`,
				"manifest",
				`the EXT-X-MEDIA entry declares no URI, so ${want.uri} could not be checked`,
			);
		} else {
			report.assert(
				`${cid}:uri`,
				"manifest",
				pair.observed.uri === want.uri,
				`EXT-X-MEDIA URI ${want.uri} — ${pair.observed.uri}`,
			);
		}
	}
	// Audio is never per-title, so an unbound AUDIO entry is never the encoder's.
	report.assert(
		`${id}:media-unexpected`,
		"manifest",
		media.unmatchedObserved.length === 0,
		media.unmatchedObserved.length === 0
			? `every EXT-X-MEDIA AUDIO entry is bound to a planned rendition (${media.pairs.length} bound)`
			: `EXT-X-MEDIA AUDIO entr${media.unmatchedObserved.length === 1 ? "y" : "ies"} the plan never asked for: ${media.unmatchedObserved.map(mediaLabel).join("; ")}`,
	);
}

/**
 * Bind an MPD's codec/representation topology to the plan.
 * Every
 * AdaptationSet's codecs belong to the plan family for its kind (the `case F`
 * two-codecs-in-one-set defect a count cannot see) — the VIDEO family set is
 * the plan's DECLARED one, per-title templates included, so a per-title MPD is
 * never judged against an empty set. Then each expected representation node —
 * a fixed video rendition (by kind + height) or an audio rendition (by kind +
 * codec family) — is bound ONE-TO-ONE to a representation, consuming it, with
 * the bandwidth distance as the cost; the bound representation's codec and
 * bandwidth are asserted afterwards. Ids are keyed by the expected rendition
 * or are per-manifest, so the set is plan-derived.
 */
export function bindDashTopology(
	report: ReportBuilder,
	id: string,
	topology: ManifestRenditionTopology,
	parsed: ParsedDash,
	ctx: TopologyContext,
): void {
	const videoFamilies: string[] = [...topology.declaredVideoCodecFamilies];
	const audioFamilies = [...new Set(topology.audio.map((a) => a.codec))];
	if (parsed.adaptationSets === undefined) {
		report.skip(
			`${id}:adaptationset-codecs`,
			"manifest",
			"the parser exposed no AdaptationSet codecs, so codec↔set topology was not checked",
		);
	} else {
		const offenders: string[] = [];
		for (const set of parsed.adaptationSets) {
			const families =
				set.kind === "video"
					? videoFamilies
					: set.kind === "audio"
						? audioFamilies
						: set.kind === "text"
							? (topology.textCodecs ?? [])
							: set.kind === "image"
								? (topology.imageCodecs ?? [])
								: [];
			// Two bindings in one pass: every codec belongs to a plan family for
			// this set's kind (membership — a video set carrying an audio codec, or
			// a codec no rendition planned), AND the set draws from ONE family
			// (homogeneity — `case F`'s H264+H265 in a single set, which membership
			// alone misses when the plan legitimately has both).
			const seenFamilies = new Set<string>();
			for (const c of set.codecs) {
				const fam = families.find((f) =>
					set.kind === "text" || set.kind === "image"
						? c.toLowerCase().startsWith(f.toLowerCase())
						: rfcCodecMatches(c, f),
				);
				if (fam === undefined) {
					offenders.push(`${set.kind} set carries ${c} (no plan family)`);
				} else {
					seenFamilies.add(fam);
				}
			}
			if (seenFamilies.size > 1) {
				offenders.push(
					`${set.kind} set mixes families ${[...seenFamilies].join("+")}`,
				);
			}
		}
		report.assert(
			`${id}:adaptationset-codecs`,
			"manifest",
			offenders.length === 0,
			offenders.length === 0
				? `every AdaptationSet's codecs match its kind's plan family (video: ${videoFamilies.join("/") || "none"}, audio: ${audioFamilies.join("/") || "none"})`
				: `AdaptationSet codec(s) outside the plan family for their kind: ${offenders.join("; ")} — a set mixing families is the shape a representation count cannot see`,
		);
	}
	// ---- representation nodes, bound one-to-one ------------------------------
	type Node = {
		key: string;
		renditionKey: string;
		kind: "video" | "audio";
		codec: string;
		height?: number;
		width?: number;
		bitrate?: number;
		optional?: true;
	};
	const nodes: Node[] = [
		...topology.video.map<Node>((v) => ({
			key: v.renditionKey,
			renditionKey: v.renditionKey,
			kind: "video",
			codec: v.codec,
			height: v.height,
			width: v.width,
			bitrate: v.bitrate,
			...(v.optional ? { optional: true } : {}),
		})),
		...topology.audio.map<Node>((a) => ({
			key: a.renditionKey,
			renditionKey: a.renditionKey,
			kind: "audio",
			codec: a.codec,
			...(a.bitrate !== undefined ? { bitrate: a.bitrate } : {}),
			...(a.optional ? { optional: true } : {}),
		})),
	];
	const reps = parsed.representations
		.map((r, index) => ({ ...r, index }))
		.filter((r) => r.kind === "video" || r.kind === "audio");
	type Rep = (typeof reps)[number];
	const repLabel = (r: Rep) =>
		`representation ${r.id !== undefined ? JSON.stringify(r.id) : `#${r.index + 1}`} (${r.kind}${r.height !== undefined ? ` ${r.height}p` : ""}${r.bandwidth !== undefined ? ` ${r.bandwidth}bps` : ""}${r.codecs ? ` ${r.codecs}` : ""})`;
	const namesFamily = (r: Rep, codec: string) =>
		codecTokens(r.codecs).some((t) => rfcCodecMatches(t, codec));
	const matched = matchOneToOne({
		expected: nodes,
		isRequired: (node) => !node.optional,
		observed: reps,
		expectedKey: (n) => n.key,
		// Representation id + canonical attributes. A representation the parser
		// could describe by NOTHING (no id, geometry, bandwidth or codecs) has no
		// identity to duplicate: it keeps its source index so a sparse parse is
		// never reported as "the same representation twice".
		observedKey: (r) =>
			r.id === undefined &&
			r.height === undefined &&
			r.bandwidth === undefined &&
			r.codecs === undefined
				? `#${r.index} ${r.kind}`
				: [
						r.id ?? "",
						r.kind,
						r.height ?? "",
						r.bandwidth ?? "",
						r.codecs ?? "",
					].join(" "),
		compatible: (n, r) =>
			n.kind === r.kind &&
			(n.width === undefined || r.width === undefined || n.width === r.width) &&
			(n.kind === "video"
				? n.height === undefined || r.height === n.height
				: r.codecs === undefined || namesFamily(r, n.codec)),
		cost: (n, r) =>
			(n.bitrate === undefined
				? normalizedBitrateCost(0, undefined)
				: normalizedBitrateCost(n.bitrate, r.bandwidth)) +
			(n.kind === "video"
				? attributeRankCost([
						{
							observed: r.codecs,
							matches: namesFamily(r, n.codec),
						},
					])
				: 0),
	});
	const bound = new Map(matched.pairs.map((p) => [p.expected.key, p]));
	for (const want of nodes) {
		const cid = `${id}:rep:${want.key}`;
		const pair = bound.get(want.key);
		const identity =
			want.kind === "video"
				? want.height === undefined
					? `video representation in family ${want.codec}`
					: `video representation at ${want.height}p`
				: `audio representation in family ${want.codec}`;
		let present = false;
		if (want.optional && pair === undefined) {
			report.skip(
				`${cid}:present`,
				"manifest",
				"This rendition is optional because Default selection depends on unavailable metadata",
			);
		} else {
			present = report.assert(
				`${cid}:present`,
				"manifest",
				pair !== undefined,
				pair
					? `${identity} bound to rendition ${want.renditionKey} — ${repLabel(pair.observed)} (cost ${pair.cost.toFixed(3)})`
					: `no ${identity} left for rendition ${want.renditionKey} — ${want.kind} representations seen: ${
							reps
								.filter((r) => r.kind === want.kind)
								.map(repLabel)
								.join(", ") || "none"
						}`,
			);
		}
		if (!present || pair === undefined) {
			if (want.kind === "video") {
				report.skip(
					`${cid}:codec`,
					"manifest",
					`no ${want.height}p representation bound, so its codecs were not checked`,
				);
			}
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				`no representation bound for ${want.renditionKey}, so its bandwidth was not checked`,
			);
			continue;
		}
		const rep = pair.observed;
		if (want.kind === "video") {
			if (want.height === undefined)
				report.skip(
					`${cid}:height`,
					"manifest",
					"Video resolution is derived from the input; known codec and bitrate constraints remain checked",
				);
			if (want.width !== undefined) {
				if (rep.width === undefined)
					report.skip(
						`${cid}:width`,
						"manifest",
						"The parser exposed no video width; its configured width remains UNVERIFIED",
					);
				else
					report.assert(
						`${cid}:width`,
						"manifest",
						rep.width === want.width,
						`Configured video width is ${want.width}px`,
					);
			}
			if (rep.codecs === undefined) {
				report.skip(
					`${cid}:codec`,
					"manifest",
					`the representation declares no codecs, so codec ${want.codec} could not be bound`,
				);
			} else {
				report.assert(
					`${cid}:codec`,
					"manifest",
					namesFamily(rep, want.codec),
					`representation codecs name ${want.codec} — ${rep.codecs}`,
				);
			}
		}
		if (want.bitrate === undefined) {
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				`the expectation carries no bitrate for ${want.renditionKey}, so the representation's bandwidth was not checked`,
			);
		} else if (rep.bandwidth === undefined) {
			report.skip(
				`${cid}:bandwidth`,
				"manifest",
				`the representation declares no bandwidth, so ${want.bitrate} bps could not be bound`,
			);
		} else {
			const ratio = rep.bandwidth / want.bitrate;
			const [low, high] =
				want.kind === "video"
					? [BITRATE_LOW, BITRATE_HIGH]
					: [AUDIO_BITRATE_LOW, AUDIO_BITRATE_HIGH];
			report.assert(
				`${cid}:bandwidth`,
				"manifest",
				ratio >= low && ratio <= high,
				`bandwidth within [${low}×, ${high}×] of ${want.bitrate} — declared ${rep.bandwidth} (${ratio.toFixed(2)}×)`,
			);
		}
	}
	report.assert(
		`${id}:representations-duplicate`,
		"manifest",
		matched.duplicates.length === 0,
		matched.duplicates.length === 0
			? `no representation is listed twice (${reps.length} video/audio representation(s))`
			: `representation(s) listed more than once: ${matched.duplicates
					.map((d) => `${repLabel(d.rows[0] as Rep)} ×${d.rows.length}`)
					.join("; ")} — a duplicated representation is one rendition, not two`,
	);
	// A representation bound to no node. On a per-title MPD the encoder's video
	// rungs are EXPECTED to be unbound (C1) — provided each carries a declared
	// family, or declares no codecs at all. Audio is never per-title.
	const perTitleCandidate = (r: Rep) =>
		ctx.perTitle &&
		r.kind === "video" &&
		(r.codecs === undefined ||
			codecTokens(r.codecs).some((t) => {
				const family = videoFamilyOf(t);
				return family !== undefined && videoFamilies.includes(family);
			}));
	const unexpected = matched.unmatchedObserved.filter(
		(r) => !perTitleCandidate(r),
	);
	const tolerated = matched.unmatchedObserved.length - unexpected.length;
	report.assert(
		`${id}:representations-unexpected`,
		"manifest",
		unexpected.length === 0,
		unexpected.length === 0
			? `every video/audio representation is bound to a planned rendition (${matched.pairs.length} bound${ctx.perTitle ? `, ${tolerated} encoder-chosen per-title representation(s) accepted` : ""})`
			: `representation(s) the plan never asked for: ${unexpected.map(repLabel).join("; ")}${ctx.perTitle ? " — on a per-title MPD a video representation is accepted only when its codecs name a declared family" : ""}`,
	);
	if (ctx.perTitle) {
		verifyPerTitleVideoFamilies(
			report,
			id,
			topology.declaredVideoCodecFamilies,
			manifestVideoFamilies(
				matched.unmatchedObserved.filter((r) => r.kind === "video"),
			),
			ctx.perTitleActual,
		);
	}
}
