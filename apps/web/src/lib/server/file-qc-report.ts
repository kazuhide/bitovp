import "server-only";

import { findingLabel } from "@/app/qc/files/[id]/review-label";
import type {
	FileQcDetail,
	FileQcFindingItem,
} from "@/app/qc/files/file-qc-shared";
import { type Messages, messagesFor } from "@/lib/i18n";
import type { FileQcThumbnail } from "./file-qc-thumbnail";

function singleLine(value: string) {
	return value.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

function printValue(value: unknown) {
	if (value === undefined || value === null) return "";
	return typeof value === "string" ? singleLine(value) : JSON.stringify(value);
}

function formatPosition(finding: FileQcFindingItem, prefix: "start" | "end") {
	const start = prefix === "start";
	const timecode = start ? finding.timecodeStart : finding.timecodeEnd;
	const seconds = start ? finding.startSec : finding.endSec;
	const frame = start ? finding.startFrame : finding.endFrame;
	return [
		timecode,
		seconds === null ? null : `${seconds} s`,
		frame === null ? null : `#${frame}`,
	]
		.filter((value) => value !== null)
		.join(" / ");
}

function findingHeading(
	finding: FileQcFindingItem,
	labels?: Messages["fileQc"],
) {
	const start = formatPosition(finding, "start");
	const end = formatPosition(finding, "end");
	const position = [start, end].filter(Boolean).join(" – ");
	const severity = labels?.severity[finding.severity] ?? finding.severity;
	const label = labels
		? findingLabel(finding, labels.studio.rule)
		: finding.ruleId;
	const rule =
		label === finding.ruleId ? label : `${label}（${finding.ruleId}）`;
	return `[${severity}] ${singleLine(rule)}${position ? ` · ${position}` : ""}`;
}

export function fileQcNotice(report: FileQcDetail, language: "ja" | "en") {
	const jp = language === "ja";
	// The notice goes to a supplier. Use the filename without the internal
	// location and include only active actionable findings.
	const key = report.objectKey;
	const name = key ? singleLine(key.split("/").at(-1) ?? key) : null;
	const subject = jp
		? "件名　納品ファイルの QC 結果"
		: "Subject: Delivery file QC findings";
	const lines = [
		name ? (jp ? `${subject}（${name}）` : `${subject} (${name})`) : subject,
		"",
		jp
			? "納品ファイルの検査結果をお知らせします。"
			: "We checked the delivered file.",
	];
	const findings = report.findings.filter(
		(finding) =>
			!finding.ignoredByRegion &&
			finding.severity !== "INFO" &&
			(finding.severity === "FATAL" ||
				(finding.reviewStatus !== "WAIVED" &&
					finding.reviewStatus !== "FALSE_POSITIVE")),
	);
	if (!findings.length)
		lines.push(
			jp
				? "ご確認いただく項目はありません。"
				: "There are no findings to address.",
		);
	else {
		lines.push(
			jp
				? "以下の点をご確認ください。"
				: "Please review the following findings.",
			"",
		);
		const labels = jp ? messagesFor("ja").fileQc : undefined;
		for (const finding of findings) {
			lines.push(
				`${findingHeading(finding, labels)} ${singleLine(finding.message)}`,
			);
			const measured = printValue(finding.measured);
			const expected = printValue(finding.expected);
			if (measured) lines.push(`  ${jp ? "測定値" : "Measured"}  ${measured}`);
			if (expected) lines.push(`  ${jp ? "基準値" : "Expected"}  ${expected}`);
		}
		const actions = printValue(report.recommendedActions);
		if (actions)
			lines.push(
				"",
				`${jp ? "推奨する対応" : "Recommended actions"}  ${actions}`,
			);
	}
	lines.push("", jp ? "よろしくお願いいたします。" : "Thank you.", "");
	return lines.join("\n");
}

type PdfBlock = { text: string } | { image: FileQcThumbnail };

function reportContent(
	report: FileQcDetail,
	evidence: ReadonlyMap<string, FileQcThumbnail>,
): PdfBlock[] {
	const blocks: PdfBlock[] = [];
	const line = (text: string) => blocks.push({ text });
	line("File QC report");
	line(`Report ID  ${report.id}`);
	if (report.bucket && report.objectKey)
		line(`Object  ${report.bucket}/${singleLine(report.objectKey)}`);
	line(`Direction  ${report.direction}`);
	line(`Verdict  ${report.verdict ?? "Unresolved"}`);
	line(`Finished  ${report.finishedAt ?? "Unresolved"}`);
	line("");
	const propertyLines = (value: unknown) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			line(printValue(value) || "Unresolved");
			return;
		}
		for (const [key, datum] of Object.entries(value)) {
			line(`${key}  ${printValue(datum) || "Unresolved"}`);
		}
	};
	line("Provenance");
	if (
		report.provenance &&
		typeof report.provenance === "object" &&
		!Array.isArray(report.provenance)
	) {
		propertyLines(report.provenance.target);
		propertyLines(report.provenance.runtime);
	} else {
		line("Unresolved");
	}
	if (report.sourceIdentity) propertyLines(report.sourceIdentity);
	line("");
	line("Technical specification");
	propertyLines(report.structuralProbe);
	const summary = report.signalSummary;
	if (
		summary &&
		typeof summary === "object" &&
		!Array.isArray(summary) &&
		summary.artifactConstraintResults
	) {
		line("");
		line("Delivery constraints");
		line(printValue(summary.artifactConstraintResults));
	}
	line("");
	line(`Findings (${report.findings.length})`);
	for (const finding of report.findings) {
		line(`${findingHeading(finding)}  ${singleLine(finding.message)}`);
		line(
			[
				finding.ignoredByRegion ? "Ignored by region" : "",
				finding.reviewStatus,
				finding.expected !== null
					? `Expected  ${printValue(finding.expected)}`
					: "",
				finding.measured !== null
					? `Measured  ${printValue(finding.measured)}`
					: "",
			]
				.filter(Boolean)
				.join("  "),
		);
		const image = evidence.get(finding.id);
		if (image) blocks.push({ image });
	}
	if (report.recommendedActions !== null) {
		line("");
		line("Recommended actions");
		line(printValue(report.recommendedActions));
	}
	return blocks;
}

