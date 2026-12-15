import { parseDash } from "./package-dash";
import { parseHls } from "./package-hls";
import { inspectSegment, type MediaSlice } from "./package-media";
import {
	type DashTrack,
	MAX_DURATION_US,
	MAX_PLAYLIST_BYTES,
	MAX_SEGMENTS,
	MAX_TRACKS,
	PackageFault,
	type PackageProblem,
	resolveRelative,
	type SegmentRef,
} from "./package-types";
import { inspectWindow } from "./package-window";

export function packageFolder(files: Iterable<File>) {
	const index = new Map<string, File>();
	const manifests: string[] = [];
	for (const file of files) {
		const path = file.webkitRelativePath || file.name;
		const key = file.webkitRelativePath
			? path.slice(path.indexOf("/") + 1)
			: path;
		if (index.size >= 20_000 || key.length > 2048)
			throw new PackageFault("limit");
		if (
			!key ||
			key.includes("\\") ||
			key.split("/").some((dir) => !dir || dir === "." || dir === "..") ||
			index.has(key)
		)
			throw new PackageFault("ambiguous");
		index.set(key, file);
		if (/\.(mpd|m3u8)$/i.test(key)) manifests.push(key);
	}
	if (!manifests.length) throw new PackageFault("noManifest");
	if (manifests.length > 512) throw new PackageFault("limit");
	return {
		index,
		manifests: manifests.sort(
			(a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
		),
	};
}
type Folder = ReturnType<typeof packageFolder>;
type Issue = { code: PackageProblem; path: string; atUs?: number };
type Sample = { init: MediaSlice | null; media: MediaSlice; atUs: number };
type TrackReview = {
	periodIndex?: number;
	periodStartUs?: number;
	id: string;
	count: number;
	durationUs: number;
	samples: Sample[];
	checked: number;
	kind: DashTrack["kind"];
};
export type PackageReport = {
	issues: Issue[];
	tracks: TrackReview[];
	count: number;
};
export function issueCode(error: unknown): PackageProblem {
	return error instanceof PackageFault ? error.code : "unreadable";
}

function readFile(file: File | undefined) {
	if (!file) throw new PackageFault("missing");
	if (!file.size) throw new PackageFault("empty");
	if (file.size > MAX_PLAYLIST_BYTES) throw new PackageFault("limit");
	return file
		.arrayBuffer()
		.then((data) =>
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data),
		);
}
function resolveSlice(ref: SegmentRef, folder: Folder): MediaSlice {
	const file = folder.index.get(ref.uri);
	if (!file) throw new PackageFault("missing");
	const start = ref.range?.start ?? 0,
		end = ref.range?.end ?? file.size;
	const check = inspectWindow({
		expectedUs: 0,
		startUs: 0,
		durationUs: 1,
		available: file.size,
		from: start,
		until: end,
	});
	if (check !== "valid") throw new PackageFault(check);
	return { file, start, end };
}
function secondsEnd(t: DashTrack) {
	const last = t.segments.at(-1);
	return last ? last.startUs + last.durationUs : 0;
}
/** Compare variant boundaries within one switching set. Audio framing need
 * not coincide with video segment cuts. Check overall duration separately. */
