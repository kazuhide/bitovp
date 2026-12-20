import type { SiteLocale } from "../site-config";

const english = {
	title: "Interactive demo — bitovp",
	bannerTitle: "Interactive demo.",
	bannerBody:
		"Sample data and simulated jobs. Nothing is sent to an encoding service.",
	mode: "Simulated hardware",
	gpu: "GPU · Full",
	cpu: "CPU-only · Evaluation",
	limitsLabel: "Demo limits",
	limitsBody:
		"Everything runs in this tab. Use sample data only. Previews, jobs, scheduled starts, runtime caps and quality scores are simulated. Reset clears your changes.",
	reset: "Reset demo",
	about: "About bitovp",
	workspace: "Public demo workspace",
	scopeTitle: "Explore the demo",
	scopeBody:
		"Try VOD timeline editing, Live and pseudo-live monitoring, AISA scene results, clip editing, and quality reports using sample data.",
	dashboardLink: "View the sample dashboard",
	jobsLink: "Browse VOD jobs",
	newJobLink: "Configure a VOD encoding",
	channelsLink: "Explore Live channels",
	newChannelLink: "Configure a Live channel",
	feedersLink: "Inspect a pseudo-live feed",
	libraryLink: "Browse the sample content library",
	fileQcLink: "Review sample File QC findings",
	qualityLink: "Inspect illustrative quality reports",
	sampleConditions: "Scores are simulated. No measurement conditions apply.",
	guideLink: "Read the full user guide",
	createJob: "Create demo job",
	createChannel: "Create demo channel",
	timelinePreviewNotice:
		"Illustrated preview. No media is played or generated.",
	screenError: "This demo screen could not be loaded.",
	returnDashboard: "Return to the dashboard",
	loading: "Loading demo screen…",
	limitation:
		"This operation is unavailable in the demo. No cloud request was sent.",
	externalLink: "External destinations are disabled in this demo.",
	downloadError: "This download is unavailable in the demo.",
};

export const DEMO_TEXT: Record<SiteLocale, typeof english> = {
	en: english,
	ja: {
		title: "操作デモ — bitovp",
		bannerTitle: "操作デモ",
		bannerBody: "サンプルデータによるデモです。実際のエンコードは行いません。",
		mode: "デモの実行環境",
		gpu: "GPU 搭載",
		cpu: "CPU-only 評価",
		limitsLabel: "デモで利用できる範囲",
		limitsBody:
			"架空のデータでお試しください。映像、ジョブ、予約、稼働時間の上限設定、画質測定をこのタブ内で再現します。初期化すると変更は消えます。",
		reset: "デモを初期状態に戻す",
		about: "bitovp について",
		workspace: "デモ用ワークスペース",
		scopeTitle: "デモで試せる機能",
		scopeBody:
			"VOD のタイムライン編集、Live・疑似ライブの監視、クリップ編集を試せます。AISA のシーン解析結果や画質レポートも確認できます。",
		dashboardLink: "ダッシュボードを見る",
		jobsLink: "VOD ジョブ一覧",
		newJobLink: "VOD の設定画面",
		channelsLink: "Live チャンネル一覧",
		newChannelLink: "Live の設定画面",
		feedersLink: "疑似ライブの配信ログを見る",
		libraryLink: "コンテンツライブラリを開く",
		fileQcLink: "ファイル QC の指摘を確認する",
		qualityLink: "画質レポートの表示例を見る",
		sampleConditions:
			"画質スコアはデモ用の値です。実測の比較条件はありません。",
		guideLink: "ユーザーガイド",
		createJob: "デモジョブを作成",
		createChannel: "デモチャンネルを作成",
		timelinePreviewNotice:
			"イラストでプレビューを確認できます。実際の動画や音声は再生・生成されません。",
		screenError: "このデモ画面を読み込めませんでした。",
		returnDashboard: "ダッシュボードに戻る",
		loading: "画面を読み込んでいます…",
		limitation: "この操作はインストール版で利用できます。",
		externalLink: "デモでは外部サイトへの移動を停止しています。",
		downloadError: "このファイルはデモではダウンロードできません。",
	},
};
