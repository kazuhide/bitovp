import type { Locale, Messages } from "@/lib/i18n";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import { clock, reviewMetadata } from "./review-clock";
import { type SubtitleCopy, subtitleCopy } from "./subtitle-copy";
import { signedMs } from "./subtitle-diagnostics";
import { checks, readingIssue, readingLimits } from "./subtitle-reading";
import type { SubtitleTrack } from "./subtitle-track";
import type { SpeechReport } from "./use-subtitle-speech";

const style = `
*{box-sizing:border-box}
body{margin:0;background:#eef4f5;color:#152e44;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:1040px;margin:4vw auto;padding:clamp(18px,5vw,58px);background:white;border-top:6px solid #087570;box-shadow:0 10px 48px #142d4412}
header,dl{display:flex;flex-wrap:wrap;gap:14px 26px}
header{justify-content:space-between;align-items:center}
strong{color:#006864;font-size:1.2em;letter-spacing:.04em}
h1,h2,dd,p{margin:0}
h1{font-size:clamp(1.45rem,4vw,2.25rem);line-height:1.24;letter-spacing:-.03em}
h2{font-size:1.3em;border-top:1px solid #9db7c3;padding-top:1em;margin:1.6em 0 .5em;break-after:avoid}
aside{border-left:4px solid currentColor;padding:.45em 1em;color:#355368;background:#f1f6f8}
aside b{display:block;font-size:1.2em}
.pass{color:#006760;background:#e3f7f1}
.warn{color:#804100;background:#fff4dc}
.fail{color:#9b2a21;background:#fff0ee}
dl{margin:1.35em 0}
dl div{min-width:0;flex:auto}
dt,aside span{font-weight:600;font-size:.84em}
dt,p{color:#456075}
dd{font-weight:600}
.counts{padding:1em;border-radius:6px;background:#ebf6f6}
.counts dd{font-size:1.35em;color:#005d59}
code{font-size:.9em}
table{width:100%;border-collapse:collapse;font-size:.9em;text-align:left}
th,td{padding:.75em .55em;vertical-align:top;border-bottom:1px solid #cedbe1}
th{color:#005d59;border-bottom:2px solid #489a96}
td:first-child{font-weight:600}
tr:nth-child(even){background:#f6f9fa}
@media screen and (max-width:720px){
main{margin:0}
table,tbody,tr{display:block}
thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
tr{padding:.65em;border-top:1px solid #9db7c3}
td{display:grid;grid-template-columns:38% 1fr;gap:.75em;border:0;padding:.2em}
td::before{content:attr(data-label);font-weight:500;color:#456075}
}
@page{size:A4;margin:15mm}
@media print{
body{background:white;font-size:10pt}
main{padding:4mm 0;margin:0;box-shadow:none}
h1{font-size:20pt}
thead{display:table-header-group}
tr,dl,header,p,section+section{break-inside:avoid}
h2{margin:4mm 0 2mm;padding-top:3mm}
dl{gap:2mm 4mm;margin:3mm 0}
.counts{padding:2.5mm}
th,td{padding:1.25mm 1mm}
}
`;

