import type { AdmAssignment, AdmUid } from "./coverage";

export type PcmFormat = {
	channels: number;
	sampleRate: number;
	bitDepth: number;
};

export class Unavailable extends Error {
	constructor(
		readonly issue:
			| "container"
			| "truncated"
			| "limit"
			| "duplicate"
			| "format"
			| "data"
			| "chna"
			| "axml"
			| "read",
	) {
		super(issue);
	}
}

// The browser view is intended for inspection of a bounded number of assignments.
const maxAssignments = 1024;
// ITU-R BS.2076 §6. A zero identifier carries no definition. Normalize
// hexadecimal digits before uniqueness checks in both inventories.
const uidPattern = /^ATU_(?!00000000)[0-9a-fA-F]{8}$/;
const trackPattern = /^AT_(?!00000000_00)[0-9a-fA-F]{8}_[0-9a-fA-F]{2}$/;
const channelPattern = /^AC_(?!00000000)[0-9a-fA-F]{8}$/;
const packPattern = /^AP_(?!00000000)[0-9a-fA-F]{8}$/;

export function ascii(bytes: DataView, offset: number, count: number) {
	return String.fromCharCode(
		...new Uint8Array(bytes.buffer, bytes.byteOffset + offset, count),
	);
}

export function parseFormat(fmt: DataView): PcmFormat {
	if (fmt.byteLength < 16) throw new Unavailable("format");
	const codec = fmt.getUint16(0, true);
	const channels = fmt.getUint16(2, true);
	const sampleRate = fmt.getUint32(4, true);
	const byteRate = fmt.getUint32(8, true);
	const block = fmt.getUint16(12, true);
	const bitDepth = fmt.getUint16(14, true);
	if (codec === 0xfffe) {
		// WAVE_FORMAT_EXTENSIBLE with KSDATAFORMAT_SUBTYPE_PCM and no container padding.
		const pcm = [1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
		if (
			fmt.byteLength !== 40 ||
			fmt.getUint16(16, true) !== 22 ||
			fmt.getUint16(18, true) !== bitDepth ||
			!pcm.every((b, i) => fmt.getUint8(24 + i) === b)
		)
			throw new Unavailable("format");
	} else if (
		codec !== 1 ||
		!(
			fmt.byteLength === 16 ||
			(fmt.byteLength === 18 && fmt.getUint16(16, true) === 0)
		)
	)
		throw new Unavailable("format");
	if (
		!channels ||
		!sampleRate ||
		![16, 24, 32].includes(bitDepth) ||
		block !== channels * (bitDepth / 8) ||
		byteRate !== sampleRate * block
	) {
		throw new Unavailable("format");
	}
	return { channels, sampleRate, bitDepth };
}

// ITU-R BS.2088-2 §8.2. Empty slots are zeroed. The suffix on a channel
// reference in CHNA is padding, not part of the channel ID in the XML.
export function parseAssignments(chunk: DataView) {
	const slots = (chunk.byteLength - 4) / 40;
	if (slots < 1 || !Number.isInteger(slots)) throw new Unavailable("chna");
	const declaredTracks = chunk.getUint16(0, true);
	const numUids = chunk.getUint16(2, true);
	if (!numUids || numUids > slots) throw new Unavailable("chna");
	if (numUids > maxAssignments) throw new Unavailable("limit");
	const chna: AdmAssignment[] = [];
	for (let i = 0; i < slots; i++) {
		const offset = 4 + i * 40;
		const index = chunk.getUint16(offset, true);
		if (!index) {
			if (ascii(chunk, offset, 40) !== "\0".repeat(40))
				throw new Unavailable("chna");
			continue;
		}
		const uid = ascii(chunk, offset + 2, 12);
		const id = ascii(chunk, offset + 14, 14);
		const trackRef =
			id.endsWith("_00") && channelPattern.test(id.slice(0, 11))
				? id.slice(0, 11)
				: id;
		const pack = ascii(chunk, offset + 28, 11);
		const packRef = pack === "\0".repeat(11) ? "" : pack;
		if (
			chna.length >= numUids ||
			!uidPattern.test(uid) ||
			!(trackPattern.test(trackRef) || channelPattern.test(trackRef)) ||
			(packRef && !packPattern.test(packRef))
		)
			throw new Unavailable("chna");
		chna.push({
			index,
			uid: uid.toUpperCase(),
			trackRef: trackRef.toUpperCase(),
			packRef: packRef.toUpperCase(),
		});
	}
	if (numUids !== chna.length) throw new Unavailable("chna");
	return { declaredTracks, chna };
}

function readUid(entry: Element, pcm: PcmFormat): AdmUid {
	const uid = entry.getAttribute("UID") ?? "";
	const tracks: string[] = [];
	const packs: string[] = [];
	for (const child of entry.children) {
		const name = child.localName;
		if (
			name !== "audioTrackFormatIDRef" &&
			name !== "audioChannelFormatIDRef" &&
			name !== "audioPackFormatIDRef"
		)
			continue;
		if (child.childElementCount || child.namespaceURI !== entry.namespaceURI)
			throw new Unavailable("axml");
		const value = child.textContent.trim();
		const pattern =
			name === "audioTrackFormatIDRef"
				? trackPattern
				: name === "audioChannelFormatIDRef"
					? channelPattern
					: packPattern;
		if (!pattern.test(value)) throw new Unavailable("axml");
		(name === "audioPackFormatIDRef" ? packs : tracks).push(
			value.toUpperCase(),
		);
	}
	const trackRef = tracks[0];
	if (
		!uidPattern.test(uid) ||
		tracks.length !== 1 ||
		!trackRef ||
		packs.length > 1
	) {
		throw new Unavailable("axml");
	}
	const agrees = (field: "sampleRate" | "bitDepth") => {
		const attr = entry.getAttribute(field);
		return (
			attr === null || (/^[0-9]+$/.test(attr) && Number(attr) === pcm[field])
		);
	};
	return {
		uid: uid.toUpperCase(),
		trackRef,
		packRef: packs[0] ?? "",
		pcmMatches: agrees("sampleRate") && agrees("bitDepth"),
	};
}

export function parseAxml(chunk: DataView, pcm: PcmFormat): AdmUid[] {
	let xml: string;
	try {
		xml = new TextDecoder("utf-8", { fatal: true }).decode(chunk);
	} catch {
		throw new Unavailable("axml");
	}
	// Parse only inert UTF-8 metadata, with no document type, entity declarations
	// or stylesheet instructions. Never attach nodes from the document to the page.
	if (/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(xml))
		throw new Unavailable("axml");
	if ((xml.match(/</g)?.length ?? 0) > 30000) throw new Unavailable("limit");
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	const elements = (name: string) =>
		Array.from(doc.getElementsByTagNameNS("*", name));
	const roots = elements("audioFormatExtended");
	const root = roots[0];
	if (elements("parsererror").length || roots.length !== 1 || !root)
		throw new Unavailable("axml");
	if (
		root.namespaceURI !== null &&
		!/^urn:ebu:metadata-schema:ebuCore(?:_[0-9]{4})?$/.test(root.namespaceURI)
	)
		throw new Unavailable("axml");
	if (root !== doc.documentElement) {
		const parent = root.parentElement;
		const grandparent = parent?.parentElement;
		if (
			parent?.localName !== "format" ||
			grandparent?.localName !== "coreMetadata" ||
			grandparent.parentElement !== doc.documentElement ||
			doc.documentElement.localName !== "ebuCoreMain"
		) {
			throw new Unavailable("axml");
		}
	}
	const entries = elements("audioTrackUID");
	if (entries.length > maxAssignments) throw new Unavailable("limit");
	if (
		!entries.length ||
		entries.some(
			(entry) =>
				entry.parentElement !== root ||
				entry.namespaceURI !== root.namespaceURI,
		)
	) {
		throw new Unavailable("axml");
	}
	return entries.map((entry) => readUid(entry, pcm));
}
