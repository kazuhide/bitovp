export type ByteRange = { start: number; end: number };
export type SegmentRef = { uri: string; range?: ByteRange };
export type Segment = {
	media: SegmentRef;
	init?: SegmentRef;
	startUs: number;
	durationUs: number;
	discontinuity?: boolean;
};
export type TrackKind = "audio" | "video" | "text" | "unspecified";
export type HlsPlaylist =
	| { kind: "master"; children: { uri: string; kind: TrackKind }[] }
	| { kind: "media"; segments: Segment[]; encrypted: boolean };
export type PackageProblem =
	| "invalid"
	| "unsupported"
	| "limit"
	| "live"
	| "timeline"
	| "duration"
	| "encrypted"
	| "outside"
	| "missing"
	| "empty"
	| "range"
	| "alignment"
	| "unsupportedMedia"
	| "badMedia"
	| "unreadable"
	| "ambiguous"
	| "noManifest"
	| "incomplete"
	| "discontinuity";
export class PackageFault extends Error {
	constructor(readonly code: PackageProblem) {
		super(code);
	}
}
export const MAX_SEGMENTS = 10_000;
export const MAX_TRACKS = 96;
export const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
export const MAX_DURATION_US = 48 * 3600 * 1_000_000;
export type DashTrack = {
	id: string;
	kind: TrackKind;
	segments: Segment[];
	encrypted: boolean;
	group: string;
	periodIndex?: number;
	periodStartUs?: number;
};
export function resolveRelative(base: string, reference: string): string {
	if (
		!reference ||
		reference.length > 2048 ||
		reference.trim() !== reference ||
		reference.startsWith("/") ||
		/[\\:#?]/.test(reference)
	)
		throw new PackageFault("outside");
	const parts = base.split("/").slice(0, -1);
	for (const raw of reference.split("/")) {
		let field: string;
		try {
			field = decodeURIComponent(raw);
		} catch {
			throw new PackageFault("invalid");
		}
		if (!field || field === "." || field === "..") {
			if (field !== raw || (field === ".." && !parts.length) || !field)
				throw new PackageFault("outside");
			if (field === "..") parts.pop();
			continue;
		}
		if (
			/[\\/:#?]/.test(field) ||
			Array.from(field).some(
				(c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
			)
		)
			throw new PackageFault("outside");
		parts.push(field);
	}
	if ([".", ".."].includes(reference.split("/").at(-1) ?? ""))
		throw new PackageFault("outside");
	return parts.join("/");
}
