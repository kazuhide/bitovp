import { createLineReader } from "./parser-lines";

export type RemediationTelecineEvidence = Readonly<{
	order: "tff" | "bff";
	pattern: "23";
	startFrame: 0;
	sourceFrameCount: number;
}>;

const timeBaseLine = /^#tb 0: ([1-9]\d{0,9})\/([1-9]\d{0,9})$/u;
const fieldLine =
	/^0,\s*(\d{1,18}),\s*(\d{1,18}),\s*(\d{1,18}),\s*([1-9]\d{0,9}),\s*([0-9a-f]{64})$/u;

/** Verify each decoded field on its original clock without retaining a frame ledger. */
export function createRemediationCadenceReader(
	order: RemediationTelecineEvidence["order"],
	dimensions: string,
) {
	let fieldCount = 0;
	let bytesPerField: string | undefined;
	let ticksPerField: bigint | undefined;
	const previous = ["", ""];
	let sha256 = false;
	let rawVideo = false;
	let validDimensions = false;
	const reject = (): never => {
		throw new Error(
			"Inverse telecine requires complete, verified 3:2 cadence in the selected field order",
		);
	};
	const pipe = createLineReader(
		512,
		(line) => {
			if (line.startsWith("#")) {
				if (fieldCount > 0) reject();
				if (line === "#hash: SHA256") sha256 = true;
				if (line === "#codec_id 0: rawvideo") rawVideo = true;
				if (line === `#dimensions 0: ${dimensions}`) validDimensions = true;
				const timeBase = timeBaseLine.exec(line);
				if (timeBase?.[1] && timeBase[2]) {
					const scaledNumerator = 1001n * BigInt(timeBase[2]);
					const scaledDenominator = 60_000n * BigInt(timeBase[1]);
					if (
						ticksPerField !== undefined ||
						scaledNumerator % scaledDenominator !== 0n
					)
						reject();
					ticksPerField = scaledNumerator / scaledDenominator;
				}
				return;
			}
			const field = fieldLine.exec(line);
			if (!field?.[1] || !field[2] || !field[3] || !field[4] || !field[5])
				return reject();
			if (
				!sha256 ||
				!rawVideo ||
				!validDimensions ||
				!ticksPerField ||
				field[1] !== field[2] ||
				BigInt(field[2]) !== BigInt(fieldCount) * ticksPerField ||
				BigInt(field[3]) !== ticksPerField ||
				(bytesPerField !== undefined && bytesPerField !== field[4])
			)
				return reject();
			bytesPerField = field[4];
			const parity = fieldCount % 2;
			// At phase zero, pattern 23 repeats the fields at 4 and 9 in each
			// ten-field sequence. This alternates the repeated field parity.
			const repeated = previous[parity] === field[5];
			if (repeated !== (fieldCount % 5 === 4)) reject();
			previous[parity] = field[5];
			fieldCount++;
		},
		reject,
	);
	return {
		write: pipe.write,
		finish(): RemediationTelecineEvidence {
			pipe.finish();
			if (fieldCount < 20 || fieldCount % 10 !== 0) reject();
			return Object.freeze({
				order,
				pattern: "23",
				startFrame: 0,
				sourceFrameCount: fieldCount / 2,
			});
		},
	};
}