type Copy = Messages["fileQc"];
type Cell = string | number;
function escapeHtml(value: Cell) {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function fields(items: [string, Cell][], counts = false) {
	return `<dl${counts ? ' class="counts"' : ""}>${items.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
}

function table(labels: string[], rows: Cell[][]) {
	const heading = labels
		.map((label) => `<th scope="col">${escapeHtml(label)}</th>`)
		.join("");
	const body = rows
		.map(
			(row) =>
				`<tr>${row.map((cell, index) => `<td data-label="${escapeHtml(labels[index] ?? "")}">${escapeHtml(cell)}</td>`).join("")}</tr>`,
		)
		.join("");
	return `<table><thead><tr>${heading}</tr></thead><tbody>${body}</tbody></table>`;
}

function label(
	labels: Record<string, string>,
	key: string | null,
	fallback = "—",
) {
	return key && Object.hasOwn(labels, key)
		? (labels[key] ?? fallback)
		: fallback;
}

function timestamp(seconds: number | null) {
	if (
		seconds === null ||
		!Number.isFinite(seconds) ||
		seconds < 0 ||
		!Number.isSafeInteger(Math.round(seconds * 1000))
	)
		return "—";
	return clock(seconds * 1000);
}

function savedFindings(m: Copy, findings: readonly FileQcFindingItem[]) {
	const h = m.handoff;
	if (!findings.length) return `<p>${escapeHtml(m.noFindings)}</p>`;
	const counts: [string, number][] = [[m.findings, findings.length]];
	for (const status of [
		"OPEN",
		"CONFIRMED",
		"WAIVED",
		"FALSE_POSITIVE",
	] as const) {
		counts.push([
			m.review[status],
			findings.filter((item) => item.reviewStatus === status).length,
		]);
	}
	// The interactive review can show custom IDs. The exported copy is
	// limited to catalog labels even when a custom ID matches a built-in one.
	const rows = findings.map((item) => [
		item.category === "ARTIFACT_SPEC"
			? h.other
			: label(m.studio.rule, item.ruleId, h.other),
		label(m.severity, item.severity),
		timestamp(item.startSec),
		timestamp(item.endSec),
		item.streamIndex !== null &&
		Number.isSafeInteger(item.streamIndex) &&
		item.streamIndex >= 0
			? item.streamIndex
			: "—",
		[
			label(m.review, item.reviewStatus),
			item.ignoredByRegion && m.ignored,
			item.confirmedIntentional && m.intentional,
		]
			.filter(Boolean)
			.join(" · "),
	]);
	return (
		fields(counts, true) +
		table([h.rule, h.severity, m.from, m.to, m.stream, m.reviewStatus], rows)
	);
}

function localTiming(
	m: Copy,
	track: SubtitleTrack,
	known: boolean,
	labels: SubtitleCopy,
) {
	const h = m.handoff;
	const canCheck = known && track.durationMs !== null;
	const reading = track.reading;
	const policy = reading?.policy;
	const limits = reading
		? `<p>${escapeHtml(m.reading.scope)} ${escapeHtml(m.reading.basis)}</p>${fields(
				checks.map((key) => {
					const { field } = readingLimits[key];
					return [m.reading[field], reading.policy[field]];
				}),
			)}`
		: `<p>${escapeHtml(m.workflow.readingOff)}</p>`;
	const rows = track.cues
		.filter(
			(cue) =>
				cue.overlap ||
				(canCheck && cue.overrun) ||
				(policy && cue.reading?.issues.length) ||
				(track.textLimits && cue.textIssues?.length),
		)
		.map((cue) => {
			const measured = cue.reading;
			const extra =
				policy && measured
					? measured.issues.map((issue) =>
							readingIssue(m.reading, measured, issue, policy),
						)
					: [];
			return [
				`#${cue.number}`,
				clock(cue.from),
				clock(cue.to),
				[
					cue.overlap && m.captions.overlap,
					canCheck && cue.overrun && m.captions.overrun,
					...extra,
					...(track.textLimits
						? (cue.textIssues?.map((item) => labels[item]) ?? [])
						: []),
				]
					.filter(Boolean)
					.join(" · "),
			];
		});
	const format = ["WebVTT", "SRT", "ASS", "TTML"].includes(track.format)
		? track.format
		: h.unknown;
	const digest =
		track.digest && /^[a-f0-9]{64}$/iu.test(track.digest)
			? `<p>SHA-256 · <code>${escapeHtml(track.digest)}</code></p>`
			: "";
	return `<section><h2>${escapeHtml(track.textLimits ? labels.checks : reading ? m.reading.summary : h.local)}</h2>
	<p>${escapeHtml(h.scope)}</p>
	${canCheck ? "" : `<p>${escapeHtml(m.captions.unknown)}</p>`}
	${fields([
		[h.format, format],
		[h.cues, track.cues.length],
		[h.flagged, rows.length],
	])}
	${digest}
	${limits}
	${
		track.textLimits
			? fields([
					[labels.minGapMs, track.textLimits.minGapMs],
					[labels.maxHoldMs, track.textLimits.maxHoldMs],
				])
			: ""
	}
	${rows.length ? table([h.cue, m.from, m.to, track.textLimits ? labels.trigger : reading ? `${m.reading.title} / ${h.issue}` : h.issue], rows) : `<p>${escapeHtml(reading || track.textLimits ? m.reading.none : m.captions.empty)}</p>`}
	</section>`;
}

function speechMetrics(copy: SubtitleCopy, summary: SpeechReport["timing"]) {
	const rows: Cell[][] = [];
	for (const edge of ["start", "end"] as const) {
		const metric = summary[edge];
		if (!metric) continue;
		rows.push([
			copy[edge],
			signedMs(metric.offset),
			`${metric.absMedian} ms`,
			`${metric.p95} ms`,
			metric.outside,
			copy[metric.pattern] +
				(metric.driftMs === null ? "" : ` ${signedMs(metric.driftMs)}`),
		]);
	}
	return (
		fields([[copy.matchCount, summary.count]]) +
		(rows.length
			? table(
					[
						copy.speech,
						copy.median,
						copy.absolute,
						copy.percentile,
						copy.outside,
						copy.trend,
					],
					rows,
				)
			: "")
	);
}

function timeSpan(items: readonly { from: number; to: number }[]) {
	const first = items[0];
	return first
		? clock(first.from) +
				" – " +
				clock(items.reduce((v, item) => Math.max(v, item.to), first.to))
		: "—";
}

