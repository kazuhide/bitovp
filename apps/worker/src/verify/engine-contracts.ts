import type {
	PerTitleActualPopulations,
	PerTitleActualVideoFamilies,
} from "@bitovp/core";

/** One object as the storage layer describes it. */
export type ObjectEntry = {
	key: string;
	size?: number;
	/**
	 * ISO timestamp, when the driver reports one.
	 *
	 * Carried because `--strict-prefix` DOCUMENTED a timestamp comparison and did not
	 * make one: it matched basenames only, so stale segments from an earlier run of the
	 * same plan — the exact incident it exists for, 100 identically-named segments —
	 * were not excluded, while a correct output's own media playlists were counted
	 * foreign (review catch).
	 */
	lastModified?: string;
};

/** Probe facts the engine needs; the worker supplies these via ffprobe. */
export type MediaProbe = {
	width?: number;
	height?: number;
	videoCodec?: string;
	profile?: string;
	fps?: number;
	nbFrames?: number;
	durationSec?: number;
	bitrateBps?: number;
	audioCodec?: string;
	audioProfile?: string;
	audioStreamCount?: number;
	audioChannels?: number;
	audioSampleRate?: number;
	/** The AUDIO stream's own bitrate in bps — for the exact-topology check (row 272). */
	audioBitrateBps?: number;
	transportStreams?: {
		kind: "video" | "audio" | "subtitle";
		pid?: number;
		language?: string;
		codec?: string;
	}[];
	/** True when the container has no video stream at all (audio-only rungs). */
	videoAbsent?: boolean;
	/** The VIDEO stream's own duration — see `adapters.ts` for why it is not the container's. */
	videoDurationSec?: number;
};

/** MP4 boxes the DRM checks need, from a bounded read of an init segment. */
export type BoxFacts = {
	/** `pssh` system ids found, lower-case hex, no dashes. */
	psshSystemIds: string[];
	/** `schm` scheme type, e.g. `cenc` / `cbcs`. */
	schemeType?: string;
	/** `tenc` default_IV_size. */
	ivSizeBytes?: number;
	/** `tenc` default_KID, lower-case hex, no dashes. */
	defaultKid?: string;
	/** `tenc` declares that the track's samples are protected by default. */
	defaultIsProtected?: boolean;
};

export type ParsedHls = {
	/**
	 * Variant streams in the master playlist. `resolution` is `WxH`, `codecs`
	 * the RFC 6381 list — both bound to the plan's rendition (row 272); a variant
	 * that omits either yields an explicit SKIP, never a silent pass.
	 */
	variants: {
		uri: string;
		bandwidth?: number;
		resolution?: string;
		codecs?: string;
		/**
		 * The AUDIO attribute — the GROUP-ID the variant points at, absent on a
		 * self-contained (muxed-in) variant. Part of the row's IDENTITY for the
		 * one-to-one binding (row 284): a `variantsPerAudioGroup` master lists one
		 * row per (video muxing × group), and only AUDIO tells them apart.
		 */
		audio?: string;
		subtitles?: string;
		video?: string;
	}[];
	/**
	 * Rendition groups (audio/subtitles) declared by EXT-X-MEDIA. `name` is the
	 * EXT-X-MEDIA NAME, the child's identity for binding to a plan rendition (row
	 * 272). Uniqueness of NAME within a group is still enforced from the RAW TEXT
	 * (`:media-names-unique`), because `m3u8-parser` keys media BY name and so
	 * collapses a duplicate — a defect this binding must not be the sole reader of.
	 */
	media: {
		type: string;
		groupId?: string;
		name?: string;
		uri?: string;
		language?: string;
		instreamId?: string;
	}[];
	version?: number;
	/**
	 * Segment count, for a MEDIA playlist. Present so "the parser accepted it" can be
	 * distinguished from "it is actually a playlist": m3u8-parser does not throw on
	 * garbage, it returns an empty result, so a parse check that only catches throws
	 * passes on any text at all. The self-test proved that on the first run.
	 */
	segments?: number;
	/**
	 * Every media segment URI a MEDIA playlist references, in order, plus the
	 * EXT-X-MAP init when present : the walk
	 * used to COUNT `#EXTINF` lines and never fetch what they named.
	 */
	segmentUris?: string[];
	mapUri?: string;
	/** Per-segment addressing, retaining every initialization change and byte range. */
	mediaSegments?: {
		uri: string;
		/** Legacy TS assertion for AES-128 and a declared key URI. */
		aes128?: true;
		/** An active EXT-X-KEY applies to this segment, including non-identity formats. */
		encrypted?: true;
		/** Transient key reference for comparing provisioned filenames. Never report its URI. */
		identityAesKey?: { method: "AES-128" | "SAMPLE-AES"; uri: string };
		byteRange?: { offset?: number; length?: number };
		map?: { uri: string; byteRange?: { offset?: number; length?: number } };
	}[];
};