export function compareTracks(tracks: DashTrack[], issue: (x: Issue) => void) {
	const groups = new Map<string, DashTrack[]>(),
		periods = new Map<string, DashTrack[]>();
	function add(map: Map<string, DashTrack[]>, key: string, track: DashTrack) {
		const rows = map.get(key) ?? [];
		rows.push(track);
		map.set(key, rows);
	}
	for (const t of tracks) {
		if (t.kind === "text") continue;
		add(periods, t.group.split("/")[0] ?? "", t);
		add(groups, [t.group, t.kind].join("/"), t);
	}
	for (const rows of periods.values()) {
		const lengths = rows.map(secondsEnd);
		if (Math.max(...lengths) - Math.min(...lengths) > 100000)
			for (const t of rows)
				issue({
					code: "duration",
					path: t.id,
					atUs: (t.periodStartUs ?? 0) + secondsEnd(t),
				});
	}
	for (const rows of groups.values()) {
		if (rows.length < 2) continue;
		const count = Math.max(...rows.map((t) => t.segments.length));
		for (let i = 0; i < count; i++) {
			const cut = rows.map((t) => t.segments[i]);
			const starts = cut.map((s) => s?.startUs ?? 0);
			if (
				cut.some((s) => !s) ||
				Math.max(...starts) - Math.min(...starts) > 50000 ||
				new Set(cut.map((s) => !!s?.discontinuity)).size !== 1
			) {
				for (const t of rows)
					issue({
						code: "alignment",
						path: t.id,
						atUs:
							(t.periodStartUs ?? 0) +
							(t.segments[i]?.startUs ?? secondsEnd(t)),
					});
				break;
			}
		}
	}
}
export async function inspectPackage(
	folder: Folder,
	path: string,
	signal: AbortSignal,
	progress: (n: number, m: number) => void,
): Promise<PackageReport> {
	const report: PackageReport = { tracks: [], issues: [], count: 0 };
	function issue(value: Issue) {
		report.count++;
		if (report.issues.length < 200) report.issues.push(value);
	}
	const all: DashTrack[] = [];
	let bytes = 0,
		total = 0;
	const load = async (name: string) => {
		signal.throwIfAborted();
		const file = folder.index.get(name);
		bytes += file?.size ?? 0;
		if (bytes > 8 * 1024 * 1024) throw new PackageFault("limit");
		return readFile(file);
	};
	try {
		if (!folder.manifests.includes(path)) throw new PackageFault("missing");
		if (/\.mpd$/i.test(path)) {
			all.push(...parseDash(path, await load(path)));
			for (const track of all) total += track.segments.length;
		} else {
			const pending: { uri: string; kind: DashTrack["kind"] }[] = [
				{ uri: path, kind: "unspecified" },
			];
			const visited = new Set<string>();
			for (const entry of pending) {
				const id = entry.uri;
				try {
					if (visited.has(id)) throw new PackageFault("ambiguous");
					visited.add(id);
					if (!/\.m3u8$/i.test(id)) throw new PackageFault("unsupported");
					const list = parseHls(await load(id));
					if (list.kind === "master") {
						if (id !== path) throw new PackageFault("unsupported");
						if (list.children.length > MAX_TRACKS)
							throw new PackageFault("limit");
						for (const child of list.children)
							pending.push({ ...child, uri: resolveRelative(id, child.uri) });
					} else {
						total += list.segments.length;
						if (total > MAX_SEGMENTS) throw new PackageFault("limit");
						const absolute = (r: SegmentRef) => ({
							...r,
							uri: resolveRelative(id, r.uri),
						});
						const segments = list.segments.map((s) => ({
							...s,
							media: absolute(s.media),
							init: s.init ? absolute(s.init) : undefined,
						}));
						all.push({
							id,
							group: "hls",
							kind: entry.kind,
							segments,
							encrypted: list.encrypted,
						});
					}
				} catch (e) {
					signal.throwIfAborted();
					issue({ code: issueCode(e), path: id });
					if (total > MAX_SEGMENTS) break;
				}
			}
		}
		if (!all.length && !report.count) throw new PackageFault("incomplete");
	} catch (e) {
		signal.throwIfAborted();
		issue({ code: issueCode(e), path });
		return report;
	}

	let done = 0,
		mediaBytes = 0;
	for (const track of all) {
		signal.throwIfAborted();
		const { id, kind, segments } = track;
		const review: TrackReview = {
			periodIndex: track.periodIndex,
			periodStartUs: track.periodStartUs,
			id,
			kind,
			count: segments.length,
			durationUs: secondsEnd(track),
			checked: 0,
			samples: [],
		};
		report.tracks.push(review);
		if (track.encrypted) issue({ code: "encrypted", path: id });
		if (kind === "text") issue({ code: "unsupportedMedia", path: id });
		if (review.durationUs > MAX_DURATION_US || review.durationUs <= 0)
			issue({ code: "duration", path: id });
		const seen = new Map<
			string,
			{ start: number; end: number; atUs: number }[]
		>();
		let expectedUs = track.periodStartUs ?? 0;
		for (const [index, s] of segments.entries()) {
			signal.throwIfAborted();
			const atUs = (track.periodStartUs ?? 0) + s.startUs;
			let current = s.init?.uri ?? s.media.uri;
			try {
				const init = s.init ? resolveSlice(s.init, folder) : null;
				current = s.media.uri;
				const media = resolveSlice(s.media, folder);
				const check = inspectWindow({
					expectedUs,
					startUs: atUs,
					durationUs: s.durationUs,
					available: media.file.size,
					from: media.start,
					until: media.end,
				});
				if (check !== "valid") throw new PackageFault(check);
				if (s.discontinuity)
					issue({ code: "discontinuity", path: current, atUs });
				const ranges = seen.get(current) ?? [];
				ranges.push({ start: media.start, end: media.end, atUs });
				seen.set(current, ranges);
				if (track.encrypted || kind === "text") continue;
				mediaBytes +=
					media.end - media.start + (init ? init.end - init.start : 0);
				if (mediaBytes > 32 * 1024 ** 3) throw new PackageFault("limit");
				const status = await inspectSegment(init, media, signal, review.kind);
				signal.throwIfAborted();
				if (status === "invalid" || status === "unsupported")
					throw new PackageFault(
						status === "invalid" ? "badMedia" : "unsupportedMedia",
					);
				// Undeclared HLS variants join the matching switching set only
				// after a segment establishes their role. All later segments
				// must contain the same type, even across initialization changes.
				review.kind = status;
				track.kind = status;
				review.checked++;
				if (
					index === 0 ||
					index === Math.floor(segments.length / 2) ||
					index === segments.length - 1
				)
					review.samples.push({ init, media, atUs });
			} catch (e) {
				signal.throwIfAborted();
				issue({ code: issueCode(e), path: current, atUs });
			} finally {
				expectedUs = atUs + s.durationUs;
				done++;
				if (done % 16 === 0 || done === total) progress(done, total);
			}
		}
		for (const [name, ranges] of seen) {
			ranges.sort((a, b) => a.start - b.start);
			let previousEnd = 0;
			for (const range of ranges) {
				if (range.start < previousEnd)
					issue({ code: "range", path: name, atUs: range.atUs });
				previousEnd = Math.max(previousEnd, range.end);
			}
		}
	}
	compareTracks(all, issue);
	return report;
}
