// Synthetic stereo PCM, with common-definition references. For browser tests only.
export function admFixture(
	options: {
		container?: "RIFF" | "BW64" | "RF64";
		dataBytes?: number;
		xml?: (text: string) => string;
		chna?: (bytes: Uint8Array) => void;
	} = {},
) {
	const container = options.container ?? "RIFF";
	const pcm = options.dataBytes ?? 192;
	const extended = container !== "RIFF";
	const encoder = new TextEncoder();
	const chunk = (id: string, payload: Uint8Array, size = payload.length) => {
		const output = new Uint8Array(8 + payload.length + (payload.length % 2));
		output.set(encoder.encode(id));
		new DataView(output.buffer).setUint32(4, size, true);
		output.set(payload, 8);
		return output;
	};
	const fmt = new Uint8Array(16);
	const fields = new DataView(fmt.buffer);
	fields.setUint16(0, 1, true);
	fields.setUint16(2, 2, true);
	fields.setUint32(4, 48000, true);
	fields.setUint32(8, 288000, true);
	fields.setUint16(12, 6, true);
	fields.setUint16(14, 24, true);
	const chna = new Uint8Array(84);
	chna.set([2, 0, 2, 0]);
	let xml =
		'<ebuCoreMain xmlns="urn:ebu:metadata-schema:ebuCore_2017"><coreMetadata><format><audioFormatExtended>';
	for (const i of [1, 2]) {
		const offset = 4 + (i - 1) * 40;
		const uid = `ATU_0000000${i}`;
		const track = `AT_0001000${i}_01`;
		chna[offset] = i;
		chna.set(encoder.encode(`${uid}${track}AP_00010002`), offset + 2);
		xml += `<audioTrackUID UID="${uid}" sampleRate="48000" bitDepth="24"><audioTrackFormatIDRef>${track}</audioTrackFormatIDRef><audioPackFormatIDRef>AP_00010002</audioPackFormatIDRef></audioTrackUID>`;
	}
	xml += "</audioFormatExtended></format></coreMetadata></ebuCoreMain>";
	options.chna?.(chna);
	const chunks = [
		...(extended ? [chunk("ds64", new Uint8Array(28))] : []),
		chunk("fmt ", fmt),
		chunk("chna", chna),
		chunk("axml", encoder.encode(options.xml?.(xml) ?? xml)),
		chunk("data", new Uint8Array(pcm), extended ? 0xffffffff : pcm),
	];
	const bytes = new Uint8Array(
		12 + chunks.reduce((sum, c) => sum + c.length, 0),
	);
	const header = new DataView(bytes.buffer);
	bytes.set(encoder.encode(container));
	header.setUint32(4, extended ? 0xffffffff : bytes.length - 8, true);
	bytes.set(encoder.encode("WAVE"), 8);
	let cursor = 12;
	for (const c of chunks) {
		bytes.set(c, cursor);
		cursor += c.length;
	}
	if (extended) {
		header.setBigUint64(20, BigInt(bytes.length - 8), true);
		header.setBigUint64(28, BigInt(pcm), true);
	}
	return bytes;
}
