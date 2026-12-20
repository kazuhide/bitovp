import { DEMO_VOD_SAMPLES } from "./vod-input-samples";

const header = [
	"id",
	"name",
	"source",
	"durationSeconds",
	"inputCodec",
	"inputBitrateMbps",
];
const rows = [
	["001", "Harbor, morning", DEMO_VOD_SAMPLES[0].key, "10", "H264", "2.56"],
	["002", "Studio", DEMO_VOD_SAMPLES[1].key, "8", "H264", "2.56"],
];
const supported = new Set([
	...header,
	"templateId",
	"outputPrefix",
	"priority",
	"aisa",
]);
export const sampleCsv = [header, ...rows]
	.map((row) =>
		row.map((col) => (col.includes(",") ? `"${col}"` : col)).join(","),
	)
	.join("\n");

// RFC 4180 fields, with a fixed column vocabulary. Do not interpret formulas,
// import files or pass an arbitrary header through as an object key.
export function csvDocument(input: string): string | undefined {
	if (input.length > 64_000) return;
	const records: string[][] = [];
	const csv = input.replace(/^\uFEFF/u, "");
	const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y;
	let row: string[] = [];
	do {
		const match = field.exec(csv);
		if (!match) return;
		const value = (match[1] ?? match[2] ?? "").replaceAll('""', '"');
		if (/^[=+@-]/.test(value.trimStart())) return;
		row.push(value);
		if (row.length > supported.size) return;
		if (match[3] !== ",") {
			records.push(row);
			row = [];
			if (records.length > 41) return;
			if (!match[3] || field.lastIndex === csv.length) break;
		}
	} while (field.lastIndex <= csv.length);
	const columns = records.shift();
	if (
		!columns ||
		!records.length ||
		!columns.includes("id") ||
		!columns.includes("source") ||
		new Set(columns).size !== columns.length ||
		columns.some((col) => !supported.has(col)) ||
		records.some((row) => row.length !== columns.length)
	)
		return;
	return JSON.stringify(
		{
			orders: records.map((row) =>
				Object.fromEntries(columns.map((field, i) => [field, row[i]])),
			),
		},
		null,
		2,
	);
}
