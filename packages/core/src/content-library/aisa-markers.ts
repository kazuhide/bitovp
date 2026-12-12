import type { SceneAnalysisDocument } from "./analysis";

export const aisaEditTypes = {
	OPENING_CREDITS: "SKIP_INTRO",
	END_CREDITS: "SKIP_OUTRO",
	LOGO_IDENT: "LOGO",
	BREAK_BUMPER: "BUMPER",
} as const;

type Scene = SceneAnalysisDocument["scenes"][number];
type EditKind = (typeof aisaEditTypes)[keyof typeof aisaEditTypes];
type SceneRange = {
	sceneId: string;
	title: string;
	start: number;
	end: number;
};

export function aisaEditType(sceneType: string): EditKind | undefined {
	const type = sceneType.trim().toUpperCase();
	return Object.hasOwn(aisaEditTypes, type)
		? aisaEditTypes[type as keyof typeof aisaEditTypes]
		: undefined;
}

/** The score describes the boundary at the end of the scene. */
export function isAisaAdCandidate(
	end: number,
	duration: number,
	score: number,
) {
	return end > 0 && end < duration && score > 0.5 && score <= 1;
}

function range(scene: Scene): SceneRange {
	return {
		sceneId: scene.id,
		title: scene.title.trim() || scene.type,
		start: scene.startInSeconds,
		end: scene.endInSeconds,
	};
}

export function collectAisaMarkers(document: SceneAnalysisDocument) {
	const scenes = document.scenes.toSorted(
		(a, b) =>
			a.startInSeconds - b.startInSeconds || a.endInSeconds - b.endInSeconds,
	);
	const chapters = scenes.map(range);
	const edits = scenes.flatMap((scene) => {
		const kind = aisaEditType(scene.type);
		return kind ? [{ kind, ...range(scene) }] : [];
	});
	const adBreaks = scenes
		.flatMap((scene) => {
			const { score, reason } = scene.adOpportunityInformation ?? {};
			return score !== undefined &&
				isAisaAdCandidate(scene.endInSeconds, document.duration, score)
				? [
						{
							sceneId: scene.id,
							at: scene.endInSeconds,
							score,
							reason: reason ?? "",
						},
					]
				: [];
		})
		.sort((a, b) => a.at - b.at);
	return {
		schemaVersion: 1 as const,
		providerVersion: document.providerVersion,
		duration: document.duration,
		chapters,
		edits,
		adBreaks,
	};
}

export type AisaMarkerSet = ReturnType<typeof collectAisaMarkers>;

const entities = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};
function escapeXml(value: string) {
	// XML 1.0 permits these code points in addition to tab, LF and CR.
	return Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		return code === 9 ||
			code === 10 ||
			code === 13 ||
			(code >= 0x20 && code <= 0xd7ff) ||
			(code >= 0xe000 && code <= 0xfffd) ||
			code >= 0x10000
			? (entities[character as keyof typeof entities] ?? character)
			: "�";
	}).join("");
}

function vttTime(ms: number) {
	const pad = (value: number, width = 2) => String(value).padStart(width, "0");
	return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}

export function formatAisaMarkers(
	markers: AisaMarkerSet,
	format: "json" | "xml" | "vtt",
) {
	if (format === "json") return `${JSON.stringify(markers, null, 2)}\n`;
	if (format === "xml") {
		const span = (tag: "Chapter" | "Edit", item: SceneRange, kind?: EditKind) =>
			`  <${tag} sceneId="${escapeXml(item.sceneId)}" start="${item.start}" end="${item.end}"${kind ? ` kind="${kind}"` : ""}>${escapeXml(item.title)}</${tag}>`;
		return [
			'<?xml version="1.0" encoding="UTF-8"?>',
			`<AisaMarkers schemaVersion="1" providerVersion="${escapeXml(markers.providerVersion)}" duration="${markers.duration}">`,
			...markers.chapters.map((item) => span("Chapter", item)),
			...markers.edits.map((item) => span("Edit", item, item.kind)),
			...markers.adBreaks.map(
				(item) =>
					`  <AdCandidate sceneId="${escapeXml(item.sceneId)}" at="${item.at}" score="${item.score}">${escapeXml(item.reason)}</AdCandidate>`,
			),
			"</AisaMarkers>",
			"",
		].join("\n");
	}
	const cues = markers.chapters.flatMap((item, index) => {
		const next = markers.chapters[index + 1]?.start ?? markers.duration;
		const start = Math.ceil(item.start * 1000);
		const end = Math.floor(Math.min(item.end, next) * 1000);
		if (!Number.isSafeInteger(end) || start >= end) return [];
		// Text stays on a single line and cannot create cue tags or cue timings.
		const title = (item.title.replace(/\s+/gu, " ").trim() || "Scene")
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		return [`${vttTime(start)} --> ${vttTime(end)}\n${title}\n`];
	});
	return ["WEBVTT\n", ...cues].join("\n");
}