export type ParsedDash = {
	representations: {
		periodIndex?: number;
		/** Concrete image references expanded by the DASH parser, including inherited templates. */
		imageUris?: string[];
		/** Concrete object addresses after DASH template, list and BaseURL expansion. */
		subtitleSegments?: {
			media: string;
			init?: string;
			mediaRange?: { offset?: number; length?: number };
			initRange?: { offset?: number; length?: number };
		}[];
		baseUrl?: string;
		language?: string;
		id?: string;
		height?: number;
		width?: number;
		bandwidth?: number;
		/**
		 * The RFC 6381 codec string this representation (or its AdaptationSet)
		 * declares — bound to the plan's rendition codec (row 272). Absent yields
		 * an explicit SKIP.
		 */
		codecs?: string;
		/** How the representation addresses segments. */
		addressing: "TEMPLATE" | "TIMELINE" | "BASE" | "LIST" | "UNKNOWN";
		/**
		 * What the representation carries
		 * from the enclosing AdaptationSet's `contentType`, else its
		 * `mimeType` prefix, else the representation's own `height` (video) —
		 * an audio-only MPD with four expected video entries used to pass a
		 * count-of-everything check as long as the TOTAL happened to be right.
		 */
		kind: "video" | "audio" | "text" | "image" | "unknown";
	}[];
	periods: number;
	durationSec?: number;
	/**
	 * The playlists mpd-parser RESOLVED (video variants and audio groups) with
	 * every segment URI and the init URI, relative to the MPD .
	 */
	playlists?: {
		kind: "video" | "audio" | "unknown";
		id?: string;
		baseUrl?: string;
		periodIndex?: number;
		/** A parser playlist may aggregate the same file across several periods. */
		periodIndices?: number[];
		codecs?: string;
		mapUri?: string;
		segmentUris: string[];
	}[];
	/**
	 * AdaptationSet structure from the document : which codecs
	 * each video/audio set carries — the shape paid case F broke (two codecs in
	 * one set) and no count-based check could see.
	 */
	adaptationSets?: {
		periodIndex?: number;
		kind: "video" | "audio" | "text" | "image" | "unknown";
		codecs: string[];
	}[];
};

export type EngineDeps = {
	/** List every object under a prefix, recursing — the engine needs the full set. */
	listAll(outputKey: string, prefix: string): Promise<ObjectEntry[]>;
	/** Delivery mirrors deliberately left unbound and reported by the caller. */
	unboundDeliveryMirrorOutputKeys?: ReadonlySet<string>;
	/** Download an object (optionally a byte range) and return a local path. */
	fetchObject(
		outputKey: string,
		key: string,
		range?: { start: number; end: number },
	): Promise<string>;
	/**
	 * Download several objects and concatenate them, in order, into ONE local file.
	 *
	 * Exists because an fMP4 media segment is not independently parseable. `moof`+`mdat`
	 * carry no `moov`, so ffprobe on a bare `.m4s` answers
	 * `Invalid data found when processing input` — and it is not a corrupt file, it is a
	 * file that needs its `init.mp4` in front of it.
	 *
	 * This was found the hard way. The previous round fixed a real defect (an init segment
	 * has no frames, so fps and bitrate could not be checked from it) by probing the first
	 * real segment instead — and that traded one blind spot for 19 false FAILs on the next
	 * corpus run, including a scenario whose artefacts I had just verified BY HAND against
	 * the bucket and found perfect. The lesson is the one this file's header already states
	 * in another form: an assertion must be given the input its subject actually requires.
	 *
	 * REQUIRED, not optional. An optional dep would let a fake omit it and every media
	 * property quietly SKIP, which is the fifth quiet state `engine-no-silence` exists to
	 * forbid.
	 */
	fetchConcatenated(outputKey: string, keys: string[]): Promise<string>;
	/** ffprobe a local file. */
	probe(path: string): Promise<MediaProbe>;
	/** Scan MP4 boxes in a local file. */
	scanBoxes(path: string): Promise<BoxFacts>;
	/** Read a text artefact (manifest) as a string. */
	readText(outputKey: string, key: string): Promise<string>;
	/**
	 * Parse an HLS master playlist with a real player-family parser (D1).
	 *
	 * Async because the real adapter `import`s `m3u8-parser` — the first draft typed
	 * these synchronously and the adapter had to throw from them, which is not a seam,
	 * it is a hole.
	 */
	parseHls(text: string): Promise<ParsedHls>;
	/** Parse an MPD with a real player-family parser (D1). */
	parseDash(text: string): Promise<ParsedDash>;
	/** Reference facts, when the runner knows them (source duration/fps). */
	reference?: {
		durationSec?: number;
		fps?: number;
		nbFrames?: number;
		/** The VIDEO stream's duration, which the container's overstates when audio is longer. */
		videoDurationSec?: number;
	};
	/**
	 * Objects written by OTHER runs that must be ignored. Empty for a namespaced
	 * verify run; populated when verifying a historical job whose prefix is shared.
	 */
	foreignKeyFilter?: (
		key: string,
		entry?: ObjectEntry,
		outputKey?: string,
	) => boolean;
	/**
	 * The per-title RESULT population's video codec families, when the caller
	 * captured them: the third witness of the
	 * declared / actual / manifest family comparison on a per-title manifest.
	 * Absent ⇒ that comparison is an explicit UNVERIFIED (SKIP), never a PASS.
	 */
	perTitleActual?: PerTitleActualVideoFamilies;
	/** Complete provider RESULT populations; present for every per-title job. */
	perTitlePopulations?: PerTitleActualPopulations;
	/** Plan output key -> provider output UUID, read from the job's create steps. */
	providerOutputIds?: Readonly<Record<string, string>>;
};