function textLines(text: string) {
	// The built-in CID font may advance by a full 10 points for any
	// glyph. Wrap within the 523-point text area on an A4 page.
	const lines: string[] = [];
	let line = "";
	let width = 0;
	for (const character of singleLine(text)) {
		const code = character.codePointAt(0) ?? 32;
		const glyph = code > 0xffff ? `\\u{${code.toString(16)}}` : character;
		const columns = glyph.length;
		if (width + columns > 51) {
			lines.push(line);
			line = "";
			width = 0;
		}
		line += glyph;
		width += columns;
	}
	lines.push(line);
	return lines;
}

/** A bounded report using standard PDF fonts and the worker's JPEG bytes. */
export function fileQcPdf(
	report: FileQcDetail,
	evidence: ReadonlyMap<string, FileQcThumbnail>,
) {
	const objects: Buffer[] = [];
	const add = (value: string | Buffer) => objects.push(Buffer.from(value));
	const catalog = add("<< /Type /Catalog /Pages 2 0 R >>");
	const pagesId = add("");
	const font = add(
		"<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /UniJIS-UTF16-H /DescendantFonts [4 0 R] >>",
	);
	add(
		"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 5 >> /DW 1000 >>",
	);
	const stream = (metadata: string, bytes: Buffer) =>
		Buffer.concat([
			Buffer.from(`<< ${metadata} /Length ${bytes.length} >>\nstream\n`),
			bytes,
			Buffer.from("\nendstream"),
		]);
	const pages: number[] = [];
	let content: string[] = [];
	let images: string[] = [];
	let y = 805;
	const flush = () => {
		if (!content.length) return;
		const contentId = add(stream("", Buffer.from(content.join("\n"))));
		pages.push(
			add(
				`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F ${font} 0 R >> /XObject << ${images.join(" ")} >> >> /Contents ${contentId} 0 R >>`,
			),
		);
		content = [];
		images = [];
		y = 805;
	};
	for (const block of reportContent(report, evidence)) {
		if ("text" in block) {
			for (const line of textLines(block.text)) {
				if (y < 36) flush();
				const hex = Buffer.from(line, "utf16le").swap16().toString("hex");
				content.push(`BT /F 10 Tf 36 ${y} Td <${hex}> Tj ET`);
				y -= 15;
			}
		} else {
			const { bytes, width, height, channels } = block.image;
			const scale = Math.min(220 / width, 120 / height, 1);
			const renderedWidth = width * scale;
			const renderedHeight = height * scale;
			if (y - renderedHeight < 36) flush();
			y -= renderedHeight;
			const object = add(
				stream(
					`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /Device${channels === 3 ? "RGB" : "Gray"} /BitsPerComponent 8 /Filter /DCTDecode`,
					bytes,
				),
			);
			const name = `Im${images.length + 1}`;
			images.push(`/${name} ${object} 0 R`);
			content.push(
				`q ${renderedWidth.toFixed(2)} 0 0 ${renderedHeight.toFixed(2)} 36 ${y.toFixed(2)} cm /${name} Do Q`,
			);
			y -= 12;
		}
	}
	flush();
	objects[pagesId - 1] = Buffer.from(
		`<< /Type /Pages /Kids [${pages.map((page) => `${page} 0 R`).join(" ")}] /Count ${pages.length} >>`,
	);
	const chunks: Buffer[] = [
		Buffer.from("%PDF-1.4\n%\x80\x81\x82\x83\n", "latin1"),
	];
	const xref = ["0000000000 65535 f \n"];
	let position = chunks[0]?.length ?? 0;
	for (const [index, object] of objects.entries()) {
		const start = Buffer.from(`${index + 1} 0 obj\n`);
		const end = Buffer.from("\nendobj\n");
		chunks.push(start, object, end);
		xref.push(`${String(position).padStart(10, "0")} 00000 n \n`);
		position += start.length + object.length + end.length;
	}
	chunks.push(
		Buffer.from(
			`xref\n0 ${xref.length}\n${xref.join("")}trailer\n<< /Size ${xref.length} /Root ${catalog} 0 R >>\nstartxref\n${position}\n%%EOF\n`,
		),
	);
	return Buffer.concat(chunks);
}
