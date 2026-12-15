import { useT } from "@/lib/i18n/context";

export const aisaCopy = {
	en: {
		title: "AISA editing and review",
		markers: "Timeline markers",
		export: {
			json: "Markers JSON",
			xml: "Markers XML",
			vtt: "Chapters WebVTT",
		},
		marker: {
			SKIP_INTRO: "Intro skip",
			SKIP_OUTRO: "Outro skip",
			LOGO: "Logo",
			BUMPER: "Break bumper",
			AD: "Ad candidate",
		},
		frames: "Thumbnail and crop candidates",
		ratio: "Crop aspect ratio",
		framingDiagram: "Sampled framing at {ratio}",
		observedSubjects: "Sampled boxes · {count}",
		crop: "Proposed crop",
		fit: "Fit to keep sampled subjects",
		openRegion: "Clear of sampled boxes",
		noFrames: "No eligible rectangle samples.",
		sampleHint:
			"Suggestions show how the sampled boxes fit the preview dimensions.",
		previewFailed:
			"Preview unavailable. Check the file’s storage location and access, or select another preview.",
		noFile:
			"No MP4 or WebM preview is available for boxes and crop suggestions.",
		geometryPending:
			"Play a preview to load its dimensions for crop suggestions.",
		filePreviewRequired: "Choose an MP4 or WebM preview for crop suggestions.",
		review: "Content review",
		generatedRatings: "AISA rating estimates",
		shotAdvisories: "Shot advisories",
		advisory: {
			REPORTED: "Findings reported",
			NO_FINDINGS: "Analyzed, no findings",
			BLOCKED: "Assessment blocked",
			UNAVAILABLE: "Unreported",
		},
		catalog: "Compare catalog metadata",
		referenceFile: "Load expected JSON",
		referenceHint:
			"Use title, description, credits (persons, songs, copyright) or acceptedRatings (region, system, allowed).",
		referenceInvalid: "The file does not match the review reference format.",
		referenceLoaded: "Expected metadata loaded",
		clearReference: "Clear expected metadata",
		ratingPolicy: "Assigned rating policy",
		catalogReference: "Catalog",
		catalogState: {
			MATCH: "Matches",
			AMBIGUOUS: "Conflicting AISA ratings",
			DIFFERENT: "Differs",
			UNAVAILABLE: "AISA unreported",
		},
		overlayHint:
			"Boxes show the latest AISA sample in the shot. Cropping, rotation or trimming can shift their position or timing.",
		adaptiveOverlayHint:
			"Dots show positions within the shot. MP4 and WebM previews can also show boxes.",
	},
	ja: {
		title: "AISA 編集・内容確認",
		markers: "タイムラインマーカー",
		export: {
			json: "マーカー JSON",
			xml: "マーカー XML",
			vtt: "チャプター WebVTT",
		},
		marker: {
			SKIP_INTRO: "OP スキップ",
			SKIP_OUTRO: "ED スキップ",
			LOGO: "ロゴ",
			BUMPER: "ブレークバンパー",
			AD: "広告候補点",
		},
		frames: "サムネイル・クロップ候補",
		ratio: "クロップ比率",
		framingDiagram: "サンプルフレームの構図 {ratio}",
		observedSubjects: "観測した矩形 · {count}",
		crop: "クロップ案",
		fit: "被写体を残して全体表示",
		openRegion: "観測矩形と重ならない領域",
		noFrames: "候補にできる矩形サンプルがありません。",
		sampleHint: "AISA の検出位置をプレビューの映像サイズに当てはめた案です。",
		previewFailed:
			"映像を取得できません。保存先と読み取り権限を確認するか、別のプレビューを選んでください。",
		noFile: "矩形表示とクロップ候補に使える MP4 または WebM がありません。",
		geometryPending:
			"再生プレビューで映像サイズを取得するとクロップ候補を表示します。",
		filePreviewRequired:
			"クロップ候補を見るには MP4 または WebM を選んでください。",
		review: "内容確認",
		generatedRatings: "AISA 推定レーティング",
		shotAdvisories: "ショットの警告",
		advisory: {
			REPORTED: "指摘あり",
			NO_FINDINGS: "解析済み・指摘なし",
			BLOCKED: "解析不可",
			UNAVAILABLE: "未報告",
		},
		catalog: "ライブラリメタデータと照合",
		referenceFile: "照合用 JSON を読み込む",
		referenceHint:
			"照合項目は title、description、credits（persons、songs、copyright）、acceptedRatings（region、system、allowed）です。",
		referenceInvalid: "照合用 JSON の形式を確認してください。",
		referenceLoaded: "照合用メタデータを読み込みました",
		clearReference: "照合用メタデータを解除",
		ratingPolicy: "設定したレーティング基準",
		catalogReference: "ライブラリ",
		catalogState: {
			MATCH: "一致",
			AMBIGUOUS: "AISA の結果が複数",
			DIFFERENT: "差分あり",
			UNAVAILABLE: "AISA 未報告",
		},
		overlayHint:
			"枠はショット内で直近に検出した位置を示します。映像の切り抜きや回転、尺の変更で位置や時刻がずれることがあります。",
		adaptiveOverlayHint:
			"点はショット内の検出位置です。MP4 と WebM では枠も表示できます。",
	},
} as const;

export function useAisaCopy() {
	const { locale } = useT();
	return aisaCopy[locale];
}
