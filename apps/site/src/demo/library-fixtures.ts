import {
	type CompositionSourceFacts,
	type ContentDetail,
	type SceneAnalysisDocument,
	sceneAnalysisDocumentSchema,
} from "@bitovp/core";
import type { EditingMediaView } from "@/lib/library-editing";

type Localized = [en: string, ja: string];

function shot(
	classification: string,
	subject: Localized,
	description: Localized,
	box2d: [number, number, number, number],
) {
	return { classification, subject, description, box2d };
}

const samples = [
	{
		title: "Big Buck Bunny",
		description: "A meadow, an unexpected encounter and a comic pursuit.",
		analysisJa: "草原でウサギが目を覚ますと、森の動物たちが現れる。",
		tags: ["animation", "bunny", "meadow"],
		genre: ["Animation", "アニメーション"],
		scenes: [
			{
				title: ["Morning in the meadow", "草原の朝"],
				summary: [
					"A rabbit wakes in a quiet meadow.",
					"静かな草原でウサギが目を覚ます。",
				],
				dynamics: { tension: "LOW", pacing: "SLOW" },
				score: 0.84,
				reason: [
					"The opening ends on a pause before the animals arrive.",
					"森の動物たちが現れる前に、ひと呼吸置ける。",
				],
				shots: [
					shot(
						"ANIMAL",
						["rabbit", "ウサギ"],
						[
							"The rabbit stretches outside the burrow.",
							"巣穴の前でウサギが伸びをする。",
						],
						[45, 130, 900, 490],
					),
					shot(
						"ANIMAL",
						["rabbit", "ウサギ"],
						[
							"The rabbit watches a butterfly in the meadow.",
							"草原でウサギがチョウを目で追う。",
						],
						[200, 165, 940, 550],
					),
				],
			},
			{
				title: ["An unexpected encounter", "突然の出会い"],
				summary: [
					"Forest animals interrupt the peaceful morning.",
					"森の動物たちが穏やかな朝に現れる。",
				],
				dynamics: { tension: "MODERATE", pacing: "MODERATE" },
				score: 0.34,
				reason: [
					"The rabbit's reaction leads directly into the chase.",
					"ウサギの反応から追いかけっこが始まるので、続けて見せたい。",
				],
				shots: [
					shot(
						"ANIMAL",
						["squirrel", "リス"],
						["A squirrel peeks around a tree.", "木の陰からリスが顔を出す。"],
						[10, 590, 480, 790],
					),
					shot(
						"ANIMAL",
						["rabbit", "ウサギ"],
						["The rabbit turns toward the rustle.", "物音にウサギが振り向く。"],
						[310, 240, 995, 750],
					),
				],
			},
			{
				title: ["A playful pursuit", "森の追いかけっこ"],
				summary: [
					"The animals dash past the trees.",
					"動物たちが木々の間を駆け抜ける。",
				],
				dynamics: { tension: "HIGH", pacing: "FAST" },
				score: 0.08,
				reason: [
					"The chase continues to the last frame.",
					"最後のフレームまで追いかけっこが続く。",
				],
				shots: [
					shot(
						"ANIMAL",
						["forest animals", "森の動物たち"],
						[
							"Three animals hurry along a forest path.",
							"森の小道を3匹が駆けていく。",
						],
						[10, 170, 900, 610],
					),
					shot(
						"ANIMAL",
						["rabbit", "ウサギ"],
						[
							"The rabbit gives two thumbs up in the forest.",
							"木々の間でウサギが両手の親指を立てる。",
						],
						[150, 580, 905, 930],
					),
				],
			},
		],
	},
	{
		title: "Harbor at Sunrise",
		description: "A fictional harbor documentary with timed scene notes.",
		analysisJa: "夜明け前の港に漁船が戻り、朝市が始まる。",
		tags: ["documentary", "harbor", "sunrise"],
		genre: ["Documentary", "ドキュメンタリー"],
		scenes: [
			{
				title: ["Empty pier", "無人の桟橋"],
				summary: [
					"A wide shot shows the harbor before sunrise.",
					"日の出前の港を広い画角で映す。",
				],
				dynamics: { tension: "LOW", pacing: "SLOW" },
				score: 0.28,
				reason: [
					"The first boats appear in the same view.",
					"同じ構図のまま沖に船が現れる。",
				],
				shots: [
					shot(
						"STRUCTURE",
						["pier", "桟橋"],
						[
							"An empty pier reaches into the bay.",
							"人のいない桟橋が湾に突き出す。",
						],
						[340, 180, 950, 650],
					),
					shot(
						"STRUCTURE",
						["lighthouse", "灯台"],
						[
							"A lighthouse flashes in the distance.",
							"遠くで灯台の光が点滅する。",
						],
						[220, 690, 590, 770],
					),
				],
			},
			{
				title: ["Fishing boats", "漁船の帰港"],
				summary: [
					"Small boats return as warm light reaches the water.",
					"水面が朝日に照らされ、小さな漁船が戻ってくる。",
				],
				dynamics: { tension: "MODERATE", pacing: "MODERATE" },
				score: 0.9,
				reason: [
					"The boats dock before the film moves to the market.",
					"船が着岸したところで、場面が港から市場に移る。",
				],
				shots: [
					shot(
						"VESSEL",
						["fishing boat", "漁船"],
						[
							"A boat cuts across the sunlit water.",
							"朝日を浴びた水面を漁船が横切る。",
						],
						[290, 370, 700, 780],
					),
					shot(
						"OBJECT",
						["mooring rope", "係留ロープ"],
						["A rope loops around a bollard.", "岸壁の杭にロープを掛ける。"],
						[320, 310, 890, 750],
					),
				],
			},
			{
				title: ["Market opens", "朝市の開店"],
				summary: [
					"Fishers carry baskets into the morning market.",
					"漁師たちが籠を持って朝市に入る。",
				],
				dynamics: { tension: "MODERATE", pacing: "FAST" },
				score: 0.15,
				reason: [
					"The bustle of the auction carries through the ending.",
					"競りの熱気が最後まで続く。",
				],
				shots: [
					shot(
						"OBJECT",
						["basket", "籠"],
						[
							"A full basket lands on the counter.",
							"魚でいっぱいの籠が台に置かれる。",
						],
						[380, 160, 800, 720],
					),
					shot(
						"PERSON",
						["auctioneer", "競り人"],
						[
							"The auctioneer signals the first bid.",
							"競り人が最初の入札を合図する。",
						],
						[100, 460, 960, 820],
					),
				],
			},
		],
	},
	{
		title: "Studio Interview",
		description:
			"A fictional interview for experimenting with rough cuts and captions.",
		analysisJa:
			"ゲストが短編映像の編集について語り、司会者が次の作品を尋ねる。",
		tags: ["interview", "studio", "captions"],
		genre: ["Interview", "インタビュー"],
		scenes: [
			{
				title: ["Introduction", "オープニング"],
				summary: [
					"The host introduces the guest.",
					"司会者がゲストを紹介する。",
				],
				dynamics: { tension: "LOW", pacing: "MODERATE" },
				score: 0.24,
				reason: [
					"The guest starts answering immediately.",
					"紹介が終わると、すぐにゲストが話し始める。",
				],
				shots: [
					shot(
						"PERSON",
						["host", "司会者"],
						["The host welcomes the editor.", "司会者が編集者を迎える。"],
						[150, 140, 950, 490],
					),
					shot(
						"PERSON",
						["guest", "ゲスト"],
						["The guest nods to the host.", "ゲストが司会者にうなずく。"],
						[180, 520, 980, 880],
					),
				],
			},
			{
				title: ["The first cut", "最初の編集"],
				summary: [
					"The guest talks about assembling a short film.",
					"ゲストが短編映像の編集について話す。",
				],
				dynamics: { tension: "MODERATE", pacing: "SLOW" },
				score: 0.78,
				reason: [
					"The answer ends before the host changes topics.",
					"回答がまとまり、次の話題に移る前に間がある。",
				],
				shots: [
					shot(
						"PERSON",
						["editor", "編集者"],
						[
							"The editor describes the opening shot.",
							"編集者が冒頭のショットを説明する。",
						],
						[90, 250, 980, 710],
					),
					shot(
						"OBJECT",
						["monitor", "モニター"],
						[
							"A monitor shows the editing timeline.",
							"モニターに編集タイムラインが映る。",
						],
						[120, 140, 860, 890],
					),
				],
			},
			{
				title: ["Closing remarks", "次の作品"],
				summary: [
					"The host asks what the guest will make next.",
					"司会者がゲストの次回作を尋ねる。",
				],
				dynamics: { tension: "LOW", pacing: "SLOW" },
				score: 0.12,
				reason: [
					"The farewell closes the interview.",
					"あいさつで対談が終わる。",
				],
				shots: [
					shot(
						"PERSON",
						["host", "司会者"],
						["The host asks one last question.", "司会者が最後の質問をする。"],
						[120, 210, 960, 600],
					),
					shot(
						"PERSON",
						["guest", "ゲスト"],
						["The guest smiles and waves goodbye.", "ゲストが笑顔で手を振る。"],
						[110, 410, 950, 860],
					),
				],
			},
		],
	},
] as const;

