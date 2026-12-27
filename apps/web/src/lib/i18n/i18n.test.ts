import { describe, expect, it } from "vitest";
import {
	DEFAULT_LOCALE,
	isLocale,
	LOCALES,
	type Locale,
	messagesFor,
	resolveLocale,
	translate,
} from ".";
import { en } from "./messages/en";
import { ja } from "./messages/ja";

it("slate image copy says stills are admitted, with their caveats (row #329)", () => {
	for (const locale of ["ja", "en"] as const) {
		for (const key of [
			"customerError.slateUnsupportedImage",
			"feederError.slateImage",
			"contentInsertion.imageNotice",
			"contentInsertion.sourceFileHelp",
		] as const) {
			const copy = translate(messagesFor(locale), key);
			expect(copy).toContain(locale === "ja" ? "静止画" : "still");
			expect(copy).not.toMatch(
				/無効|実測済み|disabled|has been measured|until they are measured/,
			);
		}
	}
});

it("uses the actual Japanese checkbox label in the Live re-upload help", () => {
	expect(ja.ui.k30sUnsetApiDefaultNeverSendsAn).toContain(
		`「${ja.ui.neverReUploadNull}」`,
	);
});

function leaves(node: unknown, prefix = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (typeof value === "string") {
			out.set(path, value);
		} else {
			for (const [k, v] of leaves(value, path)) {
				out.set(k, v);
			}
		}
	}
	return out;
}

/**
 * `satisfies Messages` already forces the two catalogues to share a key set, so
 * these assertions look redundant — they are not, and the distinction is the
 * reason this file exists.
 *
 * The type check proves the SHAPE. It cannot prove that a Japanese value is
 * actually Japanese: `ja.ts` full of English strings typechecks perfectly, and
 * that is the realistic failure — a key added to `en.ts`, copied into `ja.ts` to
 * make typecheck pass, and never translated. Nothing in the compiler notices.
 */
