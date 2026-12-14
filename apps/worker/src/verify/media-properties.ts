import type { ExpectedMuxing } from "@bitovp/core";
import type { EngineDeps, MediaProbe } from "./engine-contracts";
import type { ReportBuilder } from "./verification-report";
import {
	AUDIO_BITRATE_HIGH,
	AUDIO_BITRATE_LOW,
	BITRATE_HIGH,
	BITRATE_LOW,
} from "./verification-thresholds";

/**
 * The ffprobe `codec_name`(s) each plan audio codec must report (row 272). An
 * unknown plan codec returns undefined and the caller SKIPs.
 */
function ffprobeAudioCodecsOf(codec: string): string[] | undefined {
	switch (codec) {
		case "OPUS":
			return ["opus"];
		case "HE_AAC_V1":
		case "HE_AAC_V2":
		case "AAC":
			return ["aac"];
		case "MP3":
			return ["mp3"];
		case "PCM":
			return ["pcm_s16le", "pcm_s24le", "pcm_s32le"];
		case "DD":
		case "AC3":
			return ["ac3"];
		case "DDPLUS":
		case "EAC3":
			return ["eac3"];
		case "DOLBY_ATMOS":
			return ["eac3", "truehd"];
		default:
			return undefined;
	}
}

/**
 * The channel COUNT a Bitmovin `channelLayout` (CL_*) enum names (row 272), to
 * compare against ffprobe's `channels`. ffprobe reports a count, not the
 * vendor's layout name, so the layout is bound through its cardinality — enough
 * to catch "stereo delivered as 5.1" (2 vs 6), the audit's case. An enum this
 * map does not know (including NONE / passthrough) returns undefined and the
 * caller SKIPs rather than guessing.
 */
function channelCountFor(layout: string): number | undefined {
	const table: Record<string, number> = {
		MONO: 1,
		CL_MONO: 1,
		CL_STEREO: 2,
		STEREO: 2,
		CL_SURROUND: 3,
		CL_4_0: 4,
		CL_5_0_BACK: 5,
		CL_5_1_BACK: 6,
		XCL_5_1_BACK: 6,
		CL_QUAD: 4,
		CL_4_1: 5,
		CL_6_1: 7,
		CL_7_1: 8,
		CL_7_1_WIDE_BACK: 8,
	};
	return table[layout];
}