export function demoLibraryId(number: number) {
	return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
}

const duration = 24;

function demoAnalysis(
	sample: (typeof samples)[number],
	base: number,
	locale: "en" | "ja",
): SceneAnalysisDocument {
	const japanese = locale === "ja";
	const language = japanese ? 1 : 0;
	return sceneAnalysisDocumentSchema.parse({
		providerVersion: "simulated",
		duration,
		title: sample.title,
		description: japanese ? sample.analysisJa : sample.description,
		keywords: sample.tags,
		credits: {
			persons: [
				{
					name: "bitovp demo",
					role: japanese ? "デモ用映像の編集" : "Sample editor",
					department: japanese ? "ポストプロダクション" : "Post-production",
				},
			],
		},
		scenes: sample.scenes.map((scene, index) => {
			const startInSeconds = index * 8;
			const shots = scene.shots.map(
				({ classification, subject, description, box2d }, shotIndex) => {
					const start = startInSeconds + shotIndex * 4;
					const [top, left, bottom, right] = box2d;
					return {
						startInSeconds: start,
						endInSeconds: start + 4,
						detailedDescription: description[language],
						keywords: [subject[language]],
						mainSubjects: [
							{
								classification,
								description: subject[language],
								appearanceTimeInSeconds: 1,
								centerX: (left + right) / 20,
								centerY: (top + bottom) / 20,
								box2d,
							},
						],
						shotAdvisories: {
							status: "ANALYZED",
							advisoriesObserved: true,
							advisories: [],
						},
					};
				},
			);
			return {
				id: demoLibraryId(base + (japanese ? 20 : 10) + index),
				startInSeconds,
				endInSeconds: startInSeconds + 8,
				type: "MAIN_CONTENT",
				title: scene.title[language],
				summary: scene.summary[language],
				keywords: [
					...new Set([
						...sample.tags,
						...shots.flatMap((item) => item.keywords),
					]),
				],
				content: { dynamics: scene.dynamics },
				iab: { contentTaxonomies: [sample.genre[language]] },
				adOpportunityInformation: {
					score: scene.score,
					reason: scene.reason[language],
				},
				shots,
			};
		}),
	});
}