// Never copy filenames, input text, model identifiers or raw samples into
// a shareable report. File digests, source ordinals and times identify rows.
function localSpeech(copy: SubtitleCopy, data: SpeechReport) {
	const { status, limits } = data;
	const info: [string, Cell][] = [
		[copy.transcript, copy[status.speech]],
		[copy.audio, copy[status.audio]],
		[copy.startMs, limits.startMs],
		[copy.endMs, limits.endMs],
	];
	if (status.speech === "ready") {
		info.push([
			copy.comparison,
			copy[data.mode === "same" ? "same" : "translation"],
		]);
		if (data.mode !== "same") {
			const embedded =
				status.reference === "none" &&
				data.alignment.some((row) => row.speech.some((s) => s.translation));
			info.push([
				copy.reference,
				data.model
					? copy.modelUsed
					: embedded
						? copy.embedded
						: copy[status.reference],
			]);
		}
	}
	if (data.audio)
		info.push(
			[copy.audioLength, clock(data.audio.durationMs)],
			[copy.audioTrack, data.audio.channels],
		);
	for (const [title, digest] of [
		[copy.transcript, data.transcriptDigest],
		[copy.reference, data.referenceDigest],
		[copy.audio, data.audio?.digest],
	] as const)
		if (digest && /^[a-f0-9]{64}$/u.test(digest))
			info.push([`${title} SHA-256`, digest]);
	let content = fields(info);
	for (const key of ["transcript", "audio"] as const) {
		const observations = key === "transcript" ? data.alignment : data.activity;
		if (!observations.length && !(key === "audio" && data.audio)) continue;
		const rows = observations.map((item) => {
			const speech = "speech" in item ? item.speech : item.voice;
			const first = item.cues[0];
			const id = first
				? "#" +
					first.number +
					(item.cues.length > 1 ? `–${item.cues.at(-1)?.number}` : "") +
					" "
				: "";
			const row: Cell[] = [
				timeSpan(speech),
				id + timeSpan(item.cues),
				copy[item.relation],
				item.delta
					? signedMs(item.delta.startMs) +
						(item.delta.startOutside ? ` ${copy.outside}` : "")
					: "—",
				item.delta
					? signedMs(item.delta.endMs) +
						(item.delta.endOutside ? ` ${copy.outside}` : "")
					: "—",
			];
			if ("speech" in item)
				row.push(
					item.confidence === null
						? copy.noConfidence
						: `${Number((item.confidence * 100).toFixed(2))}%`,
				);
			return row;
		});
		content +=
			"<h3>" +
			escapeHtml(copy[key]) +
			"</h3>" +
			speechMetrics(
				copy,
				key === "transcript" ? data.timing : data.acousticTiming,
			);
		if (rows.length)
			content += table(
				[
					copy.voice,
					copy.caption,
					copy.relation,
					copy.start,
					copy.end,
					...(key === "transcript" ? [copy.confidenceLabel] : []),
				],
				rows,
			);
	}
	return (
		"<section><h2>" +
		escapeHtml(copy.speech) +
		"</h2><p>" +
		escapeHtml(copy.limitsHint) +
		" " +
		escapeHtml(copy.referenceOnly) +
		"</p>" +
		content +
		"</section>"
	);
}

export function reviewSummary(
	locale: Locale,
	m: Copy,
	job: FileQcDetail,
	findings: readonly FileQcFindingItem[],
	track: SubtitleTrack | null,
): string {
	const h = m.handoff;
	const { durationMs } = reviewMetadata(job);
	const date = job.finishedAt ? Date.parse(job.finishedAt) : NaN;
	const facts: [string, string][] = [
		[m.directionLabel, label(m.direction, job.direction, h.unknown)],
		[
			h.completed,
			Number.isFinite(date)
				? new Date(date).toISOString().slice(0, 19).replace("T", " ")
				: h.unknown,
		],
		[h.duration, durationMs === null ? h.unknown : clock(durationMs)],
	];
	if (
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
			job.id,
		)
	)
		facts.push([h.job, job.id]);
	const tone = label(
		{
			PASS: "pass",
			PASS_WITH_WARNINGS: "warn",
			NEEDS_REMEDIATION: "warn",
			FAIL: "fail",
		},
		job.verdict,
		"",
	);
	return `<!doctype html>
<html lang="${escapeHtml(locale)}"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(h.title)}</title>
<style>${style}</style></head>
<body><main>
<header>
<div><strong>bitovp</strong><h1>${escapeHtml(h.title)}</h1></div>
<aside class="${tone}"><span>${escapeHtml(h.verdict)}</span><b>${escapeHtml(label(m.verdict, job.verdict, m.notAssessed))}</b></aside>
</header>
${fields(facts)}
<section><h2>${escapeHtml(h.saved)}</h2>${savedFindings(m, findings)}</section>
${track ? localTiming(m, track, durationMs !== null, subtitleCopy(locale)) : ""}
${track?.speech ? localSpeech(subtitleCopy(locale), track.speech) : ""}
</main></body></html>`;
}

export function downloadReviewSummary(
	...args: Parameters<typeof reviewSummary>
): void {
	const blob = new Blob([reviewSummary(...args)], {
		type: "text/html;charset=utf-8",
	});
	const link = document.createElement("a");
	const url = URL.createObjectURL(blob);
	try {
		link.href = url;
		link.download = "bitovp-file-qc-review.html";
		link.click();
	} finally {
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}