export async function verifyMediaProperties(
	report: ReportBuilder,
	deps: EngineDeps,
	muxing: ExpectedMuxing,
	outputKey: string,
	/**
	 * The file to probe, as the ORDERED list of objects a player would assemble.
	 *
	 * One key for a self-contained file (progressive MP4, a TS segment); two for fMP4, where
	 * the init segment must precede the media segment. A bare `.m4s` carries `moof`+`mdat` and
	 * no `moov`, so ffprobe answers `Invalid data found when processing input` — which is not
	 * a corrupt artefact, it is an incomplete question. Nineteen scenarios FAILed that way on
	 * a real run, one of them a scenario whose bucket I had verified by hand and found perfect.
	 */
	keys: string[],
	options: { initOnly?: boolean } = {},
): Promise<void> {
	const id = `rendition:${muxing.renditionKey}`;
	const subject = keys[keys.length - 1] ?? "(nothing)";
	let probe: MediaProbe;
	try {
		const path = await deps.fetchConcatenated(outputKey, keys);
		probe = await deps.probe(path);
	} catch (err) {
		report.fail(
			id,
			"rendition",
			`could not probe ${subject}${keys.length > 1 ? ` (with ${keys[0]})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
		);
		return;
	}

	if (muxing.broadcastTracks) {
		const observed = [...(probe.transportStreams ?? [])];
		// Reserve explicit PIDs before matching tracks whose PIDs were assigned by the encoder.
		const requested = [...muxing.broadcastTracks].sort(
			(a, b) => Number(a.pid === undefined) - Number(b.pid === undefined),
		);
		for (const track of requested) {
			const match = observed.findIndex(
				(stream) =>
					stream.kind === track.kind &&
					(track.kind !== "subtitle" || stream.codec === "dvb_subtitle") &&
					(track.pid === undefined || stream.pid === track.pid) &&
					(track.language === undefined || stream.language === track.language),
			);
			const label = [
				track.kind,
				track.pid === undefined ? undefined : `PID ${track.pid}`,
				track.language,
			]
				.filter(Boolean)
				.join(" · ");
			report.assert(
				`muxing:${muxing.muxingKey}:track:${track.key}`,
				"muxing",
				match !== -1,
				match === -1
					? `Expected ${label} in the MPEG-TS output`
					: `Found ${label}`,
			);
			if (match !== -1) observed.splice(match, 1);
		}
	}

	if (muxing.video) {
		if (muxing.video.width !== undefined && !muxing.perTitle) {
			report.assert(
				`${id}:width`,
				"rendition",
				probe.width === muxing.video.width,
				`width ${muxing.video.width} — ${probe.width ?? "none"}`,
			);
		}
		const wantHeight = muxing.video.height;
		if (wantHeight === null || muxing.perTitle) {
			// Per-title heights are algorithmic (C1/C4): assert presence and sanity,
			// never a plan value the plan deliberately left out.
			report.assert(
				`${id}:height`,
				"rendition",
				(probe.height ?? 0) > 0,
				`per-title rung must carry a real height — ${probe.height ?? "none"}`,
			);
		} else {
			report.assert(
				`${id}:height`,
				"rendition",
				probe.height === wantHeight,
				`height ${wantHeight} — ${probe.height ?? "none"}`,
			);
		}
		if (probe.videoCodec) {
			const want = muxing.video.codec;
			const seen = probe.videoCodec.toUpperCase();
			const matches =
				(want === "H264" && seen === "H264") ||
				(want === "H262" && seen === "MPEG2VIDEO") ||
				(want === "H265" && (seen === "HEVC" || seen === "H265")) ||
				(want === "VP9" && seen === "VP9") ||
				(want === "AV1" && (seen === "AV1" || seen === "LIBAOM-AV1"));
			report.assert(
				`${id}:codec`,
				"rendition",
				matches,
				`video codec ${want} — ffprobe says ${probe.videoCodec}`,
			);
		} else {
			// A missing OBSERVATION is a SKIP, not silence: the expectation exists,
			// so a vanished check is the fifth quiet state this engine forbids.
			report.skip(
				`${id}:codec`,
				"rendition",
				`ffprobe reported no video codec, so codec ${muxing.video.codec} could not be checked`,
			);
		}
		// An init segment carries no media bitrate; only score it on a real payload.
		const wantBitrate = muxing.video.bitrate;
		// `=== undefined`, not truthiness. A **zero** bitrate used to suppress its own
		// check — the degenerate-output pathology §9b already names, with the defect
		// deleting the very assertion that would have caught it. A real 0 now reaches the
		// band and WARNs.
		//
		// Only the third conjunct is the dangerous kind, and that is why my own static
		// sweep missed this site and reported four instances instead of five: it
		// classified the guard by its FIRST conjunct. `!options.initOnly` and
		// `wantBitrate !== null` are structural and plan-side — nothing is owed when they
		// are false. `probe.bitrateBps` is supplied by the artefact under test.
		if (!options.initOnly && wantBitrate !== null) {
			if (probe.bitrateBps === undefined) {
				report.skip(
					`${id}:bitrate`,
					"rendition",
					`the plan targets ${wantBitrate} bps but ffprobe reported no bitrate, so it could not be scored`,
				);
			} else {
				const ratio = probe.bitrateBps / wantBitrate;
				const inBand = ratio >= BITRATE_LOW && ratio <= BITRATE_HIGH;
				report.add(
					`${id}:bitrate`,
					"rendition",
					inBand ? "PASS" : "WARN",
					`bitrate within [${BITRATE_LOW}×, ${BITRATE_HIGH}×] of ${wantBitrate} — measured ${probe.bitrateBps} (${ratio.toFixed(2)}×)`,
				);
			}
		}
		// Only when there IS an expectation. My first version of this `else` fired whenever
		// either side was undefined, so a plan that pins no frame rate — most of them —
		// emitted `the plan pins undefined fps`, which the very first real run printed. A
		// SKIP for a check that has no expectation is noise, and noise is what gets a report
		// ignored; the rule is narrower than "never be silent". It is "never be silent about
		// something you were going to check".
		/**
		 * NOT on an init segment. An init segment carries a sample ENTRY and no samples, so
		 * ffprobe has no frame durations to average — it reports the track's TIMESCALE as the
		 * rate. The first real corpus run said `fps 25 — 25000` on two scenarios: 25000 is the
		 * timescale of a 25fps track, not a frame rate, and the plan was right all along.
		 *
		 * `initOnly` already suppressed the bitrate check for the same reason (an init segment
		 * carries no media payload) and fps belongs in exactly that category. Only a real run
		 * could surface it: every fixture test hands the probe a synthetic fps.
		 */
		if (!options.initOnly && muxing.video.fps !== undefined) {
			if (probe.fps !== undefined) {
				report.assert(
					`${id}:fps`,
					"rendition",
					Math.abs(probe.fps - muxing.video.fps) < 0.02,
					`fps ${muxing.video.fps} — ${probe.fps}`,
				);
			} else {
				report.skip(
					`${id}:fps`,
					"rendition",
					`the plan pins ${muxing.video.fps} fps but ffprobe reported none, so it could not be checked`,
				);
			}
		} else if (options.initOnly && muxing.video.fps !== undefined) {
			// Emitted, so the id set does not change shape with the file being probed — the
			// no-silence invariant applies to this axis too.
			report.skip(
				`${id}:fps`,
				"rendition",
				`an init segment has no frames, so its ${muxing.video.fps} fps target cannot be measured there — ffprobe reports the track timescale instead`,
			);
		}
	}

	if (muxing.audio) {
		const audio = muxing.audio;
		if (audio.singleTrackFile) {
			if (probe.audioStreamCount === undefined)
				report.skip(
					`${id}:audio-stream-count`,
					"rendition",
					"Audio stream count is unavailable",
				);
			else
				report.assert(
					`${id}:audio-stream-count`,
					"rendition",
					probe.audioStreamCount === 1 && !probe.videoCodec,
					`Expected one audio stream and no video; found ${probe.audioStreamCount} audio stream(s), video ${probe.videoCodec ?? "absent"}`,
				);
		}
		report.assert(
			`${id}:audio-present`,
			"rendition",
			probe.audioCodec !== undefined,
			`audio stream expected (${audio.codec}) — ${probe.audioCodec ?? "none"}`,
		);
		// CODEC equality, not just presence: a
		// muxing carrying SOME audio in the WRONG codec passed on `:audio-present`
		// alone. Emitted as assert-or-skip so the id is a function of the plan, not
		// of what ffprobe happened to read.
		{
			const want = audio.sampleFormat
				? [`pcm_${audio.sampleFormat.toLowerCase()}`]
				: ffprobeAudioCodecsOf(audio.codec);
			if (probe.audioCodec === undefined) {
				report.skip(
					`${id}:audio-codec`,
					"rendition",
					`ffprobe reported no audio codec, so ${audio.codec} could not be checked`,
				);
			} else if (want === undefined) {
				report.skip(
					`${id}:audio-codec`,
					"rendition",
					`no ffprobe codec name is mapped for plan audio codec ${audio.codec}, so it was not asserted`,
				);
			} else {
				report.assert(
					`${id}:audio-codec`,
					"rendition",
					want.includes(probe.audioCodec.toLowerCase()),
					`audio codec ${audio.codec} (${want.join("/")}) — ffprobe says ${probe.audioCodec}`,
				);
			}
		}
		if (audio.codec === "HE_AAC_V1" || audio.codec === "HE_AAC_V2") {
			const expectedProfile =
				audio.codec === "HE_AAC_V1" ? "HE-AAC" : "HE-AACv2";
			const actual = probe.audioProfile;
			if (actual && actual.toLowerCase() !== "unknown") {
				report.assert(
					`${id}:audio-profile`,
					"rendition",
					actual.toLowerCase() === expectedProfile.toLowerCase(),
					`Audio profile ${expectedProfile} — ffprobe reports ${actual}`,
				);
			} else {
				report.skip(
					`${id}:audio-profile`,
					"rendition",
					`ffprobe did not identify the ${expectedProfile} profile`,
				);
			}
		}
		// BITRATE within a band, a FAIL outside it (row 272). 128k delivered at
		// 64k is ratio 0.5 — below AUDIO_BITRATE_LOW.
		if (audio.bitrate !== undefined) {
			if (probe.audioBitrateBps === undefined) {
				report.skip(
					`${id}:audio-bitrate`,
					"rendition",
					`the plan targets ${audio.bitrate} bps but ffprobe reported no audio bitrate, so it could not be scored`,
				);
			} else {
				const ratio = probe.audioBitrateBps / audio.bitrate;
				report.assert(
					`${id}:audio-bitrate`,
					"rendition",
					ratio >= AUDIO_BITRATE_LOW && ratio <= AUDIO_BITRATE_HIGH,
					`audio bitrate within [${AUDIO_BITRATE_LOW}×, ${AUDIO_BITRATE_HIGH}×] of ${audio.bitrate} — measured ${probe.audioBitrateBps} (${ratio.toFixed(2)}×)`,
				);
			}
		}
		if (audio.sampleRate !== undefined && probe.audioSampleRate !== undefined) {
			report.assert(
				`${id}:audio-rate`,
				"rendition",
				probe.audioSampleRate === audio.sampleRate,
				`sample rate ${audio.sampleRate} — ${probe.audioSampleRate}`,
			);
		} else if (audio.sampleRate !== undefined) {
			// A missing OBSERVATION is a SKIP, not silence: the expectation exists,
			// so a vanished check is the fifth quiet state this engine forbids.
			report.skip(
				`${id}:audio-rate`,
				"rendition",
				`ffprobe reported no audio sample rate, so ${audio.sampleRate} could not be checked`,
			);
		}
		// CHANNEL LAYOUT through its cardinality (row 272): stereo delivered as 5.1
		// is 2 vs 6. Gated on the plan pinning a layout — a plan gate, so the id set
		// stays a function of the plan.
		if (audio.channelLayout !== undefined) {
			const wantChannels = channelCountFor(audio.channelLayout);
			if (wantChannels === undefined) {
				report.skip(
					`${id}:audio-channels`,
					"rendition",
					`channel layout ${audio.channelLayout} has no known channel count, so it was not asserted`,
				);
			} else if (probe.audioChannels === undefined) {
				report.skip(
					`${id}:audio-channels`,
					"rendition",
					`ffprobe reported no channel count, so layout ${audio.channelLayout} (${wantChannels}ch) could not be checked`,
				);
			} else {
				report.assert(
					`${id}:audio-channels`,
					"rendition",
					probe.audioChannels === wantChannels,
					`layout ${audio.channelLayout} = ${wantChannels} channel(s) — ffprobe says ${probe.audioChannels}`,
				);
			}
		}
	}
}