export function demoLibrarySamples(timestamp: number) {
	return samples.map((sample, index) => {
		const base = 1000 + index * 100;
		const id = demoLibraryId(base + 1);
		const sourceId = demoLibraryId(base + 2);
		const mediaVersionId = demoLibraryId(base + 3);
		const timeMapId = demoLibraryId(base + 4);
		const updatedAt = new Date(timestamp - index * 60000).toISOString();
		const analyses = (["en", "ja"] as const).map((locale, number) => ({
			id: demoLibraryId(base + 5 + number),
			locale,
			createdAt: updatedAt,
			document: demoAnalysis(sample, base, locale),
		}));
		const content: ContentDetail = {
			id,
			title: sample.title,
			description: sample.description,
			tags: [...sample.tags],
			locale: index === 1 ? "ja" : "en",
			revision: 1,
			archived: false,
			updatedAt,
			source: {
				id: sourceId,
				jobId: null,
				originalJobId: null,
				state: "READY",
				error: null,
				locales: ["en", "ja"],
				snapshot: {
					schemaVersion: 1,
					kind: "VOD_JOB",
					name: sample.title,
					planHash: "demo-library",
					identity: "UNVERIFIED",
					inputs: [],
					playbackLinks: [],
					qcVerdict: null,
					qcOverriddenAt: null,
				},
				analyses,
				contents: [{ id, title: sample.title, archived: false }],
			},
		};
		const facts: CompositionSourceFacts = {
			mediaVersionId,
			width: 1920,
			height: 1080,
			hasAudio: false,
			timeMap: {
				id: timeMapId,
				mediaVersionId,
				kind: "CFR",
				sourceStartUs: 0,
				sourceEndUs: duration * 1_000_000,
				editingStartFrame: 0,
				editingEndFrame: duration * 30,
				fps: { num: 30, den: 1 },
			},
		};
		const media: EditingMediaView = {
			id: mediaVersionId,
			sourceId,
			state: "READY",
			error: null,
			durationUs: facts.timeMap.sourceEndUs,
			width: facts.width,
			height: facts.height,
			timeMap: facts.timeMap,
			url: null,
		};
		return { content, media, facts, projectId: demoLibraryId(base + 7) };
	});
}