describe("catalogue parity", () => {
	const enLeaves = leaves(en);
	const jaLeaves = leaves(ja);

	it("has the same keys in both locales", () => {
		expect([...jaLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
	});

	it("has no empty strings", () => {
		for (const [locale, map] of [
			["en", enLeaves],
			["ja", jaLeaves],
		] as const) {
			for (const [key, value] of map) {
				expect(value.trim(), `${locale}.${key}`).not.toBe("");
			}
		}
	});

	/**
	 * The size of the two halves a manual read-through splits the catalogue into.
	 *
	 * STATUS #35 claims every Japanese value was read: the long ones sentence by
	 * sentence, the short ones as labels. Those figures were measured by an ad-hoc
	 * regex parser over `ja.ts`, and it silently skipped every value its pattern did
	 * not match — so it reported 1,219 and later 1,229 where the real population is
	 * 1,242. Review caught it arithmetically: the second number was not reachable from
	 * the first by the keys added in between.
	 *
	 * The fix is not a better number, it is computing it here, where the definition
	 * lives in code and a threshold change fails a test instead of staling a document.
	 * Update these deliberately; a drift of one is a value added or reworded.
	 */
	it("splits into the long and short halves STATUS reports", () => {
		const japanese = /[぀-ヿ㐀-䶿一-鿿]/;
		const values = [...jaLeaves.values()];
		// Spread, so an astral character counts once rather than as a surrogate pair.
		const long = values.filter((v) => [...v].length >= 26);
		const short = new Set(
			values.filter((v) => [...v].length < 26 && japanese.test(v)),
		);
		// review-292's fold-verification ask, adapted: printing the exact
		// entered/left sets needs a pre-edit baseline the repo does not store
		// (the reviewer diffed against a git checkout), but both drifts so far
		// were a 26-boundary crossing or a Set-dedup — so a mismatch prints
		// the boundary band and names those two causes, instead of leaving
		// the next author to re-litigate the comment by hand.
		const pinWithDriftAid = (
			actual: number,
			expected: number,
			label: string,
		) => {
			if (actual !== expected) {
				const band = values
					.filter((v) => Math.abs([...v].length - 26) <= 3)
					.map((v) => `${[...v].length}  ${v}`)
					.sort();
				console.error(
					`${label} pin drift (${actual} ≠ ${expected}). Re-derive by RUNNING this instrument — never hand-sum.\n` +
						"Usual causes: a reworded value crossed the 26-codepoint boundary, or the short Set deduplicated identical values.\n" +
						`Boundary band (23–29 codepoints):\n${band.join("\n")}`,
				);
			}
			expect(actual).toBe(expected);
		};
		/* Assert the measured number of unique long Japanese strings. Update the count only after inspecting the catalog change that crosses the length threshold. */
		// Runtime measurement includes synchronized-output and separated-QC guidance.
		// MoQ adds Custom Live output guidance and two credential refusals (measured).
		// MoQ recording, Analytics and heartbeat history guidance (runtime measured).
		// Canvas provenance adds one long value (catalog instrument: 1672).
		// Compact MoQ correlation label adds one long value (instrument: 1673).
		// Bounded heartbeat correlation adds three long values (instrument: 1676).
		// Window-scoped event absence adds one long value (instrument: 1677).
		// Historical client-clock reconstruction adds one long explanation (instrument: 1678).
		// Integrated QC deadline and desktop navigation guidance (runtime measured: 1681).
		// Shortened Live diagnostics and terminal guidance (runtime measured: 1678).
		// MoQ preflight and playback stages (runtime measured: 1685).
		// Availability wording and MoQ measurement sources (runtime measured: 1687).
		// Source explanations for the MoQ graphs (runtime measured: 1689).
		// Compact lifecycle and HDR measurement wording (runtime measured: 1688).
		// Operation analytics adds report guidance (runtime measured: 1691).
		// Authoring controls and guidance for Live resources pending reset.
		// Encoding statistics adds two long labels (runtime measured: 1724).
		// Encoding supplements and DNS collection controls add translated labels.
		// Guidance for pending CMAF operations during account reset adds one long value.
		// The POST card replaces its long note with GUI and automatic counts.
		// Additional outputs and advanced encoding settings add two long strings.
		// The SCTE-35 payload validation adds a long string.
		// Additional codec, Live input, ID3, and DRM fields (runtime measured).
		// Wizard and Encoding resource layout adds localized guidance (runtime measured).
		// Per-output packaging removes the bulk segment length help.
		// The plan preview explains when it can only show Plan JSON.
		// Retained VOD output credentials add one long refusal (runtime measured).
		// Standalone VOD analysis adds info hints and validation guidance.
		// Clipping API mode help updates the measured long values.
		// The paused Clipping API history reset has a distinct retention message.
		// Live origin playback, monitoring, and the CMAF ABR sample.
		// Automatic Live tier reasons replace the legacy and explicit-choice messages.
		// Two messages explain the JSON editor used to recover an outstanding Live request.
		// Receipt verification adds one Japanese waiting status.
		// Live output status and Push event cleanup change the measured long values.
		// Redundant RTMP includes point names in selection and clipboard buttons.
		// Push and Pull share shorter source descriptions (runtime measured).
		// Watch folders add event setup, token instructions and deletion guidance for active jobs and QC.
		// The VOD wizard shows the active delivery spec when viewing another spec.
		// The selected reset preview explains active File QC work.
		// Standalone File QC adds operator state and report guidance.
		// Profile rule editing adds validation and conflict guidance.
		// File QC explains why an active job retains a credential.
		// Remediation describes separate output and failed admission.
		// Structural inspection adds one long guidance value.
		// Intake comparison adds two long guidance values.
		// Measured File QC review and local ADM inspection catalogue.
		// Measured after adding linked audio comparisons and bounded PCM inspection.
		// Measured after adding video comparison guidance.
		// MoQ continuity help and endpoint draft comparison (runtime measured).
		// The retained re-run receipt adds one queue reconciliation message.
		// Measured after adding explanations for protected VMAF and QC data.
		// Watch rule deletion now warns about loss of retry and QC evidence.
		// Includes subtitle reading, video scope and audio timing controls.
		// Production workflow guidance and playback states, measured together.
		// Measured with revised file QC guidance, queue summaries and pair review.
		// Full input and output scan help.
		// A delivery request is distinct from a completed delivery and a missing verdict.
		// Includes the S3 output guidance from VOD failure reporting.
		// Live delivery presets, external relay and PWX measurement help.
		// Clip format guidance distinguishes preparation and render validation failures.
		// SDK 1.292.0 includes DVR, Live channel and Nielsen guidance.
		// Includes the File QC review and recovery labels.
		// DVR confirmation and validation guidance for retired options, subtitles and watch rules.
		// HEVCv2 profile help, mode and Per-Title conflict messages.
		// Webhook and Poll guidance measured with stage progress and registration coverage.
		// Webhook latency, matching and activity window guidance.
		// Run measurements, time selection, keyboard navigation and source guidance.
		// CPU-only capability guidance and AWS Watch Folder controls.
		// Includes the help for manifest receipts sent directly by the encoder.
		// Live evaluation, reserved inputs and external test-signal guidance (measured).
		// Includes Live launch receipt inspection and recovery guidance.
		// Includes SCTE-35 cue guidance for missing targets and a change of airing.
		// Wizard instructions, switching, input verification and timing.
		// MediaPackage v1 gallery title and bucket help now have at least 26 characters.
		// Measured VOD hints for PRIVATE and restored ACL omissions.
		// Archive run selection warns when a recording cannot be linked to its run.
		// Live mirror review, draft recovery and inspection guidance.
		// The existing Live quality warning distinguishes reference and withheld scores.
		pinWithDriftAid(long.length, 2125, "long");
		/* Assert the measured number of unique short Japanese strings. Duplicate translations count once, including singular and plural keys with the same Japanese value. */
		// Runtime measurement includes three-way output labels (deduplicated).
		// The two MoQ authorization labels add two unique short Japanese values.
		// Canvas provenance adds five unique short values (instrument: 3361).
		// Two compact disclosure labels are new; 設定 already exists (instrument: 3363).
		// Whole-run export adds one short value (instrument: 3364).
		// Live and estimated historical client-clock labels add two short values (instrument: 3366).
		// Integrated navigation resize and restore labels (runtime measured: 3368).
		// MoQ cleanup and unconfirmed recording states (runtime measured: 3370).
		// Live diagnostics, run outcomes and rendition labels (runtime measured: 3390).
		// MoQ preflight and playback stages (runtime measured: 3410).
		// Saved clip settings and re-edit actions (runtime measured: 3422).
		// The Live list reuses the shared delete affordance (runtime measured: 3420).
		// Availability wording and measurement sources (runtime measured: 3421).
		// Source, session, and player controls for MoQ (runtime measured: 3428).
		// Report origin, run details and comparison conditions (runtime measured: 3431).
		// Live input availability and Push read failure (runtime measured: 3433).
		// Operation analytics adds report and collection labels (runtime measured: 3451).
		// Encoding experiments add campaign, trial, and token controls (3486).
		// Measuring and selecting the additional VMAF profile add two labels.
		// NVENC settings add picker labels and a load error (runtime measured: 3498).
		// The Live wizard adds four MoQ labels and descriptions (runtime measured: 3502).
		// Four short labels cover instance queue usage and availability.
		// MoQ playback controls add five unique short labels (runtime measured: 3511).
		// HDR10+, HE-AAC, and notification delivery states.
		// The recorded muxing information view adds five short labels.
		// The Encoding account inventory and operation ledger add short labels.
		// Codec and filter inventory adds three unique Japanese labels.
		// Encoding settings and statistics labels (runtime measured: 3658).
		// Recorded provider runs add compact filters and run labels (runtime measured: 3667).
		// The audited POST summary replaces the SDK field inventory and historical labels.
		// Custom data controls and the POST breakdown add short labels.
		// Advanced encoding, transport stream, and timed ID3 labels.
		// CMAF and DASH labels, VOD SCTE-35, infrastructure moves, and the DVR archive option.
		// NexGuard adds the payload ID label.
		// Compact codec, Live input, ID3, and DRM labels (runtime measured).
		// Grouped wizard controls, manifest fields, and resource actions (runtime measured).
		// Per-output details replaces the bulk packaging controls.
		// Exclusive numeric bounds have their own messages.
		// The plan drawer no longer announces a duplicate missing-field count.
		// Live and VOD wizard labels remove five unique short values and add four.
		// Live recording coverage and clip playback add 14 unique short labels.
		// Standalone VOD options and result links add 13 unique short labels.
		// Clipping API labels update the measured short values.
		// Pending Clipping API tasks have a release pause label.
		// Full-name and ready-to-start labels add two unique short values.
		// The GPU and model inventory adds one net short value after deduplication.
		// Optional Grafana navigation adds one short label.
		// Live output and anonymous access labels replace the Push summary labels.
		// OBS connection fields and the revised startup copy change the short values.
		// S3 watch folders add trigger, token, and webhook labels.
		// The reset catalogue adds File QC reports and names QC profiles.
		// File QC adds compact menu, status, verdict, and report labels.
		// Profile management adds compact editor and list labels.
		// Remediation adds recipe, settings, and history labels.
		// Structural inspection adds seven unique short Japanese labels.
		// Intake comparison adds six unique short Japanese labels.
		// File QC publication adds seven brief VOD detail labels.
		// File QC review controls and ADM reference labels.
		// Measured after adding input stream and waveform controls.
		// Measured after adding video comparison controls.
		// Includes MoQ evidence, Work Order intake and File QC physical peaks,
		// visual evidence, interval coverage and unavailable images.
		// One compact reason for retaining the current QC report.
		// The Watch deletion warning moved from the short to the long list.
		// Includes subtitle reading, video scope and audio timing controls.
		// Includes deduplicated Japanese QC result and comparison labels.
		// Full input and output scan profile.
		// Includes the VOD failure messages and error code links.
		// Live delivery preset and relay controls.
		// Counts normalized labels once, including the conditional active-area breakdown.
		// Includes the File QC review and recovery labels.
		// Includes the DVR confirmation and legacy template actions.
		// HEVCv2 mode, BCF version and two correction actions. Off is shared.
		// Stage, receipt, registration and encoder replacement labels (runtime measured).
		// The general Analysis stage has its own Japanese label.
		// Webhook delivery intervals, counters and matching labels.
		// Distinct processing-unconfirmed label for provisional heartbeats.
		// Includes the measured compact chart, split controls and observation labels.
		// Includes the CPU-only and AWS Watch Folder labels.
		// Includes the separate signed trigger count in webhook comparisons.
		// Includes the FIRED history label and direct manifest receipt states.
		// Includes the Live receipt check and relay retry actions.
		// Includes clearing unavailable SCTE-35 targets and confirming all manifests.
		// Short wizard labels and accessible control names.
		// The MediaPackage v1 gallery title and bucket help left the short set.
		// Includes the action for assigning PRIVATE to a restored output.
		// The archive selector adds a label distinct from the heartbeat log.
		// Unique mirror access and inspection labels measured after deduplication.
		pinWithDriftAid(short.size, 4841, "short");
	});

	/**
	 * The untranslated-copy check. Keys are exempted BY NAME rather than by a
	 * heuristic, so adding a key cannot silently join the exemption list: a new
	 * English-identical value fails until someone writes it down here with a
	 * reason.
	 */
	const IDENTICAL_ON_PURPOSE = new Set([
		// The same QC verdict terms are used in Japanese and English processes.
		"jobs.qcPass",
		"jobs.qcFail",
		"fileQc.verdict.PASS",
		"fileQc.verdict.PASS_WITH_WARNINGS",
		"fileQc.verdict.FAIL",
		"fileQc.severity.INFO",
		"fileQc.constraint.pass",
		"fileQc.constraint.fail",
		"tenant.slug", // Short identifier label, used consistently in both locales.
		"tenant.ipPlaceholder", // Literal example IP addresses/CIDRs.
		// A product name. Translating it would be wrong, not merely unnecessary.
		"nav.brand",
		// Dolby technology names retain their brand spelling in source type menus.
		"wizardX.sourceTypeAtmos",
		"wizardX.sourceTypeVision",
		// #32 §6: `signedInAs` is a pure "{name} · {role}" format with no prose
		// to translate; the separator is locale-neutral. (The role-name keys
		// the first cut exempted were removed with review-286 MINOR 3 — the
		// UI renders the enum literals directly and the server-error refusals
		// stay English per §10b, so those keys were dead translations.)
		"nav.signedInAs",
		/* Resource kind and sequence number are locale-neutral placeholders. */
		"liveOutputs.manifestNumber",
		/* Keep the established DRM initialism consistent across credential groups and the rest of the application. */
		"settings.groupDrm",
		/* Preserve the Akamai MSL product name consistently across destination labels. */
		"live.destinationAkamaiMsl",
		/* Use the same DRM terminology in insights and credential views. */
		"insights.drm",
		/* Revision chips use the same revision token as template and job-detail copy. */
		"templates.revision",
		// "{from} → {to}" — pure interpolation, no words to translate; the
		// arrow is the same glyph in both catalogues .
		"runs.window",
		/* The frame-rate column uses the established fps unit. */
		"heartbeatLog.fps",
		/* The raw-data toggle names its JSON format consistently with export controls. */
		"heartbeatLog.rawToggle",
		/* Keep the QC feature name consistent between its column heading, routes and related screens. */
		"jobs.qc",
		/* Keep Webhook URL consistent with the external service and API terminology; localize the adjacent explanation. */
		"fields.webhookUrl",
		/* Preserve the Per-Title feature name used by the API, SDK and encoder dashboard. */
		"jobDetail.perTitle",
		// : the ladder-level mode radio reuses the same feature name.
		"wizard.modePerTitle",
		// `Muxing` is Bitmovin's resource name — the API type, the SDK class and this
		// app's own tables all call it that. The renditions table above already
		// exempts its own `colMuxings` column for the same reason; this is the
		// per-title results table's column of the same name.
		"jobDetail.ptColMuxing",
		/* Preserve the Dolby trademark and API tokens rather than introducing alternate spellings. */
		"jobDetail.chainDolby",
		/* Display each language endonym so readers can recognize the language-switcher option. */
		"locale.en",
		"locale.ja",
		// Preset-gallery family labels that ARE product/feature names or API
		// tokens: DRM, HDR10, "Dolby Vision & Atmos" (two trademarks), "AI Scene
		// Analysis" (Bitmovin's feature name) and Per-Title (same rationale as
		// jobDetail.perTitle above). The other seven families are prose and are
		// translated.
		"presetGallery.family.ai-scene-analysis",
		"presetGallery.family.dolby",
		"presetGallery.family.drm",
		"presetGallery.family.hdr10",
		"presetGallery.family.pertitle",
		// Two preset TITLES that consist entirely of identifiers — codec names,
		// feature names and product names with nothing to translate ("AI Scene
		// Analysis — per-title H264"; "Per-Title H264 → Smooth Streaming +
		// PlayReady"). Their DESCRIPTIONS are translated, and the totality test
		// separately requires every ja description to contain Japanese.
		"presetGallery.ai-scene-analysis-pertitle.title",
		"presetGallery.pertitle-h264-mp4-smooth-drm-on-aws.title",
		/* Keep the provider heartbeat resource name consistent with API payloads and logs. */
		"live.heartbeat",
		// A protocol name plus "URL". There is no Japanese form of either, and
		// RTMP URL is what the field is called everywhere else.
		"feeder.rtmpUrl",
		// EXAMPLE VALUES, not copy. A placeholder shows the shape of the input, so
		// translating it would misdescribe what to type. Kept as data.
		"feeder.rtmpUrlPlaceholder",
		"contentInsertion.namePlaceholder",
		"contentInsertion.inputPathPlaceholder",
		"liveToVod.manifestPathPlaceholder",
		"settings.ocid1CompartmentOc1",
		"settings.ocid1TenancyOc1",
		// A numeric range, and a Bitmovin product name. Neither has a Japanese form.
		"fields.k165535",
		"settings.cloudConnect",
		// The default encoder-version branch, spelled `main` in the API and in the
		// field this placeholder belongs to.
		"settings.main",
		// VOD wizard: SDK enum values, codec-tool acronyms, API field names, sample
		// values and filename patterns. Every one of these is a string the operator
		// also types into the API, reads in a step log, or copies from a sample —
		// a Japanese spelling would be a second name for one thing.
		"wizard.ai",
		"wizard.analysisJson",
		"wizard.cabac",
		"wizard.campaignAUhd",
		"wizard.dashStreamMpd",
		"wizard.demoChannelJp",
		"wizard.fairplayUri",
		"wizard.false",
		"wizard.hdr",
		"wizard.hlsStreamM3u8",
		"wizard.jpgJpegPng",
		"wizard.maxcll",
		"wizard.maxfall",
		"wizard.null",
		"wizard.playreadyLaUrl",
		"wizard.playreadyPssh",
		"wizard.psyRdo",
		"wizard.psyRdoq",
		"wizard.realObjectPathExt",
		"wizard.sao",
		"wizard.spriteJpg",
		"wizard.spriteVtt",
		"wizard.subMe",
		"wizard.templateYaml",
		"wizard.thumbnailNumberJpg",
		"wizard.true",
		"wizard.widevinePssh",
		// Protocol names, in both locales.
		"ui.rtmp",
		"ui.srt",
		// Ingest remains Latin; the neutral no-input state is localized.
		"status.ingest",
		// "3/8" — two numbers and a slash, with no word to translate.
		"uiX.stepsFraction",
		// Live wizard and the shared screens: SDK enum values, API field names,
		// protocol tokens, sample values, and metric labels an operator also reads
		// in a step log or a curl command.
		"ui.adinsertionsettingsEnableesammediapointinser",
		"ui.bitmovinAposS",
		"ui.bitmovinOvp",
		"ui.cacheControl",
		"ui.campaignAUhd",
		"ui.cbcIv16Bytes",
		"ui.ctrIv8Bytes",
		"ui.dagaaaaaaaaapWdwaa",
		"ui.dolbyDigital",
		"ui.dolbyDigital2",
		"ui.emsg",
		"ui.esamPoisScte250",
		"ui.extXDaterange",
		"ui.k128Aes128",
		"ui.k1Low",
		"ui.k256Aes256",
		"ui.movflagsFaststart",
		"ui.psnrDb",
		"ui.psnrDb2",
		"ui.publicMaxAge0NoCache",
		"ui.reschedule",
		"ui.rtmpEncoderIpLive",
		"ui.ts",
		"ui.zixi",
		"ui.zixiFeederExampleCom",
		/* Use the VOD product name consistently in both locales. */
		"usage.vod",
		"usage.liveUnits", // Bitmovin billing unit name, not a translated minute count.
		"qc.measurePsnr", // Standard metric acronym.
		"moqEncoder.push", // Source label matching the provider terminology.
		// Standard transfer-domain abbreviations, rather than untranslated prose.
		"qc.measurementSdr",
		"qc.measurementHdrPq",
		// Percentile labels and the millisecond symbol are the same in both locales.
		"operationAnalytics.p50",
		"operationAnalytics.p95",
		"operationAnalytics.milliseconds",
	]);

	it("translates every string that is not exempt", () => {
		const untranslated: string[] = [];
		for (const [key, value] of enLeaves) {
			if (IDENTICAL_ON_PURPOSE.has(key)) {
				continue;
			}
			if (jaLeaves.get(key) === value) {
				untranslated.push(key);
			}
		}
		expect(untranslated).toEqual([]);
	});

	it("exempts nothing that does not exist", () => {
		// Otherwise a renamed key leaves a stale exemption that hides its successor.
		for (const key of IDENTICAL_ON_PURPOSE) {
			expect(enLeaves.has(key), key).toBe(true);
		}
	});

	it("keeps every {placeholder} in the translation", () => {
		const placeholders = (value: string) =>
			[...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
		for (const [key, value] of enLeaves) {
			expect(placeholders(jaLeaves.get(key) as string), key).toEqual(
				placeholders(value),
			);
		}
	});
});

describe("resolveLocale", () => {
	const cases: [
		name: string,
		input: Parameters<typeof resolveLocale>[0],
		expected: Locale,
	][] = [
		["an explicit cookie", { cookie: "ja" }, "ja"],
		[
			"a cookie overriding the header",
			{ cookie: "en", acceptLanguage: "ja-JP,ja;q=0.9" },
			"en",
		],
		["a bogus cookie", { cookie: "klingon", acceptLanguage: "ja" }, "ja"],
		["an empty cookie", { cookie: "", acceptLanguage: "ja" }, "ja"],
		["a region-tagged header", { acceptLanguage: "ja-JP,en;q=0.8" }, "ja"],
		["an uppercase header", { acceptLanguage: "JA-JP" }, "ja"],
		["a header we do not ship", { acceptLanguage: "de-DE,fr;q=0.9" }, "en"],
		[
			"an unshipped language before a shipped one",
			{ acceptLanguage: "de,ja;q=0.5" },
			"ja",
		],
		["nothing at all", {}, "en"],
		["a null header", { acceptLanguage: null }, "en"],
		["whitespace and empty parts", { acceptLanguage: " , ,ja " }, "ja"],
		// `*` is a legal Accept-Language value and means "anything"; it must not
		// match a locale by accident.
		["a wildcard header", { acceptLanguage: "*" }, "en"],
		// q=0 means NOT ACCEPTABLE (RFC 9110 §12.5.4) — a different thing from a low
		// q, and honoured. Without this, `ja;q=0, en` served Japanese to a client
		// that had explicitly refused it while offering English in the same header.
		["ja refused outright", { acceptLanguage: "ja;q=0" }, "en"],
		["ja refused with en offered", { acceptLanguage: "ja;q=0, en" }, "en"],
		["en refused, ja offered", { acceptLanguage: "en;q=0, ja" }, "ja"],
		["both refused", { acceptLanguage: "ja;q=0, en;q=0" }, "en"],
		["q=0.0 spelled long", { acceptLanguage: "ja;q=0.0, en" }, "en"],
		["q=0 with spaces", { acceptLanguage: "ja ; q = 0 , en" }, "en"],
		// A very low q is still acceptable — only zero is a refusal.
		["a barely-acceptable q", { acceptLanguage: "ja;q=0.001" }, "ja"],
		// An unparsable q is treated as offered: a client typo must not silently
		// flip the page to another language.
		["a malformed q", { acceptLanguage: "ja;q=abc" }, "ja"],
		// Other parameters must not be mistaken for q.
		["a non-q parameter", { acceptLanguage: "ja;foo=0" }, "ja"],
	];

	for (const [name, input, expected] of cases) {
		it(`resolves ${name} to ${expected}`, () => {
			expect(resolveLocale(input)).toBe(expected);
		});
	}

	it("defaults to English", () => {
		expect(DEFAULT_LOCALE).toBe("en");
		expect(resolveLocale({})).toBe(DEFAULT_LOCALE);
	});
});

describe("isLocale", () => {
	it("accepts what we ship and nothing else", () => {
		for (const locale of LOCALES) {
			expect(isLocale(locale)).toBe(true);
		}
		for (const other of ["EN", "ja-JP", "", "de", null, undefined, 1, {}]) {
			expect(isLocale(other), String(other)).toBe(false);
		}
	});
});

describe("translate", () => {
	it("returns the string for a dotted key", () => {
		expect(translate(messagesFor("en"), "nav.settings")).toBe("Settings");
		expect(translate(messagesFor("ja"), "nav.settings")).toBe("設定");
	});

	it("interpolates {placeholders}", () => {
		const messages = { greet: "Hello {name}, {name} again" } as never;
		expect(translate(messages, "greet" as never, { name: "Kaz" })).toBe(
			"Hello Kaz, Kaz again",
		);
	});

	it("stringifies numbers", () => {
		const messages = { n: "{count} jobs" } as never;
		expect(translate(messages, "n" as never, { count: 3 })).toBe("3 jobs");
	});

	/**
	 * Throwing, not degrading. A missing key that renders as `nav.settings` looks
	 * like a styling bug and survives review; one that throws is found the first
	 * time the component renders.
	 */
	it("throws on a key that does not exist", () => {
		expect(() =>
			translate(messagesFor("en"), "nav.nope" as never),
		).toThrowError(/not a string/);
	});

	it("throws when a key names a whole section rather than a string", () => {
		expect(() => translate(messagesFor("en"), "nav" as never)).toThrowError(
			/not a string/,
		);
	});

	it("throws when a path walks through a string", () => {
		expect(() =>
			translate(messagesFor("en"), "nav.settings.deeper" as never),
		).toThrowError(/non-object/);
	});

	it("throws on a placeholder with no value supplied", () => {
		const messages = { greet: "Hello {name}" } as never;
		expect(() => translate(messages, "greet" as never, {})).toThrowError(
			/no value for \{name\}/,
		);
	});

	/**
	 * The form that actually ships. `useT`'s `t("key")` passes no `values`, and an
	 * early `if (!values) return node` meant this rendered `Hello {name}` verbatim
	 * to a user — the copy-shaped output the throw exists to prevent, asserted as
	 * impossible in three docs and in this function's own comment. Latent only
	 * because no catalogue string carries a placeholder yet, which is exactly why a
	 * test is worth more than fixing the sentence (review catch).
	 */
	it("throws on a placeholder when values is OMITTED, not just incomplete", () => {
		const messages = { greet: "Hello {name}" } as never;
		expect(() => translate(messages, "greet" as never)).toThrowError(
			/no value for \{name\}/,
		);
	});

	it("still returns placeholder-free strings with values omitted", () => {
		// The fix must not make the common case throw.
		expect(translate(messagesFor("en"), "nav.settings")).toBe("Settings");
	});

	/**
	 * Replaces the "no placeholder-bearing string yet" tripwire, which fired the
	 * moment the dashboard added `{total}` / `{stale}` / `{failed}` / `{count}` /
	 * `{time}` — exactly what it was written to do. Its job was to make the first
	 * placeholder loud; now that they exist, the useful assertion is that the safety
	 * net covers each one.
	 *
	 * Every placeholder-bearing key must THROW when called without values, so a call
	 * site that forgets them fails on first render instead of shipping `{total}` to
	 * a user. `values?.[name]` makes that true for the bare `t("key")` form too —
	 * that was a real bug before a review caught it.
	 */
	it("throws for every placeholder-bearing key when values are omitted", () => {
		const withPlaceholders = [...leaves(en)].filter(([, v]) =>
			/\{\w+\}/.test(v),
		);
		// Non-vacuous: the dashboard introduced these, so the list must not be empty.
		expect(withPlaceholders.length).toBeGreaterThan(0);
		for (const [key] of withPlaceholders) {
			expect(() => translate(messagesFor("en"), key as never)).toThrowError(
				/no value for/,
			);
			expect(() => translate(messagesFor("ja"), key as never)).toThrowError(
				/no value for/,
			);
		}
	});
});

describe("ledger #79's authored-English pass — ja values are Japanese", () => {
	it("every migrated tooltip/constant paragraph carries Japanese in ja", () => {
		const keys = [
			"qc.hintMean",
			"qc.hintHarmonicMean",
			"qc.hintLow1Percent",
			"qc.hintPercentiles",
			"qc.hintWorstFrame",
			"qc.hintMinMax",
			"qc.hintPsnr",
			"qc.hintAlignmentConfidence",
			"qc.hintLoopMap",
			"qc.hintFrameOffset",
			"uiX.dvrBudgetTooltip",
			"uiX.liveEdgeOffsetTooltip",
			// The two suffixes too — short, so the half-split pin also covers
			// them (they'd drop out of the short Set), but the list should match
			// the authored inventory (review-167 measured the overstated first
			// wording of this comment: for the 12 PARAGRAPHS this check is the
			// only one that catches lightly-edited English; for these two it is
			// one of two).
			"liveToVod.finishedAtSuffix",
			"liveToVod.refreshSuffix",
		];
		const japanese = /[぀-ヿ㐀-鿿]/;
		const lookup = (catalogue: Record<string, unknown>, dotted: string) =>
			dotted
				.split(".")
				.reduce<unknown>(
					(node, part) =>
						typeof node === "object" && node !== null
							? (node as Record<string, unknown>)[part]
							: undefined,
					catalogue,
				);
		const english = keys.filter(
			(key) => !japanese.test(String(lookup(ja, key))),
		);
		expect(english).toEqual([]);
	});
});
