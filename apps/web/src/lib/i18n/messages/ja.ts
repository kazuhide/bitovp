import type { Messages } from "./en";
import {
	liveEvaluation,
	liveEvaluationGallery,
	liveEvaluationSetup,
} from "./live-evaluation-ja";
import { liveKeys } from "./live-keys-ja";
import { liveSend } from "./live-send-ja";
import { wizardGuide } from "./wizard-guide-ja";

/* Japanese catalog. `satisfies Messages` checks complete key coverage without widening literal values. Keep wire identifiers verbatim, localize prose consistently, and share the provisioning clause so scheduling hints cannot contradict each other. Callers supply punctuation. */
const PROVISIONS_AT_CREATE =
	"チャンネルは作成後すぐに起動準備を始めます。Live Encoding の料金プランによっては、入力送出予定時刻より前にも料金が発生する場合があります";

export const ja = {
	liveEvaluation,
	liveSend,
	liveKeys,
	wizardGuide,
	wizardPois: {
		denied: "POIS 認証情報を表示する権限がありません。",
		empty: "利用できる POIS 認証情報がありません。",
		failed:
			"POIS 認証情報を取得できませんでした。認証情報を再取得してください。",
		loading: "POIS 認証情報を取得しています。",
		none: "認証情報を使わない",
		saved: "保存済みの認証情報",
		unavailable:
			"保存した POIS 認証情報を利用できません。選び直すか、指定を解除してください。",
	},
	localGpu: {
		timelineHelp:
			"素材を選んで使用範囲を指定したり、クリップを差し替えたりできます。MP4 プレビューを生成せずに CPU で素材を準備できます。",
		slateWait:
			"ライブ入力の接続後に互換性を確認します。ローカル GPU がない環境では、入力仕様に合う動画のみ登録できます。",
		disabled:
			"この操作にはローカル GPU が必要です。この環境では CPU のみ使用できます。",
		connectInput:
			"外部エンコーダーから取り込み URL に接続してください。出力とスレート挿入は入力の接続後に利用できます。",
		auto: "保存された設定では GPU の自動選択が指定されています。送信前にローカル CPU または利用可能なクラウドプロファイルに切り替えてください。",
		slate:
			"自動変換にはローカル GPU が必要です。入力仕様に合う MPEG-TS 動画または静止画を選択してください。",
		preview:
			"MP4 プレビューにはローカル GPU が必要です。タイムラインの編集と素材準備は利用できます。",
		still:
			"V1 への静止画配置にはローカル GPU が必要です。ロゴフィルターには利用できます。",
		preparation:
			"V1 と A1 を CPU で再エンコードし、出力ストレージに保存します。主映像の解像度とフレームレートを保ち、映像は AV1 CRF 24（8 bit・BT.709 SDR）、音声は AAC 320 kbps です。上限は 1 時間かつ 4 GiB です。編集後は再度準備してください。",
	},
	encodingNative: {
		title: "Bitmovin Encoding リソース",
		caption: "Bitmovin Encoding アカウントのリソースを確認します。",
		resource: "リソース",
		templates: "テンプレート",
		watchFolders: "監視フォルダー",
		inputs: "入力",
		videoCodecs: "映像コーデック",
		audioCodecs: "音声コーデック",
		subtitleCodecs: "字幕コーデック",
		filters: "フィルター",
		codecs: "コーデック設定",
		codecConfigurations: "コーデック構成",
		codecConfigurationHelp:
			"作成ウィザードとは別に管理するコーデック構成を保存します。",
		operations: "エンコーディングリソースを管理",
		resourceOperations: "この種類のリソースを管理",
		createResource: "リソースを作成",
		reviewDeletion: "削除内容を確認",
		errorCode: "エラーコード",
		diagnostics: "ストレージの診断",
		encoding: "エンコードを開始",
		openVodWizard: "VOD ジョブを作成",
		metadata: "メタデータを確認",
		metadataFields: "カスタムメタデータ項目数",
		typeCheck: "種別を確認",
		configType: "種別",
		bitrate: "ビットレート",
		resolution: "解像度",
		frameRate: "フレームレート",
		accessUnitDelimiter: "アクセスユニット区切り（AUD）",
		bPyramid: "B ピラミッド",
		on: "有効",
		off: "無効",
		sampleRate: "サンプルレート",
		protocol: "ストレージ・プロトコル",
		region: "クラウドリージョン",
		templateType: "テンプレート種別",
		allTypes: "すべての種別",
		details: "詳細",
		statusLabel: "状態",
		status: { STOPPED: "停止", STARTED: "稼働中", ERROR: "エラー" },
		created: "作成日時",
		modified: "更新日時",
		inputId: "入力 ID",
		outputs: "出力",
		outputCount: "出力数",
		empty: "このページにリソースはありません。",
		loadFailed: "Bitmovin のリソースを読み込めませんでした。",
		detailFailed: "リソースの詳細を読み込めませんでした。",
		pagination: "リソースのページ",
		range: "{total}件中 {start}〜{end}件",
	},
	encodingStatistics: {
		title: "Bitmovin Encoding 統計",
		account: "Bitmovin アカウント",
		selectAccount: "アカウントを選択",
		view: "統計の種類",
		limitDates: "期間を指定",
		from: "開始 (UTC)",
		to: "終了 (UTC)",
		endBoundary: "終了境界 (UTC)",
		date: "日付 (UTC)",
		label: "ラベル",
		load: "統計を取得",
		accountsFailed: "Bitmovin アカウントを読み込めませんでした。",
		failed: "指定した条件で統計を取得できませんでした。",
		empty: "指定した条件の統計はありません。",
		returned:
			"指定した期間のうち、Bitmovin から取得できたのは全{total}件中{count}件です。",
		totals: "アカウントの合計",
		daily: "日別使用量",
		live: "Live エンコード",
		vod: "VOD エンコード",
		labels: "ラベル別使用量",
		dailyLabels: "ラベル別の日次使用量",
		cdn: "CDN 使用量",
		liveOptions: "Live オプション使用量",
		encodedBytes: "エンコード量 (バイト)",
		encodedSeconds: "エンコード時間 (秒)",
		egressBytes: "転送量 (バイト)",
		billableMinutes: "課金対象時間 (分)",
		transmuxingMinutes: "トランスマックス課金時間 (分)",
		featureMinutes: "追加機能の課金時間 (分)",
		queueSeconds: "待ち時間 (秒)",
		realtimeFactor: "リアルタイム係数",
		cdnStorage: "ストレージ (GB/月)",
		cdnTransfer: "転送量 (GB)",
		encodingId: "Live エンコード ID",
		optionType: "オプション種別",
		unitsUsed: "使用量",
	},
	streamConditions: {
		title: "入力条件",
		enabled: "入力条件（設定あり）",
		add: "条件を追加",
		remove: "この条件を削除",
		rule: "判定条件",
		attribute: "入力の属性",
		comparison: "比較",
		value: "値",
		group: "一致条件",
		all: "すべて満たす（AND）",
		any: "いずれかを満たす（OR）",
		and: "さらに条件を満たす（AND）",
		or: "別の条件でも許可（OR）",
		yes: "はい",
		no: "いいえ",
		attributes: {
			INPUTSTREAM: "選択位置にストリームがある",
			STREAMCOUNT: "ストリーム数",
			VIDEOSTREAMCOUNT: "映像トラック数",
			AUDIOSTREAMCOUNT: "音声トラック数",
			DURATION: "長さ（秒）",
			WIDTH: "幅（ピクセル）",
			HEIGHT: "高さ（ピクセル）",
			BITRATE: "ビットレート（bps）",
			FPS: "フレームレート（fps）",
			ASPECTRATIO: "アスペクト比",
			ROTATION: "回転角度（度）",
			SAMPLERATE: "サンプルレート（Hz）",
			LANGUAGE: "言語",
			CHANNELFORMAT: "チャンネル数",
			CHANNELLAYOUT: "チャンネルレイアウト",
			HEARINGIMPAIRED: "聴覚障害者向け字幕フラグ",
			STREAMID: "ストリーム ID / パケット識別子",
		},
	},
	liveDvb: {
		versionError:
			"DVB TTML の IMSC 変換にはエンコーダー 2.295.0 以降が必要です。",
		versionWarning:
			"DVB TTML に対応するエンコーダー 2.295.0 以降を指定して、互換性を確認してください。",
		keyConflict: "字幕トラックごとに異なるキーを指定してください。",
		positionConflict:
			"別のトラックが使用している入力位置です。異なる位置を指定してください。",
		cmafInput: "CMAF 字幕には DVB TTML 入力を指定してください。",
		destination:
			"すべての対象マニフェストから参照できるファイルストレージを字幕の出力先に指定してください。",
		labelConflict: "同じ HLS グループ内で字幕トラックの名前が重複しています。",
		ttmlManifest:
			"分割 TTML には暗号化なしの DASH を、fMP4・CMAF の IMSC には暗号化なしの HLS または DASH を指定してください。",
		webVttManifest:
			"fMP4 の WebVTT には暗号化なしの DASH を、分割 WebVTT には暗号化なしの HLS または DASH を指定してください。",
		burnIn: "DVB 字幕の焼き込み",
		burnInPositionHint:
			"Zixi の MPEG-TS 入力でのトラックの絶対位置を指定します。",
		burnInEligibility: "DVB 字幕を焼き込むには Zixi 入力と H.264 を選びます。",
		title: "DVB 字幕",
		add: "DVB 字幕トラックを追加",
		help: "MPEG-TS 内の字幕トラックの位置を 0 から数えて指定してください。",
		inputFormat: "入力字幕",
		bitmap: "DVB 画像字幕 → WebVTT（OCR）",
		ttml: "DVB TTML を IMSC に変換",
		ttmlHint:
			"エンコーダー 2.295.0 以降が必要です。入力字幕のスタイルは引き継ぎません。",
		imscPackaging: "IMSC の配信形式",
		imscFmp4: "fMP4 内の IMSC（HLS・DASH）",
		imscCmaf: "CMAF 内の IMSC（HLS・DASH）",
		ttmlText: "分割 TTML（DASH のみ）",
		position: "入力ストリームの位置",
		language: "言語タグ",
		label: "字幕名",
		packaging: "WebVTT の配信形式",
		chunked: "分割 WebVTT（HLS・DASH）",
		fmp4: "fMP4 内の WebVTT（DASH）",
		remove: "字幕トラックを削除",
		transport:
			"DVB 字幕には MPEG-TS を含む SRT、Zixi または HLS 入力を指定してください。",
	},
	providerResources: {
		relatedResources: "関連リソース",
		chooseType: "種類を選択",
		allDrm: "すべての DRM 方式",
		allId3: "すべての ID3 タグ",
		drmPrefix:
			"プロバイダーが返した先頭 {count} 件を表示しています。DRM 方式を選ぶと、その方式の全ページを参照できます。",
		childChanged:
			"選択した項目を確認できませんでした。一覧を再読み込みしてください。",
		linked: "プロバイダー一覧内の対象リソース",
		metadata: "所有情報",
		remove: "プロバイダーから削除",
		confirm:
			"プロバイダー上のリソースを削除します。VODを再実行するには新しいジョブが必要になる場合があります。確認のため {id} を入力してください。",
		verify: "削除結果を確認",
		unconfirmed: "削除結果を確認できていません。",
		present: "プロバイダー上にリソースが残っています。",
		removed: "リソースの削除または不存在を確認しました。",
		removeBlocked:
			"削除できません。処理状況と他のジョブからの参照を確認してください。",
		removeFailed:
			"削除結果を確認できません。記録された状態を再確認してください。",

		title: "プロバイダーのリソースを確認",
		resource: "リソース",
		choose: "作成履歴から選択",
		detail: "リソースの詳細",
		information: "出力情報",
		informationUnavailable: "出力情報を表示できません。",
		fileSizeBytes: "サイズ（バイト）",
		containerBitrateBps: "コンテナのビットレート（bps）",
		durationSeconds: "再生時間（秒）",
		siblings: "同じ親に属するリソース",
		loading: "リソースを読み込み中…",
		missing: "このリソースは利用できません。",
		changed: "リソースまたは作成時のアカウントを確認できませんでした。",
		failed: "リソースを取得できませんでした。",
		empty: "この実行には参照できるリソースの作成履歴がありません。",
		emptyPage: "このページにリソースはありません。",
		range: "{total} 件中 {from}〜{to} 件",
		previous: "前のページ",
		next: "次のページ",
	},
	outputCompare: {
		title: "出力を比較",
		pickTwo: "VOD 一覧で完了したジョブを二つか三つ選び、出力を比較できます。",
		loading: "出力を読み込み中",
		unavailable:
			"この出力は利用できません。ジョブの状態と再生リンクを確認してください。",
		missing: "利用できない出力",
		loadFailed: "ジョブを取得できませんでした。",
		output: "出力",
		quality: "画質",
		auto: "自動（可変画質）",
		fixed: "{height}p・固定",
		audio: "音声",
		left: "左",
		center: "中央",
		right: "右",
		muted: "消音",
		play: "同時に再生",
		pause: "同時に停止",
		playAll: "同時に再生",
		pauseAll: "同時に停止",
		seek: "再生位置（秒）",
		waiting: "両方の出力を待機中",
		waitingAll: "すべての出力を待機中",
		ready: "再生準備完了",
		playing: "同期再生中",
		failed: "再生を停止しました。失敗した出力を再試行してください。",
		format: "出力設定: {format}",
		formatUnknown: "形式の指定なし",
		displayNotice:
			"HDR / Dolby Vision の表示は、再生するブラウザーとディスプレイの対応状況によって異なります。",
		syncNotice:
			"再生時刻を同期します。同じ内容・開始点の出力を選んでください。",
	},
	vodTimeline: {
		singleTs: "TS（単一ファイル）",
		singleMov: "MOV（単一ファイル）",
		singleWebm: "WebM（単一ファイル）",
		edit: "タイムラインで編集",
		ordinary: "通常の入力に戻す",
		title: "入力シーケンス",
		sourceSettings: "素材の設定",
		invalid: "タイムラインに有効なクリップを追加してください。",
		notReady:
			"素材を準備しています。利用できない素材は「入力」で確認できます。",
		help: "映像と音声を連動または個別に編集し、選択区間を別素材へ差し替えられます。\nプレビューはCPUで処理し、エンコードジョブを作成しません。",
		graphUnsupported:
			"タイムライン編集は単一エンコードに対応しています。複数エンコードを組み合わせる構成は素材の設定で編集してください。",
	},
	clipDiagnostics: {
		gpuUnavailable: "利用可能なGPUがありません",
		modelUsable: "利用可能",
		modelRegistered: "登録のみ",
		noModels: "登録モデルなし",
		modelForNewJobs: "新規クリップジョブのモデル",
		modelDefault: "サーバー既定",
		modelSave: "モデルを保存",
		modelSaveFailed:
			"モデルを保存できませんでした。GPU一覧を更新してください。",
		modelRefreshToSelect: "モデルを選ぶにはGPU一覧を更新してください。",
		unavailable:
			"GPU上で利用できるローカルモデルを確認できないため、クリップ作成は利用できません。",
		title: "クリップ編集",
		caption: "ローカルモデルと編集サービスの接続状態を確認します。",
		diagnose: "更新",
		checking: "更新中…",
		inventory: "GPUと推論モデル",
		models: "推論モデル",
		inventoryObservedAt: "構成の確認時刻 {time}",
		configuration: "利用設定",
		worker: "編集サービス",
		gateway: "ローカルモデル",
		native: "編集機能の実行環境",
		nativeRecovery:
			"不足している実行ファイル・モデル・フォントと保存先の権限を、編集サービスの実行ユーザーで確認してください。既存プロジェクトの編集は続けられます。",
		nativeComponents: {
			MEDIA_TOOLS: "メディア処理ツール",
			ASR_RUNTIME: "音声認識プログラム",
			ASR_MODEL: "音声認識モデル",
			VAD_MODEL: "発話検出モデル",
			CAPTION_ALIGNMENT: "字幕の時刻調整",
			CAPTION_FONT: "字幕フォント",
			SCRATCH: "一時保存先",
			VOD_PREVIEW_STORAGE: "入力プレビュー保存先",
		},
		nativeStates: {
			READY: "利用可能",
			MISSING: "未導入",
			ACCESS_DENIED: "アクセスできません",
			MISMATCH: "ファイル・版が一致しません",
			FAILED: "確認できません",
		},
		details: "診断の詳細・復帰方法",
		scope:
			"設定、編集サービス、モデルの識別情報、GPU、実行ファイル・保存先を確認します。モデルのロードや推論は行いません。",
		counts: "準備済み {ready} 台 ／ 初期化失敗 {failed} 台",
		checkedAt: "診断時刻：{time}",
		stale: "診断結果の期限切れ",
		failed: "診断を完了できませんでした。もう一度お試しください。",
		workerRecovery:
			"編集サービスのログと配備設定を確認し、編集サービスを再起動してください。応答が途絶えると45秒後に状態が失効します。",
		gatewayRecovery:
			"専用runtime、導入モデル、Gatewayの版を確認してください。隔離中は運用手順に従って対象runtimeの停止を確認し、隔離を解除してください。",
		configurationRecovery:
			"サーバー側でローカルGateway、token、信頼するCA、GPU profileを設定し、webと編集サービスを再起動してください。",
		metadataOnly: "モデルの登録と GPU の利用準備を確認しました。",
		states: {
			DISABLED: "オフ",
			INVALID: "設定が不足しています",
			CONFIGURED: "設定済み",
			NOT_CHECKED: "未診断",
			MISSING: "最近の応答がありません",
			READY: "準備済み",
			NATIVE_UNAVAILABLE: "利用できない項目があります",
			MIXED: "一部の編集サービスが利用できません",
			INITIALIZATION_FAILED: "初期化に失敗しました",
			REGISTRY_UNAVAILABLE: "編集サービスの状態を取得できません",
			REGISTRY_LIMIT: "編集サービスの台数が診断上限を超えています",
			GATEWAY_STOPPING: "Gatewayを停止中です",
			RUNTIME_QUARANTINED: "runtimeが隔離されています",
			RUNTIME_UNAVAILABLE: "runtimeに接続できません",
			RUNTIME_VERSION_MISMATCH: "runtimeの版が一致しません",
			MODEL_MISMATCH: "必要なモデルがないか、一致しません",
			MODEL_NOT_INSTALLED: "選択した翻訳モデルが未導入です",
			GPU_UNVERIFIED: "利用できるGPUを確認できません",
			CONNECTION_FAILED: "Gatewayに接続できません",
			AUTH_FAILED: "認証に失敗しました",
			TLS_FAILED: "証明書を確認できません",
			INVALID_RESPONSE: "診断の応答形式が一致しません",
			GATEWAY_VERSION_MISMATCH: "Gatewayの版が一致しません",
			WORKER_UNAVAILABLE: "編集サービス不在のためモデルを確認できません",
			DIAGNOSTIC_TIMEOUT: "編集サービスの診断が時間内に完了しませんでした",
		},
	},
	editing: {
		autoPortrait: {
			noWindow:
				"希望の長さに収まるショットのまとまりがありません。長さを増やすか、編集画面で区間を指定してください。",
			selectionLimit:
				"解析の区間数または組み合わせが自動選択の上限を超えています。編集画面で区間を指定してください。",
			provenanceLocked:
				"生成時の記録は変更できません。再読み込みしてから区間や構図を編集してください。",
			fixtureMetadata:
				"手作りの検証用メタデータを使った出力です。実際のAISA解析の精度を示すものではありません。",
			earlierRevision:
				"この出力は以前の編集版です。現在の編集内容を反映するには、MP4を再生成してください。",
			title: "縦型動画を生成",
			help: "映像、AISAメタデータ、希望の長さを選ぶと、縦型のMP4を生成します。",
			media: "元の映像",
			analysis: "AISAメタデータ",
			analysisHelp:
				"このコンテンツに紐づく解析版を選びます。映像との対応は生成時に確認します。",
			duration: "希望の長さ（秒）",
			durationHelp:
				"1〜180秒。30fpsのフレーム単位で指定できます。ショットの区切りに合わせ、希望以内の長さにします。",
			durationInvalid: "1〜180秒を30fpsのフレーム単位で入力してください。",
			presetSeconds: "{seconds}秒",
			generate: "縦型動画を生成",
			generating: "生成を開始しています…",
			noReadyMedia:
				"準備済みの映像がありません。先に編集素材を準備してください。",
			noAnalyses:
				"このコンテンツに紐づくAISA解析がありません。解析を追加してから生成してください。",
			limitations:
				"ショットごとの固定構図とFITで生成します。字幕・連続追跡は含みません。",
			resultTitle: "縦型動画の生成結果",
			resultHelp:
				"完成した映像を再生し、ダウンロードできます。区間や構図は編集画面で調整できます。",
			waiting: "書き出しを待っています。",
			manualResult:
				"このプロジェクトには自動生成時の希望尺が記録されていません。",
			retry: "MP4生成を再試行",
			download: "MP4をダウンロード",
			edit: "編集する",
			requestedDuration: "希望 {seconds}秒",
			actualDuration: "出力 {seconds}秒",
			unknownRetry:
				"受付結果を確認できませんでした。同じ入力で再試行すると、同じリクエストを確認します。",
			missingArtifact:
				"書き出しは完了しましたが、映像を取得できません。再読み込みしてください。",
			videoError:
				"映像を再生できません。ダウンロードするか、再読み込みしてください。",
		},
		generatedInspect: "生成済みのプレビューを見る",
		rangeToEdit: "編集する区間",
		liveTitle: "編集プレビュー",
		liveHelp:
			"編集中の映像を確認できます。Spaceで再生・停止、左右キーで1フレーム移動、Home/Endで先頭・末尾へ移動します。",
		livePlay: "編集を再生",
		livePause: "編集を一時停止",
		livePreviousFrame: "1フレーム戻る",
		liveNextFrame: "1フレーム進む",
		liveStart: "先頭へ",
		liveEnd: "末尾へ",
		liveLoop: "繰り返し再生",
		liveSpeed: "再生速度",
		liveMute: "プレビューを消音",
		liveUnmute: "プレビューの音声を有効にする",
		liveClipMuted: "この区間は無音です。",
		liveLoading: "編集用素材を読み込んでいます…",
		liveBuffering: "映像の準備を待っています…",
		liveUnavailable: "編集用素材を準備すると編集内容を再生できます。",
		liveError: "再生できませんでした。もう一度お試しください。",
		liveRetry: "再生をやり直す",
		livePosition: "{time} / {duration}・{frame}フレーム",
		liveBlocked: "編集中の操作を確定するか取り消してから再生してください。",
		sourceInspect: "元映像とAISAの構図を確認",
		sourceHelp:
			"元映像では確認位置と切り出し枠を確認できます。編集プレビューには区間と構図を反映した映像を表示します。",
		selectedRange: "編集対象: 区間{number}",
		cursorRange: "再生位置: 区間{number}",
		splitAtCursor: "再生位置で分割",
		removeSelected: "選択区間を削除",
		moveSelectedEarlier: "選択区間を前へ",
		moveSelectedLater: "選択区間を後ろへ",
		selectionHelp:
			"区間を選ぶと両端を調整できます。分割は再生位置、移動・削除は選択した区間に適用します。",
		generatedPreviewStale:
			"この生成済みプレビューには現在の編集が反映されていません。確認済みの版を保存して再生成すると更新されます。",
		errors: {
			nativePrerequisites:
				"{component}を利用できません。設定の「クリップ編集」で診断結果を確認してください。",
			hlsUnsupported:
				"このHLS形式は編集用素材に変換できません。MP4出力、または別のコンテンツを選んでください。",
			hlsLimit:
				"このHLS素材は編集用の読取り上限を超えています。MP4出力、または短いコンテンツを選んでください。",
			clipUnavailable:
				"クリップ編集サービスを利用できません。設定の接続状態を確認するか、管理者へお問い合わせください。",
			signIn: "ログインし直してから、もう一度操作してください。",
			permission:
				"この操作を行う権限がありません。管理者へお問い合わせください。",
			sourceChanged:
				"元ファイルが変更されています。新しい編集用素材を準備してください。",
			sourceLarge:
				"元ファイルが編集用の上限サイズを超えています。小さいファイルを選んでください。",
			timeout: "処理時間の上限を超えました。区間を短くして再度お試しください。",
			mediaNotReady: "編集用素材の準備完了をお待ちください。",
			mediaUnverified: "素材の版を確認してから続けてください。",
			sourceMissing:
				"元ファイルを利用できなくなりました。別のファイルを選んでください。",
			sourceDenied: "現在のストレージ権限では元ファイルを読み込めません。",
			unsupportedMedia:
				"映像の形式を確認できませんでした。設定を確認して再試行してください。",
			unsupportedRenderMedia:
				"生成処理で映像の形式を確認できませんでした。素材と出力設定を確認してください。",
			unsupportedPreparationMedia:
				"映像の形式が原因で素材を準備できませんでした。対応形式を確認して再試行するか、別の出力を選んでください。",
			sourceRead:
				"元ファイルを読み込めませんでした。ストレージの接続を確認して再度お試しください。",
			outputUnsupported:
				"この接続先には出力を書き込めません。別の出力フォルダーを選んでください。",
			watchedInput: "監視対象の入力フォルダー以外を出力先に選んでください。",
			variant:
				"横型と縦型を切り替える場合は別のプロジェクトを作成してください。",
			unconfirmed:
				"ファイルを生成する前に、提案された構図を確認して確定してください。",
			subjectProtectionLimit:
				"現在の構図を保つための区間数が上限を超えています。クリップ数や構図の変化を減らしてから保存してください。",
			requestKey:
				"この要求を再送できませんでした。生成履歴を更新してから再度お試しください。",
			mapping: "素材の版と時刻の対応が一致していません。",
		},
		title: "クリップ編集",
		open: "クリップを編集",
		projects: "編集プロジェクト",
		clipDrafts: "クリップ案",
		clips: "クリップ",
		clipDraftCount: "クリップ案 {count}件",
		createAnotherClip: "別のクリップを作成",
		noClipDrafts: "クリップ案はまだありません。",
		clipDraftsLoadFailed: "クリップ案を読み込めませんでした。",
		clipDraftPages: "クリップ案のページ",
		draftOnly: "下書き",
		earlierExport: "以前の版",
		watchExport: "生成した動画を見る",
		exportSettings: {
			title: "編集設定",
			resolution: "解像度",
			frameRate: "フレームレート",
			length: "尺",
			captions: "字幕",
			addedAudioTracks: "追加の音声トラック",
			source: "素材 {number}",
			secondsRange: "{from}–{to} 秒",
			muted: "ミュート",
			unavailable: "この書き出しの編集設定は利用できません。",
			reedit: "再編集",
			preparing: "編集を開いています…",
			reeditTitleSuffix: "（再編集）",
			reeditUnavailable: "再編集には編集サービスが必要です。",
			reeditStorageUnavailable: "このタブに再編集の情報を保存できません。",
			originalEdit: "元の編集を開く",
		},
		downloadClip: "MP4をダウンロード",
		originalContent: "元コンテンツ",
		prepare: "編集用素材を準備",
		prepareHelp:
			"既存の出力ファイルと、保存先の別フォルダーを選びます。原本は変更しません。",
		support:
			"回転なしのSDR映像（H.264／8bit HEVC、MP4・MOV）に対応します。固定24／25／29.97／30fpsの素材を正方画素・30fpsに変換します。非正方画素は表示比率を保てる場合に対応します。",
		file: "元ファイル",
		output: "出力フォルダー",
		chooseOutput: "出力フォルダーを選択",
		noFiles:
			"利用できるファイル参照がありません。先にH.264のMP4出力を追加してください。",
		mediaVersions: "編集用素材",
		noMedia: "編集用素材を準備してからプロジェクトを作成します。",
		projectTitle: "プロジェクト名",
		variant: "形式",
		portrait: "縦型 9:16",
		landscape: "横型 16:9",
		analysis: "シーン解析（任意）",
		noAnalysis: "解析を使わず手動で編集",
		create: "プロジェクトを作成",
		noProjects: "編集プロジェクトはまだありません。",
		backContent: "作品へ戻る",
		backProjects: "編集プロジェクトへ戻る",
		loading: "編集データを読み込んでいます…",
		refresh: "更新",
		failed: "操作に失敗しました。再度お試しください。",
		readOnly:
			"このプロジェクトを閲覧できます。編集と映像生成にはOperator権限が必要です。",
		source: "元映像",
		preview: "出力プレビュー",
		previewHelp:
			"確定版を保存してからプレビューを生成します。プレビューと書き出しには同じ処理定義を使います。",
		noSource: "編集用素材をまだ再生できません。",
		saveDraft: "下書きを保存",
		saveRevision: "確認済みの版を保存",
		saved: "下書きは保存済みです",
		unsaved: "未保存の変更があります",
		reload: "保存済みの版を読み直す",
		conflict:
			"別の編集者がこのプロジェクトを保存しました。手元の変更は残っています。保存済みの版を読み直すか、変更内容を控えてから再度保存してください。",
		add: "区間を追加",
		range: "区間 {number}",
		in: "開始（秒）",
		out: "終了（秒）",
		applyRange: "区間を適用",
		resetRange: "区間の変更を戻す",
		splitAt: "分割するフレーム位置",
		split: "区間を分割",
		guide:
			"枠は確認位置の構図のガイドです。編集全体は生成したプレビューで確認できます。",
		undo: "元に戻す",
		redo: "やり直す",
		rangeHelp:
			"数値入力で区間を変更すると構図を全体表示に戻します。境界は30fps単位に切り下げます。保存前に区間を適用してください。",
		rangeInvalid: "素材の長さに収まる、長さが正の区間を指定してください。",
		rangePending: "変更した区間を適用するか元に戻してから保存してください。",
		moveUp: "区間を上へ移動",
		moveDown: "区間を下へ移動",
		remove: "区間を削除",
		audio: "音声",
		sourceAudio: "元の音声",
		mute: "無音",
		framing: "構図",
		segment: "構図の区間",
		fit: "余白を付けて全体表示",
		crop: "固定位置で切り出し",
		centerX: "横方向の中心（%）",
		centerY: "縦方向の中心（%）",
		cropZoom: "切り出しの拡大率",
		cropZoomHelp: "この構图区間の位置と大きさを調整します。",
		shotProposal: "未調整の区間にショット構図を提案",
		coordinateConfirm:
			"解析とこの素材の時間軸・表示方向が一致することを確認しました。",
		proposalNotice:
			"手動調整・確認済みの構図は保ちます。被写体の囲み座標がある場合は、その位置・大きさからショットごとの固定構図を提案します。連続追跡ではないため、映像で各構図を確認してください。",
		confirmProposals: "提案された区間と構図を元映像で確認しました。",
		timeline: "出力タイムライン",
		timelineCursor: "出力 {time}・{frame}フレーム",
		timelineZoom: "タイムラインの拡大率",
		timelineTrack: "映像の区間",
		timelineSelect: "区間 {number} を選択",
		timelineTrimIn: "区間 {number} の開始を調整",
		timelineTrimOut: "区間 {number} の終了を調整",
		timelineSeek: "タイムラインの位置（フレーム）",
		timelineHelp:
			"位置を選ぶと編集プレビューを確認できます。選択区間の両端をドラッグして長さを調整します。矢印キーは1フレーム、Shift併用は10フレーム、Home/Endは調整可能な端へ移動します。Escapeでドラッグを取り消します。時刻は分:秒:フレーム（30fps）です。既存の構図を保持し、伸ばした部分は全体表示にします。",
		timelineTrimError:
			"この区間調整を適用できません。素材の範囲と構図区間数の上限を確認してください。",
		duration: "{seconds}秒・{frames}フレーム",
		maximum: "1回の編集は20区間・180秒以内です。",
		invalidDocument: "保存前に区間・構図・出力の長さを確認してください。",
		framingLimit:
			"構図の区間は合計 {limit} 個までです。区間を減らしてから操作してください。編集中の内容は保持しています。",
		candidates: "シーン候補",
		query: "シーンを探す",
		find: "候補を検索",
		candidateHelp:
			"候補はシーンの説明を再利用した提案です。ハイライトとしての適切さは確認してください。",
		emptyCandidates:
			"一致する候補がありません。シーンを選ぶか手動で区間を指定してください。",
		addCandidate: "候補を追加",
		budget:
			"この候補は残りの出力時間を超えています。手動で短い区間を指定してください。",
		analysisUnverified: "解析と素材の対応を確認してください。",
		previewAction: "プレビューを生成",
		export: "MP4を書き出し",
		renders: "生成履歴",
		noRenders: "生成済みファイルはまだありません。",
		revisionNeeded: "ファイルを生成するには確認済みの版を保存してください。",
		cancel: "取消を要求",
		derived: "派生映像を開く",
		processing: "処理中",
		states: {
			PENDING: "待機中",
			QUEUED: "実行待ち",
			PREPARING: "素材を準備中",
			READY: "準備済み",
			RUNNING: "処理中",
			RENDERING: "映像を生成中",
			VALIDATING: "出力を確認中",
			SUCCEEDED: "生成済み",
			ERROR: "失敗",
			FAILED: "失敗",
			CANCEL_REQUESTED: "取消を要求済み",
			CANCELED: "取消済み",
		},
	},
	aisaLive: {
		viewTabs: "解析の表示",
		verticalClips: "縦型クリップ",
		receivedMedia: "受信した映像 {start}〜{end}秒",
		openRecording: "録画へ",
		timelineLabel: "キーモーメントのタイムライン",
		timelineMomentLabel: "{time} · 重要度 {level} · {state}",
		timelineSelection: "選択したキーモーメント",
		timelinePlayable: "再生可能",
		timelineOutside: "録画に含まれません",
		timelineCatchingUp: "録画の反映待ち",
		timelineGap: "録画に欠落があります",
		timelineExpired: "再生期限切れ",
		timelineWindow: "再生可能 {start}〜{end}",
		timelineRecordingPending: "録画範囲を確認中…",
		timelineRecordingUnknown: "録画範囲を確認できません",
		momentsSummary: "{count}件",
		manifestsUnavailable:
			"この配信のマニフェスト情報を取得できていません。録画を取得できる場合は「キーモーメント」から再生できます。",
		unavailableTimeshift:
			"この解析を有効にした構成では、タイムシフトのリセットは未対応です。入力・出力の監視は引き続き利用できます。",
		unavailableAutoShutdown:
			"この構成では、自動停止設定の変更は未対応です。「チャンネルを停止」で配信と解析を一緒に終了してください。",
		unavailableRuntimeCap:
			"この構成では、実行時間の上限変更は未対応です。「チャンネルを停止」で配信と解析を一緒に終了してください。",
		unavailableCue:
			"この構成では、SCTE-35キューの挿入は未対応です。コンテンツ挿入は別途利用できます。",
		unavailableEsam:
			"この配信にはESAMシグナリングが設定されていません。コンテンツ挿入は別途利用できます。",
		unavailableVmaf:
			"この構成では、VMAFキャプチャは未対応です。heartbeatの監視値と配信履歴は引き続き確認できます。",
		unavailableLiveToVod:
			"この構成では、Live to VOD変換は未対応です。録画は「キーモーメント」から確認できます。",
		compatibleClipRequired:
			"現在の入力と形式が一致するMPEG-TSクリップを選択してください。この構成では、クリップの自動変換は未対応です。",
		scheduledStartUnavailable:
			"この構成では、開始の予約は未対応です。解析の終了後に「新しい配信を開始」を使ってください。停止とスレート挿入は予約できます。",
		selectedRunUnavailable: "指定した実行はこのチャンネルで確認できません。",
		channelId: "チャンネル ID",
		viewRunResults: "実行 #{n} の解析結果を表示",
		keyMomentDetection: "キーモーメント検出",
		featureDescription:
			"この配信の見どころを自動検出し、チャンネル詳細に表示します。",
		featureBadge: "キーモーメント解析あり",
		poweredBy: "AISA Live による解析",
		analysisDetails: "解析の詳細",
		featureWaiting: "配信を開始するとキーモーメントを検出します。",
		resultDescription: "検出した場面を録画から再生できます。",
		configureOutput: "録画・解析結果の保存先を設定",
		enableInLive: "キーモーメントを自動検出する",
		managedPreset: "プレビューの配信構成",
		managedGraphHelp:
			"現在の実装では専用のラダー、パッケージング、マニフェストを使用します。カスタムラダーや DRM は利用できません。無効にすると通常の設定に戻ります。",
		acceptManagedGraph: "このプレビュー対応の配信構成を使用する",
		managedGraphRequired:
			"カスタムのエンコード構成を置き換えるには、プレビュー対応の配信構成の使用を選択してください。",
		unsupportedSettings:
			"カスタムラダー、高度なエンコード設定、Nielsen、DVB 字幕、DRM、ミラー、アーカイブ、広告設定はプレビューで利用できません。続けるには明示的に解除してください。",
		clearUnsupportedSettings: "プレビュー非対応の設定を解除",
		previewUnavailable:
			"このサーバーではキーモーメント検出のプレビューが無効です。通常の配信を作成するには、この追加機能を無効にしてください。",
		supportedInputs: "プレビューで使える入力は RTMP と配信中の HLS です。",
		managedSchedule:
			"このプレビューは予約配信に対応していません。続けるには既存の予約を明示的に解除してください。",
		clearSchedule: "予約を解除",
		componentVersionsHint:
			"任意のサービスコンポーネントバージョンは解析の開始時に適用されます。",
		managedStartHint:
			"プレビュー対応の配信構成を使用します。通常の稼働保護設定は利用できません。",
		rtmpInputHint:
			"空欄なら RTMP 入力を自動作成します。既存の入力 ID を指定すると参照入力として使います。",
		previewPlay: "この場面を再生",
		previewPause: "一時停止",
		previewReplay: "この場面をもう一度再生",
		previewLoading: "動画を読み込み中…",
		previewUnavailableMedia: "この場面は録画の視聴可能範囲に含まれていません。",
		previewFailed: "録画を読み込めませんでした。",
		previewSeek: "この場面の再生位置",
		previewMute: "ミュート",
		previewUnmute: "ミュートを解除",
		previewThumbnail: "キーモーメントの映像",
		resultLanguage: "説明文の言語",
		japanese: "日本語",
		original: "原文（英語）",
		translationDerived:
			"日本語の説明はローカルで翻訳しています。Bitmovin の原文は保持しています。",
		translationModel: "ローカルモデル: {model}",
		translationPending: "未翻訳のため原文を表示しています。",
		translating: "ローカルモデルで翻訳中…",
		translationFailed: "翻訳を完了できませんでした。原文は確認できます。",
		translationUnavailable:
			"このサーバーにはローカル翻訳モデルが設定されていません。",
		translate: "未翻訳の説明を翻訳",
		clipsUnavailable: "縦型クリップを取得できません。",
		clipsEmpty: "縦型クリップはまだありません。",
		clipFailed: "生成失敗",
		clipPreparing: "生成中",
		clipExpired: "再生期限切れ",
		clipPlaybackUnavailable: "クリップを再生できません",
		clipPrevious: "前へ",
		clipNext: "次へ",
		clipDownload: "ダウンロード",
		clipRetry: "再生をやり直す",
		clipSource: "元の場面へ",
		clipSourceAt: "元の場面 {time}",
		importedRun: "取り込み済みの終了した配信",
		importedReadOnly:
			"終了した配信の履歴です。配信設定の変更や再開始はできません。",
		managedActionsHint:
			"この配信構成では、再起動、タイムシフトのリセット、広告挿入などの高度な操作は利用できません。",
		title: "AISA Live（プレビュー）",
		newAnalysis: "AISA 解析を作成",
		list: "AISA 解析一覧",
		normalLive: "通常の Live Encoding",
		sports:
			"キーモーメント検出のプレビューは、サッカー（football）・テニス・アメリカンフットボールが対象です。対象種目でも必ず検出されるとは限りません。",
		managed:
			"このプレビューでは、専用の Live Encoding と録画を使用します。カスタムラダー・DRM・ESAM 設定は引き継げません。",
		account: "Bitmovin アカウント",
		loadingAccounts: "Bitmovin アカウントを読み込んでいます…",
		noAccounts: "解析を作成する前に Bitmovin アカウントを追加してください。",
		addAccount: "Bitmovin アカウントの管理",
		name: "解析名",
		input: "入力",
		rtmp: "RTMP ストリーム",
		hls: "配信中の HLS",
		reference: "既存の RTMP / SRT / HLS 入力",
		streamKey: "ストリームキー",
		streamKeyHint: "半角英字 3〜20 文字。RTMP 入力では必須です。",
		hlsUrl: "配信中の HLS URL",
		hlsHint:
			"EXT-X-PROGRAM-DATE-TIME を持つ配信中の Live / EVENT プレイリストを指定してください。終了済み・VOD プレイリストは対象外です。",
		inputId: "Encoding の入力 ID",
		outputId: "Encoding の出力 ID",
		outputHint:
			"この Bitmovin アカウントの既存 Output を指定します。録画と解析結果は別のパスに保存します。",
		recordingPath: "録画の保存パス",
		analysisPath: "解析結果の保存パス",
		advanced: "詳細設定",
		region: "クラウドリージョン",
		encoderVersion: "エンコーダーバージョン",
		defaultHint: "空欄ではサービスの既定値を使います。",
		create: "解析を作成",
		creating: "作成しています…",
		createHint:
			"作成時にリソースを準備します。解析の開始は詳細画面で別途操作します。",
		invalidForm: "アカウント・入力・出力の設定を確認してください。",
		requestFailed: "リクエストを完了できませんでした。",
		createUncertain:
			"すでに作成されている可能性があります。再実行の前に解析一覧を更新してください。",
		loading: "解析を読み込んでいます…",
		refresh: "更新",
		noAnalyses: "このアカウントに AISA Live の解析はありません。",
		previous: "前へ",
		next: "次へ",
		analysisId: "解析 ID",
		encodingId: "エンコード ID",
		lifecycle: "解析の状態",
		start: "解析を開始",
		stop: "解析を停止",
		working: "リクエストを送信しています…",
		versions: "開始時のコンポーネント指定",
		esVersion: "Encoding Resource Service バージョン",
		aicaVersion: "AICA バージョン",
		actionUncertain:
			"処理が完了している可能性があります。再実行の前に解析の状態を更新してください。",
		checkState: "次の操作の前に解析の状態を確認",
		ingest: "配信の接続情報",
		ingestWaiting: "配信が開始すると接続情報を取得できます。",
		ingestHint: "接続先の表示だけでは、映像の受信は確認できません。",
		keyMoments: "キーモーメント",
		pending: "キーモーメントを待っています。",
		terminalNoResults: "利用できる解析結果はありません。",
		invalidResult: "最新の結果を採用できませんでした。",
		empty:
			"この結果にキーモーメントはありません。現在のプレビューはサッカー・テニス・アメリカンフットボールが対象で、すべてのイベントが検出されるわけではありません。",
		final: "最終結果",
		evolving: "結果は今後変わる可能性があります",
		awaitingFinal: "最終結果を待っています。",
		retained:
			"最新の更新を採用できませんでした。最後の有効な結果を表示しています。",
		pollFailed:
			"結果を更新できませんでした。取得済みの有効な結果がある場合は保持しています。",
		sequence: "結果の更新番号 {sequence}",
		coverage: "解析済み: {start}〜{end} 秒",
		importance: "重要度 {level}",
		range: "{start}〜{end} 秒 · ピーク {anchor} 秒",
		readOnly:
			"閲覧のみ可能です。解析の作成・開始・停止はオペレーターが操作できます。",
	},
	banding: {
		title: "バンディング検出",
		toggle: "エンコード後にバンディングを検出",
		hint: "CAMBI でエンコード映像の階調の縞を検出します。参照映像や VMAF モデルは不要です。スコアが高いほどバンディングが強いことを示します。",
		metric: "測定内容",
		only: "バンディングのみ（CAMBI）",
		combined: "VMAF + バンディング",
		cloudUnsupported:
			"バンディングにはローカル CPU またはローカル AUTO が必要です。実行先をローカルに変更してください。",
		autoHint:
			"AUTO は利用可能な NVIDIA CUDA または AMD Vulkan を試し、利用できなければローカル CPU を使用します。GPU の全フレームを公式 CPU CAMBI と照合し、判定には CPU 参照値を使います。",
		threshold: "CAMBI 上限（≤）",
		severity: "重要度",
		warn: "警告",
		fail: "失敗",
		gateHint:
			"CAMBI はレンディションごとに上限値で判定します。まずは警告の目安を 5 に設定し、映像を見ながら調整してください。",
		qcOnly: "QC のみ（配信出力を省略）",
		report: "バンディングレポート",
		noThreshold: "しきい値未設定 — スコアのみ",
		assessmentMissing: "全フレームの判定情報を取得できません",
		mean: "CAMBI 平均",
		max: "CAMBI ピーク",
		min: "CAMBI 最小",
		frames: "測定フレーム数",
		duration: "測定時間",
		seconds: "{value} 秒",
		plot: "表示時刻ごとの CAMBI",
		plotHint:
			"チャートはピークを保持して間引いています。該当区間は全測定フレームから求め、終了時刻は区間に含みません。",
		time: "表示時刻（秒）",
		ranges: "しきい値を超えた区間",
		start: "開始（秒）",
		end: "終了（秒・含まない）",
		noRanges: "設定した上限を超えるフレームはありません。",
		previewColumn: "映像確認",
		previewInterval: "{start}–{end} 秒を再生",
		previewTitle: "バンディング区間のプレビュー · {label}",
		previewClose: "区間プレビューを閉じる",
		previewReplay: "区間を最初から再生",
		previewPlay: "再生",
		previewPause: "一時停止",
		previewLoading: "測定対象の動画を読み込み中…",
		previewFailed:
			"動画を再生できません。削除・上書き、またはブラウザーが対応していない形式の可能性があります。",
		previewEnded: "区間の再生が終了しました",
		previewUnavailable:
			"測定した版の動画を再生できません。スコアと区間は引き続き確認できます。",
		previewTimingUnavailable:
			"ブラウザーで映像の表示時刻を確認できませんでした。動画フレームの通知に対応したブラウザーで開き直してください。",
		previewRangeUnavailable: "選択した区間の全体を動画で確認できません。",
		previewCaveat:
			"時刻を使った目視確認です。シークでは隣接フレームが表示される場合があります。再生によって測定スコアは変わりません。",
		previewTime: "再生位置（秒）",
		previewPrevious: "前の計測点",
		previewNext: "次の計測点",
		previewTiming: "{seconds}秒 · 表示時刻",
		compareMixedKinds:
			"VMAF レポート同士、または CAMBI 専用レポート同士を選択してください。",
		affected: "該当時間: {value} 秒",
		bounds: "設定した上限",
		cpu: "実際の実行方式: CPU · 公式 libvmaf CAMBI",
		cuda: "実際の実行方式: NVIDIA CUDA",
		vulkan: "実際の実行方式: AMD Vulkan",
		decision: "判定値: 公式 CPU 参照値 · 全フレームを測定",
		unknownExecution: "実行方式の記録を取得できません",
		autoNoGpu: "対応する GPU がないため、AUTO は CPU を使用しました。",
		autoNoRuntime:
			"GPU の実行環境を利用できないため、AUTO は CPU を使用しました。",
		running: "バンディングを測定中… {done} / {total} レンディション",
		unavailable: "この結果にはバンディングの測定情報がありません。",
	},
	liveProtection: {
		add: "追加",
		remove: "削除",

		encryption: "暗号化",
		encryptionHelp:
			"鍵は資格情報に保管します。マニフェストにも同じ暗号化方式を指定してください。HLSのCENCをFairPlayで再生するには、CBCとFairPlay情報が必要です。暗号化を追加すると、下の項目を選ばない限り平文出力は作成しません。",
		cmafHelp: "これらの暗号化方式にはfMP4を使用してください。",
		writeClear:
			"暗号化しない出力も作成する（保存先のフォルダーを分けてください）",
		copyToAll: "暗号化設定を対応するすべてのトラックにコピー",
		orphan: "削除されたトラックを参照する暗号化設定があります。",
		fallbackUnsupported:
			"Live Encodingでは代替リージョンを指定できません。チャンネルを作成するには、保存されている代替リージョンを解除してください。",
		clearFallbackRegions: "代替リージョンを解除",
		clear: "暗号化なし",
	},
	manifestDetail: {
		defaultHlsConflict:
			"Default HLSでは各レンディションに保存したプレイリスト名や音声グループを指定できません。該当する設定を削除するか、手動生成を使ってください。別の手動生成HLSで使う設定は残せます。",
		defaultHlsSelection:
			"Default HLSは先頭レンディションのエンコードを対象に、プレイリスト名や音声グループを生成します。出力先は映像・音声の保存先と同じフォルダーか、その親にしてください。../ で親のメディアを参照する場合は手動生成を使ってください。",
		publicVttUrl: "認証不要の公開URLのみ（署名・?・#は不可）",
		templateUnavailable:
			"マニフェストの詳細設定は、プランJSONかアプリから実行してください。Encoding TemplateのYAMLには書き出せません。",
		progressiveWebm: "単一のWebMファイル",
		title: "マニフェストの詳細設定",
		generation: "生成方法",
		manual: "設定したトラックから生成",
		default: "Default API（エンコード完了後）",
		add: "追加",
		remove: "削除",
		unset: "未指定",
		apiField: "API 項目 {name}",
		apiFields: "API 項目 {names}",
		addLabel: "ラベルを追加",
		addAccessibility: "アクセシビリティ記述子を追加",
		addAttribute: "属性を追加",
		addNamespace: "名前空間を追加",
		addTimingSource: "時刻の参照先を追加",
		addAudioGroup: "音声グループを追加",
		addMedia: "メディアを追加",
		addTag: "タグを追加",
		addXmlElement: "XML 要素を追加",
		addRepresentation: "Representation を追加",
		removeEntry: "{label}の {number} 番目を削除",
		namespaceUri: "名前空間 URI",
		periods: "Period の構成",
		periodNumber: "Period {number} の設定",
		addPeriod: "Period を追加",
		periodEncodings: "この Period に含めるエンコード",
		adaptationConditions: "Adaptation Set の抽出条件",
		conditionType: "条件の種類",
		singleCondition: "単一条件",
		allConditions: "すべての条件に一致（AND）",
		anyCondition: "いずれかの条件に一致（OR）",
		addCondition: "条件を追加",
		fields: {
			startSegmentNumber: "開始セグメント番号",
			endSegmentNumber: "終了セグメント番号",
			assocLanguage: "関連言語",
			characteristics: "トラックの特性",
			isDefault: "既定のトラック",
			autoselect: "プレイヤーによる自動選択",
			forced: "強制字幕",
			roles: "ロール",
			labels: "ラベル",
			value: "値",
			lang: "言語",
			id: "識別子",
			accessibilities: "アクセシビリティ記述子",
			schemeIdUri: "スキーム識別子 URI",
			customAttributes: "カスタム XML 属性",
			key: "属性名",
			positionMode: "挿入位置の指定方法",
			time: "時刻（秒）",
			segment: "セグメント番号",
			keyframeKey: "キーフレーム",
			data: "タグの内容",
			channelsAttributeForAudio: "音声の CHANNELS 属性",
			targetDurationRoundingMode: "目標セグメント長の丸め",
			dashEditionCompatibility: "DASH の互換バージョン",
			iso8601TimestampFormat: "ISO 8601 時刻の形式",
			minBufferTime: "最小バッファ時間（秒）",
			namespaces: "XML 名前空間",
			prefix: "接頭辞",
			uri: "プレイリスト URI",
			utcTimings: "UTC 時刻の参照先",
			audioMedia: "音声トラック",
			subtitleMedia: "字幕トラック",
			streams: "バリアントストリーム",
			forceFrameRateAttribute: "FRAME-RATE 属性を常に出力",
			forceVideoRangeAttribute: "VIDEO-RANGE 属性を常に出力",
			video: "映像グループ ID",
			audioGroups: "音声グループの選択",
			droppingMode: "除外する対象",
			groups: "音声グループ",
			name: "名前",
			priority: "優先度",
			additionalMedia: "追加メディア",
			type: "メディア種別",
			groupId: "メディアグループ ID",
			language: "言語",
			muxingKey: "Muxing 出力",
			drmKey: "DRM 構成",
			vttUrl: "WebVTT の URL",
			instreamId: "埋め込み字幕 ID",
			customTags: "プレイリストのタグ",
			mediaCustomTags: "メディアプレイリストのタグ",
			streamCustomTags: "マルチバリアントプレイリストのタグ",
			period: "Period 設定",
			start: "開始時刻（秒）",
			duration: "再生時間（秒）",
			customXmlElements: "カスタム XML 要素",
			videoAdaptationSet: "映像の Adaptation Set",
			audioAdaptationSet: "音声の Adaptation Set",
			subtitleAdaptationSet: "字幕の Adaptation Set",
			representations: "Representation 設定",
			mode: "SegmentTemplate の配置",
			startKeyframeKey: "開始キーフレーム",
			endKeyframeKey: "終了キーフレーム",
			dependencyMuxingKey: "依存先の Muxing",
			drmRepresentation: "DRM 保護付きの Representation を使用",
			contentProtection: "ContentProtection の配置",
			additionalRepresentations: "追加 Representation",
			spriteKey: "サムネイルのスプライト",
			attribute: "トラックの属性",
			operator: "比較演算子",
		},
		choices: {
			TIME: "時刻",
			SEGMENT: "セグメント番号",
			KEYFRAME: "キーフレーム",
			ALWAYS: "常に出力",
			STANDARD_CONFORM: "HLS の規格に従う",
			LEGACY: "従来の動作",
			NORMAL_ROUNDING: "最も近い秒に丸める",
			UPWARD_ROUNDING: "秒単位で切り上げ",
			LONG: "長形式",
			SHORT: "短形式",
			STREAM: "ストリームを除外",
			AUDIO: "音声を除外",
			VIDEO: "映像",
			CLOSED_CAPTIONS: "クローズドキャプション",
			VTT: "WebVTT 字幕",
			SPRITE: "サムネイルのスプライト",
			PROGRESSIVE_WEBM: "単一の WebM ファイル",
			TEMPLATE_REPRESENTATION: "Representation 単位",
			TEMPLATE_ADAPTATION_SET: "Adaptation Set 単位",
			REPRESENTATION: "Representation 単位",
			ADAPTATION_SET: "Adaptation Set 単位",
		},
	},
	liveOutputs: {
		destination: "\u51fa\u529b\u5148",
		access: "\u30a2\u30af\u30bb\u30b9\u6a29",
		addMirror: "複製先を追加",
		removeMirror: "複製先を削除",
		mirrorNumber: "複製先 {number}",
		addHls: "HLSマニフェストを追加",
		addDash: "DASHマニフェストを追加",
		removeHls: "HLSマニフェストを削除",
		removeDash: "DASHマニフェストを削除",
		manifestNumber: "{kind} {number}",
		manifestSettings: "{kind} マニフェストの設定",
		destinationHelp: "出力設定で指定した、映像と音声の保存先を選びます。",
		path: "出力パス",
		pathHelp: "選択した出力先で、マニフェストを保存するフォルダーです。",
		referenced:
			"この複製先を削除するには、ここに保存する録画やマニフェストの出力先を変更し、ここに書き込むDVB字幕トラックを削除してください。",
	},
	creationSubmission: {
		responseUnavailable:
			"作成結果を受信できませんでした。フォームを変更せずに再試行すると、同じジョブやチャンネルの結果を確認できます。",
		legacyReceiptUnavailable:
			"再試行の前に、VOD ジョブの一覧で前回の作成結果を確認してください。",
		sessionUnavailable:
			"セッションを確認できませんでした。このページを再読み込みしてからジョブやチャンネルを作成してください。",
		storageUnavailable:
			"安全に再試行するための情報をブラウザーに保存できませんでした。セッションストレージを有効にして再試行してください。新しいリクエストは送信していません。",
		pendingLimit:
			"このタブで作成したジョブやチャンネルに、結果を確認できていないものが多くあります。作成操作を再試行するか、一覧で結果を確認してから新しく作成してください。",
	},
	branding: {
		title: "表示名とアイコン",
		scope:
			"この組織の全ユーザーに表示するナビゲーションの名前とアイコンを変更します。保存すると反映されます。",
		name: "表示名",
		nameHint: "1〜64文字で入力してください。",
		icon: "アイコン",
		iconHint:
			"静止画の PNG・JPEG・WebP。256 KiB 以下、1024 × 1024 ピクセル以下。",
		preview: "プレビュー",
		removeIcon: "アイコンを削除",
		reset: "初期設定に戻す",
		loadFailed:
			"表示名とアイコンを取得できませんでした。再試行してから編集してください。",
		saveFailed:
			"保存できませんでした。入力内容は保持されています。もう一度保存してください。",
		saved: "保存しました。ナビゲーションに反映されました。",
		iconInvalid:
			"画像を読み込めませんでした。256 KiB 以下、1024 × 1024 ピクセル以下の静止画 PNG・JPEG・WebP を選んでください。",
		readOnly: "表示名とアイコンを変更できるのは管理者のみです。",
	},
	tenant: {
		organization: "組織",
		organizations: "組織管理",
		accessAudit: "アクセス履歴",
		accessCaption: "アクセス履歴と接続元IPの制限",
		organizationsCaption: "組織とメンバーのダッシュボード",
		name: "名前",
		slug: "ID",
		create: "組織を作成",
		save: "保存",
		saved: "保存しました",
		current: "現在の組織",
		ipPolicy: "アクセスを許可するIP",
		ipHelp:
			"IPアドレスまたはCIDR表記のアドレス範囲を、1行に1件入力します。空欄なら制限しません。管理者を含む組織メンバー全員に適用されます。設定を誤った場合は全体管理者が変更できます。",
		ipPlaceholder: "203.0.113.10\n2001:db8::/32",
		noHistory: "アクセス履歴はありません",
		historyHelp:
			"ページ訪問とAPIの変更操作を記録します。バックグラウンドの読み取り、管理者および代理閲覧は記録しません。判定はアクセス制限の結果で、処理の最終結果ではありません。",
		who: "アクセスしたユーザー",
		when: "日時",
		path: "ページ／API",
		ip: "接続元IP",
		decision: "アクセス判定",
		allowed: "許可",
		denied: "拒否",
		more: "さらに読み込む",
		viewAs: "メンバーとして閲覧",
		viewingAs: "{name} · {organization} を閲覧中",
		readOnly: "閲覧専用",
		exitViewAs: "代理閲覧を終了",
		member: "メンバー",
		password: "あなたのパスワード",
		view: "ダッシュボードを開く",
		noMembers: "有効なメンバーがいません",
		active: "有効",
		ownerOnly: "全体管理者のみ利用できます",
		redisMemory: "キューサービスのメモリ（インスタンス全体）",
		redisCapped: "使用中 {used}・上限 {limit}",
		redisUnlimited: "使用中 {used}・上限未設定",
		redisUnavailable: "サービスのメモリ使用量を取得できません。",
		usersRequired: "ユーザーアカウント方式で利用できます",
		loading: "読み込み中…",
	},
	ladder: {
		videoCopySource: "コピー元の映像設定",
		audioCopySource: "コピー元の音声設定",
		defaultSettings: "既定の設定から追加",
		copyHelp:
			"既存レンディションの設定をコピーできます。新規設定は「既定の設定から追加」を選択してください。",
	},
	theme: {
		label: "テーマ",
		neon: "Neon · ダーク",
		slate: "Slate · ダーク",
		paper: "Paper · ライト",
		dimmed: "Dimmed · ダーク",
		"solarized-dark": "Solarized · ダーク",
		"solarized-light": "Solarized · ライト",
		"high-contrast": "高コントラスト · ダーク",
		system: "システムに合わせる",
		hint: "このブラウザーに保存されます。",
	},
	vodFlow: {
		av1BitrateHint:
			"AV1 の目標ビットレートを指定する場合は bps で入力してください。CRF は指定できません。",
		switchTitle: "作成するものを変更しますか？",
		switchExplanation:
			"この作成方法の設定は切り替えて戻ったときも残ります。ジョブ名、アカウント、リージョン、エンコーダーバージョン、入力ファイルを引き継ぎます。",
		switchConfirm: "切り替える",
		audioTemplateUnavailable:
			"検査済みの入力と音声トラックを保持するには、プラン JSON を書き出してください。",
		exportAudio: "音声のみ書き出す",
		returnVideo: "映像ファイルに戻る",
		audioFileFormat: "音声ファイル形式",
		convertMp3: "MP3",
		packedAudio: "Packed Audio（AACセグメント）",
		segmentedRaw: "Segmented RAW（AAC）",
		segmentedRawNaming:
			"ファイル名に %number% を含めます。既定値は audio_%number%.aac です。",
		packedAudioNaming: "セグメント名の詳細設定",
		convertPcm: "PCM WAV に変換",
		copyAudio: "元の音声をそのままコピー",
		audioTrack: "音声トラック",
		audioRate: "サンプリング周波数（Hz）",
		audioChannels: "チャンネル",
		sampleFormat: "サンプル形式",
		audioContainer: "音声コンテナ",
		audioFilename: "音声ファイル名",
		inspectAudio: "入力の音声トラックを検査",
		chooseAudioTrack: "音声トラックを選択",
		audioNeedsStorage:
			"入力に、バージョンが有効な S3 または GCS のオブジェクトを選択してください。",
		audioInspectionFailed:
			"入力を確認できませんでした。オブジェクトのバージョンを確認し、再度検査してください。",
		audioNoTracks:
			"対応する AAC または PCM の音声トラックが見つかりませんでした。",
		label: "作成するもの",
		streaming: "配信用にパッケージする",
		file: "ファイルを書き出す",
		streamingHint:
			"プレイヤーで再生するための、ラダーと HLS / DASH マニフェストを作成します。",
		fileHint:
			"編集や納品に使う、音声入りの MP4 などのファイルを書き出します。マニフェストは作成しません。",
		preferenceLabel: "新規 VOD の作成フロー",
		preferenceHint:
			"VOD ジョブの作成画面を開いたときのフローです。このブラウザーに保存され、作成画面で切り替えたときにも変わります。",
		stepFormat: "出力形式",
		stepDestination: "保存先",
		showAll: "すべての設定を表示",
		backToSimple: "シンプル表示に戻す",
		simpleBlocked: "シンプル表示にない設定が使われています：{steps}",
		files: "出力ファイル",
		addFile: "ファイルを追加",
		fileN: "ファイル {n}",
		removeFileN: "ファイル {n} を削除",
		container: "コンテナ",
		unmeasuredContainer:
			"このコンテナとコーデックの組み合わせは、初回の出力で再生を確認してください。",
		fileName: "ファイル名",
		fileNameRequired: "ファイル名を入力してください。",
		sameFileName:
			"同じ名前のファイルがほかにあり、一方がもう一方を上書きします。",
		sameSettings:
			"高さとコーデックが同じで、ビットレートも kbps 単位に丸めると同じになるファイルがほかにあります。この画面で作る 2 つのファイルは、この 3 つのいずれかが違っている必要があります。どちらかのファイルで変更してください。",
		sourceHeight: "ソースと同じ",
		bitrateOrCrf:
			"ビットレートを入力するか、詳細設定で CRF を指定してください。",
		bitrateRequired: "ビットレートを入力してください。",
		hevcV2WholeJob:
			"すべてのファイルで HEVCv2 を選び、「エンコーディング」で HEVCv2 を有効にしてください。",
		oneModeForCodecs:
			"ファイルごとに映像コーデックが異なります。ジョブは 1 つのエンコーディングモードで実行されるため、すべてのファイルで「(既定)」以外の同じモードを選んでください。そろえないとジョブは拒否されます。",
		hevcV2NeedsHeight: "HEVCv2 では高さの指定が必要です。入力してください。",
		hevcV2NeedsBitrate:
			"HEVCv2 ではビットレートの指定が必要です。入力してください。",
		bcfOverrideAlone:
			"HEVCv2 の映像がありません。ジョブを開始するには、すべての映像に HEVCv2 を選ぶか、BCF オーバーライドをオフにしてください。",
		unverifiedCodec:
			"コンテナの規格上は入れられるコーデックですが、Bitmovin の資料にこの組み合わせの記載は見つかっていません。ジョブが拒否されることがあります。最初に書き出されたファイルを確認してください。",
		unverifiedDolbyVision:
			"Bitmovin の資料が Dolby Vision の出力先として挙げているのは MP4 で、このコンテナは挙がっていません。ジョブが拒否されるか、ファイルに Dolby Vision の情報が入らないことがあります。最初に書き出されたファイルを確認してください。",
		videoSource: "映像ソース",
		includeAudio: "音声を入れる",
		audioCodec: "音声コーデック",
		audioBitrate: "音声ビットレート (bps)",
		codecNotHeld: "{container} にはこのコーデックを入れられません。",
		sampleRateRequired: "サンプリング周波数を入力してください。",
		atmosStreamForAtmos:
			"これは Dolby Atmos のストリームで、読めるのは Dolby Atmos のトラックだけです。別のソースを選んでください。このままではジョブは拒否されます。",
		atmosNeedsSource:
			"Dolby Atmos は Dolby Atmos のストリームからエンコードします。「ソース」で Dolby Atmos のストリームを追加し、このファイルの音声ソースに選んでください。",
		visionStreamForVideo:
			"これは Dolby Vision のストリームで、読めるのは H.264、H.265、AV1 の映像だけです。別のソースを選んでください。このままではジョブは拒否されます。",
		sourceNotForVideo:
			"このストリームからファイルの映像は作れません。別のソースを選んでください。このままではジョブは拒否されます。",
		sourceNotForAudio:
			"このストリームからファイルの音声は作れません。別のソースを選んでください。このままではジョブは拒否されます。",
		sourceUnusedWithSequence:
			"入力シーケンスを使っている間は使われません。すべてのファイルは「ソース」のシーケンスから書き出されます。",
		sequenceWithoutAudio:
			"「ソース」の入力シーケンスに音声がないため、このファイルは音声なしで書き出されます。シーケンスで音声を有効にして音声クリップを置くか、通常の入力に戻してください。",
		av1DolbyVision:
			"Dolby Vision の AV1 は fMP4 にだけ書き出せます。この画面のファイルには入れられません。下の詳細設定で別のダイナミックレンジを選んでください。このままではジョブは拒否されます。",
		dolbyVisionAudio:
			"Bitmovin の規則では、Dolby Vision の映像と同じファイルに入れられる音声は AAC と Dolby Atmos だけです。ジョブが拒否されることがあります。最初に書き出されるファイルを確認するか、AAC を使ってください。",
		av1WebmAudio:
			"Bitmovin のリリースノートには、AV1 の映像を入れた WebM ファイルにはほかのストリームを入れられないとあり、これを改める記載は見つかっていません。ジョブが拒否されることがあります。確実に書き出すには、このファイルの音声を外すか、MP4 を使ってください。",
		noAudio: "このファイルは音声トラックなしで書き出します。",
		audioSource: "音声ソース",
		folderHelp:
			"ファイルはこのフォルダーの直下に書き出されます。ジョブ名のサブフォルダーは作成しません。",
		reviewWrites: "このジョブが書き出すもの",
		reviewAlsoMirrored:
			"ファイルと測定用のコピーは、追加の保存先（{count} 件）にも書き出されます。",
		reviewNotMirrored:
			"AI シーン解析の結果と Kantar のレポートは、この保存先にだけ書き出されます。",
		reviewAnalysis: "AI シーン解析の結果",
		reviewQcMirrors: "品質測定用のコピー（フォルダー）",
		reviewKantarReport: "Kantar のレポート（フォルダー）",
		reviewMeasureOnly:
			"「{option}」が有効なため、このジョブは各ファイルの映像を測定するだけで、ファイルは書き出しません。",
		blockerEncodings: "ソース（複数エンコーディングの分割）",
		blockerPerTitle: "エンコーディング（Per-Title の設定）",
		blockerQualityGate:
			"エンコーディング（マニフェスト生成を保留する QC ゲート）",
		blockerGateTargets:
			"エンコーディング（対象レンディションを選んだ QC ゲートのルール）",
		qcGateHint:
			"VMAF と PSNR はファイルごと、または対象全体の平均で判定します。バンディングはファイルごとに判定します。Failure の場合は結果をジョブに記録して通知し、書き出しを続けます。",
		bandingGateHint:
			"CAMBI はファイルごとに上限値で判定します。まずは警告の目安を 5 に設定し、映像を見ながら調整してください。",
		qcMirrorFolderHelp:
			"保存先フォルダーからの相対パスです。コピーはその中の qc/ に書き込まれます。空欄にすると、保存先フォルダーの直下の qc/ に書き込まれます。コピーの名前はジョブ名ではなく、ファイルの映像設定から決まります（例：v1080.mp4）。同じ保存先フォルダーに書き出すジョブが複数ある場合は、ジョブごとにフォルダーを分けてください。",
		relativeToDestination: "保存先フォルダーからの相対パス",
		kantarHelp:
			"聞こえない Kantar ウォーターマークを、ファイルの音声に埋め込みます。ファイルに音声が入っていないジョブには埋め込む対象がないため、拒否されます。設定はジョブ全体に 1 つです。Kantar サービスのログイン情報とパスワードは「設定 → 認証情報」の「Kantar 音声ウォーターマーク」で暗号化して保存します。プランには認証情報の参照先だけが保存され、ログイン情報自体は含まれません。",
		kantarReportPathHelp:
			"保存先フォルダーからの相対パス：Kantar の処理レポートが書き込まれる場所です",
		kantarReportPrivateHelp:
			"処理レポートは運用データなので、ファイルが公開設定でも通常は PRIVATE で書き込まれます。チェックを外すと、ファイルと同じ公開 / 非公開設定になります。",
		encodingModeFromFiles: "各ファイルのモード・プリセットを使用",
		encodingModeFromFilesHint:
			"モードまたはプリセットは「出力形式」でファイルごとに設定します。重複を避けるため、ジョブ全体のモードは送信しません。",
		kantarNeedsAudio:
			"音声の入ったファイルがありません。「出力形式」で、いずれかのファイルの「音声を入れる」を有効にしてください。音声がないジョブは拒否されます（Kantar は音声にウォーターマークを入れます）。",
		qcHelp:
			"ファイルごとに、その映像を測定するためのコピー（MP4。VP9 のファイルは WebM）を、測定用コピーのフォルダーの qc/ に作成します。エンコードが FINISHED になった後、libvmaf で元映像と自動的に比較します。レポートは VMAF ラボ (/qc) に表示されます。",
		vmafOnly: "VMAF のみ（ファイルを書き出さない）",
		qcOnly: "QC のみ（ファイルを書き出さない）",
		measureOnlyHelp:
			"測定に使うコピーだけを書き出します。コピーはファイルごとに 1 つ（MP4。VP9 のファイルは WebM）で、測定用コピーのフォルダーの qc/ に置かれます。「出力形式」で設定したファイルは書き出されず、音声も入りません。ファイルを残さずに品質を測定するための設定です。",
		measureOnlyFormatNote:
			"「{option}」が有効です（エンコーディング → 品質管理）。このジョブが書き出すのは測定用のコピーだけで、書き出し先は「確認」に表示されます。下のファイルは書き出されず、音声も入りません。",
	},
	shell: {
		skipToContent: "本文へ移動",
		resizeNavigation: "メニューの表示幅を変更",
		resizeNavigationHint:
			"左にドラッグするとメニューを隠せます。キーボードでは左右キーまたは Enter で切り替えます。",
		showNavigation: "メニューを表示",
	},
	autoShutdownUpdate: {
		title: "エンコーダーの自動停止",
		inputLoss: "入力断から停止まで（秒）",
		runtime: "更新後に停止するまで（分）",
		firstInput: "最初の入力を待つ時間（分）",
		disabled: "無効",
		emptyDisabled: "空欄にすると、このタイマーを解除します。",
		recordedHint:
			"この配信で最後に記録された設定です。ほかのツールで変更した内容は反映されない場合があります。更新すると3項目すべてを置き換えます。次回の配信を開始するときの設定は変わりません。",
		timingHint:
			"停止までの時間は、エンコーダーが更新を受け付けた時点から数え直します。入力断の時間は最後にデータを受信した時点から数えます。最初の入力を待つ設定は、すでに入力が接続済みなら働きません。",
		limitHint:
			"組織に設定されたLiveの最大実行時間は引き続き適用されます。自動停止まで残り10秒以内の場合、更新が拒否されることがあります。",
		replaceHint:
			"3項目をすべて確認してください。空欄のタイマーは解除されます。すべて空欄にすると、エンコーダーの自動停止タイマーをすべて解除します。",
		review: "変更内容を確認",
		reviewDelivery: "内容を確認して再送",
		unrecorded:
			"この変更の送信記録は見つかりませんでした。変更内容をもう一度確認してから再送できます。",
		reviewTitle: "自動停止設定の変更",
		apply: "この配信に適用",
		disarmAll: "3つのタイマーをすべて解除",
		invalid:
			"整数を入力してください。入力断は30秒以上、ほかの2項目は5分以上です。解除する項目は空欄にします。",
		queued:
			"更新を受け付けました。エンコーダーへの適用はまだ確認できていません。処理中のまま変わらない場合は、状態を再読み込みしてください。",
		applied: "エンコーダーが更新を受け付けました。",
		unknown:
			"更新が適用されたか確認できません。再送すると停止までの時間が数え直されるおそれがあるため、状態の確認が必要です。配信の停止は引き続き操作できます。",
		resolved:
			"前の操作は解決済みです。再び更新するときは、すべての設定を確認してください。",
		failed:
			"更新の適用を確認できませんでした。再操作の前に状態を再読み込みしてください。",
		unavailable:
			"記録された自動停止設定を読み取れません。更新前に再読み込みしてください。",
		loadFailed: "自動停止設定を読み込めませんでした。",
		reload: "設定と状態を再読み込み",
		scheduled:
			"エンコーダーの停止予定: {at}。入力断により、これより早く停止する場合があります。",
	},
	rtmpUpdate: {
		title: "RTMP 取り込みポイント",
		include: "更新対象に含める",
		includePoint: "{name}（ポイント {n}）を更新対象に含める",
		apply: "選択したポイントを適用",
		hint: "選択した取り込みポイントを適用後、必要に応じて送信元を再接続し、入力状態を確認してください。",
		queued: "更新をキューに登録しました",
		failed: "RTMP 更新を登録できませんでした",
	},
	moqPlayback: {
		continuousVideo: "映像の連続観測",
		continuousCanvas: "Canvas の連続変化",
		awaitingProgress: "映像の更新を待機中",
		targetReached: "観測目標に到達",
		continuityHelp:
			"この画面で映像フレームの進行または Canvas の画像変化を観測します。直近 1 秒に更新がなければ未計測となります。{gap} 秒以上の途切れ、一時停止、画面の非表示で連続時間をリセットします。",
		longestSpan: "今回の最長連続時間",
		interruptions: "連続観測の中断回数",
		encoderAlpn: "エンコーダー側の ALPN 交渉結果",
		relayObjects: "リレーの転送オブジェクト数",
		endpointDraft: "リレー URL のドラフト",
		draftMismatch:
			"設定したドラフトと Cloudflare の再生用 URL が一致しません。",
		clientPlaybackTime: "ブラウザー時計",
		archivedClientPlaybackTime: "再生時刻（推定）",
		archiveClockBasis:
			"録画開始時刻と再生位置から推定。旧録画では最初のフレームの観測時刻が基準です。",
		title: "MoQ再生",
		viewerMetrics: "プレイヤー",
		noLiveSamples: "再生すると観測値が表示されます",
		playerDetails: "再生の詳細",
		play: "再生",
		stop: "停止",
		idle: "未再生",
		loading: "読み込み中",
		waiting: "映像を待機中",
		frames: "再生中",
		stopped: "停止済み",
		unavailable: "MoQ再生を利用できません",
		failed: "MoQ再生に失敗しました",
		stopping: "停止処理中",
		cleanupPending: "前のプレイヤーの終了を確認できません",
		statistics: "映像統計",
		configuration: "設定",
		moreMeasurements: "その他の計測値",
		moreObservations: "その他の観測情報",
		encoderCorrelation: "Encoder の Push / Heartbeat",
		correlationUnavailable: "指定された実行または UTC 範囲を確認できません。",
		correlationWindow:
			"UTC 範囲 · Push 受信時刻／Poll 観測時刻（読み込み済みの行）",
		correlationEmpty: "この UTC 範囲に読み込み済みのサンプルはありません。",
		correlationNoMatchedEvents:
			"読み込み済みのイベントに、指定 UTC 範囲へ対応付けられるものはありません。",
		correlationExport: "実行全体の JSON を保存",
		fps: "映像FPS",
		renderingSource: "描画元",
		renderingVideo: "video 要素",
		renderingCanvas: "Canvas（映像のみのキャプチャー）",
		canvasUpdates: "Canvas 描画更新",
		canvasMeasurement:
			"Player Web X の Canvas で観測した画像の変化を毎秒集計します。送信元の FPS が一定でも、静止画では更新回数が少なくなります。",
		frameHistory: "フレーム観測値",
		frameHistoryMeasurement:
			"video 要素ではブラウザーが報告する描画フレーム数、Canvas では観測した画像の変化を毎秒に換算します。古い観測値には描画元が記録されていない場合があります。",
		resolution: "解像度",
		dropped: "ドロップフレーム",
		buffer: "バッファ",
		bufferPlayer: "Playerバッファ",
		bufferVideo: "映像要素のバッファ",
		startup: "起動時間（初回フレーム）",
		decoded: "復号フレーム",
		presented: "描画フレーム",
		totalFrames: "映像フレーム総数",
		latency: "映像遅延（時刻コード）",
		unmeasured: "未計測",
		latencyMethod:
			"Player Web X が映像内の対応時刻コードから遅延を推定します。ブラウザー時計やバッファ量から配信経路全体の遅延は計測できません。",
		draft: "設定draft",
		namespace: "設定namespace",
		catalog: "catalogトラック",
		liveClockBasis:
			"この端末の現在時刻（UTC）です。映像が止まっても進みます。映像遅延の推定には映像内の対応時刻コードが必要です。",
		targetSummary: "目標バッファ {value} ms",
		targetHelp:
			"候補を選ぶかミリ秒で入力し、適用します。値を下げると再生が途切れやすくなります。実際のバッファは秒単位で表示し、映像遅延は別に計測します。",
		qualityHelp:
			"この再生セッションで配信されている映像トラックを選びます。選択欄には Player Web X が報告する現在のトラックを表示します。",
		copyHistory: "配信回の履歴リンクをコピー",
		sessionHelp:
			"再生開始時刻（UTC）を選ぶと、録画とプレイヤーのグラフが切り替わります。エンコーダーの値は配信回全体が対象です。",
		scope: "保存上限　観測 {minutes} 分・録画 {seconds} 秒",
		savedSamples: "観測値 {count} 件",
		captureOnly: "録画開始済み・保存結果は不明",
		archivePlaybackFailed: "保存された録画を再生できませんでした",
		retry: "再試行",
		settings: "再生設定",
		targetBuffer: "目標バッファ (ms)",
		applySetting: "適用",
		volume: "音量",
		videoQuality: "画質",
		chooseQuality: "画質を選択",
		invalidTargetBuffer: "バッファは0以上の整数で指定してください。",
		settingFailed: "再生設定を適用できませんでした。",
		currentQuality: "選択中の画質",
		availableQualities: "利用可能な画質",
		openPlayer: "Playerを開く",
		backToChannel: "Liveに戻る",
		relayConfigured: "Cloudflare Relay（設定値）",
		relayClaims:
			"リレー ID・有効期限・権限はトークンに記載された値で、検証前です。",
		relayOrigin: "リレーの接続先",
		relayId: "リレー ID",
		relayExpiry: "設定トークンの有効期限",
		relayOperations: "トークンの設定権限",
		savedHistory: "MoQ観測履歴",
		historyFailed: "観測履歴を取得できませんでした",
		noHistory: "再生の観測履歴なし",
		observationSession: "観測セッション",
		browserSource: "ブラウザー観測 · Player Web X / MoQ",
		historyClock:
			"ブラウザー時刻 UTC · 開始時刻＋経過時間。時計間にずれがある場合があります。",
		bufferHistory: "再生バッファ",
		bufferMeasurement:
			"Player Web X が報告するバッファ量を優先します。video 要素で再生する場合は、ブラウザーが示す再生位置より先のバッファ秒数も使います。古い観測値には取得元が記録されていない場合があります。",
		noSamples: "保存済みの観測値なし",
		recordedScope:
			"配信回ごとに最大 {sessions} セッション。観測は再生操作から、WebM 録画は映像の受信後からで、容量上限は {megabytes} MiB です。上限後も再生は継続します。",
		receivedVideo: "受信したMoQ映像の録画",
		downloadRecording: "録画を保存",
		noRecording: "受信映像の録画なし",
		archiveIssue: {
			storage:
				"録画の保存先にアクセスできません。管理者に保存先と書き込み権限の確認を依頼してください。",
			media:
				"WebM を処理できません。管理者に録画の変換・解析設定の確認を依頼してください。",
		},
		recording: {
			idle: "映像受信後に録画を開始します",
			recording: "受信映像を録画中",
			saving: "受信映像を保存中",
			saved: "受信映像を保存しました",
			unsupported: "このブラウザーでは録画を開始できません",
			empty: "録画データなし",
			unconfirmed: "録画の保存を確認できません",
			failed: "受信映像の録画に失敗しました",
			unavailable: "録画には所有する観測セッションが必要です",
		},
		historySave: {
			idle: "観測開始前",
			saving: "観測値を保存中",
			saved: "観測値を保存しました",
			failed: "観測値を保存できませんでした",
			limit:
				"観測セッションは1回の配信につき5件まで保存できます。再生は継続します。",
		},
		analyticsState: {
			ready: "Analytics準備済み（映像内時刻の遅延はカスタムデータ）",
			unavailable: "Analyticsを利用できません",
			"not-configured": "Analytics未設定",
		},
		stagesTitle: "再生イベント",
		observationWindowEnded: "観測区間が終了",
		event: {
			started: "開始",
			"descriptor-ready": "再生設定を取得",
			"subscribe-requested": "購読を要求",
			"first-frame": "初回描画",
			"frame-gap": "新しい描画を観測できず",
			"frame-resumed": "描画を再び観測",
			"canvas-unchanged": "Canvas の変化を観測できず",
			"canvas-updated": "Canvas の変化を再び観測",
			"observation-limit": "観測上限に到達",
			"recording-started": "録画開始",
			stopped: "停止",
			failed: "失敗",
			ended: "終了",
		},
	},
	moqEncoder: {
		title: "エンコーダー",
		poll: "Heartbeat · API取得",
		push: "Heartbeat · Push",
		lastReport: "Heartbeat · 実行の最終記録",
		sourceHelp:
			"入力グラフは Push の計測時刻と API 取得時のリクエスト時刻を UTC で表示します。",
		details: "入力パケット",
		ingestUnhealthy: "入力ヘルス低下",
		ingest: {
			CONNECTED: "入力あり",
			DISCONNECTED: "入力切断",
			WAITING_FOR_FIRST_CONNECT: "入力待ち",
			ERROR: "入力エラー",
		},
		source: "Encoder API · 受信時刻 UTC",
		empty: "記録なし",
		yes: "はい",
		no: "いいえ",
		inputBitrate: "入力ビットレート",
		videoFps: "入力映像 FPS",
		segmentProcessing: "出力セグメントの処理時間",
		output: "配信出力",
		outputHelp:
			"Bitmovin Live Heartbeat の API 取得または署名済み Push から出力セグメントの処理時間を表示します。横軸は UTC です。",
		pushReadFailed: "Push の計測値を読み込めませんでした。",
		inputPackets: "入力パケット異常（累計）",
		video: "映像",
		audio: "音声",
		mean: "平均",
		min: "最小",
		max: "最大",
		droppedVideo: "映像の破棄",
		droppedAudio: "音声の破棄",
		corruptVideo: "映像の破損",
		corruptAudio: "音声の破損",
		healthy: "入力正常",
		truncated: "履歴の取得上限に達しました。",
	},
	moqAnalytics: {
		title: "Bitmovin Analyticsの記録",
		source: "customData1 · Player の時刻コード遅延と同じ計測値です。",
		unavailable: "Analytics の記録を確認できません。",
		pending: "一致する Analytics データはまだありません。",
		received: "Analytics 記録 {count} 点",
	},
	providerDiagnostics: {
		channelStartHint:
			"24/7 常時配信チャンネルとして開始した配信のみ確認できます。",
		title: "エンコーダーの診断",
		view: "表示",
		summary: "状態",
		events: "イベント",
		streams: "ストリーム",
		srt: "SRT統計",
		"hd-start": "HD 開始リクエスト",
		"channel-start": "24/7 チャンネル開始リクエスト",
		hdStartHint:
			"この配信の開始設定を、ストリームキー・URL・認証情報を除いて表示します。",
		refresh: "更新",
		fetched: "取得: {time}",
		srtInput: "SRT入力",
		allInputs: "すべての入力",
		inputId: "入力ID",
		apply: "適用",
		invalidId: "有効なSRT入力UUIDを入力してください。",
		unavailable: "診断情報を取得できませんでした。もう一度更新してください。",
		previous: "前へ",
		next: "次へ",
		page: "{page}ページ",
		total: "全{count}件",
		getFinal: "最終Heartbeatを取得",
		downloadFinal: "最終Heartbeatをダウンロード",
		status: "エンコーダーの状態",
		empty: "この条件に対応する診断情報はありません。",
		received: "受信レート",
		lost: "損失パケット",
		dropped: "破棄パケット",
		retransmitted: "再送パケット",
		details: "応答の詳細",
	},
	audioMix: {
		twoSources:
			"モノラル2本を結合するには、ソースで音声トラックを2つ追加してください。",
		title: "音声チャンネルミックス",
		preset: "プリセットから開始",
		swap: "左右入替",
		mono: "モノラル2本 → ステレオ",
		downmix: "5.1 → ステレオ（LFE除外）",
		custom: "カスタム割当",
		layout: "ミックスのチャンネル配置",
		output: "出力チャンネル",
		source: "入力音声",
		channel: "入力チャンネル",
		gain: "ゲイン",
		number: "チャンネル番号（0始まり）",
		add: "出力チャンネル追加",
		addSource: "入力チャンネル追加",
		remove: "チャンネル削除",
		disable: "この音声のミックスを解除",
		unset: "既定（未送信）",
		unknown: "参照先が見つかりません",
		hint: "出力チャンネルは各1行にし、入力チャンネルは名前指定か番号指定に統一します。同じ入力音声の複数チャンネルは出力行の中で追加します。ゲインは倍率（1で維持）です。素材のチャンネル配置を確認してください。",
	},
	vmafSetup: {
		computeAuthHelp:
			"計算ジョブの投入・停止を許可した保存済み認証を選びます。実行環境の認証を使う場合は、アプリの動く環境内で設定が必要です。",
		storageAuthHelp:
			"作業用オブジェクトの読み書き・削除・署名を許可した認証を選びます。両方の権限があれば計算用と同じ認証を選べます。",
		step1: "クラウドと事前準備",
		step2: "用意したリソースを設定",
		step3: "期限と費用",
		next: "次へ",
		back: "戻る",
		saveHint: "保存するのは設定だけです。計測の開始はVMAFラボで別途行います。",
		preparation: "先に用意するもの",
		preparationHint:
			"選択したクラウドの手順に沿って準備し、取得した値を次の画面へ入力します。リソースの作成やイメージの保存には費用が発生する場合があります。この画面はそれらを自動作成しません。",
		exampleHint:
			"以下は入力例であり、あなたのアカウントに作成済みのリソースではありません。プロジェクト・アカウントID、名前、イメージのダイジェストは実際の値に置き換えてください。",
		officialInstructions: "公式の作成手順を開く",
		credentialsLink: "認証情報を別タブで登録",
		identityHelp:
			"実行環境の認証を選ぶには、アプリが動く環境内に認証情報やロールの設定が必要です。MacのターミナルでログインしてもDocker内へは自動で引き継がれません。未設定なら先にクラウド認証情報を登録し、用途に応じて計算用・保存用で選択してください。",
		buildTitle: "VMAF用イメージの用意方法",
		buildHelp:
			"リポジトリのルートで実行します。<REGISTRY_PATH>をECRなどのリポジトリURIへ置き換え、まずベースイメージをpushします。その64桁のダイジェストを<BASE_DIGEST>に入れ、VMAF用イメージをビルド・pushします。画面には最後のイメージのダイジェストを使います。コマンドはクラウドへ保存するため、保存費用が発生する場合があります。例はx86用です。計算ノードとアーキテクチャを揃えてください。",
		awsImageTitle: "1. ECRリポジトリを作り、イメージを登録",
		awsImageBody:
			"Amazon ECR → プライベートリポジトリで、計算先リージョンにvmafを作成します。下記の方法でVMAFイメージをビルドし「プッシュコマンドの表示」に従って登録します。登録したイメージのリポジトリURIとイメージダイジェストを取得します。ECRはイメージの保存先です。",
		awsComputeTitle: "2. EC2のBatch計算環境・キュー・ジョブ定義を作成",
		awsComputeBody:
			"AWS BatchでマネージドEC2計算環境を作成し、最小vCPUを0、最大容量を制限します。ECRからpullできるロール・ネットワークと、動画の一時保存用に500GiBのノードディスクを用意し、ジョブキューを関連付けます。タスクのCPU・メモリは自動選択します。同じダイジェスト付きイメージURIで従来形式のEC2ジョブ定義（containerProperties）を作り、vmaf:1のようなリビジョン付き名を取得します。この連携はFargate・EKS・ecsProperties形式には対応していません。",
		awsStorageTitle: "3. 作業用の非公開S3バケットを作成",
		awsStorageBody:
			"計算先と同じリージョンにS3バケットを作成します。s3://を除いたバケット名を控え、アプリに作業オブジェクトの書き込み・読み取り・削除権限を付与します。取り残されたデータに備えライフサイクルによる期限削除も設定します。入力と結果の一時保存に使います。",
		awsAuthTitle: "4. アプリにBatchとストレージの権限を設定",
		awsAuthBody:
			"アプリにはBatchの投入・参照・一覧・停止と、作業用S3への権限が必要です。計算ノード側のECR取得権限とは別です。保存済みAWS認証情報を選ぶか、アプリの実行環境にIAMロールを設定します。イメージURIにキーを含めないでください。",
		gcpImageTitle: "1. プロジェクトを選びArtifact Registryへ登録",
		gcpImageBody:
			"課金が有効なプロジェクトでBatch・Compute Engine・Artifact Registry・Cloud Logging APIを有効化します。Artifact Registryで、計算先リージョンにDocker形式のvmafリポジトリを作成します。下記のVMAFイメージをpushし、バージョン詳細からsha256付きURIを取得します。",
		gcpComputeTitle: "2. タスク用サービスアカウントと計算先を準備",
		gcpComputeBody:
			"IAMと管理 → サービスアカウントで、例としてvmaf-taskを作成します。必要な範囲にBatch Agent Reporter・Logs Writer・Artifact Registry Readerを付与します。CPUクォータがあるリージョンを選びます。現版は外向き接続がある既定VPCを使用します。マシンサイズとディスク容量はアプリがタスクごとに自動選択します。計測開始時にBatchがVMを作るため、キューIDの設定はありません。",
		gcpStorageTitle: "3. 作業用の非公開Cloud Storageバケットを作成",
		gcpStorageBody:
			"計算先と同じリージョンにGCSバケットを作り、gs://を除いたグローバルに一意の名前を控えます。アプリの保存用認証にはオブジェクトの書き込み・読み取り・削除と署名URLの発行が必要です。サービスアカウント鍵ならローカルで署名でき、鍵を使わない場合は署名用サービスアカウントとsignBlob権限が必要です。",
		gcpAuthTitle: "4. アプリ用サービスアカウントの認証を登録",
		gcpAuthBody:
			"投入側の認証にはBatch Job Editorと、タスク用アカウントへのService Account Userが必要です。ローカルDockerの場合は、組織で許可されたサービスアカウントJSON鍵のclient_email・private_key・project_idを登録するか、Docker内に実行環境認証を設定します。手順2のタスク用アカウントのメールとは別の設定です。",
		azureImageTitle: "1. 対応するコンテナイメージを登録",
		azureImageBody:
			"VMAFイメージをAzure Container Registryなど、Batchプールから取得できるレジストリへ登録します。ダイジェスト付きURIを控え、プール側にレジストリの取得権限を設定します。",
		azureComputeTitle: "2. BatchアカウントとLinuxプールのテンプレートを準備",
		azureComputeBody:
			"AzureポータルのBatchアカウント概要でアカウントエンドポイントを取得します。テンプレートとしてコンテナ対応のLinuxプールを用意し、プールIDを控えます。アプリは計測ごとに容量を自動選択した一時プールを作成します。テンプレートのプールは保持します。",
		azureStorageTitle: "3. Blobコンテナを作成",
		azureStorageBody:
			"計算先に近いストレージアカウントに非公開コンテナを作ります。Blobサービスのエンドポイントとコンテナ名を別々に控え、アプリ用認証にオブジェクト操作とユーザー委任署名の権限を付与します。",
		azureAuthTitle: "4. サービスプリンシパルを登録",
		azureAuthBody:
			"Batchタスクの管理と作業ストレージの利用を許可した認証のテナントID・クライアントID・クライアントシークレットを登録します。計算用と保存用を分けて選択できます。",
		akamaiImageTitle: "1. VMが公開URLから取得できるイメージを登録",
		akamaiImageBody:
			"現在の連携では公開pullできるダイジェスト固定のVMAFイメージが必要です。認証情報や顧客動画を含めずコードだけを登録します。この画面でプライベートレジストリへのログインは設定できません。",
		akamaiComputeTitle: "2. リージョン・起動イメージを選択",
		akamaiComputeBody:
			"Cloud Manager/APIのリージョン・イメージIDを使い、cloud-init対応Linuxイメージを選びます。専用インスタンスのサイズはアプリが自動選択します。VMは計測開始時に作成されます。",
		akamaiStorageTitle: "3. Object Storageとエンドポイントを準備",
		akamaiStorageBody:
			"近いリージョンのObject Storageバケットを作成し、S3エンドポイント・バケット名・リージョンを控えます。Object StorageキーはAWS/S3認証情報として登録します。計算環境用Akamai APIトークンとは別です。",
		akamaiAuthTitle: "4. 独立した後処理用コントローラーを常時稼働",
		akamaiAuthBody:
			"Akamaiの計算用トークンを登録し、このMacとは独立してアプリの後処理コントローラーを稼働させます。VMは電源OFFだけでは課金が止まらず、削除が必要です。スリープするPCだけに後処理を依存する状態では有効にしないでください。",
		labelHelp: "VMAFラボの実行先一覧で見分けられる名前を付けます。",
		idHelp: "英数字とハイフンで一意のIDを付けます。保存後は変更できません。",
		regionHelp:
			"計算リソースとクォータがあるリージョンのコードを入力します。作業ストレージも近くに配置します。",
		imageHelp:
			"公開先レジストリから、@sha256:と64桁のダイジェストを含むURIを取得します。ローカルのDockerタグや:latestだけでは使えません。",
		queueHelp:
			"AWS Batch → ジョブキュー → 対象キューから名前またはARNを取得します。",
		definitionHelp:
			"AWS Batch → ジョブ定義 → 有効なリビジョンから「名前:リビジョン」を取得します。上の欄と同一のイメージダイジェストを指定した定義が必要です。",
		projectHelp:
			"Google Cloudのプロジェクト選択画面にあるプロジェクトIDを使います。表示名や数値のプロジェクト番号ではありません。",
		serviceAccountHelp:
			"IAMと管理 → サービスアカウントからタスク用アカウントのメールを取得します。BatchのVMが使用する認証で、アプリの秘密鍵を入力する欄ではありません。",
		accountUrlHelp:
			"Azureポータル → Batchアカウント → 概要からアカウントエンドポイントを取得します。",
		poolHelp:
			"Batchアカウント → プールから、テンプレートとなるLinuxコンテナプールのIDを取得します。",
		bootHelp:
			"Akamaiで利用可能なcloud-init対応イメージのIDを使います。DockerイメージURIとは別です。",
		bucketHelp:
			"s3://・gs://やフォルダーのパスを含めず、バケット名だけを入力します。",
		containerHelp:
			"ストレージアカウント → コンテナから、コンテナ名だけを取得します。",
		endpointHelp:
			"AWS S3なら空欄にします。AkamaiならバケットのHTTPS S3エンドポイントを取得し、バケットのパスやキーを含めずに入力します。",
		blobHelp:
			"ストレージアカウント → エンドポイントのBlobサービスURLを使い、コンテナのパスやSASトークンは含めません。",
		runHelp: "1タスクの最大実行時間です。短すぎると計測中に停止します。",
		queueTimeHelp: "割り当て・起動を待つ時間の上限です。",
		hourlyHelp:
			"各クラウドの料金計算から、ノード・プールの付随費用も含む1タスクあたりの保守的な時間単価を入力します。現在の料金を推測して自動入力はしません。",
		costTransferHelp:
			"利用リージョンの転送方向・保存費を含めます。0は別枠で計上済み、または無料と確認できた場合だけ指定します。",
		overheadHelp:
			"リクエスト・ログなどの付随費用として1タスクあたりのUSD額を確保します。",
		stagingHelp:
			"一時保存する入力がこの容量を超えるタスクは、投入前に拒否します。",
	},
	vmafSettings: {
		title: "VMAF 実行プロファイル",
		intro:
			"VMAFラボで使う実行設定と認証情報を保存します。保存だけではクラウドリソースは起動しません。",
		profiles: "実行プロファイル",
		credentials: "クラウド実行の認証情報",
		addProfile: "プロファイルを追加",
		addCredential: "クラウド認証情報を追加",
		empty:
			"保存済みプロファイルはありません。ローカル実行は引き続き利用できます。",
		emptyCredentials:
			"クラウド認証情報は未登録です。実行環境のIAMロール等を使う場合、キーの保存は不要です。",
		save: "保存",
		edit: "編集",
		disable: "無効化",
		enabled: "新しい計測で利用可能",
		disabled: "無効",
		version: "バージョン {version}",
		provider: "クラウド",
		label: "名前",
		id: "プロファイルID",
		identity: "実行環境の認証を使用",
		computeCredentialId: "計算環境管理用の認証情報",
		stagingCredentialId: "作業ストレージ用の認証情報",
		secretHelp:
			"キーは暗号化され、保存後は再表示されません。更新時は新しい認証情報を追加し、プロファイルで選択してください。",
		error:
			"設定の取得または保存に失敗しました。入力を確認して再試行してください。",
		invalid:
			"必須項目と入力値を確認してください。既存プロファイルの保存には現在のバージョンが必要です。",
		platform: "計算環境",
		autoCompute:
			"計算リソースは自動選択します。SDは4vCPU・8GiB、HDは8vCPU・32GiB、それ以上は16vCPU・64GiBを使います。ディスク容量は動画に合わせます。選択したペア数でクラウド並列数が決まります。予算とクラウド側の割り当て状況により制限されます。",
		limits: "期限・保存容量・費用の上限",
		storage: "作業ストレージ",
		storageProvider: "ストレージサービス",
		bucket: "バケット",
		container: "コンテナ",
		endpoint: "S3エンドポイント（任意）",
		storageRegion: "ストレージリージョン",
		storageAccountUrl: "BlobサービスURL",
		region: "計算リージョン",
		image: "コンテナイメージ（固定ダイジェスト）",
		timeoutSeconds: "試行ごとの実行期限（秒）",
		queueTimeoutSeconds: "試行ごとの待機期限（秒）",
		maxCostUsdPerHour: "時間あたりの費用上限（USD）",
		transferUsdPerGiB: "転送費上限（USD/GiB）",
		overheadUsd: "タスクあたりのその他費用枠（USD）",
		maxStagingGiB: "入力の最大保存容量（GiB）",
		jobQueue: "AWS Batchキュー",
		jobDefinition: "AWSジョブ定義（リビジョン固定）",
		project: "GCPプロジェクト",
		serviceAccount: "タスク用サービスアカウント",
		accountUrl: "Azure BatchアカウントURL",
		poolId: "AzureプールID",
		bootImage: "Akamai起動イメージ",
		spot: "Spotを使用",
		spotFallback: "Spotを優先し、上限到達後に通常VMへ切り替える",
		spotMaxRetries: "Spotの最大再試行回数",
		spotDeadlineSeconds: "Spot全体の期限（秒）",
		spotPolicyHelp:
			"中断したPairをSpotで再試行し、期限または再試行上限に達した場合だけ通常VMへ切り替えます。ジョブ全体の予算は維持されます。時間単価の上限には通常VMの料金を含めてください。",
		reaperEnabled: "独立した後処理コントローラーが稼働している",
		accessKeyId: "アクセスキーID",
		secretAccessKey: "シークレットアクセスキー",
		clientEmail: "サービスアカウントのメール",
		privateKey: "秘密鍵",
		projectId: "プロジェクトID（任意）",
		tenantId: "テナントID",
		clientId: "クライアントID",
		clientSecret: "クライアントシークレット",
		token: "APIトークン",
		costHelp:
			"起動・待機・保存の費用を含めた投入上限の目安を入力してください。",
	},
	library: {
		analysisAll: "解析データの全項目",
		analysisProvider: "元のAISA解析結果（秘密情報は非表示）",
		analysisNormalized: "保存済みの正規化解析（元データなし）",
		analysisEmptyString: "空の文字列",
		analysisEmptyObject: "空のオブジェクト {}",
		analysisEmptyArray: "空の配列 []",
		analysisMore: "次の50項目を表示（{shown}/{total}）",
		analysisFields: {
			metadata: "解析メタデータ",
			version: "プロバイダーバージョン",
			disclaimer: "解析上の注意事項",
			inputLanguageCodes: "入力言語",
			ratings: "コンテンツレーティング",
			rating: "レーティング",
			region: "地域",
			system: "レーティング方式",
			credits: "全体クレジット",
			persons: "人物",
			songs: "楽曲",
			copyright: "著作権表記",
			name: "名前",
			role: "役割",
			department: "部門",
			artist: "アーティスト",
			scenes: "シーン",
			content: "シーン内容",
			characters: "登場人物",
			characterAppearance: "人物の外見",
			approximateAge: "推定年齢",
			playedBy: "演者",
			shots: "ショット",
			mainSubjects: "被写体",
			box2d: "検出枠",
			centerX: "中心X（%）",
			centerY: "中心Y（%）",
			appearanceTimeInSeconds: "ショット内の出現時刻（秒）",
			startInSeconds: "開始時刻（秒）",
			endInSeconds: "終了時刻（秒）",
			duration: "長さ（秒）",
			title: "タイトル",
			description: "説明",
			summary: "概要",
			verboseSummary: "詳細な概要",
			detailedDescription: "詳細説明",
			keywords: "キーワード",
			sensitiveTopics: "センシティブな話題",
			iabSensitiveTopicTaxonomies: "IABセンシティブ分類",
			iab: "IAB分類",
			adOpportunityInformation: "広告機会",
			score: "スコア",
			reason: "理由",
			shotAdvisories: "ショットの注意情報",
		},
		contentCredits: "全体クレジット",
		creditPersons: "人物（キャスト・スタッフ）",
		creditRole: "役割",
		creditDepartment: "部門",
		creditSongs: "楽曲",
		creditArtist: "アーティスト",
		creditCopyright: "著作権表記",

		contentTab: "コンテンツ",
		scenesTab: "シーン",
		gridView: "グリッド表示",
		listView: "一覧表示",
		sceneSearch: "シーンを検索",
		sceneSearchHint: "キーワードを入力してシーンを検索します。",
		sceneSearchEmpty: "条件に一致するシーンはありません。",
		sceneMatch: "一致条件",
		sceneMatchAll: "すべての語",
		sceneMatchAny: "いずれかの語",
		sceneMatchHelp:
			"語を空白で区切ります。シーンのタイトル・キーワード・要約・ショット説明を対象に、すべての語またはいずれかの語の一致を検索します。",
		sceneSort: "並び順",
		sceneSortRelevance: "関連度",
		sceneSortRecent: "更新順",
		sceneSortHelp:
			"関連度（0〜100点）は、一致した語の数と項目ごとの重みから算出します。",
		sceneRelevance: "関連度 {score}/100",
		sceneLanguage: "解析言語",
		sceneLanguageAll: "すべての言語",
		sceneLanguageHelp:
			"選んだ言語で保存済みのシーン解析を検索します。検索語の翻訳は行いません。",
		sceneLanguagesLoading: "言語を読み込み中…",
		sceneLanguagesFailed: "解析言語を読み込めませんでした。",
		sceneLanguagesRetry: "言語を再読み込み",
		thumbnailLoading: "サムネイルを読み込み中…",
		thumbnailFileMissing: "MP4ファイルなし",
		thumbnailWebmFileMissing: "WebMファイルなし",
		updating: "更新中…",
		sceneLinkChanged:
			"このシーンへのリンクは現在の保存内容と一致しません。シーンを選び直してください。",
		sceneNavigationHelp:
			"シーンを選ぶと詳細を表示し、映像をその位置に移動します。再生できない場合は詳細のみ切り替わります。",
		scenePage: "{page} / {pages} ページ・{count} シーン",
		noSceneMatches: "検索条件に一致するシーンはありません。",
		filterAll: "すべて",
		filterPlayback: "再生情報あり",
		filterMetadataOnly: "再生情報なし",
		playbackHelp:
			"HLS・DASH・MP4の再生情報が登録されています。実際に再生できるかは再生時に確認します。",
		noPlaybackMetadata: "再生情報なし",
		thumbnailUnavailable: "サムネイルなし",
		previewUnavailable: "プレビュー不可",
		clearFilters: "絞り込みを解除",
		range: "{count}件中 {start}–{end}件",
		emptyFiltered: "条件に一致するコンテンツがありません。",
		refresh: "再試行",
		recapture: "ライブラリに再登録",
		captureSuppressed:
			"リセットでライブラリから削除されました。再登録すると、このジョブのコンテンツをライブラリに戻せます。",
		editingDisabled: "編集は現在無効です",
		sceneCount: "{count} シーン",
		subjectOverlay: "被写体の観測位置を表示",
		subjectOverlayHint: "ショット内の検出位置です。",
		globalMetadata: "メタデータ（全体）",
		sceneMetadata: "メタデータ（シーンごと）",
		currentScene: "現在のシーン",
		noCurrentScene: "現在の再生位置にシーン情報はありません。",
		adOpportunity: "広告機会スコア",
		adThreshold: "強調表示：Ad Score > 0.5",
		adReason: "広告機会の理由",
		dynamics: "緊張度・テンポ",
		settings: "場所・雰囲気",
		characters: "登場人物",
		objects: "物体",
		adCategories: "IAB 広告カテゴリ",
		unreported: "情報なし",
		timeline: "シーンタイムライン",
		zoom: "タイムラインの拡大率",
		sceneOverlay: "シーン情報を重ねて表示",
		automaticImport: "エンコード完了後に解析結果を自動で取り込みます。",
		omittedSubjects:
			"ショット範囲外の被写体観測点を {count} 件除外しました。元のメタデータは保持されています。",
		qcSnapshot: "QC・入力スナップショット（読み取り専用）",
		qcSnapshotNotice:
			"登録時に保存した QC レポートです（最大20件、各レポートに最大100件の結果）。",
		playback: "再生マニフェスト",
		title: "コンテンツライブラリ",
		analysis: "AI シーン解析",
		loading: "読み込み中…",
		empty:
			"コンテンツはまだありません。完了した VOD ジョブは自動で登録されます。",
		search: "タイトル・タグを検索",
		archived: "アーカイブ済み",
		remove: "ライブラリから削除",
		removeAria: "ライブラリから削除: {title}",
		removeTitle: "「{title}」をライブラリから削除しますか？",
		removeDescription:
			"登録は「アーカイブ済み」に移動し、そこから復元できます。クラウド上の映像・エンコード履歴・クリップの履歴は保持します。",
		restoreAria: "ライブラリに復元: {title}",
		restoreTitle: "「{title}」をライブラリに復元しますか？",
		restoreDescription:
			"既存のクリップと履歴を保持したまま、通常のライブラリへ戻します。",
		permissionDenied: "このコンテンツを変更する権限がありません。",
		active: "有効なコンテンツ",
		previous: "前へ",
		next: "次へ",
		count: "{count} 件",
		openJob: "元のジョブを開く",
		capture: "解析結果を取り込む",
		captureHint:
			"既存の解析結果と再生参照を取り込みます。エンコードは開始しません。",
		pending: "解析結果の取り込み待ち",
		running: "解析結果を取り込み中…",
		ready: "解析結果の取り込み完了",
		error: "解析結果の取り込み失敗",
		retry: "取り込みを再試行",
		unavailable: "解析結果はまだ取り込まれていません。",
		missingLocale: "この言語の解析結果はありません。",
		locale: "解析言語",
		summary: "概要",
		scenes: "シーン",
		shots: "ショット",
		subjects: "被写体",
		classification: "分類",
		searchScenes: "シーンのタイトル・概要・キーワードを検索",
		noScenes: "一致するシーンはありません。",
		seek: "{seconds} 秒へ移動",
		raw: "プロバイダー解析結果（読み取り専用）",
		noPlayback: "再生情報がありません。",
		metadata: "編集用メタデータ",
		contentTitle: "タイトル",
		description: "説明",
		tags: "タグ（カンマ区切り）",
		register: "ライブラリに登録",
		save: "保存",
		saved: "保存しました",
		archive: "アーカイブ",
		restore: "復元",
		conflict:
			"別のセッションで更新されています。最新の内容を再読み込みしてから保存してください。",
		reload: "最新の内容を再読み込み",
		linked: "登録済みコンテンツ",
		identity:
			"登録時の参照情報を使います。ファイルを上書きした場合は内容を確認してください。",
		newContent: "新しいコンテンツを作成",
		destination: "登録先",
		registerSuccess: "コンテンツを登録しました",
	},
	nav: {
		contentLibrary: "コンテンツライブラリ",
		signedInAs: "{name} · {role}",
		brand: "bitovp",
		tagline: "エンコード管理コンソール",
		sectionQuality: "品質管理",
		fileQc: "ファイル QC",
		sectionPlatform: "プラットフォーム",
		sectionLibrary: "ライブラリ",
		sectionSystem: "システム",
		menu: "ナビゲーション",
		openMenu: "ナビゲーションメニューを開く",
		dashboard: "ダッシュボード",
		vodJobs: "VOD ジョブ",
		liveChannels: "ライブチャンネル",
		pseudoLiveFeeds: "疑似ライブ配信",
		vmafLab: "VMAF ラボ",
		storage: "ストレージ",
		presets: "プリセット",
		templates: "テンプレート",
		verification: "検証",
		settings: "設定",
		signOut: "ログアウト",
		signingOut: "ログアウトしています…",
		authDisabled: "認証は無効です。この環境には誰でもアクセスできます。",
		sectionDiagnostics: "診断",
		apiCoverage: "API カバレッジ",
	},
	permission: {
		title: "アクセス権限がありません",
		body: "この画面を表示する権限がありません。管理者にアクセス権を依頼してください。",
		roles: "必要なロール: {required} ／ 現在のロール: {current}",
		checking: "権限を確認しています…",
		unverified:
			"権限を確認できませんでした。ページを再読み込みするか、もう一度お試しください。",
		retry: "再試行",
		reauthenticationTitle: "ログインが必要です",
		reauthenticationBody:
			"セッションの有効期限が切れたか、無効になりました。続行するには、もう一度ログインしてください。",
		reauthenticationAction: "もう一度ログイン",
	},
	locale: {
		label: "言語",
		en: "English",
		ja: "日本語",
		description:
			"画面の表示言語を変更します。Bitmovin API の値、リソース ID、ログの内容は翻訳せずに表示します。",
	},
	login: {
		title: "ログイン",
		subtitle: "この環境のチーム共有パスワードを入力してください。",
		passwordLabel: "チームパスワード",
		usersSubtitle: "メールアドレスとご自身のパスワードでログインしてください。",
		userPasswordLabel: "パスワード",
		emailLabel: "メールアドレス",
		emailRequired: "メールアドレスを入力してください",
		passwordRequired: "パスワードを入力してください",
		submit: "ログイン",
		submitting: "ログインしています…",
		failed: "ログインに失敗しました",
		notConfiguredTitle: "認証が設定されていません",
		notConfiguredBody: "認証の設定が終わるまでログインできません。",
		disabledTitle: "認証は無効です",
		disabledBody:
			"この環境では認証を使用しません。アクセスできる利用者をネットワーク側で制限してください。",
		continueToConsole: "コンソールへ進む",
	},
	setup: {
		title: "初回セットアップ",
		subtitle:
			"まだユーザーが登録されていません。サーバーログの一度だけ使えるセットアップコードで、最初の管理者（ADMIN）アカウントを作成してください。",
		codeLabel: "セットアップコード",
		codeHint:
			"サーバーログに一度だけ出力されます — docker compose logs web | grep setup-code",
		codeRequired: "セットアップコードを入力してください",
		emailLabel: "管理者メールアドレス",
		emailRequired: "メールアドレスを入力してください",
		displayNameLabel: "表示名",
		displayNameRequired: "表示名を入力してください",
		passwordLabel: "パスワード(12 文字以上)",
		passwordRequired: "パスワードを入力してください",
		passwordTooShort: "12 文字以上で入力してください",
		submit: "管理者を作成してログイン",
		submitting: "作成しています…",
		failed: "セットアップに失敗しました",
	},
	rotate: {
		title: "新しいパスワードの設定",
		subtitle:
			"利用を開始するには、仮パスワードを変更してください。本人だけが知る新しいパスワードを設定します。",
		currentLabel: "現在の(仮)パスワード",
		currentRequired: "現在のパスワードを入力してください",
		newLabel: "新しいパスワード(12 文字以上)",
		newRequired: "新しいパスワードを入力してください",
		newTooShort: "12 文字以上で入力してください",
		confirmLabel: "新しいパスワード(確認)",
		confirmMismatch: "パスワードが一致しません",
		submit: "パスワードを変更",
		submitting: "変更しています…",
		failed: "パスワード変更に失敗しました",
	},
	operationAnalytics: {
		title: "操作分析",
		caption: "Live MoQプレビューの結果と初回フレームまでの時間",
		collecting: "計測中",
		paused: "計測停止中",
		collectionSettings: "計測設定",
		loadFailed: "操作分析を読み込めませんでした。",
		period: "Live MoQプレビュー · UTCの月曜始まり",
		attempts: "再生試行",
		firstFrameTime: "初回フレームまでの時間",
		noFirstFrame: "この期間に初回フレームの計測値はありません。",
		empty: "この期間に記録された試行はありません。",
		table: "MoQ再生の週次集計",
		week: "週の開始日（UTC）",
		partial: "集計途中",
		started: "開始",
		firstFrame: "初回フレーム表示",
		failed: "失敗",
		canceled: "キャンセル",
		unconfirmed: "結果不明",
		pending: "結果待ち",
		share: "初回フレーム到達率",
		p50: "p50",
		p95: "p95",
		milliseconds: "{value} ms",
		shareNote: "初回フレーム到達率の分母から結果待ちの試行を除いています。",
	},
	common: {
		resizeColumn: "{name}の列幅を変更",
		accessAdminOnly:
			"この領域は管理者専用です。アクセスが必要な場合は管理者に依頼してください。",
		cancel: "キャンセル",
		close: "閉じる",
		confirm: "確認",
		copy: "コピー",
		copied: "コピーしました",
		delete: "削除",
		edit: "編集",
		loading: "読み込んでいます…",
		none: "なし",
		refresh: "更新",
		retry: "再試行",
		save: "保存",
		saving: "保存しています…",
		sentenceEnd: "。",
		unknown: "—",
		unknownError: "処理中にエラーが発生しました",
		deleting: "削除しています…",
		deleteAria: "{resource} を削除",
		deleteAriaDisabled: "{resource} を削除(無効)",
		renditionNumbered: "レンディション {n}",
		errorPrefix: "エラー",
		name: "名前",
		fullName: "名前の全文",
		showAll: "すべて表示",
		status: "ステータス",
		created: "作成日時",
		duration: "所要時間",
		progress: "進捗",
		actions: "操作",
		labels: "ラベル",
		region: "リージョン",
		clear: "クリア",
		select: "選択…",
		view: "表示",
		provider: "プロバイダー",
		requestFailed: "リクエストに失敗しました。もう一度お試しください。",
	},
	customerError: {
		awsSyncError:
			"Watch Folder を同期できませんでした。ホストとの接続を確認してください。",
		awsApprovalRequired:
			"保留中のファイルを開いて設定の差分を確認してください。",
		awsChanged:
			"アップロード後に設定が変更されました。差分を確認してから再開してください。",
		awsMissingOutput: "登録済みの出力先を選んでください。",
		awsCycle:
			"出力ファイルが再び処理されます。循環しないバケットまたはフォルダーを選んでください。",
		tenantIpDenied:
			"このIPからは組織にアクセスできません。管理者へ確認してください。",
		tenantChanged:
			"組織が切り替わりました。画面を再読み込みしてから続けてください。",
		tenantMembershipRequired:
			"この組織へアクセスできません。所属と権限を確認してください。",
		tenantIpInvalid: "各行に有効なIPアドレスまたはCIDRを入力してください。",

		authNotConfigured:
			"認証の設定が完了していません。管理者にログイン方法と認証設定の確認を依頼してください。",
		authProviderUnavailable:
			"このログイン方法は利用できません。管理者に対応済みのログイン方法への変更を依頼してください。",
		authInvalidCredentials:
			"メールアドレスまたはパスワードが正しくありません。",
		authPasswordExpired:
			"仮パスワードの有効期限が切れています。管理者に再発行を依頼してください。",
		authRateLimited:
			"ログインの失敗が続いたため、一時的に受け付けていません。しばらく待ってから再実行してください。",
		authBusy:
			"ログイン要求が集中しています。数秒待ってから再実行してください。",
		authPasswordRequired: "パスワードを入力してください。",
		authEmailRequired: "メールアドレスを入力してください。",
		authCredentialsChanged:
			"ログインの確認中に認証情報が変更されました。現在のパスワードで再実行してください。",
		authModeUnsupported:
			"このログイン方法ではブラウザーセッションを作成できません。管理者に認証設定の確認を依頼してください。",
		authSetupRequired:
			"管理者の初期設定が必要です。セットアップ画面で最初の管理者アカウントを作成してください。",
		storageEndpointNotAllowed:
			"この環境では、このストレージ接続先が許可されていません。認証情報を保存する前に、管理者へ接続先の許可リストの確認を依頼してください。",
		vodClipCredentialInUse:
			"このストレージ認証情報はVODクリップに使用されているため削除できません。",
		fileQcCredentialInUse:
			"このストレージ認証情報は進行中のファイル QC、自動前処理、公開処理で使用されています。",
		storageBrowseUnsupported:
			"この認証情報では、ストレージの参照機能を使えません。バケット名とファイルのパスを手入力するか、参照できる認証情報を選択してください。",
		resetCleanupUnconfirmed:
			"以前の処理で作成された配信リソースの後処理を確認できないため、データをリセットできません。システム管理者またはサポート窓口にお問い合わせください。",
		resetProviderResourcesUnconfirmed:
			"クラウドのエンコーディングリソースが動作中の可能性があります。表示されたエンコーディング ID を Bitmovin で確認し、動作中のリソースを停止してからデータのリセットを再実行してください。",
		resetLocalWorkActive:
			"ファイル QC、VMAF 測定、疑似ライブ配信のいずれかが実行中です。それぞれの画面で完了を待つか停止してから、データのリセットを再実行してください。",
		vmafMeasurementActive:
			"VMAF の測定が完了してから、レポートやエンコードジョブを削除してください。",
		vmafReportRequired:
			"この自動 QC レポートは配信や再試行の判定に必要です。削除する前にジョブの状態を確認してください。",
		watchS3HandoffPending:
			"監視フォルダーのジョブと関連する QC 計測がすべて終わってから、ルールや履歴を削除してください。",
		resetActiveWork:
			"エンコーディングまたはライブ処理が実行中です。実行中の処理を停止し、停止完了を待ってからデータのリセットを再実行してください。",
		resetVodClippingRetained:
			"クリップ API の処理記録と成果物を保持するため、VOD ジョブ履歴をリセットできません。",
		resetStateChanged:
			"データのリセットを開始する前にシステムの状態が変わりました。現在の状態を確認してから再実行してください。",
		resetAisaSnapshotRequired:
			"完了済みの AI Scene Analysis ジョブが、コンテンツライブラリへの自動退避を待っています。ジョブで進捗を確認してから、この画面に戻ってください。退避前はリセットできません。退避済みのライブラリデータは、ジョブ履歴をリセットしても保持されます。",
		jobLibraryEvidenceReferences:
			"Libraryの素材の証跡が参照しているため、このジョブは削除できません。",
		resetLibraryEditingReferences:
			"{count} 件の編集用メディアと履歴を保護しています。これらがある間は、コンテンツライブラリと関連する認証情報をリセットできません。ほかのデータをリセットする場合は、コンテンツライブラリの選択を外してください。",
		resetCmafOperationPending:
			"設定の「Encoding リソース」で保留中の CMAF 操作を確認してください。結果が確定すると Bitmovin アカウントをリセットできます。",
		streamKeyDuplicate: "主系と予備系に別の予約キーを選んでください。",
		streamKeyInUse:
			"使用中の予約キーです。別のキーを選ぶか、先行する配信の終了を待ってください。",
		streamKeyReselect:
			"このキーを使用できません。アカウントを確認し、一覧から選び直してください。",
		streamKeyCheckPending:
			"予約キーの状態を確認できません。しばらく待ってから再確認してください。",
		liveNotStartable:
			"チャンネルの状態は {status} です。CREATED、ERROR、STOPPED のときに開始できます。画面を更新し、現在の状態を確認してください。",
		liveRunAlreadyActive:
			"このチャンネルには実行中の配信があります。別の配信を開始せず、その配信を開いてください。",
		liveNotStoppable:
			"チャンネルの状態は {status} です。停止できるのは RUNNING または ERROR のときです。画面を更新し、現在の状態を確認してください。",
		liveStopHandoffMissing:
			"この配信に対する直前の停止要求を確認できません。画面を更新してから再実行してください。",
		liveStopHandoffComplete:
			"直前の停止要求は処理中ではありません。画面を更新し、チャンネルの状態を確認してください。",
		liveNotRestartable:
			"チャンネルの状態は {status} です。再起動できるのは RUNNING または ERROR のときです。画面を更新し、現在の状態を確認してください。",
		liveRestartRequiresNewRun:
			"この配信はすでに終了しているため再起動できません。「チャンネルを開始」で新しい配信を開始してください。",
		liveStateChanged:
			"要求の受付中にチャンネルの状態が変わりました。画面を更新し、現在の状態に合う操作を再実行してください。",
		liveNoEncoding:
			"この操作に使うエンコーディングがまだありません。チャンネルを開始し、起動準備の完了を待ってください。",
		liveCurrentRunMissing:
			"現在の配信を特定できません。画面を更新し、復旧しない場合は管理者へ連絡してください。",
		liveProviderEncodingMissing:
			"現在の配信にはエンコーダーがまだ割り当てられていません。チャンネルの起動準備が終わってから再実行してください。",
		liveProviderTransitional:
			"エンコーダーはまだ RUNNING ではありません。プロバイダーの状態が RUNNING になってから再実行してください。",
		liveProviderUnobserved:
			"エンコーダーの状態をまだ確認できていません。次回の状態確認後に再実行してください。",
		liveProviderUnknown:
			"現在エンコーダーの状態を確認できません。30 秒ごとに再確認します。新しい確認結果を待って再実行するか、チャンネルを停止してください。",
		liveProviderTerminal:
			"この配信のエンコーダーはすでに終了しています。「チャンネルを開始」で新しい配信を開始してください。",
		liveDeploymentRestricted:
			"このチャンネル設定は現在のデプロイ環境では利用できません。開始前にリージョンと出力先を確認してください。",
		liveTimeshiftRequiresRunning:
			"タイムシフトをリセットできるのは RUNNING のときです。現在の状態は {status} です。",
		liveCueRequiresRunning:
			"SCTE 35 メッセージを送信できるのはチャンネルが RUNNING のときです。現在の状態は {status} です。",
		liveRequestConflict:
			"このリクエスト ID は別の SCTE 35 メッセージに使用されています。新しいリクエスト ID で意図したメッセージを送信してください。",
		liveRequestAmbiguous:
			"SCTE 35 メッセージがすでに送信された可能性があります。再実行する前に操作履歴でスケジュールアクションの実行結果を確認してください。",
		liveRequestInProgress:
			"SCTE 35 メッセージの送信は処理中です。操作履歴でスケジュールアクションの実行結果を確認してから再実行してください。",
		liveAccountMissing:
			"このチャンネルには Bitmovin アカウントが関連付けられていません。ライブ操作の前に正しいアカウントを関連付けてください。",
		liveAccountMismatch:
			"選択した Bitmovin アカウントはこのチャンネルのものではありません。画面を更新し、このチャンネルのアカウントを選択してください。",
		liveRequiresRunning:
			"この操作はチャンネルが RUNNING の間だけ利用できます。現在の状態は {status} です。チャンネルを開始し、入力の接続を確認してから再実行してください。",
		liveIngestNotConnected:
			"入力がまだ CONNECTED ではありません。入力の状態が CONNECTED になってから再実行してください。",
		liveEncodingUnavailable:
			"チャンネルのエンコーディングはまだ利用できません。起動準備の完了を待ってから再実行してください。",
		liveAccountUnavailable:
			"チャンネルの Bitmovin アカウントが見つかりません。利用可能なアカウントを関連付けてからライブ操作を行ってください。",
		vmafNotRunning:
			"VMAF キャプチャはチャンネルが RUNNING の間だけ利用できます。現在の状態は {status} です。",
		vmafOutputUnreadable:
			"出力 {output} のレンディション {rendition} を VMAF で読み取れません。このキャプチャには読み取り可能なオブジェクトストレージ出力を使用してください。",
		vmafSegmentNumberRequired:
			"VMAF キャプチャでは、レンディション {rendition} のセグメント名に %number% が必要です。順序を確認するための制限で、エンコードには引き続きこの命名を利用できます。",
		vmafFeederRequired:
			"VMAF キャプチャには、今回の放送で接続を確認でき、送出の切り替えがないループ入力が必要です。参照素材と送出履歴を確認してください。",
		vmafFirstSegmentPending:
			"対象すべての出力セグメントをまだ確認できません。入力・出力を確認し、少し待って再実行してください。",
		vmafReadinessUnobservable:
			"出力の準備を確認できません。出力設定と読み取り権限を確認して再実行してください。",
		channelStopBeforeDelete:
			"チャンネルの状態は {status} です。先にチャンネルを停止し、停止完了後に削除してください。",
		channelVmafInProgress:
			"このチャンネルの VMAF 測定は {status} です。測定が完了してから削除してください。",
		channelStateChanged:
			"処理中にチャンネルの状態が変わりました。画面を更新し、現在の状態を確認してから再実行してください。",
		runtimeCapBeforeProgramEnd:
			"最大配信時間が番組の終了予定より前です。番組終了後になるよう最大配信時間を延長してください。",
		feederLimitReached:
			"同時に実行できるファイル入力は {limit} 件です（現在 {current} 件）。不要なファイル入力を停止し、停止完了後に再実行してください。",
		feederChannelOccupied:
			"このチャンネルでは別のファイル入力が動作中です。新しい入力を切り替えとして準備するか、現在の入力を停止してください。",
		feederSwitchRequiresActive:
			"切り替え元のファイル入力がありません。通常のファイル入力として開始してください。",
		feederChannelNotReady:
			"チャンネルの状態は {status} です。ファイル入力は PROVISIONING または RUNNING のときに開始できます。",
		feederRunMissing:
			"現在の配信を確認できません。チャンネルを開始し、実行の作成完了後に再実行してください。",
		feederStopNotNeeded:
			"ファイル入力はすでに終了しています（状態: {status}）。画面を更新して現在の状態を確認してください。",
		feederStopBeforeDelete:
			"ファイル入力を削除する前に停止してください。停止完了後に画面を更新して削除を再実行してください。",
		feederShutdownPending:
			"ファイル入力の停止確認中です。しばらく待って画面を更新し、停止完了後に削除してください。",
		feederStateChanged:
			"処理中にファイル入力セッションの状態が変わりました。画面を更新し、現在の状態を確認してから再実行してください。",
		feederChannelNotFound:
			"選択したチャンネルは存在しません。チャンネル一覧を更新し、利用可能なチャンネルを選択してください。",
		feederSourceCredentialMissing:
			"選択したストレージ認証情報は利用できません。入力ファイルを読み取れる認証情報を選択または作成してください。",
		feederSrtCredentialInvalid:
			"選択した SRT パスフレーズ認証情報は利用できないか、種類が正しくありません。SRT パスフレーズ用の認証情報を選択してください。",
		feederSourceUnreadable:
			"入力ファイルを読み取れません。ストレージ認証情報、バケット、オブジェクトパス、読み取り権限を確認してから再実行してください。",
		scheduleLeadTimeTooShort:
			"放送開始までにチャンネル起動に必要な {seconds} 秒を確保できません。放送開始を遅らせるか、起動時刻を早めてください。",
		scheduleFireTimeNotFuture:
			"現在より後の実行時刻を選択し、スケジュールアクションを再登録してください。",
		scheduleOutsideRunWindow:
			"このスケジュールアクションはチャンネルの最大配信時間を超えています。実行時刻を早めるか、最大配信時間を延長してください。",
		scheduleContentNotFound:
			"選択した差し込みコンテンツは現在のエンコーディングで利用できません。コンテンツ一覧を更新して選び直してください。",
		scheduleContentNotReady:
			"選択した差し込みコンテンツの状態は {status} です。READY になるまで待ち、一覧を更新してから再実行してください。",
		scheduleNotCancellable:
			"このスケジュールアクションはすでに {status} のためキャンセルできません。スケジュールを更新して最新の状態を確認してください。",
		contentRequestConflict:
			"このリクエスト ID は別の差し込みコンテンツ設定に使用されています。新しいリクエスト ID で意図した差し込みを実行してください。",
		contentStateChanged:
			"差し込みの受付前に現在の配信またはエンコーダーが変わりました。画面を更新し、チャンネルが RUNNING、入力が CONNECTED であることを確認してから再実行してください。",
		contentRequestBlocked:
			"この差し込み要求はまだ開始できません。スケジュールで現在の差し込み状態を確認し、再実行するか新しいリクエスト ID を使用してください。",
		contentInsertNotActive:
			"現在再生中の差し込みコンテンツはないため、停止操作は不要です。予約済みの差し込みを更新して現在の状態を確認してください。",
		contentReservationNotCancellable:
			"この差し込み予約はすでにキャンセルできない状態です。予約済みの差し込みを更新して最新の状態を確認してください。",
		// C36 (WP-A2): the slate compatibility preflight.
		slateIncompatible:
			"この素材はライブ配信と一致しません。Bitmovin では READY として登録されますが、差し込み時に失敗します。フレームレート、音声サンプルレートなどが入力と一致する素材を選んでください。",
		slateUnsupportedImage:
			"静止画スレートを登録できませんでした。JPG または PNG を使い、差し込み時に表示時間を指定してください。",
		slateUninspected:
			"素材の検査がまだ完了していません。互換性チェックの完了を待ってから、もう一度登録してください。",
		slateSourceUnsupported:
			"このストレージ認証情報は差し込み素材に使えません。S3、S3 互換、GCS（HMAC）、Azure Blob のいずれかにあるファイルを選んでください。",
		alertChannelNotFound:
			"選択したチャンネルは存在しません。チャンネル一覧に戻り、利用可能なチャンネルを選択してからルールを追加してください。",
		alertAlreadyResolved:
			"このアラートはすでに解決済みです。画面を更新して最新の状態を確認してください。",
	},
	nextAction: {
		outputUnknownTitle: "出力の配信状況を確認",
		outputUnknownBody:
			"出力の更新を確認できていません。出力モニタリングを確認してください。",
		goOutput: "出力を確認",
		regionLabel: "次にやること",
		startEncoderTitle: "チャンネルを開始する",
		startEncoderBody:
			"チャンネルはまだ起動していません。開始するとエンコーダーが起動し、入力の接続を待ちます。起動にかかる時間はリージョンや構成で異なります。",
		recoverTitle: "前回の配信の状態を確認してください",
		recoverBody:
			"診断と終了理由、エンコーダーの状態を確認してから次の操作を選んでください。",
		bootTitle: "起動中",
		bootBody: "起動にかかる時間はリージョンと設定によって異なります。",
		stoppingTitle: "停止処理中",
		stoppingBody:
			"エンコーダーを停止しています。下のステップログに停止手順が出ます。完了するとチャンネルは STOPPED になります。",
		connectInputTitle: "入力を接続してください",
		connectInputBody:
			"エンコーダーは起動済みで、入力の接続を待っています。映像を受信するまではスレートも表示できません。ファイル入力を開始するか、入力先URLへ映像を送信してください。",
		outputTitle: "最初のセグメントを待っています",
		outputBody:
			"入力は接続済みです。出力先の最初のメディアセグメントを待っています。",
		alertsTitle: "アラートが発生中です",
		alertsBody:
			"配信中にアラートの条件を検出しました。内容を確認して対処するか、チャンネルを停止してください。",
		alertsUnknownTitle: "アラート状態を取得できませんでした",
		alertsUnknownBody:
			"アラート一覧を読み込めないため、アラートの有無を確認できません。アラートのカードを開き、もう一度取得してください。",
		/* An unreadable provider state proves neither running nor stopped. */
		providerUnknownTitle:
			"Bitmovin の最新のエンコーダー状態を確認できていません",
		providerUnknownBody:
			"30 秒ごとに状態を取得し直します。配信の停止は行えます。",
		onAirTitle: "オンエア中",
		onAirBody:
			"入力の接続と出力の更新を確認しました。発生中のアラートはありません。",
		startNewRunTitle: "新しい配信を開始",
		startNewRunBody:
			"前回の配信は終了しています。FINISHED のエンコードは再起動できないため、新しいエンコーダーで配信を開始します。チャンネルの設定、スケジュール、ルールは引き継がれます。",
		scheduledTitle: "予約時刻を待っています",
		scheduledBody:
			"予約した操作は指定時刻に自動で実行されます。手動で開始する必要はありません。",
		idleTitle: "チャンネルは停止中です",
		idleBody:
			"チャンネルは停止中で、待機中のスケジュールもありません。チャンネルを開始するか、スケジュールアクションを登録してください。",
		goFeeders: "ファイル入力へ",
		goSchedule: "スケジュールへ",
		goAlerts: "アラートへ",
		goManifests: "マニフェストへ",
		goSteps: "ステップログへ",
	},
	/* Six content levels: headings identify landmarks; descriptions explain their contents. */
	liveLayer: {
		/* Headings name concepts. Lead text lists contents; title help explains the concept. */
		operations: "チャンネルの状態",
		operationsLead: "アラート・マニフェスト・スレート予約",
		operationsHelp:
			"アラート、再生リンク、スレート予約を確認・操作する領域です。現在値は上の「配信状態」で確認できます。",
		programme: "番組・スケジュール",
		programmeLead: "番組の予定・コンテンツ差し込み・緊急停止。",
		input: "入力・疑似ライブ",
		inputLead: "入力先のアドレスとファイルからの送出状況。",
		delivery: "出力・配信",
		deliveryLead: "DVR・DNS・配信終了後の VOD 化・VMAF 品質キャプチャ",
		deliveryHelp:
			"出力グループ、マニフェスト、DVR、配信終了後の VOD 化、VMAF 品質レポートを確認できます。",
		diagnostics: "診断・履歴",
		diagnosticsLead: "エンコーダーの統計、配信履歴、初期設定。",
		danger: "取り消せない操作",
		dangerLead: "実行後は元に戻せないため、内容を確認してください。",
	},
	/* Explain operational differences: input and output are separate observations; slate insertion is distinct from input switching, overlays and input-loss slates; file sources are not provider Input resources; automatic shutdown can precede the scheduled end. */
	liveHelp: {
		ingest:
			"RTMP または SRT で接続する入力先のアドレスとストリームキーです。方向(push / listener / caller)は入力設定で決まります。ここに映像が届くと、入力・エンコーダーの状態に受信中と表示されます。",
		heartbeat:
			"30 秒ごとにエンコーダーから入力とエンコードの統計を取得します。出力先の更新は出力モニタリングで、実際の再生はプレビューなどで別途確認してください。",
		origin:
			"HLS プレイリストのセグメント更新、ENDLIST、ライブエッジの遅延を表示します。",
		schedule:
			"指定時刻にチャンネルの開始・停止・スレート挿入を実行する予約です。予約、実行要求、エンコーダーによる受付、実際の出力での確認を分けて表示します。停止は予定時刻を過ぎても実行しますが、開始・スレート挿入は遅れすぎると実行しません。",
		slate:
			"番組に上書きして差し込むコンテンツ(スレート)の予約です。予約済みは現在挿入中であることを示しません。AWS MediaLive の input switch・static image overlay・input-loss slate とは別の機能で、入力の切り替えや静止画の重ね合わせは行いません。",
		insertion:
			"差し込むコンテンツをここで登録します。指定時刻の挿入は下の「スケジュールアクション」で設定します。",
		insertionStop:
			"「スケジュールアクション」で挿入した内容を今すぐ停止します。予約リストには影響しません。",
		feeders: "保存済みの MP4 を繰り返し送出し、ライブチャンネルへ入力します。",
		runtimeCap:
			"安全のための自動停止です。稼働時間がこの分数に達するとチャンネルを自動で停止します(稼働開始を確認した時点から計測)。予定している番組終了より前に停止することがあり、停止が完了するまでが課金対象です。",
		liveToVod:
			"配信終了後に、ライブ出力から VOD 用のマニフェストを作成します。配信中に書き出されたセグメントをそのまま使うため、別途アーカイブを録画する AWS の Archive output group と同じものではありません。",
	},
	/* Live-specific step names follow operator tasks without renaming the shared VOD labels. */
	liveMirror: {
		privateConflict:
			"非公開の複製先に公開の書き込みもあります。複製元の公開設定か複製先を変更してください。",
		accessOverlap:
			"公開設定の異なる出力が同じ S3 オブジェクトに書き込む可能性があります。パスを分けるか公開設定をそろえてください。",
		unresolved: "複製先を確認できません。出力先の設定を確認してください。",
		title: "ストレージ同時出力",
		enable: "ストレージにも同時出力する",
		help: "セグメントとマニフェストを元のパスに複製します。S3 の複製先ごとに非公開か複製元の公開設定の継承を選べます。",
		access: "S3 複製先の公開設定",
		choose: "公開設定を選択",
		private: "非公開",
		inherit: "各複製元の設定を継承",
		confirmTarget: "出力先を確認",
		effective: "適用される設定　{access}",
		review: "{keys} の出力先と公開設定を確認してください。",
		invalidDraft:
			"保存した複製先に欠落またはキーの重複があります。複製先をすべて設定し直してください。",
		restart: "複製先をリセット",
		details: "出力先ごとの S3 公開設定",
		copy: "複製",
		direct: "直接",
		confirm: "表示された S3 複製先への公開書き込みを確認しました。",
		paused:
			"Live 下書きの復元と自動保存は一時停止中です。保存済みの下書きは保持されます。",
		unsupported:
			"複製先にはS3などのストレージを選択してください。MSLや配信サーバーは指定できません。",
		sameDestination:
			"主出力とは異なるストレージ認証情報かバケットを選択してください。",
		unavailable:
			"複製先の認証情報を利用できません。ストレージの認証情報を選択してください。",
	},
	liveArchive: {
		title: "MP4 アーカイブ",
		recordingRun: "録画の配信回",
		runUnavailable:
			"この配信回の録画先を特定できません。停止時に記録した保存先をストレージで確認してください。",
		enable: "MP4 アーカイブを保存",
		help: "既存の H.264 映像 1 本と AAC 音声を、ライブ配信と同時に保存します。別のエンコードは作成しません。保存先はストレージのみで、Akamai MSL は選択できません。",
		requiresStreams:
			"先に「エンコード」で H.264 映像と AAC 音声を追加してください。",
		video: "映像",
		audio: "AAC 音声",
		selectStream: "ストリームを選択",
		unavailableStream: "選択したストリームがありません。選び直してください",
		unavailableDestination:
			"選択したストレージがありません。選び直してください",
		destination: "アーカイブの保存先",
		separateStorage: "アーカイブ専用ストレージ",
		originStorage: "既存の主ストレージ出力",
		mirrorStorage: "既存のミラーストレージ出力",
		credential: "接続情報",
		bucket: "バケット / コンテナ",
		path: "アーカイブの保存パス",
		pathHelp:
			"初回は指定パスに保存し、2回目以降の配信は配信ごとのフォルダーに保存します。チャンネルを複製するときは別の保存パスを選んでください。ストレージの複製先にも保存しますが、同じ保存先には重複して書き込みません。MSL のミラーとは併用できません。",
		filename: "ファイル名",
		access: "アーカイブのアクセス権",
		private: "非公開を指定（既定）",
		publicRead: "公開読み取りを許可",
		destinationDefault: "保存先の既定値を使用（権限を指定しない）",
		verifyAfterStop:
			"停止後にファイルを取得・再生し、映像と音声の長さを確認してください。非公開にする場合は PRIVATE を指定し、バケットポリシーなどで公開されていないことも確認します。保存先の既定値を使うと公開される場合があります。ライブ再生の確認だけでは、アーカイブが正しく保存されたかは判断できません。",
	},
	liveRendition: {
		inputPosition: "入力トラック位置",
		inputPositionHint:
			"0から始まる入力トラック番号です。未指定時は映像0、音声1を使います。",
		inputPath: "入力パス",
		inputPathHint: "未指定時は入力プロトコルの既定パスを使います。",
		outputPath: "メディア保存先サブディレクトリ",
		outputPathHint:
			"自動生成される保存先全体を置き換えます。コンテナごとに別フォルダーを指定してください。/ は出力先のルートです。",
		segmentNaming: "セグメントファイル名パターン",
		segmentNamingHint:
			"%number%を含む、ディレクトリなしのファイル名です。未指定時は自動命名を使います。メディア形式はコンテナで決まります。",
		segmentTemplate: "セグメント命名テンプレート",
		segmentTemplateHint:
			"%number%と{rand_chars:8}で再起動ごとに接頭辞を変えられます。{segment_rand_chars:8}はセグメントごとに変わります。パターンかテンプレートの一方を指定します。",
		initName: "初期化セグメントのファイル名",
		storageRequired:
			"メディアのファイル名とパスはストレージ出力で指定できます。MSLとLive Media Ingestは配信先の設定を使います。",
		ownContainerRequired:
			"メディアファイルを指定するには、この音声の独立コンテナを有効にしてください。",
		clearMediaSettings: "メディアのファイル名とパスをリセット",
		conflictingNaming:
			"セグメントファイル名パターンか命名テンプレートの一方を指定してください。",
		invalidSegmentName:
			"%number%またはセグメントごとのランダムテンプレートを含むファイル名を使ってください。ディレクトリやURLの文字は使えません。",
		initRequiresFmp4:
			"初期化ファイル名の指定にはfMP4コンテナが必要です。fMP4に戻すか、メディア設定をリセットしてください。",
		invalidInitName:
			"ディレクトリやURLの文字を含まない初期化ファイル名を指定してください。",
		invalidOutputPath:
			"親ディレクトリ参照、エンコードされたパス、空白、URLの文字を含まないサブディレクトリを指定してください。",
		sharedFolder:
			"Liveのメディアコンテナごとに別の保存先フォルダーを指定してください。このパスは別のレンディションと重複しています。",
	},
	moqReadiness: {
		checking: "MoQ プレビュー設定を確認中…",
		ready: "MoQ プレビュー設定済み",
		"publisher-only": "配信のみ",
		"needs-configuration": "MoQ プレビューの設定が必要",
		"binding-unverified": "既存 MoQ 出力のプレビュー可否を判定できません",
		unavailable: "MoQ プレビュー設定を確認できませんでした",
		advisory: "Relay 接続と再生は配信開始後に確認します。",
		recheck: "再確認",
		"credential-unavailable": "MoQ Relay の資格情報を確認してください。",
		"namespace-unsupported":
			"プレビューには namespace が1要素である必要があります。",
		"subscriber-url-missing":
			"プレビューを有効にするには購読 URL を設定してください。",
		"subscriber-url-invalid": "有効な HTTPS の購読 URL を設定してください。",
		"subscribe-only-required": "購読専用の URL を別に設定してください。",
		"subscriber-expired":
			"設定上の有効期限を過ぎています。Cloudflare の購読トークンを更新してください。",
		"subscriber-draft-mismatch":
			"プランと同じ MoQT draft の Cloudflare 購読エンドポイントを設定してください。",
		"player-license-unavailable":
			"組織の Player ライセンスを確認してください。",
		"player-bundle-unavailable": "Player Web X バンドルを確認してください。",
	},
	liveOrigin: {
		saveFailed: "再生 URL を保存できませんでした。",
		title: "オリジンの視聴 URL",
		hls: "HLS 視聴 URL",
		dash: "DASH 視聴 URL",
		urlHint:
			"認証情報、クエリ、フラグメントを含まない公開 HTTPS URL を入力してください。",
		standardOnly:
			"オリジンの視聴 URL は通常の HLS・DASH プレビューで設定できます。",
		changed:
			"視聴 URL が更新されました。編集欄を開き直すと最新の設定を読み込めます。",
	},
	liveWizard: {
		moqDraft: "MoQT ドラフト",
		moqNamespace: "トラック名前空間",
		moqNamespaceHelp: "名前空間の要素を1行ずつ入力します。",
		moqCatalog: "MoQ のカタログはリレー経由で配信されます。",
		outputWidth: "幅（px）",
		outputWidthHint:
			"空欄は入力の縦横比を継承します。幅と高さの両方を指定すると出力サイズを固定します。片方だけの指定は 16:9 として Live HD の範囲を判定します。",
		customLiveNotice: "この設定では Custom Live になります。",
		liveService: "ライブ配信方式",
		liveAutomatic: "自動（Live HD または Custom Live）",
		liveChannel: "24/7 常時配信チャンネル",
		channelNotice:
			"24/7 対応の契約が必要です。停止まで課金が続く場合があります。配信中は組織の同時チャンネル数とライブエンコード数の両方にカウントされます。",
		customLiveExplanation:
			"次の理由により、Custom Live の課金方式で開始します。",
		customMissingFps:
			"出力フレームレートが未指定です。値を指定すると Live HD への適合を確認できます。",
		customCodec: "コーデック {actual} はLive HD（H264 / AAC）の範囲外です。",
		customOutputProtocol: "選択した出力プロトコルはCustom Liveを使用します。",
		customInputProtocol:
			"{actual} 入力での Live HD 利用可否を判定できません。対応を確認できる入力は RTMP・冗長 RTMP・SRT です。",
		customInput:
			"{actual} が入力依存または未指定のため、Live HDへの適合を確認できません。",
		customVideoCount: "映像ストリーム数 {actual}：Live HDは最大{limit}本です。",
		customHdCount: "HD映像ストリーム数 {actual}：Live HDは最大{limit}本です。",
		customLongEdge: "映像の長辺 {actual}px：Live HDの上限は{limit}pxです。",
		customShortEdge: "映像の短辺 {actual}px：Live HDの上限は{limit}pxです。",
		customFps: "フレームレート {actual}fps：Live HDの上限は{limit}fpsです。",
		customVideoBitrate:
			"映像ビットレート {actual}bps：Live HDの1本あたりの上限は{limit}bpsです。",
		customPixels: "映像の合計画素数 {actual}：Live HDの上限は{limit}です。",
		customTotalBitrate:
			"映像の合計ビットレート {actual}bps：Live HDの上限は{limit}bpsです。",
		customAudioCount: "音声ストリーム数 {actual}：Live HDは最大{limit}本です。",
		customAudioBitrate:
			"音声ビットレート {actual}bps：Live HDの上限は{limit}bpsです。",
		customSampleRate:
			"音声サンプルレート {actual}Hz：Live HDの上限は{limit}Hzです。",
		customChannels: "音声チャンネル数 {actual}：Live HDは最大{limit}chです。",
		customMode:
			"エンコードモード {actual} はLive HDのシングルパス方式の範囲外です。",
		customPreset: "プリセット {actual} はLive HDの対応範囲外です。",
		customManifests:
			"出力マニフェスト数 {actual}：Live HDは最大{limit}本です。",
		stepScheduleActions: "スケジュール",
		presetRetained:
			"保存されたプリセットは現在のLive用候補にありません。別の値を選ぶまで保持し、実行前に設定を検証します。",
	},
	/* In-page navigation uses a side rail on wide screens and a menu on narrow screens. */
	liveNav: {
		regionLabel: "セクション",
		jumpTo: "セクションへ移動",
		jumpToClose: "閉じる",
	},
	/* Use one polite live region and announce only changes. */
	liveAnnounce: {
		ingestConnected: "入力が接続されました。",
		ingestDisconnected: "入力が切断されました。",
		heartbeatFresh: "ハートビートが最新に戻りました。",
		heartbeatStale: "ハートビートの更新が途切れました。",
		alertOpened: "アラートが発生しました(発生中 {count} 件)。",
		alertResolved: "アラートが解決しました(発生中 {count} 件)。",
		scheduleArmed: "{time} に {action} を予約しました。",
		scheduleCancelled: "予約を取り消しました。",
	},
	status: {
		regionLabel: "チャンネルの状況",
		ingest: "Ingest",
		ingestConnected: "接続済み",
		playable: "プレビュー用リンク",
		never: "未受信",
		unknown: "データなし",
		awaitingData: "データ待ち",
		none: "なし",
		clockSkew: "時刻ずれ",
		secondsAgo: "{seconds}秒前",
		summaryNextFire: "次回 {action} {time}",
		summaryNoneArmed: "待機なし",
		summaryFeeders: "{count} 稼働",
		summaryRenditions: "{count} レンディション",
		summaryOpenAlerts: "{count} 件発生中",
		summaryStepsDone: "{done}/{total} 完了",
		summaryStreams: "{count} ストリーム",
		summaryLinks: "{count} 本",
		summaryUnavailable: "取得できませんでした",
		readUnavailable:
			"現在の情報を取得できませんでした。もう一度取得してください。情報が表示されている場合は、最後に取得できた内容です。",
		/* Two duration cells in the page header. */
		nextEvent: "次の予定",
		nextEventIn: "{countdown}後に{action}",
		nextEventOverdue: "{action}が{countdown}超過",
		nextEventSlate: "スレート {seconds}秒",
		runtime: "エンコーダー稼働",
		runtimeElapsed: "経過 {elapsed}",
		runtimeRemaining: "経過 {elapsed} · 残り {remaining}",
		runtimeCapReached: "経過 {elapsed} · 上限に到達",
		/* Post-run values freeze at shutdown; they do not include the current time. */
		summaryResolvedAlerts: "解決済み {count} 件",
	},
	notFound: {
		title: "ページが見つかりません",
		body: "URL が誤っているか、リンク先のジョブやレポートが削除されています。",
		backToDashboard: "ダッシュボードに戻る",
	},
	dashboard: {
		accountUnavailable: "アカウントを取得できません",
		setupEyebrow: "はじめに",
		setupHeading: "最初のエンコードを始めましょう",
		setupIntro:
			"アカウントと出力先を登録したら、VOD または Live を作成できます。次に行う操作を強調して表示しています。",
		setupAccount: "Bitmovin アカウントを登録",
		setupAccountDescription:
			"Bitmovin API キーを登録し、既定のリージョンとエンコーダーバージョンを選びます。",
		setupOutput: "出力先を登録",
		setupOutputDescription:
			"エンコードした映像やマニフェストの保存先となるストレージの認証情報を登録します。VOD の入力には認証情報なしで公開 HTTPS 動画も使えます。",
		setupEncode: "VOD ジョブまたは Live チャンネルを作成",
		setupEncodeDescription:
			"既存の動画ファイルを変換するなら VOD、入力ストリームを受けて配信するなら Live を選びます。ウィザードで入力・ラダー・配信設定を進められます。",
		setupAddAccount: "Bitmovin アカウントを登録",
		setupAddOutput: "出力先を登録",
		setupManageOutputs: "出力先を管理",
		setupCreateVod: "VOD ジョブを作成",
		setupCreateLive: "Live チャンネルを作成",
		setupRegistered: "登録済み",
		setupNext: "次のステップ",
		setupAskAdministrator: "管理者に登録を依頼してください。",
		setupAskOperator:
			"オペレーターまたは管理者に、最初のジョブやチャンネルの作成を依頼してください。",
		setupPrepareFirst: "アカウントと出力先を登録すると、作成に進めます。",
		setupLiveOnly:
			"現在の出力先は Live に対応しています。VOD を作成するには VOD に対応した出力先を登録してください。",
		setupUsageNote:
			"アカウント登録後は、このアプリ以外で実行したエンコードも含めた使用量をここで確認できます。",
		setupLoading: "ワークスペースの状態を確認しています…",
		setupLoadFailed: "初期設定の状況を確認できませんでした。",
		setupPermissionsLoading: "操作権限を確認しています…",
		setupPermissionsFailed: "操作権限を確認できませんでした。",
		allPanelsHidden: "すべてのダッシュボードパネルが非表示になっています。",

		heading: "ダッシュボード",
		panelsButton: "表示パネル",
		panelsHint:
			"表示するパネルを選びます。選択内容はこのブラウザーに保存されます。",
		panelsUsage: "使用量",
		panelsReset: "すべて表示",
		trends: "傾向分析",
		loadFailed: "概要を読み込めませんでした:",
	},
	insights: {
		encodedVolume: "エンコードデータ量 / 日 (GiB)",
		egressVolume: "転送量 / 日 (GiB)",
		statisticsNote:
			"選択したアカウントと期間の統計に基づき、このアプリ以外の使用量も含みます。",

		clear: "DRM なし",
		codecs: "コーデック",
		containers: "コンテナ",
		drm: "DRM",
		formatMix: "配信フォーマット構成(直近の完了ジョブ)",
		jobsByDay: "ジョブ数/日(14 日間)",
		liveAirtime: "ライブ放送時間(チャンネル別・7 日間)",
		minutesByDay: "1日あたりのエンコード時間（実時間・14日間）",
		moreChannels:
			"+{count} チャンネルは非表示です(放送時間上位 10 件まで表示)。",
		noFinishedJobs: "完了ジョブがまだありません。",
		noJobsYet: "期間内のジョブがまだありません。",
		noLiveRuns: "期間内のライブ実行がありません。",
		seriesCanceled: "キャンセル",
		seriesError: "エラー",
		seriesFinished: "完了",
		seriesMinutes: "分",
		seriesOther: "進行中・その他",
		unparsedPlans:
			"保存済みプランのうち {count} 件を読み取れなかったため、フォーマット構成の集計から除外しました。",
	},
	jobs: {
		stepCount: "ステップ {done}/{total}",
		stageSource: "Webhook",
		downloadStage: "入力ファイルのダウンロード",
		analysisStage: "入力ファイルの解析",
		generalAnalysisStage: "解析",
		perTitleStage: "Per-Title 解析",
		encodeStage: "エンコード",
		muxingStage: "プログレッシブ多重化",
		encoderPoll: "最終照会（Poll）",
		noEncoderObservation: "エンコーダーの進捗待ち",
		progressCoverage: "進捗通知の登録 {active}/{total} 件",
		progressRegistered: "進捗通知 登録済み",
		progressNotRegistered: "進捗通知 登録なし",
		lastWebhook: "Webhook 最終受信",
		notReceived: "受信履歴なし",
		manifestNotification: "マニフェスト",
		encoderProgress: "エンコーダーの進捗",
		encoderProgressHelp:
			"Webhook は工程ごとの進捗を示します。定期取得（Poll）では Bitmovin にエンコード全体の進捗を照会します。ジョブのステップ数には出力先の準備なども含みます。",
		encoderHistory: "エンコーダーの履歴",
		awaitingQcDeletionBlocked:
			"QC 判定が完了するまで、このジョブは削除できません。",
		columns: "表示列",
		title: "VOD ジョブ",
		importWorkOrders: "作業指示を取り込む",
		newJob: "VOD ジョブを作成",
		// QC gate column + filter .
		qc: "QC",
		qcPass: "Pass",
		qcFail: "Failure",
		filterByLabel: "ラベルで絞り込み…",
		selectAllLoaded: "読み込み済みのジョブをすべて選択",
		loadFailed: "ジョブを読み込めませんでした。",
		label: "ラベル",
		all: "すべて",
		deleteConfirmMany:
			"各ジョブと、その VMAF レポート・ローカルスナップショットを削除します。Bitmovin 側のエンコーディングには手を付けません。取り消せません。",
		deleteConfirmOne:
			"このジョブと、その VMAF レポート・ローカルスナップショットを削除します。Bitmovin 側のエンコーディングには手を付けません。取り消せません。",
		rerunning: "再実行しています…",
		rerunSelected: "選択したジョブを再実行",
		noActiveInSelection: "選択に QUEUED / RUNNING のジョブがありません",
		noTerminalInSelection:
			"選択に終了済みのジョブがありません。先にキャンセルしてください",
		rerunFailed: "再実行に失敗しました",
		rerunUnconfirmed:
			"新しいジョブは作成済みです。キューへの登録を確認できなかったため、再実行する前にジョブの状態を確認してください。",
		cancelFailed: "キャンセルに失敗しました",
		bulkDeleteFailed: "一括削除に失敗しました",
		deleteFailed: "削除に失敗しました",
		noMatches: "現在の絞り込み条件に一致するジョブはありません。",
		emptyHint:
			"ジョブがまだありません。「VOD ジョブを作成」から始めてください。",
		loadMore: "さらに読み込む",
		statusDraft: "下書き",
		statusQueued: "待機中",
		statusRunning: "実行中",
		statusAwaitingQc: "品質確認待ち",
		statusFinished: "完了",
		statusError: "失敗",
		statusCanceled: "キャンセル済み",
		statusQcFailed: "品質基準未達",
		providerFailure:
			"エンコードに失敗しました。技術情報を確認してから再実行してください。",
		technicalDetails: "技術情報",
		providerFailureDetail: "エンコードサービスのエラー詳細",
	},
	livePreview: {
		observations: "ブラウザーでの配信状況",
		hls: "オリジン · HLS 完了セグメント",
		variant: "HLS 先頭画質 · 完了セグメント",
		audio: "HLS 音声 · 完了セグメント",
		dash: "オリジン · DASH MPD",
		playerEvent: "プレイヤーの最終イベント",
		lastAdvanced: "最終更新",
		fetched: "取得",
		unchangedSince: "同じ値を観測",
		staticMpd: "静的 MPD",
		final: "配信終了",
		readFailed: "読み込み失敗",
		playing: "再生中",
		waiting: "バッファリング",
		stalled: "受信停滞",
		paused: "一時停止",
		ended: "再生終了",
		error: "再生エラー",
	},
	playback: {
		skipToDetail: "ジョブ詳細へ移動",
		railLabel: "再生とマニフェスト",
		whyNoUrl: "再生可能な URL がありません",
		enlarge: "拡大表示",
		previewTitle: "再生プレビュー",
		retry: "再生を再試行",
		mp4FileMissing: "保存先にMP4ファイルがありません。",
		webmFileMissing: "保存先にWebMファイルがありません。",
		accessDenied:
			"出力へのアクセスが拒否されました（401/403）。非公開出力の場合は、再生URLの認証と読み取り権限を確認してください。",
		storageAccessDenied:
			"保存先がMP4の取得を拒否しました。認証情報と読み取り権限を確認してください。",
		previewWhileRunning: "エンコード実行中 — 生成中のマニフェストで再生",
		previewWaitingForOutput:
			"映像出力を確認できるまで再生を待機しています。確認でき次第、自動で再生します。",
		previewPlayNow: "今すぐ再生",
		previewAfterFinish: "エンコード完了後に、ここで再生を確認できます。",
		initialManifestTimeout:
			"初回の再生準備を時間内に確認できませんでした。入力の送出と公開バッファーを確認し、再生を再試行してください。",
		waitingForFirstSegment:
			"チャンネルの最初のセグメントを待っています。エンコーダーが 1 つ書き出すまでマニフェストは公開されません(試行 {attempt} 回目)。",
		recovering:
			"再生が中断しています。Shaka Player が自動的に再試行しています。配信が復旧すると、この表示は自動的に消えます。",
		recoveryStalled:
			"60 秒経過しても再生が復旧していません。Shaka Player は再試行を続けています。配信経路と下記の再生前提条件を確認してください。",
		hlsUnsupported:
			"このブラウザーは HLS 再生に対応していません（hls.js とブラウザー標準 HLS のどちらも利用できません）。",
		dashUnsupported: "このブラウザーは DASH 再生に対応していません。",
		corsCheckTitle: "再生の前提条件",
		corsOk:
			"バケットの CORS 設定では、このページからのアクセスと Range 関連のヘッダー公開が許可されています。",
		corsNoRules:
			"バケットに CORS 設定がありません。ブラウザーからマニフェストとセグメントを取得するには、このページのオリジン（ドメインなど）を許可する必要があります。ファイルの公開設定だけでは再生できません。",
		corsOriginNotAllowed:
			"{origin} からの GET を許可する CORS ルールがないため、再生開始前にすべての取得がブロックされます。",
		corsRangeHeaderNotAllowed:
			"CORS 設定で Range リクエストヘッダーが許可されていません。ファイルの一部を取得する再生方式では、ブラウザーの事前確認リクエストが拒否されます。",
		corsMissingExposeHeaders:
			"CORS 設定で {headers} が公開されていません。必要なレスポンスヘッダーはプレイヤーにより異なるため、この結果だけでは影響を否定できません。Access-Control-Expose-Headers に追加し、ブラウザーのネットワークログでマニフェストとセグメントの取得を確認してください。",
		corsMissingExposeHeadersAdvisory:
			"CORS 設定で {headers} が公開されていません。ただし、オープンソース版 HLS プレビューの hls.js は、このヘッダーが公開されていない状態でも再生できます。この項目は参考情報であり、今回の再生失敗の原因とは判定していません。",
		corsDeclaredBase:
			"再生には、認証情報に設定した公開ベース URL を使います。ここで確認したのは元のバケットの CORS 設定です。URL がバケットを直接指す場合はこの設定を、CDN や別ドメインを指す場合は配信先の CORS 設定を確認してください。どちらを指すかは自動判定していません。",
		corsUnknownDriver:
			"このストレージサービスの CORS 設定は読み取れないため、CORS が原因かどうかは判定できません。",
		corsUnknownForbidden:
			"この認証情報にはバケットの CORS 設定を読む権限(s3:GetBucketCORS)がないため、CORS が原因かどうかは判定できません。",
		corsUnknownNoBucket:
			"この出力は HTTP で配信されないため、CORS 設定はありません。",
		licenseDomainRefused:
			"Player ライセンス: このドメインは設定された Bitmovin Player キーで許可されていません。Bitmovin ダッシュボードにこのホストを登録するか、hls.js / Shaka Player（既定）へ戻してください。",
		corsCheckFailed: "バケットの CORS 設定を確認できませんでした。",
		reasonNoCredential:
			"この出力先が使用する認証情報が見つからないため、公開ホストが判定できません。",
		reasonNotPublic:
			"出力 ACL は公開読み取りを指定していません。匿名アクセスの可否はストレージや CDN の配信設定で決まります。",
		anonymousHlsCheck: "HLS の匿名アクセスを確認",
		anonymousHlsChecking: "HLS のアクセスを確認中…",
		anonymousHlsChecked:
			"確認対象の HLS プレイリストを匿名で取得できました（{time}）。",
		anonymousHlsUnconfirmed:
			"このブラウザーでは、セグメントを含む HLS プレイリストの匿名取得を確認できませんでした。",
		reasonAzureNoAcl:
			"Azure には Blob 単位の ACL がなく、匿名アクセスはコンテナ単位の設定です。そのためプランからは公開状態を判定できません。認証情報に公開ベース URL を設定してください。",
		reasonOciCompatAuth:
			"OCI の S3 互換エンドポイントは、公開読み取りのオブジェクトであっても認証を要求します。ネイティブ API のパスまたは事前認証リクエスト（PAR）を、公開ベース URL として認証情報に設定してください。",
		reasonSftpNoHttp:
			"SFTP 出力は HTTP で配信されません。前段のオリジンにパスをコピーして使用してください。",
		reasonNoBuckets:
			"この認証情報には HTTP で参照できるバケットがないため、再生 URL を作成できません。",
		reasonMissingConfig:
			"公開 URL の組み立てに必要な {field} が、認証情報に設定されていません。",
		reasonBadBaseUrl:
			"{bucket} に設定された公開ベース URL は使用できません。クエリやフラグメントを含まない絶対 http(s) URL を指定してください。",
		reasonInsecureEndpoint:
			"この出力は https ではなく http で配信されています。ブラウザーは混在コンテンツとしてブロックします。TLS 付きのオリジンを前段に置き、そのベース URL を認証情報に設定してください。",
		reasonMslEdgeUrlNotConfigured:
			"この Akamai MSL 認証情報には配信エッジのベース URL が登録されていないため、再生リンクを組み立てられません。認証情報に Akamai のエッジベース URL を登録してください。",
		openCredentialSettings: "認証情報を開く",
	},
	jobDetail: {
		uploadFailed: "「{file}」のアップロードに失敗しました",
		outputFailed: "出力ファイルのアップロードに失敗しました",
		checkS3Output:
			"S3 互換ストレージの出力先パスと書き込み権限を確認してください。",
		checkOutput: "出力先のパスと書き込み権限を確認してください。",
		encodingFailed: "エンコードに失敗しました",
		jobFailed: "ジョブの処理に失敗しました",
		standaloneAnalysisComplete: "解析完了",
		standaloneAnalysisPaused: "提供停止中",
		standaloneAnalysisJson: "解析 JSON",
		standaloneClipGeneration: "クリップ生成",
		standaloneClipsComplete: "完了",
		standaloneClipDownload: "{title} をダウンロード",
		encodingModeFromLadder: "ラダーごとに指定",
		vmafLoadFailed: "VMAFレポートを読み込めませんでした。",
		retryVmafOnly: "VMAFのみ再試行",
		retryVmafOnlyHint:
			"既存の出力を使ってローカルで再計算します。再エンコードは行いません。",
		vmafRunning: "VMAFを計算中です。",
		vmafRetryQueued:
			"VMAFの再試行を受け付けました。エンコードは再実行しません。",
		ridesInContainerOf: "{key} のコンテナに同梱",
		alsoCarries: "{keys} も同梱",
		chainIngest: "Ingest {mode} 位置 {position}",
		chainFile: "ファイル {type}",
		chainDolby: "Dolby {kind} {detail}",
		chainHdr10PlusVideoAuto: "HDR10+ 動画 (AUTO)",
		chainHdr10PlusVideo: "HDR10+ 動画 ({mode} 位置 {position})",
		chainHdr10PlusMetadata: "HDR10+ JSON メタデータ",
		chainTrim: "入力クリップ {kind}",
		chainConcat: "連結 位置 {position}",
		chainConcatMain: "連結 位置 {position}(メイン)",
		readByEncoding: "エンコード側が読み込み",
		renditions: "レンディション",
		videoRenditions: "映像",
		audioRenditions: "音声",
		subtitleRenditions: "字幕",
		colKey: "キー",
		colCodec: "コーデック",
		colResolution: "解像度",
		colChannels: "チャンネル",
		colBitrate: "ビットレート",
		colProfile: "プロファイル",
		colSampleRate: "サンプリングレート",
		colMode: "モード",
		colMuxings: "Muxing 数",
		/* Per-Title results describe actual encoder output, rather than requested renditions. */
		ptResults: "Per-Title 結果(エンコーダーが実際に生成したもの)",
		ptAbsent:
			"このジョブの結果は保存されていません。この機能より前のジョブも、Bitmovin にエンコーディングが残っている間（約90日）は結果を取得できます。",
		ptFailed: "結果を読み取れませんでした: {error}",
		ptCaptureNow: "今すぐ取得",
		ptCapturing: "取得中…",
		ptCaptureFailed: "取得に失敗しました: {error}",
		ptFromRun: "実行終了時に取得 — {at}",
		ptFromBackfill: "Bitmovin から後追いで取得 — {at}",
		ptScanStreamsListed: "一覧から取得したストリーム数",
		ptScanResultsCaptured: "取得した結果数",
		ptScanMuxingsListed: "一覧から取得した muxing 数",
		ptScanTemplatesListed: "一覧から取得したテンプレート数",
		ptScanTemplatesDeclared: "宣言されたテンプレート数",
		ptScanUnattributed: "関連付けなし",
		ptScanConfigErrors: "コーデック設定の読取り失敗数",
		ptScanDetailLabel: "取得結果の内訳",
		ptIncomplete:
			"一覧の取得を途中で終了したため、すべてのレンディションを表示できていない可能性があります。",
		ptConfigErrors:
			"コーデック設定 {count} 件を読み取れなかったため、該当行にパラメーターは表示されません。",
		ptNoResults:
			"取得は成功しましたが、結果ストリームは 1 件もありませんでした。このエンコーディングでは Per-Title アルゴリズムが何も生成していません。",
		ptColStream: "ストリーム",
		ptColApplied: "適用解像度",
		ptColAvgBitrate: "平均ビットレート",
		ptColMaxBitrate: "最大ビットレート",
		ptColSegments: "セグメント数",
		ptColMuxing: "Muxing",
		ptPathTitle:
			"このレンディションが実際に出力されたパスです。エンコード完了後に確定します。",
		ptDrmPathTitle: "この出力で {type} DRM を使って保存する暗号化ファイル",
		/* Include the object path in each copy button name so assistive technology can distinguish them. */
		ptCopyPath:
			"レンディション {rendition}・{muxing} の出力パスをコピー: {path}",
		ptCopyDrmPath:
			"レンディション {rendition}・{muxing} の {drm} 暗号化出力パスをコピー: {path}",
		ptColParams: "パラメーター",
		ptResultParamCount: "設定 {count} 項目",
		ptResultParamsLabel: "エンコーダーが選んだコーデック設定(実測)",
		ptResultParamsMissing: "記録なし",
		ptFromTemplate: "テンプレート {rendition} 由来",
		ptUnattributed: "関連付けなし（{count} 件）",
		// Keep the four fail-closed witnesses aligned with attributeResult.
		ptWhyUnattributed:
			"まずQC用ファイル名の一意な一致で結果を関連付けます。ファイル名がない場合、固定設定の結果はエンコーダーが返した固定設定の一致、自動選択の結果はテンプレート固有の出力パスの一意な一致を使います。パスの根拠がない自動選択の結果に限り、同じコーデックの自動選択テンプレートが1つなら関連付けます。対応先を特定できない結果は「関連付けなし」に残します。",
		perTitle: "Per-Title",
		perTitleScaled: "アルゴリズムが決定",
		noMuxings: "muxing なし",
		muxingDetail: "Muxing の詳細",
		viaDrmOutputs: "DRM リソースの出力経由で書き込み",
		filterChain: "フィルターチェーン",
		streamId: "ストリーム ID",
		codecConfigId: "コーデック設定 ID",
		planParameters: "プラン上のパラメーター",
		schemaDefault: "既定値",
		expandRow: "詳細を表示",
		expandRowNamed: "{rendition} の詳細を表示",
		collapseRowNamed: "{rendition} の詳細を隠す",
		collapseRow: "詳細を隠す",
		inputFiles: "入力ファイル",
		withheldInputPath: "入力パスは非公開",
		deletedCredential: "削除済みの認証情報",
		storageIo: "ストレージ入出力",
		storageInputs: "読み込み元",
		storageOutputs: "書き込み先",
		templatedPath: "テンプレート",
		playable: "再生可能",
		region: "リージョン",
		encoderVersion: "エンコーダーバージョン",
		encodingMode: "エンコーディングモード",
		labels: "ラベル",
		created: "作成日時",
		encodeDuration: "エンコード時間",
		encoderStartup: "エンコーダー起動時間",
		template: "テンプレート",
		templateRevBehind: "{name}(rev {launched} → 現在 {current})",
		templateDeleted: "テンプレート削除済み(rev {rev})",
		encodingId: "エンコーディング ID",
		loadFailed: "ジョブを読み込めませんでした。",
		loading: "ジョブを読み込んでいます",
		canceling: "キャンセルしています…",
		manifests: "マニフェスト",
		copyManifestUrl: "{kind} マニフェストの URL をコピー: {value}",
		copyManifestPath: "{kind} マニフェストのパスをコピー: {value}",
		play: "再生",
		vmafReports: "VMAF レポート",
		measureVmaf: "VMAF を再計測",
		// QC gate panel .
		fileQcPreparing: "出力 QC の準備中",
		fileQcWaiting: "出力 QC の判定待ち",
		fileQcVerifying: "配信先を検証中",
		fileQcPublished: "配信確認済み",
		fileQcBlocked: "公開を保留中",
		fileQcCanceled: "公開を中止",
		fileQcReport: "File QC レポートを見る",
		qcGateTitle: "QC ゲート",
		qcGateAwaiting: "測定待ち",
		qcGateMeasurementFailed: "測定失敗",
		qcGateNoVerdict: "判定なし",
		qcGateBlocking: "Failure の場合はマニフェストの生成を保留",
		qcGateMarkOnly: "Failure を記録して配信を続ける",
		qcGateAwaitingBody:
			"エンコードは完了しています。VMAF 測定の判定が出るまでマニフェスト生成を保留しています。",
		qcGateMetric: "指標",
		qcGateScope: "範囲",
		qcGateThreshold: "しきい値",
		qcGateTarget: "対象",
		qcGateActual: "実測値",
		qcGateResult: "結果",
		qcGateUnmeasured: "未測定",
		qcGateAllRenditions: "全レンディション",
		qcGateViewReport: "VMAF レポートを見る",
		qcGateExportJson: "レポート (JSON)",
		qcGateExportCsv: "レポート (CSV)",
		qcGateExportHtml: "印刷用レポート (HTML)",
		// Override-and-deliver .
		qcGateOverrideButton: "それでも配信する",
		qcGateOverrideConfirm: "Failure のまま配信を依頼する",
		qcGateOverrideConfirmNoVerdict: "判定なしで配信を依頼する",
		qcGateOverriding: "配信を依頼中…",
		qcGateOverridden: "{at} に Failure のまま配信を依頼しました。",
		qcGateOverriddenNoVerdict: "{at} に判定なしで配信を依頼しました。",
		qcGateOverrideFailed: "配信を依頼できませんでした。{error}",
		viewReport: "レポートを見る →",
		stepTimeline: "ステップ履歴",
		stepLogUnavailable: "このジョブのステップログはありません。",
		noResources: "このジョブのリソースはまだ記録されていません。",
		copyAsCurl: "cURL としてコピー",
		resourceId: "リソース ID",
		requeuing: "再実行を準備しています…",
		retryResume: "中断した処理を再開",
		creating: "作成しています…",
		rerunAsNew: "新しいジョブとして再実行",
		rerunWithFrameRecovery: "フレームを補って再実行",
		changeEncodingPriority: "エンコード優先度を変更",
		requestInfrastructureMove: "変更をリクエスト",
		infrastructureMoveRequested: "実行先の変更をリクエストしました。",
		infrastructureMoveFailed: "実行先の変更をリクエストできませんでした。",
		encodingPriority: "エンコード優先度",
		encodingPrioritySaved: "優先度を {priority} に変更しました。",
		encodingPriorityFailed: "エンコードの優先度を変更できませんでした。",
		decodingErrorPolicy: "デコードエラー時の処理",
		decodeStop: "エンコードを停止",
		decodeDuplicateFrames: "フレームを補う",
		copyAndEdit: "設定をコピーして編集",
		retryFailed: "再試行に失敗しました",
		alreadyTerminal: "このジョブは既に完了またはキャンセルされています。",
		auxConfigLabel: "{key} — 全設定",
		auxOutputs: "サムネイル・スプライト・キーフレーム",
		filterConfigLabel: "フィルター {key} — 設定",
		keyframeInline: "{time} 秒地点",
		keyframesHeading: "キーフレーム",
		paramsCount: "{count} 個のパラメーター",
		spriteInline: "ストリーム {stream} · {distance} {unit} ごと",
		spritesHeading: "スプライト(トリックプレイ)",
		thumbnailIntervalInline: "ストリーム {stream} · {interval}秒ごと",
		providerPsnr: "BitmovinのPSNR",
		providerPsnrChooseRendition: "映像レンディションを選択",
		thumbnailWidthInline:
			"ストリーム {stream} · 幅 {width}px · {count} 箇所（{unit}）",
		thumbnailInline: "ストリーム {stream} · {height}p · {count} 箇所({unit})",
		thumbnailsHeading: "サムネイル",
	},
	encodingActions: {
		title: "エンコード操作(上級)",
		lastStatus: "Bitmovin 側の最終ステータス",
		priority: "スケジューリング優先度",
		priorityShort: "優先度",
		priorityUpdated: "優先度を更新しました。",
		applying: "適用しています…",
		applyPriority: "優先度を適用",
		moveToInfrastructure: "インフラを変更",
		infrastructure: "インフラ",
		pickInfrastructure: "インフラを選択",
		infrastructureIdPlaceholder: "インフラ ID (UUID)",
		infrastructureIdHelp: "移動先のインフラ ID (UUID) を入力してください",
		moving: "移動しています…",
		encodingMoved: "エンコードを移動しました。",
	},
	storage: {
		title: "ストレージブラウザー",
		locationPresets: "保存先プリセット",
		selectCredential: "認証情報を選択…",
		//  (UX-02e): the option suffix for a credential this screen
		// cannot browse — was a hard-coded English "(not browsable)".
		notBrowsableSuffix: "（この画面から参照できません）",
		credential: "認証情報",
		bucket: "バケット",
		bucketAccessDenied:
			"この認証情報ではバケット（コンテナ）にアクセスできません。別のバケット専用の認証情報か、このバケットを参照する権限がない可能性があります。一覧に表示されてもアクセスできるとは限りません。別のバケットを選ぶか、権限のある認証情報を使ってください。",
		credentialRejected:
			"認証情報が拒否されました。アクセスキーとシークレットを確認し、必要なら登録し直してください。保存済みのシークレットは再表示できません。また、アプリが動く環境の時刻が15分以上ずれていないか確認してください。",
		bucketListDenied: "この認証情報ではバケット一覧を取得できません。",
		browseUnsupported:
			"この認証情報ではストレージを参照できません。バケット名とオブジェクトパスを直接入力するか、参照できるストレージ認証情報を選択してください。",
		noAccess: "（この認証情報ではアクセスできません）",
		findCredentialFor: "アクセスできる認証情報を探す:",
		searchingCredentials: "他の認証情報を確認しています…",
		credentialCanOpen: "アクセスできる認証情報:",
		noCredentialCanOpen:
			"他の認証情報でもこのバケットにアクセスできませんでした。このバケットへのアクセス権がある認証情報を登録してください。",
		noCredentialCanOpenTruncated:
			"確認した範囲では、アクセスできる認証情報が見つかりませんでした。確認件数の上限に達したため、すべては調べていません。",
		bucketName: "バケット名",
		bucketNamePlaceholder: "バケット名",
		listingBuckets: "バケット一覧を取得しています…",
		bucketListingUnavailable: "バケット一覧を取得できません",
		noBucketsListed:
			"この認証情報で参照できるバケットがありません。バケットが未作成か、一覧を取得する権限がない可能性があります。",
		open: "開く",
		useCurrentPrefix: "現在のプレフィックスを出力先にする",
		prefixBreadcrumb: "現在のフォルダー階層",
		credentialsLoadFailed: "ストレージ認証情報を読み込めませんでした。",
		loadMoreFailed: "追加の読み込みに失敗しました:",
		tryAgain: "再試行してください",
		listFailed: "オブジェクト一覧の取得に失敗しました",
		presetSaveFailed: "プリセットの保存に失敗しました",
		pickBucket: "参照するバケットを選択または入力してください。",
		pickCredential: "参照するストレージの認証情報を選択してください。",
		size: "サイズ",
		modified: "更新日時",
		useAsOutput: "出力先に使う",
		useAsInput: "入力に使う",
		inspect: "検査",
		emptyPrefix:
			"表示するファイルがありません。このパスにファイルがないか、絞り込み条件に一致していません。",
		filterByName: "名前で絞り込み",
		filterByExtension: "拡張子で絞り込み",
		extPlaceholder: "拡張子 (mp4)",
		loadingObjects: "オブジェクトを読み込んでいます",
		searchPrefix: "このプレフィックス内を検索…",
		filterInPrefix: "プレフィックス内で絞り込み…",
		loadMorePaged: "さらに読み込む(100 件/ページ)",
		selection: "選択中",
		input: "入力",
		output: "出力",
		saveAsPreset: "保存先プリセットとして保存",
		presetLabelPlaceholder: "プリセット名",
		presetRole: "プリセットの用途",
	},
	inspect: {
		undelivered: "検査は実行されませんでした。再検査で新しく依頼できます。",
		versionUnavailable:
			"素材の版を確認できません。読取権限とバージョン管理を確認してください。",
		queueUnconfirmed: "キューの応答を待っています。元の受付の状態を確認中です…",
		requesting: "検査を要求しています…",
		probing: "解析中:ファイルの先頭を、読み取り上限まで取得しています…",
		container: "コンテナ",
		bitrate: "ビットレート",
		streams: "ストリーム",
		rawJson: "JSON（ffprobe の全出力）",
		requestFailed: "検査の要求に失敗しました",
		inspecting: "検査しています…",
		reinspect: "再検査",
		historyTitle: "検査履歴({count})",
		failed: "検査に失敗しました",
		codec: "コーデック",
		profile: "プロファイル",
		resolution: "解像度",
		channels: "チャンネル数",
		sampleRate: "サンプリングレート",
		language: "言語",
	},
	fileQc: {
		pairReview: {
			open: "入力と出力を比較",
			hide: "比較を閉じる",
			title: "入力と出力の検査結果",
			report: "入力 QC を開く",
			missing:
				"入力の検査結果を取得できません。参照先とアクセス権を確認してください。",
			retry: "もう一度読み込む",
			format: "映像形式",
			frames: "実測フレーム数",
			duration: "ファイルの長さ",
			timeBase: "時刻の単位（秒）",
			loudness: "ラウドネス",
			multiple: "複数トラック",
			details: "検出した区間",
			excluded: "検査対象外",
			unknown: "記録なし",
			none: "検出なし",
			count: "{count} 区間",
			profile:
				"黒画面・静止・無音の検査範囲は、ファイルごとの設定で異なります。検査対象外の項目は、出力で解消したかどうかを判断できません。",
			timeline:
				"フレームの表示間隔を照合できませんでした。枚数が同じでも、表示時刻の一致は確認できません。",
			edges:
				"冒頭や末尾の黒画面です。リーダーや余白の長さが納品仕様に合うか確認してください。",
			middle:
				"場面の切り替わりや暗転の演出か、映像が途切れていないかを前後の映像で確認してください。",
			still: "同じ映像トラックで、黒画面の中に静止区間があります。",
			inside:
				"この静止区間は黒画面の中にあります。黒画面の指摘とあわせて確認してください。",
			quiet: "無音と重なる部分があります。音声も確認してください。",
			scope: "区間の重なりは、読み込んだ指摘の範囲で表示します。",
			local: "手元のファイルで映像を比較",
			localHelp:
				"入力と出力のファイルを選ぶと、検査時の SHA-256 と照合し、両方が一致した場合にこの端末で再生します。ファイルは送信しません。",
			noCloud:
				"保存先の映像を比較できません。両方のファイルが再生可能で、同じ区間を含んでいるか確認してください。",
			checking: "照合中 {progress}%",
			verified: "検査時のファイルと一致",
			mismatch: "検査時のファイルと一致しません。選び直してください。",
			failed: "ファイルを読み込めません。もう一度選んでください。",
			clear: "選択を解除",
			unsupported:
				"このブラウザーでは両方の映像を再生できません。形式とコーデックを確認してください。",
			elapsed:
				"それぞれの先頭フレームからの経過時間で比較します。共通の再生範囲だけを表示します。",
			start: "先頭に戻る",
			nextBlack: "黒画面の開始位置へ",
			item: "検査項目",
		},
		workflow: {
			savedReview: "保存済み · {name} · {status}",
			openVideo: "ストレージの動画を検査",
			openWav: "WAV を端末内で検査",
			readingOff: "字幕の読みやすさは未検査",
			exportScope: "全{count}件を書き出し · レビュー済み{reviewed}件",
			open: "確認待ちの指摘 {count}件",
			openLoaded: "読み込んだ指摘のうち確認待ち {count}件",
			group: "同じ時間帯の指摘 {count}件",
			checkVersion: "オブジェクトのバージョンを確認",
			noVersion:
				"バージョンを特定できません。確認結果を引き継ぐには、バージョンを指定できるファイルを選んでください。",
			versionFailed:
				"オブジェクトのバージョンを確認できませんでした。ファイルと保存先へのアクセス権を確認してください。",
			versionHint:
				"確認済みの区間を照合するには、バージョンを指定できるファイルを選びます。プレビューでは、検査時と同じファイルかどうかを確認します。",
			unversioned:
				"オブジェクトのバージョンを特定できません。次の工程や確認済み区間の照合に使うには、バージョンを指定して再検査してください。",
			strictHint:
				"確認済みの区間を照合するには「入出力の全編を検査」か「入出力ともに厳格」を選んでください。",
			intentionalHint:
				"選択したバージョンには、照合できる確認済みの区間がありません。",
			unavailable:
				"レポートまたは保存先を復元できません。ファイルを選び直してください。",
			changed:
				"検査時のファイルと設定を確認できません。フォルダーを開き、現在のバージョンを確認してください。",
			runFull: "このファイルで通常の QC を実行",
			folder: "同じフォルダーを開く",
			refreshFolder: "一覧を更新",
			video: "映像 {stream}",
			audio: "音声 {stream}",
			area: "有効映像領域 · 映像 {stream} · 検出{count}件{breakdown} · クロップのサンプル{samples}件",
			areaUnknown: "（うち判定外{unknown}件）",
			qualityMissing:
				"このプロファイルでは画質の測定が必要です。VMAF ラボで元映像と出力映像を比較してください。このレポートの判定は変わりません。",
			notPassed: "修正後の QC で基準を満たしていません",
			unconfirmed: "修正後の QC が未完了か、結果を照合できません",
			generated: "修正後のファイルを作成済み",
			rechecked: "再検査 · {verdict} · 指摘{count}件",
		},
		compare: {
			toggle: "入力と比較",
			input: "入力",
			output: "出力",
			delta: "出力 − 入力",
			atSameTime: "同時刻の測定値",
			offset: "測定時刻が異なります",
			missing: "両方の測定値が必要です",
			largest: "差が最大の時刻へ · {time}（差 {delta}）",
			choose: "入力ストリームを選択",
			track: "入力の音声ストリーム",
			partial: "入力の測定値が一部ありません",
			failed: "入力の測定値を取得できません",
			retry: "再試行",
			scope: "各ファイルの先頭を基準に表示",
		},
		evidence: {
			title: "指摘箇所の画像",
			show: "指摘箇所の画像を一覧表示",
			hide: "指摘箇所の画像一覧を閉じる",
			matches: "画像がある指摘 {count} 件（読み込み済み）",
			duration: "区間の合計時間（重複を除く）",
			previous: "前の画像グループ",
			next: "次の画像グループ",
			failed: "画像を取得できません",
			seconds: "{value} 秒",
			compare: "{time} の{name}を入力と比較",
		},
		audioSync: {
			title: "映像と音声の同期",
			track: "音声 {stream}",
			video: "映像 {stream}",
			start: "開始",
			end: "終了",
			lead: "音声が先",
			lag: "音声が後",
			match: "同時刻",
			basis:
				"映像と音声の時刻をミリ秒単位に丸めて比較します。口の動きと音声のずれは測定していません。",
			missing: "比較には映像 1 本と音声の時刻情報が必要です。",
			overlap: "検出した無音区間に重なる字幕",
			count: "字幕 {count} 件",
			missingSilence:
				"この音声の無音区間は測定が終わっていないか、測定結果を利用できません。",
			noTrack: "外部字幕を開くと無音区間との重なりを確認できます。",
			none: "記録された無音区間に重なる字幕はありません。",
			hint: "字幕ごとに、無音区間と最初に重なった時刻と、重なった時間の合計を表示します。発話の有無は判定しません。",
			jump: "字幕 #{cue} と無音区間が重なる {time} に移動",
			previous: "前の重なり",
			next: "次の重なり",
		},
		scopes: {
			title: "映像スコープ",
			side: "スコープの表示対象",
			pause: "一時停止すると両方のプレビューを解析できます。",
			mismatch: "表示時刻の一致を確認できません。別の位置をお試しください。",
			unavailable:
				"入力と出力のプレビューがそろいません。別の位置をお試しください。",
			wave: "輝度波形",
			range: "輝度範囲",
			histogram: "RGB ヒストグラム",
			averages: "RGB 平均",
			heat: "A/B 差分",
			mean: "平均 |ΔRGB|",
			peak: "最大 |ΔRGB|",
			scale: "画素ごとに最も差が大きいチャンネルの絶対差",
			hint: "ブラウザー表示の 8 ビット RGB から求めた概算です。フレームの一致、HDR のレベル、信号規格への適合は判定しません。",
		},
		reading: {
			title: "読みやすさ",
			summary: "この端末で確認した字幕の時刻と読みやすさ",
			hint: "用途に合わせて基準値の例を調整できます。",
			basis:
				"表示中の文字を句読点やタグも含めて書記素単位で数えます。空白と改行は除きます。",
			minMs: "最短表示時間（ms）",
			maxCps: "毎秒の最大文字数",
			maxLine: "1 行の最大文字数",
			maxLines: "最大行数",
			short: "表示時間が短い",
			fast: "1 秒あたりの文字数が多い",
			wide: "1 行の文字数が多い",
			tall: "行数が多い",
			rate: "字/秒",
			chars: "字",
			lines: "行",
			overview: "読みやすさの確認が必要な字幕 {count} 件",
			hits: "該当 {count} 件",
			unavailable:
				"文字数を測定できません。「読みやすさ」を解除すると時刻のみ出力できます。",
			waiting: "字幕の文字数を測定中…",
			none: "確認できた範囲に指摘はありません",
			include:
				"保存済みの全指摘と、字幕の時刻・読みやすさの指摘を含みます。字幕本文とメモは除きます。",
			scope:
				"選択した基準は端末内の確認用です。保存済みの判定には影響しません。",
		},
		captions: {
			title: "外部字幕",
			choose: "字幕ファイルを開く",
			replace: "字幕を差し替え",
			clear: "字幕を解除",
			hint: "この端末でのみ使用 · UTF-8 の SRT または WebVTT · 2 MiB まで",
			line: "{line} 行目",
			error: {
				size: "空でない 2 MiB 以下のファイルを選んでください。",
				encoding: "字幕を UTF-8 で保存して再度お試しください。",
				syntax:
					"字幕形式と時刻順を確認してください。連番付き SRT または基本形式の WebVTT に対応しています。",
				limit: "字幕数、文字数、または 1 行の長さが上限を超えています。",
				read: "ファイルを読み込めません。もう一度選択してください。",
			},
			playback: "再生位置",
			position: "選択時刻",
			quiet: "この時刻に字幕はありません",
			lane: "字幕の表示区間と要確認箇所",
			count: "字幕 {count} 件",
			full: "字幕を全文表示",
			refresh:
				"指摘の更新に失敗しました。再読み込みしてから概要を保存してください。",
			only: "要確認のみ（{count} 件）",
			unknown:
				"映像の長さが不明なため、字幕が映像の終了時刻を超えているかは確認できません。",
			follow: "再生位置に追従",
			previous: "字幕の前のページ",
			next: "字幕の次のページ",
			empty: "確認できた範囲では、字幕の時刻に問題は見つかりませんでした",
			overlap: "重なり",
			overrun: "尺超過",
			outside: "表示範囲外",
			incomplete: "指摘をすべて読み込むと概要を保存できます。",
			pending:
				"指摘の更新をお待ちください。保存に失敗した場合は再度保存してください。",
			retry: "字幕を差し替えるか解除すると概要を保存できます。",
			include:
				"保存済みの全指摘と、確認が必要な字幕の時刻を含みます。字幕本文とメモは除きます。",
			saved: "保存済みの全指摘を含みます。メモは除きます。",
		},
		handoff: {
			title: "ファイル QC レビュー概要",
			download: "レビュー概要をダウンロード（HTML）",
			verdict: "保存済みの判定",
			completed: "完了日時（UTC）",
			duration: "再生時間",
			job: "QC ジョブ ID",
			saved: "保存済みの指摘",
			rule: "検査項目",
			other: "その他の検査項目",
			severity: "重要度",
			unknown: "情報なし",
			local: "この端末で確認した字幕の時刻",
			scope:
				"字幕の確認はレビュー担当者の端末で行われ、保存済みの QC 判定には影響しません。",
			format: "形式",
			cues: "字幕の総数",
			flagged: "要確認の字幕",
			cue: "字幕番号",
			issue: "確認項目",
		},
		pcm: {
			levels: "チャンネル別ピーク",
			loudest: "最大ピーク",
			silentCount: "無音 {count} / {total} ch",
			firstPeak: "最初のピーク位置　サンプル {index}",
			zero: "全サンプルが 0",
			meterRange: "メーター範囲 −60～0 dBFS",
			channelPeak: "CH {number}、{value}",
			show: "PCM 波形を表示",
			hide: "波形を閉じる",
			title: "PCM 波形",
			window: "表示区間",
			peak: "サンプルピーク",
			frames: "{count} サンプルフレーム",
			read: "読み込んだ区間のデータ量 {bytes}",
			previous: "前の区間",
			next: "次の区間",
			prevChannels: "前のチャンネル",
			nextChannels: "次のチャンネル",
			channels: "チャンネル {first}–{last} / {count}",
			failed: "音声区間を読み取れませんでした",
			limit:
				"操作した区間だけを端末内で読み取ります。1 回あたり最大 1 秒・2 MiB。",
			quiet: "デジタル無音",
			sampleSpan: "先頭サンプル {start} · 最終サンプル {end}",
		},
		videoCompare: {
			repeat: "比較区間を繰り返す",
			open: "映像を比較",
			title: "映像比較",
			close: "比較を閉じる",
			wipe: "ワイプ",
			split: "左右に並べる",
			divider: "ワイプの位置",
			input: "入力映像",
			output: "出力映像",
			inputShort: "入力",
			outputShort: "出力",
			seek: "比較の再生位置",
			jump: "指摘の先頭",
			previous: "前のフレーム",
			next: "次のフレーム",
			frame: "移動先 #{frame}",
			delta: "直近の表示フレームの時刻差（入力 − 出力）",
			approx:
				"各映像の先頭からの経過時間で比較します。コマ送りの間隔は実測値に基づく目安です。",
			noGrid:
				"経過時間で比較します。共通のフレーム周期を確認できないため、コマ送りは使えません。",
			unavailable:
				"入力と出力の検査済み映像がそろいません。出力のみの再生をお試しください。",
			retry: "再読み込み",
		},
		studio: {
			playProgram: "本編を再生",
			reviewHint:
				"警告を例外として承認する場合や誤検出と判断した場合は、理由を記録します。エラーがある場合は修正後の再検査が必要です。",
			rule: {
				VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE: "画質評価の結果がありません",
				VIDEO_FREEZE: "映像の静止",
				VIDEO_BLACK: "黒画面",
				VIDEO_TELECINE_CANDIDATE: "テレシネの可能性",
				VIDEO_COLOR_TAG_MISMATCH: "色情報の不一致",
				VIDEO_FIELD_ORDER_TAG_MISMATCH: "フィールド順の不一致",
				VIDEO_VARIABLE_FRAME_RATE: "可変フレームレート",
				MEDIA_DECODE_ERROR: "デコードエラー",
				MEDIA_SIGNAL_SCAN_INCOMPLETE: "全編の検査が完了していません",
				AUDIO_SILENCE: "無音区間",
				AUDIO_CLIPPING: "音声クリッピング",
				AUDIO_CHANNEL_SILENT: "無音チャンネル",
				AUDIO_PHASE_INVERTED: "逆相の疑い",
				AUDIO_FAKE_STEREO: "左右の音声がほぼ同位相",
				AUDIO_LOUDNESS_TARGET: "ラウドネスが基準範囲外",
				AUDIO_TRUE_PEAK: "トゥルーピークが上限を超過",
				OUTPUT_AUDIO_MISSING: "出力ファイルに音声がありません",
				AUDIO_LOUDNESS_UNMEASURED: "ラウドネス未測定",
				OUTPUT_DURATION_FRAME_DELTA: "尺またはフレーム数の不一致",
				OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE:
					"入力と出力に共通のフレーム間隔を確認できません",
			},
			trackMissing: "このストリームの実測値はありません",
			title: "レビュータイムライン",
			findings: "指摘一覧",
			previous: "前の指摘",
			next: "次の指摘",
			selected: "選択中の指摘",
			focus: "区間を拡大",
			playhead: "タイムライン位置",
			global: "ファイル全体",
			more: "読み込み済みの指摘を表示中",
			audio: "音声ストリーム",
			integrated: "統合ラウドネス",
			truePeak: "トゥルーピーク",
			momentary: "瞬時値",
			shortTerm: "短時間値",
			phase: "ステレオ位相",
			partial: "一部の測定値のみ",
			failed: "音声の測定値を取得できません",
			noSamples: "この範囲に測定点がありません",
			notTimed: "時間軸を表示できる測定値がありません",
			noImage: "プレビュー画像なし",
			openOnly: "確認待ちのみ",
			marker: "{time} の {name}",
			unmeasured: "未測定",
			zoomOut: "全区間",
			trackNumber: "ストリーム {stream}",
			summary: "メディア情報",
			fullScreen: "レビューを拡大",
			exit: "拡大表示を終了",
			sampleTime: "測定時刻 {time}",
			stepBack: "1フレーム相当戻る",
			stepForward: "1フレーム相当進む",
			stepHint: "ファイルに記録されたフレームレートから移動時間を推定",
		},
		adm: {
			title: "ADM BWF 検査",
			subtitle: "PCM チャンネル、CHNA の割り当て、AXML の参照先を照合",
			privacy: "この端末で検査します。ファイルはアップロードしません。",
			browse: "WAV ファイルを選択",
			drop: "ADM BWF ファイルをドロップ",
			formats: "対応形式 RIFF / RF64 / BW64",
			cancel: "ファイルを解除",
			inspecting: "メタデータを読み込み中…",
			matched: "トラック参照が一致",
			mismatch: "トラック参照に不整合",
			unavailable: "トラック参照を検証できません",
			scope:
				"照合結果はメタデータに基づきます。音質と ADM 規格全体の適合性は対象外です。",
			trackMap: "チャンネルの割り当て",
			channel: "チャンネル",
			channels: "チャンネル数",
			track: "トラック参照",
			pack: "パック参照",
			result: "照合結果",
			readBytes: "読み込んだメタデータのサイズ",
			total: "ファイルサイズ",
			more: "トラックをさらに表示",
			single: "ファイルを1件ずつ選択してください。",
			yes: "一致",
			no: "照合できず",
			sampleFormat: "PCM 形式",
			differences: "照合できない割り当てのみ",
			download: "トラック参照を JSON で保存",
			issue: {
				container: "WAVE 構造または ds64 が非対応です。",
				truncated: "ファイル末尾またはチャンク長に不整合があります。",
				limit: "メタデータが検査上限を超えています。",
				duplicate: "重複したチャンクがあります。",
				format: "PCM 形式が非対応または不整合です。",
				data: "音声データが不足または不整合です。",
				chna: "CHNA にチャンネルの割り当てがないか、割り当てが正しくありません。",
				axml: "ADM XML がないか、読み取れません。",
				channels: "PCM チャンネルと CHNA の割り当てが一致しません。",
				uids: "トラック UID に重複または差異があります。",
				references: "トラック、パック、PCM の参照に不一致があります。",
				read: "ファイルを読み取れませんでした。",
			},
		},
		title: "ファイル QC",
		detail: "ファイル QC レポート",
		browse: "ストレージからファイルを選択",
		start: "ファイル QC を実行",
		inspectionScope: "検査範囲",
		fullQc: "プロファイルに基づく QC",
		structureOnly: "ファイル形式とトラックのみ",
		startStructure: "ファイル形式とトラックを確認",
		structureHint:
			"ファイルの一部を読み込み、コンテナ形式とトラックの情報を確認します。",
		notAssessed: "QC 判定なし",
		structureBytesRead: "読み込んだデータ量",
		structureRangeRequests: "範囲を指定して読み込んだ回数",
		empty: "ファイル QC の実行履歴はありません",
		loadFailed: "ファイル QC を読み込めませんでした。",
		startFailed: "ファイル QC を開始できませんでした。",
		cancelFailed: "キャンセルを要求できませんでした。",
		reviewFailed:
			"レビューを保存できませんでした。レポートを更新して再試行してください。",
		approvalChanged:
			"入力 QC のレビュー結果が変わりました。入力の指摘を確認してから、出力 QC を再実行してください。",
		processingFailed: "ファイル QC を完了できませんでした。",
		cancelPending: "キャンセル要求済み",
		cancelJob: "ファイル QC をキャンセル",
		refresh: "更新",
		more: "さらに読み込む",
		profile: "QC プロファイル",
		directionLabel: "検査対象",
		reference: "参照する入力 QC レポート",
		compareIntentional: "入力側で「意図どおり」と記録した区間を照合",
		compareIntentionalHint:
			"入力で確認済みの区間を、指定した出力と照合します。出力で新たに生じた異常は別に確認します。",
		compareIntentionalUnavailable:
			"選択した入力レポートは照合の要件を満たさなくなりました。",
		chooseOutputCopy: "ストレージから出力ファイルのコピーを選択",
		preset: "納品仕様",
		defaultProfile:
			"納品仕様に紐づく QC プロファイル、または標準 QC プロファイル",
		verdictLabel: "判定",
		unresolved: "—",
		provenance: "検査対象と検査条件",
		measurements: "ファイル形式とトラック",
		signals: "映像・音声の測定結果",
		specResults: "納品仕様の検査結果",
		findings: "指摘事項",
		noFindings: "指摘事項は記録されていません",
		ignored: "除外区間のため判定対象外",
		from: "開始",
		to: "終了",
		stream: "ストリーム",
		measured: "測定値",
		expected: "基準値",
		reviewStatus: "確認状況",
		reviewReason: "判断の理由",
		confirmIntentional: "この区間を「意図どおり」として記録",
		intentional: "意図どおり",
		matchedIntake: "照合した入力レポートを開く",
		originalSeverity: "元の重要度は「{severity}」",
		filterSeverity: "重要度で絞り込み",
		allSeverities: "すべての重要度",
		noMatchingFindings: "読み込んだ指摘に、条件に一致するものはありません",
		json: "JSON レポートをダウンロード",
		pdf: "PDF レポートをダウンロード",
		notice: "確認依頼の下書きをダウンロード",
		actions: "推奨する対応",
		sourceVersion: "オブジェクトのバージョン情報のハッシュ値",
		inspectionVersionId: "オブジェクトのバージョン ID",
		inspectionEtag: "オブジェクトの ETag",
		thumbnail: "指摘箇所の画像",
		playFinding: "指摘箇所を再生",
		playbackTitle: "ファイル QC の区間再生 · {label}",
		playbackUnavailable: "検査済みの区間を再生できません。",
		profileDigest: "QC プロファイルのハッシュ値",
		toolVersions: "検査ツールのバージョン",
		status: {
			PENDING: "待機中",
			STAGING: "読み込み中",
			PROBING: "ファイル形式とトラックを確認中",
			ANALYZING: "映像・音声を解析中",
			EVALUATING: "判定中",
			FINISHED: "完了",
			ERROR: "エラー",
			CANCELED: "キャンセル済み",
		},
		queueSummary: {
			count: "エラー・警告 {count} 件",
			intentional: "意図どおりと確認済み",
		},
		verdict: {
			PASS: "Pass",
			PASS_WITH_WARNINGS: "Pass with warnings",
			NEEDS_REMEDIATION: "要修正",
			FAIL: "Failure",
		},
		direction: { INTAKE: "入力", OUTPUT: "出力" },
		severity: {
			INFO: "Info",
			WARN: "警告",
			ERROR: "エラー",
			FATAL: "重大なエラー",
		},
		review: {
			OPEN: "確認待ち",
			CONFIRMED: "確認済み",
			WAIVED: "例外承認済み",
			FALSE_POSITIVE: "誤検出",
		},
		remediation: {
			title: "自動前処理",
			start: "自動前処理を実行",
			select: "処理を選択",
			recipeLabel: "処理の種類",
			refresh: "前処理履歴を更新",
			outputHint: "修正後のファイルを別に保存し、QC を再実行します。",
			audioIndex: "音声ストリーム番号",
			audioIndexes: "レポートの音声ストリーム番号 {indices}",
			automaticTrack: "自動（音声が1本の場合）",
			chooseTrack: "音声ストリームを選択",
			targetLufs: "目標値（LUFS）",
			truePeakDbtp: "トゥルーピーク（dBTP）",
			targetLra: "ラウドネスレンジ（LU）",
			order: "フィールド順",
			tff: "トップフィールド優先",
			bff: "ボトムフィールド優先",
			width: "出力の幅（px）",
			height: "出力の高さ（px）",
			timecode: "開始タイムコード",
			tracks: "音声ストリーム番号（カンマ区切り）",
			codec: "中間コーデック",
			verification: "修正後の QC 結果を開く",
			cancel: "前処理をキャンセル",
			empty: "前処理の実行履歴はありません",
			invalid: "選択した前処理の設定を確認してください。",
			conflict: "この QC 結果またはストレージでは前処理を開始できません。",
			startFailed: "前処理を開始できませんでした。",
			loadFailed: "前処理履歴を読み込めませんでした。",
			cancelFailed: "前処理のキャンセルを要求できませんでした。",
			failed: "前処理に失敗しました。",
			status: {
				PENDING: "待機中",
				RUNNING: "前処理中",
				VERIFYING: "修正後の QC を実行中",
				FINISHED: "修正後の QC は Pass",
				ERROR: "エラー",
				CANCELED: "キャンセル済み",
			},
			recipe: {
				LOUDNESS_2PASS_NORMALIZE: "2 パスのラウドネス補正",
				INVERSE_TELECINE: "逆テレシネ",
				HARD_TELECINE: "ハードテレシネ",
				PILLARBOX_SCALE_PAD: "ピラーボックスを追加",
				REMUX_TIMECODE: "タイムコードを再多重化",
				REMUX_AUDIO_PASSTHROUGH: "選択した音声をコピーして再多重化",
				NORMALIZE_INTERMEDIATE_CODEC: "中間コーデックに変換",
			},
		},
		profiles: {
			title: "QC プロファイル",
			standard: "標準プロファイル",
			organization: "組織プロファイル",
			empty: "組織プロファイルはありません",
			readOnly: "読み取り専用",
			create: "QC プロファイルを作成",
			editNamed: "{name} を編集",
			copyNamed: "{name} を組織プロファイルに複製",
			revision: "リビジョン {revision}",
			slug: "プロファイル識別子",
			slugHint: "半角英小文字と数字を使い、区切りにはハイフンを1つ入れます",
			description: "説明",
			base: "基準となる標準プロファイル",
			ignore: "除外区間",
			headSec: "冒頭の除外時間（秒）",
			tailSec: "末尾の除外時間（秒）",
			ranges: "個別の除外区間（JSON）",
			rules: "個別ルール設定（JSON）",
			savedRules: "ルールと除外区間",
			invalidRules: "個別ルール設定と除外区間を確認してください。",
			saveFailed: "QC プロファイルを保存できませんでした。",
			duplicate: "この識別子は既に使われています。",
			conflict:
				"別のリビジョンが保存されました。編集中の入力は保持されています。",
			rebase: "編集内容をリビジョン {revision} に引き継ぐ",
		},
		profileHelp:
			"標準は入力の全編を調べ、出力は項目を絞ります。出力でも黒画面・静止・無音を調べるには「入出力の全編を検査」を選びます。出力重視と厳格では、出力の知覚品質も測定する必要があります。",
		standards: {
			FULL_SIGNAL_REVIEW: "入出力の全編を検査",
			STANDARD_FULL_GUARD: "標準",
			OUTPUT_FOCUSED: "出力重視",
			STRICT_DUAL_FULL: "入出力ともに厳格",
		},
		constraint: {
			pass: "Pass",
			fail: "Failure",
			unmeasuredFail: "必須項目が未測定",
			skippedOptional: "任意項目が未測定",
		},
	},
	qc: {
		requiredForDelivery: "このレポートは配信や再試行の判定に必要です。",
		metricView: "画質指標",
		referencePreparationSummary: "符号化ラスタで比較・表示用の拡縮を無視",
		referencePreparationDescription:
			"以下は手動指定により表示用の拡縮を無視し、元の符号化ラスタで比較した結果です。表示後の見え方は検証していません。",
		measureAdvanced: "計測オプション",
		measureSource: "計測対象",
		measureSourceAuto: "自動（ジョブ設定に従う）",
		measureSourceMirror: "QCミラー",
		measureSourceMp4: "既存のMP4出力",
		measureSourceHls: "既存のHDR HLS出力",
		hdrReferenceColor: "HDR参照原本の色属性",
		hdrReferenceMetadata: "映像の色タグに従う",
		hdrReferenceP3: "P3-D65 / PQ RGB・フルレンジ",
		hdrProtocolHint: "HDRベース映像・HLS・ローカルCPU",
		hdrPqContext: "HDR VMAF・PQ / ICtCp 16bit",
		hdrHlgContext: "HLG → PQ・1000nit",
		hdrBaseLayerScope: "HDRベース映像を計測",
		mixedHdrContexts:
			"測定条件（HDR/SDR・HLG正規化）が異なるため、スコアを直接比較できません。",
		separateHdrContexts:
			"HDR/SDR または HLG の測定条件が異なるため、数値とグラフを分けて表示します。",
		measurementSdr: "SDR",
		measurementHdrPq: "HDR PQ",
		measurementHdrHlg: "HDR HLG → PQ（1000 nit）",
		measurementHdrUnverified: "HDR・測定条件を特定できません",
		measureSourceHint: "選択したジョブに対象の出力が必要です。",
		measurePsnr: "PSNR",
		measurePsnrInherit: "ジョブ設定に従う",
		measurePsnrOn: "PSNRを計測",
		measurePsnrOff: "PSNRを計測しない",
		measureMethod: "計測方式",
		measureMethodDefault: "標準",
		measureMethodFrameIndex: "フレーム番号・BT.709・10-bit",
		measureMethodHint:
			"フレーム番号による比較にはクラウド実行と既存のMP4出力が必要です。計測条件が異なるため、標準方式のスコアとは分けて比較してください。",
		measureSelectJob: "計測する完了済みジョブを選択してください。",
		measureJobsEmpty: "完了済みのジョブがありません。",
		measureJobsLoadFailed: "完了済みジョブを取得できませんでした。",
		measureSelectionMissing:
			"選択したジョブが見つかりません。別のジョブを選択してください。",
		measureProfileMissing:
			"選択したクラウドプロファイルが見つかりません。実行先を選び直してください。",
		measureCreated: "計測ジョブを作成しました。レポートを表示",
		resultlessReports:
			"{count}件のレポートには比較できるレンディションがありません: {ids}",

		previewOpen: "比較プレビューを開く",
		previewReportsClock:
			"同期再生には、計測時のフレームレートが同じ VOD の QC 動画が必要です。スコアは引き続き比較できます。",
		previewClose: "比較プレビューを閉じる",
		previewA: "レンディション A",
		previewB: "レンディション B",
		previewNone: "なし",
		previewFrame: "選択フレーム",
		previewPrevious: "前のフレーム",
		previewNext: "次のフレーム",
		previewPlay: "同時再生",
		previewPause: "同時停止",
		previewTiming: "計測フレーム {frame} · {fps} fps · {seconds}秒",
		previewCaveat:
			"QC 動画は画質を固定して再生します。ブラウザーでの頭出しは計測時刻が目安です。mpv でフレームを指定して再生した場合と比べて、フレームレートの変換やデコードの影響で前後のフレームが表示されることがあります。",
		previewUnavailable:
			"比較には、バージョンを特定できる VOD の QC 動画と計測時のフレームレートが必要です。古いレポートには、この情報がない場合があります。",
		previewLiveUnavailable:
			"計測時の Live 収録動画が残っていません。現在のライブ映像をこのフレームの代わりに使うことはできません。",
		previewFailed:
			"再生できません。QC動画の削除・上書き、またはブラウザー非対応の形式が考えられます。両方のプレビューを停止しました。",
		previewLoading: "比較動画を読み込み中…",
		previewNoScore: "このフレームのスコアは表示用のサンプルに含まれていません",
		measureExisting: "既存ジョブを計測…",
		measureJob: "完了済みジョブ",
		measureModel: "モデル",
		measureRun: "計測",
		cancelMeasurement: "中止を要求",
		cancelMeasurementTitle: "この計測の中止を要求しますか？",
		cancelLocalConfirm:
			"「{name}」の中止を要求します。計測済みの結果は保持され、停止には時間がかかる場合があります。",
		cancelCloudConfirm:
			"「{name}」の中止を要求します。レポートは保存したままです。中止後もリソースを解放するまで料金がかかる場合があります。",
		cancelFailed: "中止を要求できませんでした。",
		cancelRequested: "中止要求を受け付けました。停止はまだ確認されていません。",
		computeTasks: "クラウド処理の状態",
		computeScoringFrames: "計測フレーム {done}/{total}（{percent}%）",
		computeStandard: "通常VM",
		computeAttempt: "試行 {attempt} 回目",
		computeUpdated: "更新 {time}",
		computeStale: "更新待ち",
		computePhaseMANIFEST: "準備中",
		computePhaseREFERENCE_DOWNLOAD: "参照動画を取得中",
		computePhaseDISTORTED_DOWNLOAD: "出力動画を取得中",
		computePhaseMODEL_DOWNLOAD: "モデルを取得中",
		computePhaseREFERENCE_PROBE: "参照動画を検査中",
		computePhaseDISTORTED_PROBE: "出力動画を検査中",
		computePhaseALIGNMENT: "フレーム対応を検査中",
		computePhaseSCORING: "品質を計測中",
		computePhaseRESULT_UPLOAD: "結果を保存中",
		computePhaseRECEIPT_UPLOAD: "完了処理中",
		computePhaseSTAGING: "入力を準備中",
		computePhaseQUEUED: "VMの起動待ち",
		computePhaseRETRYING: "再試行中",
		computeReserved: "予約額 USD {amount}",
		computeCleaned: "クリーンアップ完了",
		computeCleanupPending: "クリーンアップ待ち",
		computeAttention: "管理者による確認が必要",
		executionTarget: "実行先",
		executionLocal: "ローカル",
		executionLocalCpu: "ローカルCPU",
		executionLocalAuto: "ローカル（GPUを自動選択）",
		executionLocalLegacy: "ローカル（従来の設定）",
		executionLocalAutoHint:
			"利用できるGPUがあれば使用し、それ以外は同じVMAFモデルでCPU計算します。",
		executionLocalGateCpuHint: "QC の判定に使う測定は CPU で実行します。",
		executionSelection: "指定した処理方法",
		executionSelectionReason: "処理方法の選択理由",
		gpuNotAvailable: "利用できるGPUがありません。",
		gpuRuntimeUnavailable: "GPUの実行環境を利用できません。",
		gpuModelUnsupported: "このVMAFモデルはCPUで計算します。",
		gpuGateCpuOnly: "現在のGPU検証条件ではCPUで計算します。",
		gpuPairPixelFormat:
			"このペアのピクセル形式はGPUでは比較できないため、CPUで計算しました。",
		gpuPairColorRange: "片方の映像だけがフルレンジのため、CPUで計算しました。",
		gpuPairColorMatrix:
			"2つの映像でカラーマトリクス（色変換行列）の指定が一致しないため、CPUで計算しました。",
		gpuPairFrameTimes:
			"2つの映像のフレームレートまたはタイムスタンプの組み合わせをGPUでは扱えないため、CPUで計算しました。",
		gpuPairInput: "GPUでは計算できない映像が含まれるため、CPUで計算しました。",
		scoreProcessor: "VMAFの計算",
		experimentalGpuScoring: "GPU（VMAFx、試験機能）",
		ownedGpuScoring: "GPU（自前{backend}、試験機能）",
		decodeProcessors:
			"デコード処理（元映像 {reference}、比較映像 {distorted}）",
		cpuDecodeFallback: "CPU でデコードした理由",
		executionBudget: "予算 (USD)",
		executionBudgetInvalid:
			"0 より大きく、100,000 USD 以下の予算を入力してください。",
		executionBudgetHint:
			"クラウド実行は課金されます。全出力の計測にかかる費用と設定した上限の目安をもとに、実行できるかを判定します。",
		executionLocalOnly: "クラウド設定がないため、ローカルで計測します。",
		executionProfilesUnavailable:
			"クラウド設定を取得できませんでした。ローカルで計測できます。",
		executionCloudReport: "クラウド · {profile} · 予算 USD {budget}",
		staleScoringGeneration:
			"旧計測方式 {version} ではスコアが低く出る場合があります",
		subsampledBadge:
			"{stride} フレームごとに計測（最小値は計測したフレームのみ）",
		mixedScoringGenerations:
			"レポート間で計測方式のバージョンが異なります（{generations}）。バージョン1にはタイムスタンプのずれでスコアが低く出る問題があるため、そのまま比較できません。古いレポートを再計測してください。",
		mixedModels:
			"レポート間で使用したVMAFモデルが異なります（{models}）。モデルは想定する視聴条件によって変わるため、同じ映像でもスコアに差が出ます。同じモデルで計測したレポートを比較するか、各グラフを個別に確認してください。",
		mixedSubsampling:
			"レポート間でフレームを間引く間隔が異なります（n_subsample {strides}）。間引いたレポートの最小値は、計測したフレーム内の最小値です。全フレームの最小値とは比較できません。最小値や調和平均を比較する場合は、間引きなしで再計測してください。",
		mixedReferenceCanvases:
			"参照映像の表示サイズが異なります。同じ表示サイズで再計測してからスコアを比較してください。",
		title: "VMAF ラボ",
		compareSelected: "選択したレポートを比較",
		loadFailed: "VMAF レポートを読み込めませんでした。",
		report: "レポート",
		mode: "モード",
		model: "モデル",
		meanPerRendition: "レンディション別 平均 VMAF",
		deleteTitle: "この VMAF レポートを削除しますか?",
		deleteConfirmMany:
			"各レポートと、そのフレームごとの結果すべてを削除します。取り消せません。",
		deleteConfirmOne:
			"このレポートと、そのフレームごとの結果すべてを削除します。取り消せません。",
		selectAllLoaded: "読み込み済みのレポートをすべて選択",
		waitToSelect: "レポートが完了するまで選択できません",
		needTwoFinished: "比較するには完了したレポートを 2 件以上選択してください",
		needOneTerminal: "完了またはエラーのレポートを 1 件以上選択してください",
		erroredNotComparable: "エラーのレポートは削除できますが比較はできません",
		deleteFailed: "削除に失敗しました",
		bulkDeleteFailed: "一括削除に失敗しました",
		loadMore: "さらに読み込む",
		backToLab: "VMAF ラボに戻る",
		sourceEncodingJob: "元のVODジョブを開く",
		runDetails: "実行の詳細",
		measurementConditions: "比較条件",
		//  (UX-02e locale leaks): the list's pending cell, the compare
		// screen's deleted-report line and the delete button's resource name.
		pendingScore: "処理待ち",
		mayHaveBeenDeleted: "削除済みの可能性があります。",
		reportResourceLabel: "レポート {label}",
		noRenditionsToCompare:
			"読み込んだレポートに比較可能なレンディションがありません。",
		perFrame: "フレームごとの VMAF",
		qualityLadder: "画質ラダー",
		compareReports: "レポートを比較",
		all: "すべて",
		noneSelected: "なし",
		loadingReports: "レポートを読み込んでいます",
		reportLoadFailed: "VMAF レポートを読み込めませんでした。",
		reportTitle: "VMAF レポート",
		pseudoLiveAlignment: "疑似ライブの同期",
		alignmentDiagnostics: "同期診断（詳細）",
		noRenditionResults:
			"このレポートは完了しましたが、レンディションごとの結果はありません。",
		loadingReport: "VMAF レポートを読み込んでいます",
		windowedVmaf: "区間別 VMAF",
		pooledSummary: "集計結果",
		confidence: "信頼度",
		offsetFrames: "オフセット(フレーム)",
		reasonZerosDominate:
			"{frames} フレーム中 {zeros} フレームが1.0未満です（{percent}%）。位置ずれ、入力の異常、モデルの想定を大きく外れたラダーが考えられるため、この値だけで画質を判断できません",
		reasonZerosOrdinary:
			"{frames} フレーム中 {zeros} フレームが 1.0 未満({percent}%)。ハードカットを含む素材では通常の範囲です",
		reasonNoZeroFrames: "1.0 未満のフレームはありません",
		reasonP25BelowOne:
			"第1四分位数が1.0未満です。少なくとも全体の1/4のフレームが1点未満のため、画質の比較に使う前に入力と同期を確認してください",
		reasonHarmonicCollapsed:
			"算術平均は 0 でないのに調和平均が 0 に落ちています。0 点のフレームが少なくとも 1 つあり、この集計値は比較に使えません",
		reasonSound: "スコアの分布に大きな偏りは見られません",
		reasonTooFewRungs: "ビットレートを指定したレンディションが 2 つ未満です",
		reasonAllStepsMove: "ビットレートの差に応じてスコアも変化しています",
		reasonFlatSteps: "該当するレンディションの組み合わせは {steps} です",
		comparisonUnknown: "比較条件を特定できません",
		hintHarmonicMean:
			"調和平均（n ÷ Σ(1/score)）です。算術平均よりも低スコアのフレームの影響を強く受けるため、画質が落ちる区間を確認するときに使います。",
		hintLow1Percent:
			"VMAFスコアが低い方から1%のフレームの平均です。画質が大きく落ちる区間の傾向を確認できます。",
		hintMean:
			"全フレームのVMAFスコアの算術平均です。高いほど良好で、通常は0〜100ですが、モデルによっては100を超える場合があります。グラフは100で切らずに表示します。見出しの「平均品質」に表示する値です。",
		hintMinMax: "クリップ全体での単一フレーム VMAF の最小値と最大値。",
		hintPercentiles:
			"ソート済みフレームスコアのパーセンタイル。p5 = スコアがこの値を下回るフレームは全体の 5% のみ。低い側の裾(p1/p5/p10)は平均より体感品質を左右します。",
		hintPsnr:
			"ピーク信号対雑音比(dB、Y プレーン)。VMAF より単純な忠実度指標で、高いほど良好ですが体感品質との相関は弱めです。完全に同一のフレームは 100 dB で頭打ちになります。",
		hintWorstFrame:
			"VMAFスコアが最も低いフレームの番号とスコアです。時系列グラフ上にも表示します。",
		hintAlignmentConfidence:
			"位置合わせには±1フレーム程度の誤差が残る場合があります。Bフレームの並べ替えやエンコーダー内の処理遅延により、対応するフレームが前後するためです。厳密な一致を保証するものではないため、比較に使う前に同期の信頼度を確認してください。",
		hintLoopMap:
			"収録した区間と、繰り返し送出した元動画の対応表です。各行は1回のループに対応し、そのループが始まる出力フレーム、元動画の開始フレーム、ループ番号を示します。元動画の開始フレームは、最初の途中区間を除いて0になります。",
		hintFrameOffset:
			"復元されたフレームオフセット: source_index(i) = (i + offset) mod F。キャプチャウィンドウの先頭におけるループソースの位相を、フレーム毎シグネチャの相互相関でフレーム精度まで詰めたものです。",
		geometryUpscaled: "{rendition}p → {reference}p({upscale}× アップスケール)",
		geometryNative: "{rendition}p → {reference}p(等倍)",
		summaryModelPart: "モデル {model}。",
		summaryCrossResolution:
			"異なる解像度のVMAF比較: {rendition}p のレンディションを {upscale} 倍に拡大し、{reference}p の元動画と比較しました。{model}解像度やビットレートを低くした構成ではスコアが下がることがあり、それだけでエンコーダーの不具合とは判断できません。",
		summaryNative:
			"VMAF比較: {rendition}p を {reference}p の元動画と比較しました。{model}低いスコアには、画質の低下だけでなく比較条件も影響します。判断する前に、参照動画、フレームの同期、モデルを確認してください。",
		summaryUnknownWithModel:
			"{model} で採点しました。ソース解像度の記録がないため、比較条件を提示できません。",
		summaryUnknownNoModel:
			"レンディションとソースの高さが記録されていないため、比較条件を提示できません。",
		degenerateBadge: "この結果では画質を評価できません",
		ladderFlatBadge: "ビットレートを上げてもスコアが伸びない箇所があります",
		coarseAnchor: "おおまかな同期位置",
		coarseFullSearch: "全域探索",
		loopOffsetMap: "ループオフセット表",
		loop: "ループ",
		outputFrameStart: "出力側の開始フレーム",
		sourceFrameStart: "ソース側の開始フレーム",
		confidenceCaveat: "同期の信頼度を見るときの注意点",
		liveReferenceWarning:
			"この区間の点数は参考値です。比較には検証済みの区間を使ってください。",
		liveWithheldWarning: "測定条件を確認できないため、点数を表示していません。",
		alignmentUnverified:
			"フレームの位置合わせを検証できていません。このスコアは診断の目安にしてください。",
		alignmentExcludedFrames: "信頼度による除外フレーム",
		alignmentMaskedFrames: "ループ境界のマスクフレーム",
		frameOffset: "フレームオフセット",
		rendition: "レンディション",
		meanHint: "「平均」の説明",
		harmonicHint: "「調和平均」の説明",
		worstFrameHint: "「最悪フレーム」の説明",
		mean: "平均",
		meanVmafSeries: "平均 VMAF",
		harmonic: "調和平均",
		min: "最小",
		max: "最大",
		worstFrame: "最悪フレーム",
		psnrMin: "PSNR 最小",
		psnrMax: "PSNR 最大",
		noFrameData: "このレポートにはフレームごとのデータがありません。",
		violinTitle: "VMAF 分布",
		violinHelp:
			"保存された全計測値の分布です。間引き計測では、計測済みサンプルだけを表します。\n\n輪郭は64区間の度数をガウス関数でなめらかに描いた近似です。平滑化の幅は2区間分で、各系列の最大幅を揃えています。\n\n件数・平均・最小・最大は計測値です。白線は平均を示します。",
		violinUnavailable: "分布データなし",
		violinFrameCount: "計測済み {count} フレーム",
		violinSampleCount: "計測済み {count} サンプル（{stride} フレーム間隔）",
		hidePsnr: "PSNR (dB) を隠す",
		showPsnr: "PSNR (dB) を表示",
		noSeriesFrame:
			"系列が未選択です。上で 1 つ以上選ぶと、フレームごとの VMAF を表示します。",
		noSeriesData: "選択した系列にフレームごとのデータがありません。",
		noSeriesLadder:
			"系列が未選択です。上で 1 つ以上選ぶと、画質ラダーを表示します。",
		scoreLegend:
			"主観評価尺度の目安: 20 ≈ bad · 40 ≈ poor · 60 ≈ fair · 80 ≈ good · 100 ≈ excellent",
		scoreLegendDisclaimer:
			"スコアは連続した尺度で、各数値は画質の目安です。区間の境界や QC の判定基準ではありません。比較するときは、モデルや表示解像度、視聴距離などの評価条件をそろえてください。v1 の一部のモデルでは 110 まで扱います。",
		sortBitrateAscending: "ビットレートの低い順に並べ替え",
		sortBitrateDescending: "ビットレートの高い順に並べ替え",
		startFrame: "開始フレーム",
		endFrame: "終了フレーム",
		frameRangeCurrent: "現在のフレーム範囲: {start}–{end}",
		frameRangeInvalid: "開始フレームは終了フレームより後にできません。",
		frameRangeOutOfBounds: "{min}〜{max} の範囲で指定してください。",
	},
	notif: {
		unconfirmed: "送信結果を確認できません",
		deleteConfirm: "通知チャネル「{name}」を削除しますか？",

		// Page-level heading (E2E 2026-08-14: the one screen without an h1).
		pageHeading: "通知",
		pageHeadingSub: "外部への通知チャンネルと、送信するイベントの設定です。",
		addChannel: "チャンネルを追加",
		attempts: "回試行",
		channelName: "チャンネル名",
		channels: "チャンネル",
		createChannel: "チャンネルを作成",
		createFailed: "チャンネルを作成できませんでした。",
		credential: "Webhook 認証情報",
		disable: "無効化",
		disabled: "無効",
		enable: "有効化",
		enabled: "有効",
		eventKinds: "イベント種別",
		genericWebhook: "汎用 Webhook",
		kind: "種別",
		labelFilter: "ラベルフィルター(任意)",
		labelFilterHint:
			"ラベルをカンマで区切って入力します。いずれかのラベルを持つジョブが対象です。空欄なら、選択した種別のすべてのイベントを通知します。",
		needsWebhookCredential:
			"通知用の認証情報（NOTIFICATION_WEBHOOK）がありません。先に「設定 → 認証情報」で登録してください。Webhook URL は暗号化して保存します。",
		noChannelsYet: "チャンネルはまだありません。",
		noDeliveriesYet: "通知の送信履歴はまだありません。",
		recentDeliveries: "最近の通知履歴",
		selectCredential: "認証情報を選択…",
	},
	verification: {
		heading: "検証ラン",
		caption:
			"検証を実行するたびに、使用したコードとスキーマ、入力ファイル、各シナリオの判定、レポートの改ざん確認情報を記録します。",
		loading: "検証ランを読み込んでいます…",
		loadFailed: "検証ランを読み込めませんでした。",
		noRuns: "記録された検証ランはまだありません。",
		colRun: "ラン",
		colKind: "対象",
		colStatus: "状態",
		colStarted: "開始",
		colCommit: "コミット",
		colCounts: "判定",
		notSealed: "改ざん確認情報なし",
		drift: "スキーマ乖離",
		backToList: "検証ラン一覧へ戻る",
		fingerprint: "フィンガープリント",
		commit: "コミット",
		checkoutMigration: "チェックアウトのマイグレーション",
		dbMigration: "データベースのマイグレーション",
		driftLabel: "スキーマ乖離",
		driftYes:
			"あり — チェックアウトとデータベースのマイグレーションが一致しません",
		driftNo: "なし",
		startedAt: "開始",
		finishedAt: "終了",
		baseUrlOrigin: "製品のオリジン",
		actor: "実行者",
		account: "Bitmovin アカウント",
		resumedFrom: "再開元のラン",
		resumeDecision: "再開判定",
		source: "ソース",
		sourceObject: "ソースオブジェクト",
		sourceIdentity: "ソースの同一性",
		sourceIdentityUnknown: "記録なし",
		scenarios: "シナリオ",
		noOutcomes: "このランにはシナリオの結果が記録されていません。",
		colScenario: "シナリオ",
		colVerdict: "判定",
		colReason: "理由",
		colEncoding: "エンコード",
		colChecks: "チェック",
		colPlanSha: "プランのダイジェスト",
		providerReadback: "エンコードサービスでの状態確認",
		noProviderReadback:
			"エンコードサービスでの状態確認はありません。この検証では、終了処理が必要なエンコードはありませんでした。",
		cleanup: "クリーンアップ",
		noCleanup: "終了を確認する必要があるジョブはありません。",
		providerTerminal: "プロバイダー側の終了",
		viewJob: "エンコードジョブを開く",
		seal: "レポートの改ざん確認情報",
		reportPath: "レポートのパス",
		reportSha: "レポートの SHA-256",
		sealValue: "確認値（シール）",
		sealAlgorithm: "確認方式",
		sealKeyId: "確認用の鍵 ID",
		evidenceVersion: "証跡形式のバージョン",
		retentionUntil: "証跡の保持期限",
		sealedAt: "シール取得日時",
		refreshFailed:
			"更新できませんでした。最後に読み込んだ状態を表示しています。",
		lastUpdated: "最終更新",
		liveEvidence: "ライブ配信の証拠",
		noLiveEvidence:
			"ライブ配信の証拠は記録されていません。このランではサンプル取得まで到達したライブシナリオがありませんでした。",
		evidenceComplete: "完全",
		evidenceIncomplete: "不完全",
		evidenceAiring: "放送回",
		evidenceProbes: "プローブ",
		evidenceMedia: "確認したメディア",
		evidenceProgression: "進行",
		evidenceMissing: "欠落",
	},
	hevcV2: {
		startModeConflict:
			"HEVCv2 では映像に SMART_PASS を指定します。「エンコード」でジョブ全体のモードを解除してください。",
		clearStartMode: "ジョブ全体のモードを解除",
		incompatibleCrf:
			"HEVCv2 の Per-Title 設定から CRF とバッファサイズ係数を削除してください。",
		incompatibleQp:
			"H.265 の Per-Title 設定から HEVCv2 用の目標 QP を削除してください。",
		clearPerTitle: "非対応の設定を削除",
		incompatibleHeaders:
			"HEVCv2 では H.265 の AUD と B ピラミッドを指定できません。設定を解除するか、H265 に戻してください。",
		clearHeaders: "AUD と B ピラミッドの設定を解除",
		mctf: "動き補償付き時間方向フィルター (MCTF)",
		mctfHelp:
			"未設定はプロバイダー既定値を使用します。OFF は時間方向フィルターを無効化し、AUTO と ON は明示指定です。Per-Title の TargetQualityQP とは別のコーデック設定です。",
		perceptualConfig: "知覚品質の設定",
		perceptualHelp:
			"未設定では設定全体を送信しません。ネイティブ HEVCv2 の SMART_PASS では、未設定は CQP を使用し、PERCEPTUAL_QUALITY_MODE を選ぶと perceptualEncodingMode が OFF でもレート制御は PQP に切り替わります。OFF は知覚エンコードを無効にする明示指定ですが、CQP には戻りません。低品質フレームが減る保証はありません。",
		perceptualEncodingMode: "知覚エンコードモード",
		perceptualStrength: "知覚強度 (perceptualStrength)",
		perceptualPenaltyStrength: "知覚ペナルティ強度 (perceptualPenaltyStrength)",
		perceptualPenaltyKnee: "知覚ペナルティのニー (perceptualPenaltyKnee)",
		perceptualTemporalStrength: "知覚時間方向強度 (perceptualTemporalStrength)",
		pixelPerDegree: "1度あたりの画素数 (pixelPerDegree)",
		unitRange: "任意の 0〜1 の値。未設定はプロバイダー既定値を使用します。",
		positiveRange: "任意の正の値。未設定はプロバイダー既定値を使用します。",

		advanced: "HEVCv2 詳細設定",
		off: "オフ",
		bcfOverride: "BCF オーバーライド",
		bcfVersion: "BCF バージョン",
		encoderDefault: "エンコーダー標準",
		profileHelp:
			"Encoder {version} では HEVCv2 の標準設定を使えます。BCF のバージョンを指定する場合は「BCF オーバーライド」を選びます。",
		versionRequired:
			"HEVCv2 の標準設定を使うには、エンコーダーのバージョンを {version} に固定してください。",
		profileAlone:
			"すべての映像に HEVCv2 を選ぶか、HEVCv2 をオフにしてください。",
		mixed:
			"すべての映像ラダーで HEVCv2（SMART_PASS）を選び、「エンコーディング」で「エンコーダー標準」または「BCF オーバーライド」を選んでください。",
		unavailable: "選択されたアカウントでは HEVCv2 を利用できません。",
		jsonOnly:
			"HEVCv2 プランは JSON で保存してください。テンプレート YAML には書き出せません。",
	},
	heartbeatWebhook: {
		slots:
			"エンコードのWebhook登録が上限の5件に達しています。他のアプリの登録は削除せず、定期的な状態確認を続けます。",
		ambiguous:
			"登録結果を確認中です。再試行や削除の前に登録先の所有関係を確認し、それまでは定期的な状態確認を続けます。",
		providerFailed:
			"Webhookを登録できませんでした。アカウントの権限と接続を確認してください。定期的な状態確認は継続します。",
		budget: "Webhookの登録待ちです。定期的な状態確認を続けます。",
		modeLabel: "登録方式",
		modeLegacy: "従来のアカウント単位",
		title: "heartbeat webhook の間隔",
		intro:
			"Heartbeat はライブ配信ごとに個別登録します。対応を確認できないエンコーダーは Poll で状態を取得します。変更は次の配信から適用します。",
		intervalLabel: "設定する送信間隔（秒）",
		intervalHint:
			"1〜{max}。0 で heartbeat を無効にします。実際の受信間隔とは異なる場合があります。",
		effective: "設定した送信間隔: {interval} 秒 — {source}",
		effectiveOff: "現在有効: hook を登録しない — {source}",
		sourceGui: "この画面の設定",
		sourceEnv: "デプロイ環境変数",
		sourceDefault: "コードの既定値",
		envDefault: "デプロイ既定: {interval} 秒",
		envDefaultOff: "デプロイ既定: hook を登録しない",
		codeDefault:
			"デプロイ環境変数は未設定です。コードの既定値は {interval} 秒です",
		save: "保存",
		reset: "デプロイ既定に戻す",
		saved:
			"保存しました。次の配信から適用されます。実行中の配信の間隔は変わりません。",
		resetDone: "デプロイ既定に戻しました。",
		loadFailed: "heartbeat 設定を読み込めませんでした",
		invalid: "整数で入力してください: 送信間隔は 0 または 1〜{maxInterval}。",
	},
	usage: {
		loadedLabels: "ラベル {loaded} / {total} 件取得済み",
		partialLabelSearch: "取得済みのラベルを検索します。残りを読み込み中です。",
		findExactLabel: "完全一致で検索",
		exactLabelMissing: "この名前のラベルはありません。",
		labelCatalogHint:
			"Bitmovinのラベル一覧です。最大1分前の取得内容を表示する場合があります。",
		noLabels: "選択できるラベルがありません。",
		labelFilters: "ラベルで絞り込む",
		searchLabels: "ラベルを検索",
		noMatchingLabels: "一致するラベルがありません。",
		clearLabel: "ラベルの絞り込みを解除",
		label: "エンコードラベル",
		allLabels: "すべてのエンコード使用量",
		labelSubtitle:
			"{label} のエンコード統計です。このアプリ以外の使用量も含みます。",
		labelHint:
			"提供元のラベルを一つ選択します。VOD とライブの合算を最大 90 日分、その都度取得し、ローカル保存はしません。カンマを含むラベルは個別選択できません。",
		labelCombinedHint:
			"一つのエンコードに複数のラベルが付く場合があります。選択したラベルだけを表示し、重複するラベル同士を合計しません。ラベル統計には Live Units がありません。",
		combined: "VOD・ライブ合算",
		labelsLoadFailed: "エンコードラベルを取得できませんでした",
		retryLabels: "ラベルを再取得",
		labelIncomplete:
			"{count} 日分のラベル統計に未提供の値があります。欠測と不完全な期間合計はゼロで表示しません。",
		billableEgressTitle: "日別課金対象転送量 (GiB)",
		account: "Bitmovin アカウント",
		noAccounts: "Bitmovin アカウントが未登録です",
		fromDate: "開始日 (UTC)",
		toDate: "終了日 (UTC)",
		applyRange: "期間を表示",
		selectedRange: "表示期間: {from} — {to} (UTC)",
		autoQueued: "最新の統計の取得待ち",
		autoRunning: "最新の統計を取得中",
		autoRetry: "最新の統計を再取得",
		backfill: "この期間の統計を取得",
		backfillHint:
			"このアプリ以外で実行したジョブを含む、このアカウントの使用量を取得します。取得済みの統計も更新します。",
		backfillqueued: "取得待ち",
		backfillrunning: "取得中",
		backfillcompleted: "取得完了",
		backfillfailed: "取得失敗",
		backfillRows: "{count} 件の日次データを保存",
		backfillFailed: "統計を取得できませんでした。再度お試しください。",
		incomplete:
			"{count} 日分の統計が不足しています。合計と傾向分析は一部のデータのみです。",

		subtitle:
			"Bitmovin アカウント全体のエンコード統計です。このアプリ以外で実行したジョブも含みます。",
		negativeMinutes:
			"取得した課金対象分数に負の値が含まれています。統計の内訳を確認してください。表示値は補正していません。",
		minutesTitle: "日別のエンコード課金換算分",
		breakdownTitle: "コーデック×解像度",
		breakdownNote:
			"エンコードのストリーム内訳です。追加機能・トランスマックス分は別扱いです。",
		classBreakdownNote:
			"SD・HD・UHD は API の解像度区分で、実際の縦横サイズではありません。",
		missingCodecRecords:
			"内訳がない記録が {count} 件あります。取得できた内訳を表示しています。",
		otherApiValues: "その他の API 報告値",
		otherApiValuesNote:
			"追加機能・トランスマックス分はエンコード分へ合算しません。負の値も報告どおり保持し、その意味は推測していません。",
		featureMinutes: "追加機能の分数",
		transmuxingMinutes: "トランスマックスの分数",
		liveUnits: "Live Units",
		notRetrieved: "記録なし",
		liveUnitsNote:
			"Live HD Units は専用の Live options 統計 API から取得します。日次のエンコード課金換算分は別の指標で、Custom Live だけの合計ではありません。分数から Units へ換算しません。取得後も提供元の集計が更新される場合があります。",
		liveUnitsTitle: "日別の Live HD Units",
		liveMetric: "ライブのグラフ指標",
		liveMinutesMetric: "ライブ: エンコード課金換算分",
		liveUnitsMissing:
			"選択したアカウントの Live HD Units が {count} 日分揃っていません。欠落日や期間合計を 0 として表示しません。",
		rawTime: "timeEncoded（API の生値）",
		rawTimeNote:
			"timeEncoded は単位と集計の意味を確認中です。出力時間への換算や課金計算には使用しません。",
		period7: "7 日間",
		period30: "30 日間",
		period90: "90 日間",
		allAccounts: "すべてのアカウント",
		vod: "VOD",
		live: "ライブ",
		totalMinutes: "エンコード課金換算分",
		totalEncoded: "出力時間（API報告）",
		refreshedAt: "統計の取得時刻: {time}",
		neverRefreshed:
			"すべてのアカウント・種別の統計をまだ読み込んでいません。起動から 1 分以内に Bitmovin の日次統計を読み込み、以後は 6 時間ごとに更新します。",
		pendingDays:
			"この期間のうち {count} 日分は最後の読込より新しい日です(Bitmovin の日次集計は遅れて確定します。次回の読込で取り込みます)。",
		loadFailed: "使用量を読み込めませんでした",
		empty: "この期間の使用量はありません",
		emptyBreakdown: "この期間のコーデック×解像度の内訳は返されていません",
		bucket: "バケット",
		codec: "コーデック",
		resolution: "解像度",
		minutes: "課金換算分（API報告）",
		encodedTime: "出力時間（API報告）",
		retentionNote:
			"取得した過去の統計は保存されます。取得できる範囲は Bitmovin が返すデータによります。",
	},
	pageTitles: {
		fileQc: "ファイル QC",
		errorDefinitions: "エラー定義",
		verification: "検証ラン",
		verificationRun: "検証ランの詳細",
		playerSettings: "プレイヤー設定",
		apiCoverage: "API カバレッジ",
		features: "機能",
		reset: "データのリセット",
		apiTokens: "API トークン",
		watchFolders: "監視フォルダー",
		dashboard: "ダッシュボード",
		notFound: "ページが見つかりません",
		notifications: "通知",
		signIn: "ログイン",
		setup: "初回セットアップ",
		changePassword: "パスワード変更",
		users: "ユーザー",
		vodJobs: "VOD ジョブ",
		vodJob: "VOD ジョブ",
		newVodJob: "VOD ジョブを作成",
		liveChannels: "ライブチャンネル",
		liveChannel: "ライブチャンネル",
		newLiveChannel: "ライブチャンネルを作成",
		pseudoLiveFeeds: "疑似ライブ配信",
		feederSession: "フィーダーセッション",
		vmafLab: "VMAF ラボ",
		vmafReport: "VMAF レポート",
		compareVmafReports: "VMAF レポートの比較",
		storage: "ストレージ",
		presets: "テンプレート・プリセット",
		templates: "テンプレート",
		settings: "設定",
		bitmovinAccounts: "Bitmovin アカウント",
		storageCredentials: "認証情報",
		infrastructure: "インフラ",
		live: "ライブ",
		webhooks: "Webhook",
	},
	lifecycle: {
		/* Lifecycle durations shown here must be measured and include their sample counts. */
		aria: "エンコーダーの起動から停止まで",
		s1: "起動要求",
		readyToStart: "開始待ち",
		s1Hint:
			"エンコーダーはまだ起動していません。手動で開始するか、スケジュールの START の時刻を待ってください。",
		s1ErrorHint:
			"チャンネルは ERROR 状態です。Bitmovin 側にエンコーダーが残っている可能性があるため、解放するには停止してください。ここから開始すると、エンコーダーの準備を再開します。",
		/* Provider encoding state stays unknown until confirmed. A finished encoding must not imply that resources may still be running. */
		providerUnknownHint: "Bitmovin 最終取得 {status}（{at}）{unavailableSince}",
		providerUnavailableSince: "（{since} から更新なし）",
		providerUnobservedHint: "Bitmovin の取得履歴なし",
		providerUnknownNever: "なし",
		providerTerminalHint: "Bitmovin の確認結果は {status} です（{at}）。",
		inputUnobserved: "入力データ待ち",
		inputUnavailable: "入力データなし",
		inputUnobservedHint: "この配信の入力接続状態は取得できていません。",
		s2: "インスタンス起動中",
		s2Hint:
			"Bitmovin がエンコーダーインスタンスを起動中です。起動時間はリージョンや構成で異なります。過去の実測は設定の「ライブ」で確認できます。まだ入力は受信できません。",
		s3: "入力待機",
		s3Hint:
			"エンコーダーは起動済みで、入力の接続を待っています。スレートの差し込みや出力の生成には入力が必要です。送信元を接続するか、ファイル入力を開始してください。この段階からスレート素材を登録できます。",
		s4: "入力接続",
		s4Hint:
			"入力を受信し、エンコードしています。スレートを差し込めます。再生できるかどうかは、出力の生成とプレビューで確認してください。",
		s7: "停止",
		s7Hint:
			"停止中は完了を待ってください。終了したエンコーディングは再起動できません。停止後は「新しい配信を開始」で新しいエンコーダーを作成します。差し込み素材は新しい配信で再登録します。",
	},
	liveDelivery: {
		filter: "配信方式",
		filterHelp:
			"配信方式は全件から検索します。v1 候補は Generic S3、channel.m3u8、連番の映像 TS で抽出します。転送元の S3 フォルダーは詳細で確認してください。v2 は Live Media Ingest が対象です。",
		manifests: "HLS / DASH 出力",
		v1: "MediaPackage v1 候補",
		ingest: "Live Media Ingest（v2 等）",
		msl5: "Akamai MSL5 配信",
		moq: "MoQ 配信",
		prefix: "MediaPackage v1 向けの転送元",
		prefixHelp:
			"この配信の S3 プレフィックスを外部オリジン連携の設定で source.prefix に指定します。再配信ごとに更新してください。",
	},
	live: {
		retiredVideo:
			"旧映像設定では配信を開始できません。「設定をコピーして編集」でプリセットと H.264 のスライス数（1〜135）を確認してください。",
		retiredAudio:
			"AC3・EAC3 では配信を開始できません。「設定をコピーして編集」から「JSONを編集」を開き、音声設定を変更してください。",
		retiredAudioChecks: "音声に関連する診断（{n}件）",
		retiredTrack: "この音声コーデックでは Live 配信を開始できません。",
		retiredMuxing: "この出力形式には指定の音声を格納できません。",
		retiredContainer:
			"Dolby Digital または Dolby Digital Plus には fMP4 を指定してください。{kind} を維持する場合は AAC を選択できます。",
		retiredManifest:
			"この出力は再生用マニフェストから参照されていません。マニフェストの形式と映像・音声の出力指定を確認してください。",
		retiredAudioEdit:
			"音声の codec は AC3 なら DD（Dolby Digital）、EAC3 なら DDPLUS（Dolby Digital Plus）に変更します。音声の cutoffFrequency があれば削除し、channelLayout を確認してから「プランを読み込む」を選んでください。",
		retiredOutput:
			"SFTP 出力では配信を開始できません。「設定をコピーして編集」で出力先を変更してください。",
		setup: {
			...liveEvaluationSetup,
			missing: "未入力・要確認",
			preset: "配信プリセット",
			standard: "通常のライブ配信",
			"mediapackage-v1": "MediaPackage v1 向け（HLS / TS）",
			"mediapackage-v1Help":
				"Generic S3 の認証情報を選びます。転送ツールが同じ非公開フォルダーから channel.m3u8、video.m3u8、映像と音声を多重化した TS を読み込みます。転送ツールと MediaPackage v1 チャンネルは別途設定してください。",
			"cmaf-abr": "MediaPackage v2 向け（CMAF・25 fps）",
			"cmaf-abrHelp":
				"取り込み先の Live Media Ingest 認証情報を選びます。映像 2 段と音声 1 本を取り込み先のルートに送り、MediaPackage で HLS と DASH を生成します。",
			msl5: "Akamai MSL5（CMAF 配信）",
			msl5Help:
				"MSL5 ストリームの Akamai MSL 認証情報を選び、出力で配信形式を合わせます。エンコーダーは 2.283.0 以降を使います。",
			moq: "MoQ（fMP4、200 ms）",
			moqHelp:
				"MoQ 認証情報を選び、リレーとプレイヤーのドラフトを合わせます。Custom Live で 720p30 を配信します。200 ms はセグメント長です。視聴までの遅延は別に計測します。",
			draft: "リレーとプレイヤーの両方に対応する MoQT ドラフトを選びます。",
			keep: "このタブに編集中の内容を残します",
			open: "選択したプリセットを新しいタブで開く",
			account: "新しいタブで Bitmovin アカウントを管理",
			region:
				"送信元に近いリージョンを選びます。AUTO は Bitmovin に任せます。アカウント選択時にリージョンとエンコーダーの既定値が反映されます。",
			encoder:
				"STABLE と BETA は各リリースに追従します。特定のバージョンを使うには固定を選びます。",
			selectProvider: "{provider} の認証情報を選択",
			bucket:
				"MediaPackage v1 向けの転送ツールが読み込むバケットを指定します。",
			prefix: "出力プレフィックス",
			prefixHelp:
				"配信ごとに新しく作成し、転送ツールにも同じ値を設定します。再配信時は runs/ 以下のサブフォルダーに出力します。",
			generate: "生成",
			invalidBucket:
				"バケット名は 3〜63 文字の半角英小文字、数字、ピリオド、ハイフンで指定し、先頭と末尾は英数字にしてください。",
			invalidPrefix:
				"新しいプレフィックスを 775 文字以内で指定してください。各フォルダー名は半角英数字で始め、半角英数字と . - _ が使えます。",
			relayWindow:
				"HLS のタイムシフトは 0 秒より長く、TS 256 セグメント以内に設定します。パッケージングで指定した映像のセグメント長が基準です。",
			relayTags:
				"MediaPackage v1 向けの出力には映像と音声を多重化した TS を使います。クローズドキャプションは NONE を選び、DVB 字幕、追加メディア、カスタムタグ、SCTE-35 マーカーを外してください。",
			invalidRelay:
				"MediaPackage v1 向けには H.264 と AAC を 1 本の TS に多重化し、video-%number%.ts、video.m3u8、channel.m3u8 を同じ非公開フォルダーに出力します。ラダー、パッケージング、HLS を確認してください。",
		},
		cancelStartFailed: "開始を取り消せませんでした。再試行してください。",
		cancelStartAccepted: "開始の取り消しを受け付けました。",
		cancelStartPending: "取り消し処理中",
		cancelStart: "開始を取り消す",
		title: "ライブチャンネル",
		newChannel: "ライブチャンネルを作成",
		inventory: {
			title: "Live エンコーダーの照合",
			hint: "Bitmovin 上のライブエンコーダー一覧と照合します。他のツールで作成したものも含まれる場合があります。自動停止は行いません。",
			account: "Bitmovin アカウント",
			select: "アカウントを選択",
			check: "今すぐ確認",
			checking: "確認中…",
			unknown: "照合結果なし",
			failed: "照合に失敗しました。再試行してください。",
			summary:
				"要確認: {count} 件 · 未終了: {running} · 未登録: {unexplained} · 終了済みチャンネルとの不一致: {contradicted} · 作成中: {inFlight}",
			checked: "確認日時:",
		},
		actions: "操作",
		loadFailed: "ライブチャンネルを読み込めませんでした。",
		encodingId: "エンコーディング ID",
		emptyHint:
			"ライブチャンネルがまだありません。「ライブチャンネルを作成」から始めてください。",
		stopBeforeDeleting: "削除する前にチャンネルを停止してください",
		deleteConfirm:
			"このチャンネルと、そのフィーダーセッション・heartbeat・ライブ VMAF レポートを削除します。Bitmovin 側のエンコーディングには手を付けません。取り消せません。",
		deleteNamed: "「{name}」を削除しますか?",
		deleteTitle: "このチャンネルを削除しますか?",
		deleteFailed: "削除に失敗しました",
		loadMore: "さらに読み込む",
		list: {
			health: "健全性",
			nextEvent: "次の予定",
			runtime: "稼働時間",
			filter: "表示",
			filterAll: "すべて",
			filterActive: "稼働中",
			filterError: "要対応",
			filterErrorHint:
				"ERROR 状態に加え、アラート発生中、ハートビートの更新停止、ファイル入力の失敗、出力の更新停止も「要対応」に含みます。",
			filterSoon: "まもなく予定あり",
			sort: "並び順",
			sortAnomaly: "異常を優先",
			sortCreated: "新しい順",
			searchPlaceholder: "名前で絞り込む",
			scopeNote:
				"絞り込みと並び替えは、ここまでに読み込んだ {count} 件に対して適用されます。残りを含めるには追加で読み込んでください。",
			matchNone: "この条件に一致するチャンネルはありません。",
			countdownDue: "予定時刻を過ぎています",
			countdownIn: "あと {duration}",
			elapsed: "{duration} 経過",
			remaining: "上限まで {duration}",
			noCap: "上限なし",
			capExceeded: "上限を超過",
			outputAdvancing: "進行中",
			lastOutput: "最終出力",
			outputAdvanced: "進行を確認",
			outputStalled: "停止",
			outputEnded: "終了 (ENDLIST)",
			outputUnobserved: "—",
			feederLabel: "フィーダー",
			feederErrors: "{count} 件失敗",
		},
		channelLoadFailed: "ライブチャンネルを読み込めませんでした。",
		loadingChannel: "ライブチャンネルを読み込んでいます",
		/* Primary labels describe input and monitoring; implementation-specific heartbeat terminology stays secondary. */
		ingestCoordinates: "入力エンドポイント",
		planUnavailableHints: "プランがないため接続情報を特定できません。",
		heartbeat: "入力・エンコーダーの状態",
		history: "履歴",
		ladder: "ラダー",
		lastRun: "直近の配信",
		push: {
			pollOnly: "定期的な状態確認のみ（エンコーダー未対応）",
			perEncoding: "エンコード単位＋customData",
			pendingVersion: "実際のエンコーダーバージョンを確認中（定期取得を継続）",
		},
		metrics: {
			bit: "入力ビットレート",
			seg: "セグメント処理時間",
			hls: "HLS 更新からの時間",
			rebuf: "再バッファ率",
			fps: "フレームレート",
			key: "キーフレーム間隔",
			corrupt: "破損パケット増分",
			views: "同時視聴者数",
			plotSeconds: "秒",
			plotPackets: "個",
			plotViewers: "人",
			plotAverage: "平均",
			plotMaximum: "最大",
			plotStream: "映像 #{id}",
			plotSingle: "映像",
			plotPeriod: "直前 {n} 秒間",
			plotEmpty: "観測なし",
			plotMissing: "欠測",
			plotUnsupported: "対象外",
			plotUnlinked: "未連携",
			plotError: "取得失敗",
			plotPartial: "一部欠測",
			plotStale: "未更新",
			plotPending: "集計待ち",
			plotTruncated: "{time} より前を省略",
			plotBaseline: "初回観測",
			plotReset: "カウンターリセット",
			plotOverlap: "重複区間",
			plotObserved: "観測 {time}",
			plotSlider: "{name} の時刻",
			plotHint:
				"矢印キーで時刻を選択。Home で先頭、End で末尾、Esc で固定を解除。",
			title: "詳細グラフ",
			pop: "別ウインドウ",
			tab: "新しいタブで開く",
			blocked: "別ウインドウを開けませんでした。",
			width: "配信タイムラインと詳細グラフの幅",
			resize: "ドラッグで幅を調整",
			sizes: "左 {left} px、右 {right} px",
			reset: "初期幅",
			equal: "均等",
			handleHint:
				"左右キーで幅を変更。Shift で大きく移動。Enter で初期幅に戻ります。",
			latest: "最新へ",
			end: "終了時点",
			before: "前の観測時刻",
			after: "次の観測時刻",
			range: "表示期間",
			minutes: "{n} 分間",
			pick: "表示項目",
			choose: "表示する指標を選択してください。",
			defaultSelection: "初期設定に戻す",
			apply: "適用",
			cancel: "キャンセル",
			stream: "映像ストリーム",
			chooseStream: "映像を選択",
			loading: "詳細グラフを取得中…",
			failed: "詳細グラフを取得できませんでした。",
			stale: "未更新　最終取得 {time}",
			revoked: "監視の権限を確認できません。ページを再読み込みしてください。",
			waiting: "表示できる観測がありません。",
			showing: "表示中",
			pinned: "配信 #{n} に固定",
			ended: "終了",
			legend: "指標の説明",
			inputHelp:
				"入力は選択した映像の実測値です。破損パケットは観測間の増分です。",
			segmentHelp:
				"セグメント処理時間は平均値です。HLS は観測時点で最後の更新から経過した時間です。",
			viewerHelp:
				"視聴者の再バッファ率は 1 分平均、同時視聴者数は 1 分間の最大値です。",
			timeHelp: "時刻を選ぶと表示を固定します。観測のない区間は空白です。",
			clock: "時刻を選択",
			history: "配信履歴",
			quality: "再生品質",
			monitor: "配信モニタリング",
			observed: "配信の観測値",
			close: "閉じる",
		},
		health: {
			diagnosis: {
				ENDED: "終了した配信の記録です。",
				UNKNOWN:
					"入力状態を取得できていません。通知の受信状況と入力元を確認してください。",
				INPUT_WAITING:
					"入力待ちです。送信元の接続先と送信開始を確認してください。",
				INPUT_LOST:
					"入力の切断・異常を検出しました。送信元とネットワークを確認してください。",
				OUTPUT_STALLED:
					"出力更新の停止を検出しました。出力先の詳細を確認してください。",
				OUTPUT_AWAITING: "出力先の最初のメディアセグメントを待っています。",
				OUTPUT_UNKNOWN:
					"入力の接続を確認しました。出力の更新情報は取得できていません。",
				PUSH_UNAVAILABLE:
					"Push 通知の更新を確認できないため、定期取得した状態を表示しています。配信停止を示すものではありません。",
				HEALTHY:
					"入力接続と出力更新を確認しました。プレビューが表示されていれば、再生も確認できます。",
			},
			source: "状態の根拠: {source}",
			qualityTitle: "入力品質の注意 {count} 件",
			qualityHint:
				"平均フレームレートと最大 GOP 間隔は直近 1 分間の入力計測値です。",
			packetStalled:
				"入力 {streamIndex} ({mediaType}): {ageSeconds} 秒パケットなし。送信元を確認してください。",
			rateLow:
				"映像入力 {streamIndex}: 平均 {actualFps} fps / 宣言 {declaredFps} fps。送信負荷・フレーム落ちを確認してください。",
			gopLong:
				"映像入力 {streamIndex}: 最大 GOP {maximumMs} ms。送信元のキーフレーム間隔を確認してください。",
			packetGrowth:
				"前回サンプル以降に欠落・破損パケットが計 {count} 増加。送信元とネットワークを確認してください。",
			panelTitle: "配信状態",
			noReceipt: "受信履歴なし",
			inputChangedAt: "入力変更の最終通知",
			manifestReadyAt: "マニフェスト準備完了の通知",
			sources:
				"新しい Push を優先し、未受信時は Poll で補完。出力先の監視は独立して確認します。履歴の状態線は Push を受信した区間は Push、それ以外は Poll で描きます。アラート件数は Poll ベースです。入力変更とマニフェスト準備完了の時刻は通知の受信時刻です。再生可否はプレイヤーで確認してください。",
			ingestDetails: "入力の詳細",
			lastSeen: "最終確認 {when}",
			laneAlerts: "アラート {count} 件",
			laneAlertsUnknown: "アラートを取得できません",
			ended: "終了",
			starting: "起動待ち",
			encoderIp: "エンコーダー IP",
			region: "リージョン",
			latestWarning: "最新の警告",
			noWarning: "警告なし",
			outputNotObserved: "—",
			edgeDelayMax: "エッジ遅延（最大）",
			seconds: "{s} 秒",
			toManifests: "再生リンクへ",
			droppedCounts: "累計 {total}（前回比 +{delta}）",
			ingest: "入力",
			encoder: "エンコーダー",
			output: "出力",
			ok: "正常",
			down: "未検出",
			unobservable: "HLS データなし",
			stale:
				"90 秒以内の Poll 状態サンプルがありません。Push 受信や配信停止とは別の判定です。",
			timelineTitle: "配信タイムライン",
			stateHistory: "観測された状態",
			stateHistoryDescription:
				"入力・エンコーダー・出力の状態を時系列で表示します。状態に変化がない途中の記録は省略します。記録がない時刻の状態は補いません。",
			stateHistoryEmpty: "状態の観測データはありません。",
			eventStartRequested: "開始要求",
			eventQueued: "キュー投入",
			eventRunning: "エンコーダー起動",
			eventInputConnected: "入力接続",
			eventInputDisconnected: "入力切断",
			eventInputReconnected: "入力再接続",
			timelineSources: "接続イベント: Push ／ 状態線: Poll",
			timelineSourcesPush:
				"接続イベント: Push ／ 状態線: Push(受信区間)・Poll(未受信区間)",
			pushLanesTruncated:
				"状態線に反映した Push は直近の受信分だけです。それ以前の区間は Poll で描いています。",
			pushCoverage:
				"直近 300 件の受信から、最大 100 件の Push イベントを表示しています。すべての履歴ではなく、映像への反映を確認するものでもありません。",
			pushTruncated:
				"直近の通知・イベントを表示中。以前の記録は受信ログで確認できます。",
			pushLogLink: "Push受信ログへ",
			eventOutputActive: "出力生成開始",
			eventContentInserted: "コンテンツ挿入予約",
			eventContentStopped: "挿入停止要求",
			eventStopped: "エンコーダー停止",
			actionsTruncated:
				"コンテンツ操作イベントは先頭 100 件のみ表示しています。",
			eventScte35: "SCTE-35 キュー",
			eventEsam: "ESAM シグナル",
			eventStopRequested: "停止要求",
			eventRestartRequested: "再起動要求",
			eventTimeshiftReset: "タイムシフトリセット",
			startup: "エンコーダー起動時間: {duration}",
			startingElapsed: "エンコーダー起動中 — 経過 {duration}",
			loading: "配信の状態を読み込んでいます…",
			loadFailed: "配信の状態を読み込めませんでした。",
			noData: "この配信の Poll 状態サンプルはまだありません。",
			truncated:
				"タイムラインは直近 24 時間分のみ表示しています。それより前のサンプルは省略されました。",
		},
		ladderVideo: "映像レンディション",
		ladderAudio: "音声レンディション",
		ladderOther: "その他のレンディション",
		ladderKey: "キー",
		ladderCodec: "コーデック",
		ladderHeight: "解像度",
		ladderBitrate: "ビットレート",
		ladderDetail: "パラメーター",
		ladderParams: "{count} 個のパラメーター",
		ladderParamsLabel: "レンディション {key} — 全パラメーター",
		planUnavailableLadder:
			"保存されたプランを解析できないため、ラダーを表示できません。",
		dvr: "DVR / タイムシフト",
		planUnavailableDvr: "保存プランから DVR ウィンドウを表示できません。",
		/* This upstream operation is not a provider Input resource. */
		feeders: "ファイル入力（疑似ライブ）",
		contentInsertion: "コンテンツ差し込み",
		dnsMappings: "DNS マッピング",
		liveToVod: "ライブ → VOD",
		vmafCapture: "VMAF キャプチャ",
		stepTimeline: "ステップ履歴",
		stepLogUnavailable: "このチャンネルのステップログはありません。",
		/* This section lists reservations, not proof of active insertion. Preserve keys used as section identifiers. */
		slateNow: "スレートの予約",
		advanced: "複製・テンプレート",
		dangerZone: "このチャンネルを削除",
		dangerZoneLead:
			"削除するとチャンネルと、そのフィーダーセッション・ハートビート・ライブ VMAF レポートが消えます。Bitmovin のエンコーディングはそのまま残ります。",
		cueNeedsRunning:
			"SCTE-35 キューは RUNNING のチャンネルにのみ挿入できます。",
		manifestUrlsDisclose: "マニフェスト URL をすべて表示",
		manifestUrlsDiscloseClose: "マニフェスト URL を隠す",
		/* Primary actions describe channel tasks; the provider encoder is a secondary detail. */
		start: "チャンネルを開始",
		startNewRun: "新しい配信を開始",
		retryAisaFinalization: "終了処理を再試行",
		retryAisaFinalizationDescription: "終了した配信の後処理を再試行します。",
		encoderStopped: "停止済み",
		encoderActive: "エンコーダー稼働中",
		encoderStatusUnverified: "エンコーダーの最新状態を確認できていません",
		recordedStatus: "記録 {status}",
		runOutputGenerated: "出力生成を確認",
		runErrorRecorded: "エラーあり",
		runOutputUnverified: "出力記録を取得できません",
		runPlaybackUnverified: "再生を確認できていません",
		ladderConfigured: "設定ラダー",
		ladderConfiguredSummary: "設定 {count} 件",
		ladderConfiguredUnavailable: "設定ラダー未登録",
		ladderObserved: "実績ラダー",
		ladderObservedEmpty: "記録された出力なし",
		ladderObservedUnavailable: "出力実績データなし",
		/* Akamai MSL uses account API authentication, not a storage credential. Operators select the destination explicitly and enter its four required fields. */
		outputDestination: "配信先",
		destinationStorage: "オブジェクトストレージ",
		destinationAkamaiMsl: "Akamai MSL",
		outputDestinationHelp:
			"オブジェクトストレージを選ぶと、認証情報を登録したバケットにセグメントを書き出します。Akamai MSL は、Akamai から発行されたストリームへ直接配信します。",
		mslStreamId: "ストリーム ID",
		mslStreamIdHelp: "このイベント用に Akamai が発行した数値のストリーム ID。",
		mslEventName: "イベント名",
		mslEventNameHelp:
			"Akamai のイベント名。払い出された文字列をそのまま入力します。",
		mslStreamFormat: "ストリーム形式",
		mslStreamFormatHelp:
			"形式に合うセグメントとマニフェストを設定してください。DASH は fMP4 と DASH、HLS は TS と HLS、CMAF は fMP4 と HLS・DASH の両方が必要です。設定の不一致は、送信前にプラン内容の欄に表示されます。",
		mslVersion: "MSL プロトコルバージョン",
		mslVersionHelp:
			"MSL5 にはエンコーダー 2.283.0 以降が必要です。MSL4 と異なるセグメントの命名規則は、このアプリで自動設定します。MSL4 のサポート終了日（2026-12-31）までは MSL4 が既定です。AKAMAI_MSL 認証情報の Digest publishing は MSL5 専用で、MSL4 の出力に設定すると Bitmovin が拒否します。",
		startResume: "チャンネルを開始(再開)",
		stop: "チャンネルを停止",
		restart: "チャンネルを再起動",
		/* Failure messages require dedicated action nouns rather than reusing verb-shaped button labels. */
		actionLabelStart: "チャンネルの開始",
		actionLabelStop: "チャンネルの停止",
		actionLabelRestart: "チャンネルの再起動",
		actionLabelResetTimeshift: "タイムシフトリセット",
		actionLabelScte35: "SCTE 35 メッセージの送信",
		actionRejected: "{label}を実行できませんでした：{message}",
		actionFailed: "{label}を実行できませんでした：{message}",
		actionFailedGeneric:
			"{label}に失敗しました。画面を更新して再実行し、解消しない場合は管理者に連絡してください。",
		actionReasonUnknown:
			"要求を完了できませんでした。画面を更新して再実行し、解消しない場合は管理者へ連絡してください。",
		errorDetails: "エラー詳細",
		recordedFailure:
			"配信処理で問題が発生しました。操作履歴と現在のチャンネル状態を確認し、必要に応じて再実行してください。",
		actionAccepted: "{label}を受け付けました。",
		duplicate: "設定をコピーして編集",
		stopChannelTitle: "チャンネルを停止しますか?",
		stopChannelBody:
			"このチャンネルのライブエンコードと、接続中のファイル入力セッションを停止します。視聴中の配信も終了します。",
		stopChannel: "チャンネルを停止",
		restartChannelTitle: "チャンネルを再起動しますか?",
		restartChannelBody:
			"実行中のエンコーディングを再起動します。エンコーダーが復帰するまでストリームは中断します。",
		restartChannel: "チャンネルを再起動",
		insertCue: "SCTE-35 キューを挿入",
		cueDuration: "キュー長 (秒)",
		cueEnqueued: "SCTE-35 キューを登録しました。",
		sending: "送信しています…",
		insertCueShort: "キューを挿入",
		cueTargetsChanged:
			"配信回またはエンコーダーが変わりました。送信対象を選び直してください。",
		cueTargetAll: "すべてのマニフェストを対象にする",
		cueTargetMissing:
			"選択したマニフェストが一覧にありません。送信先を確認してください。",
		cueManifestMissing:
			"選択したマニフェストが一覧にありません。送信先を確認してください。未選択の場合はすべてが対象です。",
		cueClearMissing: "一覧にないマニフェストの選択を解除",
		manifestsAllHint: "マニフェスト(未選択 = すべて)",
		channelWord: "チャンネル",
	},
	heartbeat: {
		stream: "ストリーム",
		aspectRatio: "アスペクト比",
		audioChannels: "音声チャンネル数",
		audioChannelFormat: "チャンネル構成",
		initialMetadata: "アスペクト比と音声チャンネル情報は初回接続時の値です。",
		type: "種類",
		codec: "コーデック",
		resolution: "解像度",
		rate: "レート",
		bitrate: "ビットレート",
		keyframeAvg: "キーフレーム平均 (ms)",
		keyframeMax: "キーフレーム最大 (ms)",
		keyframeLastMinute: "直近 1 分 平均 / 最大 (ms)",
		noStreamDetails: "最新サンプルにストリーム別の詳細がありません。",
		events: "イベント",
		droppedVideo: "映像ドロップ",
		droppedAudio: "音声ドロップ",
		corruptVideo: "映像破損",
		corruptAudio: "音声破損",
		noHistory: "ハートビート履歴を待っています",
		loadingHistory: "ハートビート履歴を読み込んでいます",
	},
	pushLog: {
		title: "Push Heartbeat 受信ログ",
		hint: "署名を確認した通知を再送分も含めて受信の新しい順に表示します。詳細には過去の計測項目を表示します。配信中の最新ページを前面で開いている間は2秒ごとに更新し、詳細の閲覧中や過去・終了済みの配信を表示中は更新を停止します。",
		sampledAt: "Bitmovin 計測時刻",
		receivedAt: "アプリ受信時刻",
		auto: "自動更新中",
		paused: "自動更新停止",
		inspecting: "閲覧中・更新停止",
		details: "詳細",
		empty: "Push受信なし",
		history: "履歴",
		older: "古い受信",
		latest: "最新の受信へ",
		retry: "再試行",
		current: "現在の配信（再起動後も切り替えて表示）",
		followLatest: "最新の配信に追従",
		latestEnded: "配信 #{n} · 終了",
		poll: "定期取得（Poll）",
	},
	heartbeatLog: {
		slowUploads: "アップロード遅延（{count}件）",
		uploadStarted: "開始",
		showLocal: "UTC 表示中・現地時刻に切替",
		showUtc: "現地時刻表示中・UTC に切替",
		openRun: "配信 #{n} を Grafana で開く",
		connectionOnly: "映像の連続再生時間は未計測です。",
		longRange: "再生分析は3時間以内に拡大して確認してください。",
		openGrafana: "Grafana で開く",
		title: "ハートビートログ",
		summary: "配信ごとの Push 通知と定期取得の履歴",
		run: "配信",
		operatorOnly: "ハートビートログはオペレーター向けです。",
		noRuns:
			"このチャンネルはまだ配信していないため、ハートビートログはありません。",
		loading: "ハートビートログを読み込んでいます…",
		empty: "この配信のハートビート計測値は保存されていません。",
		eventsTitle: "エンコーダーのイベント(最新サンプル時点)",
		noEvents: "この配信でエンコーダーはイベントを報告していません。",
		export: "JSON をエクスポート(管理者)",
		summaryLine:
			"Heartbeat {samples}件 · 入力接続 {connectedSeconds}秒 · マニフェスト更新 {outputSeconds}秒（観測） · 警告・エラー {warnings}件",
		rowsPruned: "元の計測値は削除済みです",
		time: "時刻",
		ingest: "入力",
		incomingMbps: "受信 Mbps",
		fps: "fps",
		keyframe: "キーフレーム 平均 / 最大 (ms)",
		packets: "ドロップ V/A · 破損 V/A",
		manifestAge: "マニフェスト経過 (秒)",
		segmentMean: "セグメント平均 (ms)",
		events: "イベント",
		raw: "生データ",
		rawToggle: "JSON",
		rowsLoaded: "{count} 行を読み込み済み",
		loadMore: "さらに読み込む",
		columnsHint:
			"約30秒間隔で取得し、JSONでエクスポートできます。受信Mbps、fps、keyFrameIntervalAvg / Maxは先頭の映像ストリームの値です。マニフェスト経過は最新HLS更新からの経過時間です。各行にその回で新たに確認したイベントを表示します。取得した全項目はJSONで確認できます。",
	},
	dvr: {
		fullResetTitle: "タイムシフトの履歴をリセットしますか？",
		fullResetAll: "すべてのマニフェストが対象です。",
		fullResetSelection: "選択したマニフェスト（{count} 件）が対象です。",
		fullResetEffect:
			"直近のセグメントを残し、過去の再生区間がマニフェストから外れます。DASH では設定に応じて追加の区間が残ります。",
		fullResetAction: "履歴をリセット",
		runUnavailable:
			"配信とエンコーダーの対応を確認できません。画面を更新してください。",
		resetTitle: "タイムシフトをリセット(RUNNING 時のみ)",
		resetEnqueued:
			"リセットを登録しました。実行中のエンコーディングに順次適用します。",
		residualPeriod: "残存期間 (秒)",
		offsetSeconds: "オフセット (秒)",
		resetting: "リセットしています…",
		reset: "タイムシフトをリセット",
		cutoff: "削除する区間の終点（UTC）",
		cutoffHelp:
			"指定時刻以前に始まるセグメントを除きます。未来の時刻を指定すると現在の配信位置まで進みます。",
		resetSequence:
			"HLS のメディアシーケンスを 0 に戻す。再生が止まる場合があるため、視聴開始前にのみ使用してください。",
		version:
			"UTC 時刻指定と HLS の連番リセットにはエンコーダー 2.295.0 以降が必要です。",
		invalid:
			"UTC 時刻（例 2026-12-15T12:34:56Z）または 0 以上の秒数を指定してください。",
		shiftArchiveStart: "MP4 アーカイブの開始位置も移動",
	},
	feeder: {
		pickChannel: "チャンネル",
		title: "ファイル入力（疑似ライブ）",
		loadFailed: "フィーダーセッションを読み込めませんでした。",
		session: "セッション",
		channel: "チャンネル",
		protocol: "プロトコル",
		source: "ソース",
		started: "開始日時",
		stop: "停止",
		noSessions: "このチャンネルのフィーダーセッションはまだありません。",
		browseStorage: "ストレージを参照…",
		rtmpPush: "RTMP プッシュ",
		srtCaller: "SRT Caller（発信側）",
		noPassphrase: "パスフレーズなし",
		sourceObject: "入力ファイル（MP4）",
		pickViaBrowse: "「ストレージを参照」から選択",
		rtmpUrl: "RTMP URL",
		rtmpUrlPlaceholder: "rtmp://<encoder-ip>/live",
		streamKey: "ストリームキー",
		srtHost: "SRT ホスト",
		srtPort: "SRT ポート",
		passphraseCredential: "パスフレーズの認証情報",
		hideForm: "フォームを隠す",
		revealFill: "ストリームキーを取得",
		revealing: "取得中…",
		showKey: "キーを表示",
		hideKey: "キーを隠す",
		inputDestinationPreparing: "入力先を準備中です。",
		keyContextUnavailable:
			"ストリームキーの情報を取得できません。チャンネルの Bitmovin アカウントを確認するか、入力先の準備完了までお待ちください。",
		revealNone:
			"このエンコーディングに割り当て済みのストリームキーがまだありません — チャンネルが RUNNING になると発行されます。",
		revealFailed: "ストリームキーを取得できませんでした。",
		revealMultiple:
			"このエンコーディングには複数のストリームキー（プライマリとバックアップ）が割り当てられています。設定 → ライブ → ストリームキーで対象を選んで取得してください。",
		staticKeyHint:
			"静的入力では、割り当て済みのストリームキーを使用します。チャンネル設定のキーは使用できません。",
		newSession: "ファイル入力を開始",
		/* A pushing feeder without a matching heartbeat is unconfirmed, not healthy; the worker can reconnect unbound sessions. */
		pushingUnconfirmed:
			"ファイル送出側は送出中と報告しています。エンコーダーでの受信を示す最近のハートビートはありません。",
		pushingNotBound:
			"ファイルを送出していますが、エンコーダーはまだ入力として認識していません。新しい接続で自動的に再試行します。長く続く場合は、入力エンドポイントとソースファイルを確認するか、ファイル入力セッションを作り直してください。",
		inputConfirmed:
			"入力を確認しました。ライブエンコーダーがこのファイル入力を受信しています。",
		prefilledFromEncoderIp:
			"チャンネルのエンコーダー IP から自動入力しています。編集できます",
		encoderIpUnknownRunning:
			"エンコーダー IP は RUNNING 後に取得します。今すぐ設定する場合は手入力してください。",
		prefilledFromEncoderIpShort: "チャンネルのエンコーダー IP から自動入力",
		encoderIpUnknown: "エンコーダー IP は RUNNING 後に取得します",
		prefilledFromSrtPort: "チャンネルの SRT listener ポートから自動入力",
		srtPortRange: "Bitmovin の SRT listener ポートは 2088〜2091 です",
		creating: "作成しています…",
		startSession: "ファイル入力を開始",
		/* Immediate and scheduled switching both use two phases. */
		switchFromActive:
			"新しい素材を準備してから、現在のファイル入力と切り替える",
		switchFromActiveHint:
			"新しい素材のダウンロード・検査・現在の入力との互換性確認が終わってから、現在の送出を停止します。停止を確認した後に新しい素材を送出するため、切り替え時に中断が生じます。同じ入力先への二重送信は行いません。",
		switchSession: "準備して切り替え",
		phaseStaging: "準備中",
		phaseReady: "準備完了 — 切替待ち",
		stopBeforeDeleting: "削除する前にセッションを停止してください",
		deleteTitle: "このフィーダーセッションを削除しますか?",
		deleteConfirm:
			"このセッションと、保存したログ・ループの切り替わりの記録を削除します。送出中のプロセスは停止しません。この操作は取り消せません。",
		stopTitle: "フィーダーセッションを停止しますか?",
		stopBody:
			"送出を停止します(停止要求 → 5 秒待機 → 強制終了)。セッションは 1 回限りです。もう一度流すには新しいセッションを作成してください。",
		stopSession: "セッションを停止",
		detailLoadFailed: "フィーダーセッションを読み込めませんでした。",
		loadingSession: "フィーダーセッションを読み込んでいます",
		sessionWord: "ファイル入力セッション",
		sessionDetailTitle: "ファイル入力セッション",
		detailLead:
			"保存済みのMP4をライブチャンネルへ繰り返し送出した履歴と、入力先・現在の状態を確認できます。",
		inputDestination: "入力先",
		technicalInformation: "技術情報",
		resourceId: "リソース ID",
		channelResourceId: "ライブチャンネル ID",
		diagnostics: "診断",
		diagnosticsLead: "管理者・サポート向けの運用情報です。",
		diagnosticsLoading: "診断情報を読み込んでいます…",
		diagnosticsLoadFailed: "診断情報を読み込めませんでした。",
		ownerHost: "実行ホスト",
		processId: "プロセス識別子",
		processGoneAt: "終了確認日時",
		recordedFailure: "記録されたエラー",
		notAvailable: "情報なし",
		internalFailure:
			"ファイル入力を継続できませんでした。管理者に診断情報の確認を依頼してください。",
		timing: "タイミング",
		loop: "ループ",
		wallClock: "実時刻",
		streamTime: "ストリーム時刻 (秒)",
		noLogLines: "ログ行がまだありません。",
	},
	/* Translate structured difference attributes and plans; preserve measurements and legacy free text. */
	mediaDifference: {
		videoStream: "映像ストリーム",
		videoCodec: "映像コーデック",
		resolution: "解像度",
		frameRate: "フレームレート",
		h264Profile: "H.264 プロファイル",
		h264Level: "H.264 レベル",
		pixelFormat: "ピクセル形式",
		audioStreams: "音声ストリーム数",
		audioCodec: "音声コーデック",
		audioSampleRate: "音声サンプリング周波数",
		audioChannels: "音声チャンネル数",
		videoPosition: "映像ストリームの位置",
		container: "コンテナ",
		kind: "メディアの種類",
		unknown: "属性名を表示できません",
		present: "あり",
		absent: "なし",
		willReencode: "（一致するよう再エンコード予定）",
	},
	feederError: {
		ingestUnsatisfied:
			"素材がチャンネルの入力要件を満たしていません: {detail}。エンコーダーが接続を受け付けても、配信の出力は生成されません。",
		sourceMismatch:
			"素材がこのチャンネルの入力と一致しません（比較対象: {origin}）。エンコーダーが入力の変化を検出して切断するため、プレイリストが更新されても映像が止まる場合があります:\n{differences}",
		slatePosition:
			"スレート素材のストリーム順がライブ入力と一致しません。Bitmovin では先頭（位置 0）に映像ストリームが必要ですが、このファイルでは {found} です。READY として登録されても、差し込み時に失敗します。",
		slateMismatch:
			"スレートクリップがライブストリームと一致しないため、コンテンツが READY として登録されても挿入時（オンエア時）に失敗します:\n{differences}",
		// C36: stills are admitted since ; renders only for rows refused before that.
		slateImage:
			"静止画スレートを登録できませんでした。JPG または PNG を使い、差し込み時に表示時間を指定してください。",
		/* Identify the comparison source substituted into the source-mismatch message. */
		origin: {
			runSource: "この配信の開始時の素材",
			heartbeat: "エンコーダーの最新ハートビート",
		},
	},
	contentInsertion: {
		feedbackAccepted: "予約要求を受け付けました",
		feedbackIdentity: "コンテンツ {contentId} · 予約 {reservationId}",
		feedbackProvider: "予約応答の状態: {status}",
		feedbackUnconfirmed: "映像への反映はプレビューで確認してください。",
		feedbackOutputAdvancing:
			"{source} で出力の更新を検出しました。差し込み内容はプレビューで確認してください。",
		feedbackOutputNotAdvancing: "{source} で出力の進行が検出されていません。",
		feedbackOutputUnknown: "現在の出力更新情報を取得できません。",
		feedbackPreview: "プレビューで確認",
		needsRunning: "コンテンツ差し込みには RUNNING のチャンネルが必要です。",
		stopped: "差し込みコンテンツの停止リクエストを受け付けました。",
		registered: "登録済みコンテンツ",
		schedule: "スケジュール",
		noneRegistered:
			"このエンコーディングに登録されたコンテンツはまだありません。",
		register: "コンテンツを登録",
		scheduled: "スケジュール済み",
		deschedule: "予約を解除",
		descheduleNamed:
			"{runAt} に実行する「{name}」の予約を解除 (予約 ID: {scheduledId})",
		nothingScheduled: "予約はありません。",
		slateLead:
			"差し込みコンテンツの予約を表示します。「予約済み」は、現在挿入中であることを示しません。",
		requirementsHint: "「コンテンツ差し込みの要件」の説明",
		loadingInsertable: "差し込み可能なコンテンツを読み込んでいます",
		runAt: "実行時刻(空欄 = 即時実行)",
		runAtInvalid: "実行時刻を正しく入力してください。",
		durationSeconds: "長さ (秒)",
		nameOptional: "名前(任意)",
		namePlaceholder: "brb-slate",
		inputPath: "入力パス",
		inputPathPlaceholder: "/slates/brb.mp4",
		inputId: "入力 ID",
		loadingScheduled: "予約を読み込んでいます",
		stopSending: "停止リクエストを送信しています…",
		requestFailed: "リクエストに失敗しました",
		scheduling: "スケジュールしています…",
		registering: "登録しています…",
		/* This section lists slate reservations. Localize provider status for operators and retain raw values under technical details. */
		runAsap: "即時実行",
		reservationDuration: "{seconds} 秒間",
		statusCreated: "登録処理中",
		statusScheduled: "予約済み",
		statusToBeDescheduled: "予約解除中",
		statusDescheduled: "予約解除済み",
		statusError: "予約エラー",
		statusUnknown: "予約状態を確認できません",
		technicalDisclose: "技術情報を表示",
		technicalDiscloseClose: "技術情報を閉じる",
		technicalLead:
			"Bitmovin が返した予約の生データです。status は Bitmovin の予約ステータスで、再生中かどうかの情報は含まれません。",
		/* Emergency stop belongs to operations, separately from reservations. */
		stopTitle: "差し込みコンテンツの緊急停止",
		stopLead:
			"再生中の差し込みコンテンツを止めてライブ入力へ戻す緊急操作です。今後の予約は解除されません。予約の解除は「スレートの予約」で行ってください。",
		stopAction: "再生中の差し込みコンテンツを停止してライブ入力へ戻す",
		stopConfirmTitle: "再生中の差し込みコンテンツを停止しますか?",
		stopConfirmBody:
			"再生中の差し込みコンテンツを停止してライブ入力へ戻すリクエストを送信します。今後の予約はそのまま残ります。何も再生されていない場合、この操作は失敗します。",
		stopConfirm: "停止してライブ入力へ戻す",
		stopNeedsRunning: "この操作は配信中のチャンネルでのみ使えます。",
		// C36 (WP-A1/A2): pick the file, check it against the live stream,
		// then register. READY means registered, not playable.
		readyMeansRegistered:
			"READY は Bitmovin がファイルを登録したことを示すだけで、配信と一致することは意味しません。一致するかどうかは登録前の互換性チェックで判定します。",
		registerLead:
			"ストレージから素材を選び、ライブ配信との互換性を確認してから登録します。Bitmovin がストレージから直接ダウンロードするため、このアプリを経由したアップロードは行いません。",
		sourceFile: "素材ファイル",
		sourceFileHelp:
			"映像ストリームがストリーム位置 0 にあり、ライブ配信とコーデック・解像度・フレームレートが一致し、音声ストリーム数・サンプルレート・チャンネル数も同じ動画ファイル。JPG・PNG の静止画も登録できます(無音で、黒背景に収めて表示され、差し込み時に表示時間の指定が必要です)。Bitmovin は差し込み実行時までこれを検査しないため、ここでチェックします。",
		checkAgain: "再確認",
		undelivered: "検査が届きませんでした。再確認で新しい検査を開始します。",
		recheckRequired: "登録する素材をもう一度確認してください。",
		checkCompatibility: "互換性を確認",
		checking: "確認中…",
		registerNeedsCheck: "先に互換性チェックを実行してください。",
		preflightPending:
			"ファイルを検査しています（先頭部分の読み取りと ffprobe を実行）。通常は数秒で完了します。",
		verdictOk: "ライブ配信と互換性があります。",
		verdictIncompatible:
			"ライブ配信と互換性がないため登録できません。差し込みは実行時に失敗します。",
		verdictUnverified:
			"互換性を確認できませんでした。登録はできますが、差し込みの再生は保証されません。",
		standDownNoIngestReference:
			"このチャンネルにはまだ比較対象の入力情報がありません（heartbeat も記録済みソースもありません）。",
		standDownNoProbe:
			"検査結果にこのファイルのストリーム情報が含まれていません。",
		standDownNoCredential:
			"このオブジェクトを読み取れる保存済みストレージ認証情報がないため、検査していません。",
		standDownInputUnresolved:
			"Bitmovin の入力からストレージのバケットを特定できなかったため、検査していません。",
		standDownInspectionFailed:
			"ファイルの検査に失敗しました。理由はストレージブラウザーの「検査」で確認してください。",
		standDownNoComparableAttribute:
			"このチャンネルの入力情報に、ファイルと比較できる項目がないため、互換性を確認できませんでした。",
		comparedOn: "比較した属性: {compared}",
		notComparable: "入力情報がなく比較できない項目: {attributes}",
		leadingSlashStripped: "先頭のスラッシュを除去し、{path} として登録します。",
		imageNotice:
			"静止画です。無音で、黒背景に収めて表示されます。差し込み時に表示時間を指定してください。",
		differencesTitle: "ライブ配信との差異",
		differenceBlocking: "登録不可",
		differenceReported: "参考情報",
		advancedOpen: "詳細設定: Bitmovin 入力 ID で登録",
		advancedClose: "詳細設定を閉じる",
		advancedLead:
			"このアプリに認証情報を保存していない入力にある素材向けです。同じ互換性チェックを実行し、ファイルを検査できない場合はその旨を表示します。",
		/* The server adapts selected content to the live input before registration; describe that operation rather than presenting it as rejection. */
		prepImage:
			"静止画です。そのまま登録します。無音で黒背景に収めて表示され、差し込み時に表示時間の指定が必要です。",
		prepAsIs: "ライブ入力に一致する MPEG-TS です。そのまま登録します。",
		prepNormalize:
			"ライブ入力に合わせて MPEG-TS へ変換してから登録します(変換で合わせる項目: {reasons})。",
		prepWait:
			"ライブ入力がまだ接続されていません。登録すると入力の接続後に自動で変換し、登録します。",
		prepRefused: "登録できません。ファイルを確認してください。",
		prepRefusedUnprobed:
			"登録できません。ファイルを検査できなかったため、内容が分かりません。",
		prepRefusedNoContainer:
			"登録できません。動画または静止画として読み取れないファイルです。",
		prepRefusedNoVideo:
			"登録できません。映像ストリームがありません(スレートは動画または静止画が必要です)。",
		prepRefusedInspection:
			"登録できません。ファイルの検査に失敗しました。ストレージブラウザーの「検査」で理由を確認してください。",
		differenceConverted: "変換で解消",
		prepDestinationOutput:
			"変換後のファイルはチャンネルの出力ストレージ {location}/ に書き出します(素材の場所への書き込み権限は不要です)。",
		prepDestinationSource:
			"このチャンネルには S3 系の出力ストレージがないため、変換後のファイルは素材の隣 {location}/ に書き出します。素材の場所への書き込み権限が必要です。",
		normalizationAccepted:
			"変換を開始しました。進捗は「変換・登録中の素材」に表示され、完了すると登録済みコンテンツに現れます。",
		normalizationAcceptedWaiting:
			"受け付けました。ライブ入力の接続後に自動で変換して登録します。進捗は「変換・登録中の素材」に表示されます。",
		normalizationsTitle: "変換・登録中の素材",
		normalizationsLead:
			"ライブ入力に合わせた変換と登録の進み具合です。完了した素材は登録済みコンテンツに移ります。失敗した場合は理由を表示します。",
		normStatusWaiting: "入力待ち",
		normStatusQueued: "待機中",
		normStatusNormalizing: "変換中",
		normStatusRegistering: "登録中",
		normStatusReady: "登録済み",
		normStatusError: "失敗",
		normFailed:
			"変換または登録に失敗しました。素材を確認して登録し直してください。",
	},
	esam: {
		//  (UX-02e): was a hard-coded English validation sentence.
		matchTimeInvalid: "一致時刻を正しく入力してください。",
		needsRunning:
			"ESAM media point は RUNNING のチャンネルにのみ挿入できます。",
		title: "ESAM media point を挿入",
		signals: "シグナル(1 件以上)",
		addSignal: "シグナルを追加",
		hint: "「ESAM media point」の説明",
		matchTime: "一致時刻（端末の現地時刻・任意）",
		offset: "オフセット",
		insertFailed:
			"挿入に失敗しました。入力とチャンネルの状態を確認してから再実行してください。",
		inserting: "挿入しています…",
		insert: "media point を挿入",
	},
	liveToVod: {
		recordingNotConfirmed:
			"エンコードは終了しました。録画ファイルの連続性を確認してください。",
		stopFirst: "先にチャンネルを停止してください。ライブ → VOD は",
		complete: "完全な",
		manifests: "マニフェスト",
		needManifest: "マニフェストの種類を 1 つ以上選択してください。",
		noSupportedFamily: "この録画形式では VOD マニフェストを生成できません。",
		lastRun: "前回の実行:",
		destination: "出力先:",
		finishedAtSuffix: " · {at} 完了",
		refreshSuffix: " · 更新で進捗を表示",
		manifestPath: "マニフェストのパス",
		manifestPathPlaceholder: "output/my-channel",
		startFailed: "ライブ → VOD を開始できませんでした",
		retiredOutput:
			"SFTP 出力は廃止されたため、この録画の出力先には新しいマニフェストを書き込めません。",
		startUnsupportedFamily:
			"選択したマニフェストは、この録画形式では生成できません。選択内容を変更してください。",
		startInvalidPath:
			"マニフェストのパスは、録画フォルダーと同じ階層か上位の階層を指定してください。",
		startAlreadyRunning: "ライブ → VOD の生成はすでに実行中です。",
		startNotStopped:
			"録画を完全な状態で公開するため、先にチャンネルを停止してください。",
		generating: "生成しています…",
		publish: "VOD として公開",
		families: "マニフェストの種類",
		partialHint:
			"一方のマニフェストは完了し、もう一方は失敗しました。もう一度公開すると失敗した種類だけを生成し、完了済みのマニフェストは保持されます。",
		statusRunning: "生成中",
		statusFinished: "完了",
		statusPartial: "一部完了",
		statusError: "失敗",
		familyStatusPending: "待機中",
		familyStatusCreated: "生成開始待ち",
		familyStatusRunning: "生成中",
		familyStatusFinished: "生成完了",
		familyStatusError: "失敗",
		familyStatusUnsupported: "対応していません",
		unsupportedFamily:
			"この録画形式では {family} マニフェストを生成できません。",
		errorEnqueue:
			"生成リクエストを受け付けられませんでした。しばらく待ってから再実行してください。",
		errorQueueUnknown:
			"生成リクエストの受付状態を確認できません。画面を更新して状態を確認してから再実行してください。",
		errorProvider:
			"マニフェストの生成状況を確認できませんでした。再実行してください。",
		errorCleanup:
			"前回生成したマニフェストの削除を確認できません。再実行せず、管理者へ連絡してください。",
		errorInvalidRecord:
			"前回の生成結果が不完全です。管理者へ連絡してください。",
		technicalDetails: "技術詳細（管理者向け）",
	},
	dns: {
		needsRunning: "DNS マッピングはチャンネルが RUNNING の間だけ表示されます。",
		loading: "DNS マッピングを読み込んでいます",
		hostname: "DNS ホスト名",
	},
	captureVmaf: {
		invalidWindow: "10〜600秒の整数を入力してください。",
		needsRunning:
			"VMAF キャプチャはチャンネルが RUNNING の間だけ利用できます。",
		window: "キャプチャ長 (秒)",
		failed:
			"キャプチャに失敗しました。チャンネルと出力の状態を確認してから再実行してください。",
		starting: "開始しています…",
		capture: "VMAF をキャプチャ",
	},
	subtitles: {
		dashboard:
			"要対応、配信中、開始予定、最近の失敗の順に並べた運用概要です。各カードから対象の画面へ移動できます。",
		vodJobs: "エンコードの作成、進行状況、結果を確認できます。",
		liveChannels:
			"ライブチャンネルの開始、入力・出力の監視、スケジュール、停止を管理します。",
		feeders:
			"保存済みの MP4 を繰り返し送出し、ライブチャンネルの入力として配信します。",
		vmafLab:
			"VMAFとPSNRによる品質レポート。レンディションごとに平均・下位1%・パーセンタイル・フレームごとの時系列を表示します。",
	},
	empty: {
		noVmafReports:
			"VMAF レポートがまだありません。VOD ジョブで VMAF を有効にすると、完了後にここに表示されます。",
		noFeederSessions:
			"ファイル入力のセッションはまだありません。「ファイル入力を開始」から保存済みの MP4 とライブチャンネルを選択してください。",
	},
	prose: {
		storageIntro:
			"設定 → 認証情報 に登録した情報でバケットを参照します。アクセスの確認、URI のコピー、",
		storageCredentialsHint: "設定 → 認証情報 で追加または確認してください。",
		inspectBounded:
			"プレビューでは、ファイルの先頭を上限まで読み取ります。必要に応じて 1 回だけ読み直しますが、ファイル全体は読みません。再生に必要な索引が末尾にある MP4（faststart ではないファイル）は扱えないため、その場合は",
		noHeartbeatSample: "最初のハートビートを待っています",
		heartbeatDeltas:
			"差分は前回の計測からの増分です。累計はエンコード開始時からの値です。初回の差分は 0 と表示します。",
		noConnectEvents:
			"最新のハートビートに接続・切断イベントはありません。接続が維持されていれば、新たなイベントは発生しません。",
		captureVmafIntro:
			"直近の出力を切り出し、ファイル入力の元映像と libvmaf で比較します。ループ内の対応位置を特定し、同期の確かさと時間のずれも調べます。開始するとレポートが開きます。",
		captureVmafNoFeeder:
			"接続中の疑似ライブフィーダーがありません。VMAF キャプチャには、参照としてループ元の MP4 が必要です。先にフィーダーセッションを開始してください。",
		deliveryMirrorPathsFollowPrimary:
			"ミラーは、主出力と同じファイルを別のバケットの同じパスに保存します。ミラー専用のフォルダーは指定できません。主出力のフォルダーを変更すると、ミラーの保存先も同じように変わります。",
		esamNoAccount:
			"このチャンネルに Bitmovin アカウントが紐付いていません。ESAM の挿入は利用できません。",
		esamIntro:
			"事前に組み立てた SCTE-35 ペイロード(SCTE-250 / ESAM)を実行中のストリームへ挿入します。エンコーディングは次の設定で開始されている必要があります:",
		contentNoAccount:
			"このチャンネルに Bitmovin アカウントが紐付いていません。コンテンツ差し込みは利用できません。",
		contentIntro:
			"Bitmovin がライブストリームへ差し込める登録済みメディアです。動画ファイルはライブストリームのコーデック・解像度・フレームレートと一致し、同数の音声ストリームを、同じサンプル形式・チャンネル数・サンプリングレートで持つ必要があります。",
		contentLoadFailed: "登録済みコンテンツを読み込めませんでした",
		scheduleLoadFailed: "スケジュールを読み込めませんでした",
		dvrNoManifestIds:
			"ステップログにプロビジョニング済みのマニフェスト ID がまだありません。リセットは全マニフェストに適用されます。",
		cueNoManifestIds:
			"ステップログにプロビジョニング済みのマニフェスト ID がありません。キューは全マニフェストに送られます。",
		dnsLoadFailed: "DNS マッピングを読み込めませんでした",
		dnsNoMapping:
			"このエンコーディングには DNS マッピングがありません。送信側のエンコーダーに上の入力エンドポイントを設定するか、設定 → ライブ でマッピングを作成してください。",
		noLoopBoundaries:
			"ループの切り替わりはまだ記録されていません。素材の最初の再生が終わり、先頭に戻ると記録されます。",
		vmafRunning:
			"VMAF を計測中です。完了すると、フレームごとのスコアがここに表示されます。",
		noLadderMetadata:
			"これらのレンディションにビットレート/高さのメタデータがありません。ラダー表示は利用できません。",
		noLadderMetadataSelected:
			"選択したレンディションにビットレート/高さのメタデータがありません。ラダー表示は利用できません。",
		noReportsLoaded: "要求されたレポートをいずれも読み込めませんでした",
		noSavedPresets:
			"保存済みプリセットがまだありません。ウィザードでプランを作り、「プリセットとして保存」でここに保存してください。",
		presetGalleryIntro:
			"代表的な配信構成のサンプルです。認証情報、入力パス、保存先を確認して使用してください。フォームで扱える構成は、読み込むと各項目に反映されます。それ以外はプランのインポート画面を開き、置き換えが必要な項目を表示します。",
		noEncodingYet:
			"このジョブにはまだ Bitmovin のエンコーディングがありません。エンコーディングが作成されると実行時操作が使えるようになります。",
		lastStatusExplainer:
			"このエンコーディングについて最後に観測した状態です。TRANSFER_ERROR はエンコーディングは完了したが出力のアップロードが失敗したことを意味します。転送だけを再試行することはできないため、復旧方法は再実行です。",
		noAccountAttached:
			"このジョブに Bitmovin アカウントが関連付けられていません。インフラの一覧を表示するには、アカウントを設定し直してください。",
	},
	settings: {
		basic: "基本設定",
		basicCaption: "言語・テーマ、Bitmovin アカウント、再生、機能、通知。",
		aReservedKeyCanBeRe:
			"予約したキーは複数のライブエンコーディングで再利用できるため、",
		aStaticIpIsAttachedWhen:
			"静的 IP は LIVE エンコーディング作成時に紐付けられます (Encoding.staticIpId)。アドレスのライフサイクルはここで管理し、選択は",
		accessKey: "アクセスキー",
		acquireEncoding: "エンコーディングを取得",
		acquiredEncoding: "取得したエンコーディング",
		acquiring: "取得しています…",
		addAccount: "アカウントを追加",
		addBitmovinAccount: "Bitmovin アカウントを追加",
		addCredential: "認証情報を追加",
		addDnsMapping: "DNS マッピングを追加",
		addId: "ID を追加",
		addMapping: "マッピングを追加",
		addOneFirst: "先に 1 件追加してください",
		addPoolIdManually: "プール ID を手入力",
		addRegionSettings: "リージョン設定を追加",
		addS3AkamaiOciGcsAzure:
			"S3 / Akamai / OCI / GCS / Azure の認証情報を追加すると、バケットの参照や、Bitmovin の入力・出力の作成に使えます。",
		addSchedule: "スケジュールを追加",
		addYourBitmovinApiKeyTo:
			"Bitmovin API キーを追加するとエンコーディングを作成できます。",
		addYourFirstAccount: "最初のアカウントを追加",
		addYourFirstCredential: "最初の認証情報を追加",
		adding: "追加しています…",
		advancedLegacyStaticAccessKeysDeprecated:
			"詳細設定(レガシー):静的アクセスキー(Bitmovin では非推奨)",
		apiKey: "API キー",
		apiKeyWriteOnlyOrgId:
			"API キー、組織 ID、エンコーダーバージョン、既定リージョンを設定し、接続を確認できます。保存した API キーは読み出せません。",
		apiKeysAreEncryptedAtRest:
			"API キーは保存時に暗号化され、サーバー側でのみ使用されます。",
		apiToken: "API トークン",
		apiTokensCaption:
			"スクリプトや CI から使う Bearer トークンを発行します。値を表示できるのは発行時の 1 回だけです。",
		awsAccountNumber: "AWS アカウント番号",
		bitmovinAccount: "Bitmovin アカウント",
		bitmovinAccounts: "Bitmovin アカウント",
		bitmovinAllocatesTheAddressAsynchronouslyIt:
			"Bitmovin はアドレスを非同期に確保します。最初はステータス CREATING で表示されます。",
		bitmovinApiAuditLog: "Bitmovin API 監査ログ",
		bitmovinNotificationReceiverAutoRegistrationOn:
			"Bitmovin からの通知を受信するエンドポイントです。受信状況、署名検証、直近の配信をここで確認できます。",
		bitmovinNotificationReceiverSignatureVerificatio:
			"Bitmovin の通知受信、署名検証の状態、直近の配信、API 監査ログ。",
		clearErrorEncodings: "エラーのエンコーディングを消去",
		cloudConnect: "Cloud Connect",
		cloudConnectAccountsCannotBeEdited:
			"Cloud Connect アカウントは編集できません。Bitmovin API に更新呼び出しがないためです。変更するには削除して作り直してください。",
		cloudConnectAwsGceAzureAkamai:
			"Cloud Connect (AWS / GCE / Azure / Akamai / OCI) とリージョン設定、ライブ Ingest 用の静的 IP、開始・停止スケジュール付きの事前起動エンコーダープール。",
		cloudConnectBringYourOwnCloud:
			"自社のクラウド環境を使う Cloud Connect、ライブ入力用の静的 IP、事前起動エンコーダープールを管理します。操作はサーバー経由で行います。クラウドの秘密情報は Bitmovin に送信し、このアプリには保存しません。",
		cloudRegion: "クラウドリージョン",
		compartmentOcid: "コンパートメント OCID",
		copyTheseIntoYourContributionEncoder:
			"送信側のエンコーダーに、この接続情報を設定してください。このエンコーディングをアプリの管理対象チャンネルに追加することはできません。",
		couldNotListPools: "プールを一覧できませんでした",
		createAPoolOfPreStarted:
			"事前に起動したライブエンコーダーのプールを作成し、配信開始時の起動待ち時間を減らします。",
		createAPoolOfStandingEncoders:
			"常時起動エンコーダーのプールを作成すると、エンコード開始の待ち時間を削減できます。",
		createAccount: "アカウントを作成",
		createCredential: "認証情報を作成",
		createPool: "プールを作成",
		createPrewarmedEncoderPool: "事前起動エンコーダープールを作成",
		createStandbyPool: "スタンバイプールを作成",
		creating: "作成しています…",
		credentialsMode: "認証方法",
		credentialsPassThroughToBitmovinThis:
			"認証情報は Bitmovin に送信し、このアプリには保存しません。",
		defaultCloudRegion: "既定のクラウドリージョン",
		diskSize: "ディスクサイズ",
		dnsHostname: "DNS ホスト名",
		dnsMappings: "DNS マッピング",
		dnsMappingsMoreInformation: "「DNS マッピング」の説明",
		dynamicPoolGrowsOnDemandCapped:
			"動的プール:需要に応じて増加し、上限は 10 インスタンスです",
		editBitmovinAccount: "Bitmovin アカウントを編集",
		editCredential: "認証情報を編集",
		emailPrivateKeyProject: "メールアドレス + 秘密鍵 + プロジェクト",
		encoderVersion: "エンコーダーバージョン",
		encodingId: "エンコーディング ID",
		encodingTemplate: "エンコーディングテンプレート",
		encodingsEventLogAndAcquire: "エンコーディング、イベントログ、取得操作。",
		encodingsKeptPreStartedSoA:
			"配信開始時の待ち時間を減らすため、事前に起動しておくエンコーダーです。",
		encryptedAtRestAes256Gcm:
			"ストレージ・DRM・ライブ入力・外部連携に使う認証情報を管理します。秘密情報は AES-256-GCM で暗号化して保存します。保存後は置き換えのみ可能で、読み出せません。アクセス確認とバケットの参照は「ライブラリ → ストレージ」で行えます。",
		failedToLoadAccounts: "アカウントを読み込めませんでした",
		failedToLoadBitmovinAccounts: "Bitmovin アカウントを読み込めませんでした",
		failedToLoadCredentials: "認証情報を読み込めませんでした",
		failedToLoadDeliveries: "通知履歴を読み込めませんでした。",
		failedToLoadDnsMappings: "DNS マッピングを読み込めませんでした",
		failedToLoadEncodings: "エンコーディングを読み込めませんでした",
		failedToLoadPools: "プールを読み込めませんでした",
		failedToLoadRegionSettings: "リージョン設定を読み込めませんでした",
		failedToLoadSchedules: "スケジュールを読み込めませんでした",
		failedToLoadStandbyPools: "スタンバイプールを読み込めませんでした",
		failedToLoadStaticIps: "静的 IP を読み込めませんでした",
		failedToLoadStreamKeys: "ストリームキーを読み込めませんでした",
		failedToLoadTheAuditLog: "監査ログを読み込めませんでした。",
		failedToLoadTheEventLog: "イベントログを読み込めませんでした",
		failedToLoadThePayload: "ペイロードを読み込めませんでした。",
		freesEveryKeyHeldByOne:
			"1 つのエンコーディングが保持する全キーを解放します。解放はキー単位ではなくエンコーディング単位で行われます。",
		giveALiveEncoderAStable:
			"ライブエンコーダーに固定のホスト名を割り当て、送信側のエンコーダーが",
		gpuInstances: "GPU インスタンス",
		iamRoleName: "IAM ロール名",
		invalidDate: "日付が不正です",
		leaveTheValueBlankAndBitmovin:
			"空欄にすると Bitmovin がランダムなキーを生成します。通常は空欄のままで構いません。",
		loadMore: "さらに読み込む",
		loading: "読み込んでいます…",
		loadingAccounts: "アカウントを読み込んでいます",
		loadingBitmovinAccounts: "Bitmovin アカウントを読み込んでいます",
		loadingCloudConnectAccounts: "Cloud Connect アカウントを読み込んでいます",
		loadingCredentials: "認証情報を読み込んでいます",
		loadingDnsMappings: "DNS マッピングを読み込んでいます",
		loadingPoolDetails: "プールの詳細を読み込んでいます",
		loadingPoolEventLog: "プールのイベントログを読み込んでいます",
		loadingPools: "プールを読み込んでいます",
		loadingPrewarmedPools: "事前起動プールを読み込んでいます",
		loadingRegionSettings: "リージョン設定を読み込んでいます",
		loadingSchedules: "スケジュールを読み込んでいます",
		loadingStandbyEncodings: "スタンバイエンコーディングを読み込んでいます",
		loadingStandbyPools: "スタンバイプールを読み込んでいます",
		loadingStaticIps: "静的 IP を読み込んでいます",
		loadingStreamKeys: "ストリームキーを読み込んでいます",
		main: "main",
		manifestUrl: "マニフェスト URL",
		mapASubdomainOntoARunning:
			"サブドメインを実行中のライブエンコーディングに割り当てます。",
		noApiCallsRecordedYetTry:
			"API 呼び出しの記録がまだありません。Bitmovin アカウントで「疎通確認」を試してください。",
		noBitmovinAccountsYet: "Bitmovin アカウントがまだありません",
		noCredentialsYet: "認証情報がまだありません",
		noDeliveriesYetWebhookEventsAppear:
			"通知履歴はまだありません。Bitmovin から Webhook 通知を受信すると、ここに表示されます。",
		noDnsMappingsYet: "DNS マッピングがまだありません",
		noEventsLogged: "記録されたイベントはありません。",
		noPoolsInThisAccountCreate:
			"このアカウントにプールがありません。設定 → インフラ で作成するか、下に ID を貼り付けてください。",
		noPrewarmedPoolsYet: "事前起動プールがまだありません",
		noRegionSettingsYet: "リージョン設定がまだありません。",
		noSchedulesYet: "スケジュールがまだありません。",
		noStandbyEncodingsInThisPool:
			"このプールにスタンバイエンコーディングはありません。",
		noStandbyPoolsYet: "スタンバイプールがまだありません",
		noStaticIpsYet: "静的 IP がまだありません",
		noStreamKeysYet: "ストリームキーがまだありません",
		notificationsCaption:
			"イベント種別ごとの Slack / 汎用 Webhook 通知(ラベルフィルター対応)",
		ocid1CompartmentOc1: "ocid1.compartment.oc1..",
		ocid1TenancyOc1: "ocid1.tenancy.oc1..",
		poolsBillWhileStartedScheduleStops:
			"プールは STARTED の間課金されます。使わない時間帯は停止をスケジュールしてください。",
		preWarmedPoolIds: "事前起動プール ID",
		prewarmedPools: "事前起動プール",
		privateKey: "秘密鍵",
		projectId: "プロジェクト ID",
		recentDeliveries: "最近の通知履歴",
		regionSettings: "リージョン設定",
		regionSettingsHaveNoUpdateApi:
			"リージョン設定に更新 API はありません。変更するには削除して作り直してください。",
		replaceSecretMaterial: "秘密情報を差し替え",
		requestAFixedIngestAddressFor:
			"ライブエンコーダーへの入力に使う固定 IP アドレスを取得します。",
		requestFailed: "リクエストに失敗しました",
		requestIp: "IP を要求",
		requestStaticIp: "静的 IP を要求",
		requesting: "要求しています…",
		reserveAKeyToGiveA:
			"ストリームキーを予約すると、送信側のエンコーダーで同じキーを使い続けられます。",
		reserveKey: "キーを予約",
		ingestPointWord: "Ingest ポイント",
		reserveStreamKey: "ストリームキーを予約",
		reservedStreamKeysCreateDeleteUnassign:
			"予約済みストリームキー(作成 / 削除 / 割り当て解除)、DNS Ingest ホスト名、取得付きスタンバイプール:アカウントレベルのライブリソースです。",
		reservedStreamKeysDnsIngestHostnames:
			"予約済みストリームキー、DNS Ingest ホスト名、スタンバイプール:個々のチャンネルより長く存続するアカウントレベルのライブリソースです。",
		reserving: "予約しています…",
		resourceGroupId: "リソースグループ ID",
		revealKey: "キーを表示",
		rotateApiKey: "API キーを交換",
		s3CompatEndpoint: "S3 互換エンドポイント:",
		mslEdgeCandidateLegend: "MSL4 配信 URL の候補",
		mslEdgeCandidateExplain:
			"Akamai から案内されたホスト名を入力し、ストリーム形式を選ぶと、上のストリーム ID とイベント名から候補を組み立てます。ホスト名は推測しません。MSL5 は Akamai Control Center に表示される値を上の欄へ貼り付けてください。",
		mslEdgeCandidateHost: "Akamai ホスト名",
		mslEdgeCandidateFormat: "ストリーム形式",
		mslEdgeCandidateFill: "候補を入力",
		mslEdgeCandidatePreview: "候補:",
		s3S3RoleGenericS3Akamai:
			"S3 / S3 ロール / Generic S3(Akamai・OCI プリセット)/ GCS HMAC / GCS サービスアカウント / Azure:保存時に暗号化されます。",
		saveChanges: "変更を保存",
		saveTheAccountFirstToPick:
			"先にアカウントを保存するとプールから選択できます。または下にプール ID を貼り付けてください。",
		saving: "保存しています…",
		secretFieldsAreEncryptedWithThe:
			"秘密フィールドはデータベースに届く前にサーバーの MASTER_KEY で暗号化されます。",
		secretKey: "シークレットキー",
		secretMaterialWriteOnlyAes256:
			"秘密情報:書き込み専用、保存時に AES-256-GCM で暗号化",
		serviceAccountEmail: "サービスアカウントのメールアドレス",
		serviceAccountJson: "サービスアカウント JSON",
		standbyPools: "スタンバイプール",
		standbyPoolsMoreInformation: "「スタンバイプール」の説明",
		standingEncoderInstancesThatSkipStartup:
			"起動待ちを回避する常時起動エンコーダーインスタンスです。プールは 設定 → Bitmovin アカウント(既定の事前起動プール ID)またはエンコーディングごとに参照します。",
		standingEncodersBillWhileThePool:
			"常時起動エンコーダーはプールが存在する間課金されます。実際の同時ライブ数に合わせてサイズを決めてください。",
		starting: "開始しています…",
		staticIpUsageMoreInformation: "「静的 IP の使い方」の説明",
		staticIps: "静的 IP",
		stopping: "停止しています…",
		// : renamed from "Storage credentials". The screen has
		// always held DRM, live-ingest and integration secrets too, and a title
		// that contradicts its contents teaches operators to distrust the labels.
		storageCredentials: "認証情報",
		groupStorage: "ストレージ",
		groupDrm: "DRM",
		groupLiveIngest: "ライブ入力",
		groupIntegration: "連携",
		streamKey: "ストリームキー",
		streamKeys: "ストリームキー",
		streamKeysMoreInformation: "「ストリームキー」の説明",
		streamUrl: "ストリーム URL",
		subscriptionId: "サブスクリプション ID",
		targetPoolSize: "目標プールサイズ",
		templateUnavailableNotDecodableText:
			"テンプレートを表示できません(テキストとしてデコードできません)。",
		tenancyOcid: "テナンシー OCID",
		tenantId: "テナント ID",
		testConnection: "疎通確認",
		testing: "確認しています…",
		theApiKeyIsEncryptedWith:
			"API キーはデータベースに届く前にサーバーの MASTER_KEY で暗号化されます。",
		theMappingBelongsToOneLive:
			"マッピングは 1 つのライブエンコーディングに属します。Bitmovin にアカウントレベルの作成 API はありません。",
		timedStartStopActionsUtcBitmovin:
			"指定時刻に開始・停止します（UTC）。Bitmovin は秒を処理しないため、分単位の指定になります。",
		triggerTime: "実行時刻",
		unassignByEncoding: "エンコーディング単位で割り当て解除",
		unassignStreamKeys: "ストリームキーの割り当てを解除",
		unassigning: "解除しています…",
		webhookEventsAreReceivedAndVerified:
			"署名を検証した Webhook から工程別の進捗やライブ入力の変更を表示します。定期取得（Poll）でも Bitmovin の状態を確認します。",
		webhookPayload: "webhook ペイロード",
		workspaceConfiguration: "ワークスペースの設定。",
	},
	errorDefinitions: {
		caption: "コード・説明・再試行の目安",
		help: "Bitmovin のエラーコードと再試行の目安を検索できます。再実行前に原因を確認してください。",
		lookup: "エラーコード一覧を見る",
		lookupCode: "エラーコード {code} を調べる",
		account: "Bitmovin アカウント",
		chooseAccount: "アカウントを選択",
		accountUnavailable:
			"リンク先のアカウントを利用できません。アカウントを選択してください。",
		addAccount: "Bitmovin アカウントを追加",
		loadingAccounts: "アカウントを読み込み中…",
		accountsFailed: "アカウントを取得できませんでした。",
		search: "エラー定義を検索",
		searchPlaceholder: "コード・カテゴリ・説明",
		loading: "エラー定義を読み込み中…",
		loadFailed: "エラー定義を取得できませんでした。",
		reload: "再読み込み",
		empty: "エラー定義は返されませんでした。",
		noMatches: "一致するエラー定義はありません。",
		count: "{total}件中 {count}件",
		pagination: "エラー定義のページ",
		retrySuggested: "再試行を推奨",
		noRetry: "同じ設定での再試行は非推奨",
		otherRegion: "別リージョンでの再試行を推奨",
		unknownRetry: "再試行の目安なし",
	},
	packagingOptions: {
		conditionalTracks: "条件付きトラック",
		whenTrackOmitted: "トラックが条件を満たさないとき",
		dropOutputDefault: "出力全体を省く（既定）",
		dropTrack: "該当トラックだけ省く",
		dropOutput: "出力全体を省く",
		xdcamConditionalPicture:
			"XDCAMには映像が必要です。映像が条件を満たさないときは出力全体を省いてください。",
		xdcamQcUnsupported:
			"画質チェックにはH.264、HEVC、VP9、AV1のいずれかの出力が必要です。",
		invalidInitTemplate:
			"パスを含まないファイル名に {rand_chars:8} を入れてください。",
		fmp4Compatibility: "fMP4 互換性",
		xdcamRate: "XDCAM のフレームレート",
		initTemplateHint: "{rand_chars:8} を使うと再起動ごとに名前が変わります。",
		ptsAlignMode: "映像タイムスタンプの整列",
		alignToZero: "先頭の表示時刻をゼロに揃える",
		writeDuration: "サンプルごとに継続時間を記録",
		writeDurationHint: "旧型プレイヤーとの互換性が必要な場合に使用します。",
	},
	transportStream: {
		broadcastTrackDetails: "放送用トラックの詳細設定",
		stopOnError: "エラー時に多重化を停止",
		noEmptyAdaptation: "映像の空の適応フィールドを防ぐ",
		noEmptyAdaptationHint: "映像の PES パケットを整列する場合に適用します。",
		initialDiscontinuity: "先頭パケットに不連続フラグを設定",
		rai: "ランダムアクセスフラグ",
		raiNone: "なし",
		raiAll: "すべての PES パケット",
		raiAccessPoints: "アクセスポイント",
		raiSource: "入力に従う",
		avcAud: "AVC のアクセスユニット区切りを挿入",
		decodeDelay: "デコーダーの最大遅延（90 kHz ティック）",
		decodeDelayHint:
			"制限なしの場合は 0、それ以外は 1,000〜900,000 ティックを指定します。",
		atscBuffer: "ATSC バッファーモデルを使用",
		dvbSubtitle: "DVB 字幕",
		addDvbSubtitle: "DVB 字幕を追加",
		dvbSourceHint: "入力ソースで埋め込み DVB 字幕トラックを追加してください。",
		subtitlePacketIdentifier: "字幕のパケット識別子",
		subtitleRate: "字幕の最大ビットレート（bps）",
		subtitleRateHint:
			"自動の場合は 0、それ以外は 100〜60,000,000 bps を指定します。",
		title: "MPEG-TS サービス設定",
		broadcastFile: "放送用 TS (.ts)",
		xdcamFile: "XDCAM HD 422（MXF）",
		initialPcr: "初期 PCR（90 kHz）",
		initialPts: "初期 PTS（90 kHz）",
		alignPes: "{stream} の PES 境界を揃える",
		pcrOnPes: "全 PES パケットに PCR を挿入",
		programNumber: "プログラム番号",
		pmtPid: "PMT パケット ID",
		pcrPid: "PCR パケット ID",
		pcrInterval: "PCR 間隔（ms）",
		streamPid: "{stream} のパケット ID",
		minimumSegmentLength: "最小セグメント長（秒）",
		timestampOffset: "タイムスタンプのオフセット（秒）",
		muxrate: "多重化ビットレート（bps）",
		variableMuxRate: "可変多重化ビットレート",
		patRate: "PAT の毎秒送出回数",
		pmtRate: "PMT の毎秒送出回数",
	},
	timedId3: {
		section: "ID3 タグ",
		importedPacket: "読み込んだ ID3 パケット",
		rawTag: "RAW ID3 パケット",
		textTag: "テキストタグ",
		frameTag: "フレーム ID タグ",
		positionBy: "位置の指定",
		time: "時刻",
		frame: "フレーム",
		seconds: "時刻（秒）",
		frameNumber: "フレーム番号",
		frameId: "フレーム ID",
		text: "テキスト",
		base64Data: "フレームデータ（Base64）",
		rawBase64Data: "ID3 タグデータ（Base64）",
		rawDraftHint:
			"ID3 タグ全体を貼り付けます。下書きを開いたときはデータを再入力してください。",
		remove: "タグを削除",
		addText: "テキストタグを追加",
		addFrame: "フレーム ID タグを追加",
		addRaw: "RAW ID3 タグを追加",
	},
	vodSupplements: {
		opSubmitted: "投入日時",
		opFinished: "完了日時",
		opTerminal: "完了・エラー・QC Failure のジョブの投入日時",
		opPriority: "投入優先度 {value} の完了日時",
		opUnspecified: "未指定",
		opAll: "test ラベルを含む",
		opOnly: "test ラベルのみ",
		opExclude: "test ラベルを除く",
		opIntake: "ファイル QC 入力",
		opOutput: "ファイル QC 出力",
		opGate: "VMAF ゲート",
		opAllChecks: "すべての検査",
		opObserved: "判定あり",
		opMissing: "判定なし",
		opStandAlone: "単独検査には VOD ラベルがありません。",
		opClear: "運用画面の条件を解除",
		opNoChecks: "この条件に一致する検査はありません。",
		opFailed: "この組織のダッシュボード設定と閲覧権限を確認してください。",
		captionOutputs: "字幕の変換・出力",
		addCaptionOutput: "字幕出力を追加",
		scte35Triggers: "SCTE-35 トリガー",
		addScte35Trigger: "SCTE-35 トリガーを追加",
		scte35TriggerHelp:
			"VOD エンコードの開始前に SCTE-35 メッセージを登録します。",
		bif: "BIF サムネイル",
		addBif: "BIF サムネイルを追加",
		scte35Trigger: "SCTE-35 トリガー",
		scte35Payload: "SCTE-35 メッセージ（Base64）",
		scte35PayloadInvalid:
			"有効な Base64 の SCTE-35 メッセージを入力してください。",
		scc: "SCC を WebVTT に変換",
		ceaScc: "SCC を CEA-608/708 として埋め込む",
		burnInAssa: "ASS・SSA 字幕を焼き込む",
		ceaSrt: "SRT を CEA-608/708 として埋め込む",
		captionDetails: "字幕の詳細設定",
		cueId: "キュー識別子",
		zeroHour: "時刻にゼロ時間を含める",
		omitRegions: "キューの領域指定を省く",
		styling: "字幕スタイル",
		smpteTimecode: "SCC タイムコード形式",
		ccChannel: "CEA チャンネル",
		characterEncoding: "文字コード",
		sidecar: "WebVTT サイドカー（互換用）",
		sidecarHelp:
			"WebVTT サイドカーでは字幕を分割できます。互換用は汎用 Sidecar API でファイルを分割せずにコピーします。",
		webvtt: "WebVTT サイドカー",
		folder: "出力フォルダー",
		folderHelp:
			"ストレージのルートからのパスです。空欄の場合は選択済みの出力フォルダーを使います。",
		inherit: "出力先の設定に従う",
		access: "出力のアクセス権",
		publicRead: "公開読み取り",
		private: "非公開",
		distance: "間隔（秒）",
		noInput: "素材で {extension} ファイルを追加してください。",
		video: "映像レンディション",
		mainEncoding: "主エンコード",
		width: "幅（px）",
		segmentLength: "セグメント長（秒）",
		errorMode: "コピー失敗時",
		failOnError: "エンコードを失敗とする",
		continueOnError: "エンコードを続行",
		position: "字幕の位置指定",
		fullPosition: "詳細位置",
		simplePosition: "簡易位置",
		noPosition: "位置指定を削除",
		removeColor: "色指定を削除",
		removeFlash: "点滅を削除",
		keep: "保持",
		remove: "削除",
	},
	trackMetadata: {
		switchingSetId: "CMAF 切り替えセット ID",
		dashLabelId: "ラベル ID",
		title: "トラックの言語と表示名",
		details: "表示名の言語",
		label: "表示名",
		labelLanguage: "表示名の言語",
		languageHint: "ja、en、en-US などの言語コードを入力します。",
	},
	nielsen: {
		enabled: "有効",
		disabled: "無効",
		title: "Nielsen PCM から ID3 への変換",
		enable: "Nielsen の音声ウォーターマークを ID3 タグに変換する",
		help: "デコードした音声から Nielsen のウォーターマークを検出し、音声セグメントに ID3 タグを書き込みます。",
		liveHelp:
			"音声セグメントに Nielsen の ID3 タグを書き込みます。Live Media Ingest 出力で ID3 パススルーを有効にすると、その出力の時刻付きメタデータトラックにだけ書き込みます。",
		needsAudio: "Nielsen タグを使用するには音声のエンコードが必要です。",
		distributorId: "Nielsen 配信事業者 ID",
		distributorHelp:
			"Nielsen が発行した ID を 1〜48 文字で入力します。ウォーターマークから読み取ったソース ID とともにタグに含まれます。",
		missingId: "Nielsen 配信事業者 ID を入力してください。",
	},
	encodingCustomData: {
		title: "カスタムデータ",
		titleCount: "カスタムデータ（{count}件）",
		booleanYes: "はい",
		booleanNo: "いいえ",
		key: "キー",
		type: "値の種類",
		value: "値",
		add: "項目を追加",
		remove: "項目を削除",
		keyRequired: "キーを入力してください。",
		reservedKey: "このキーは予約されています。",
		duplicateKey: "キーが重複しています。",
		invalidValue: "値を入力し直してください。",
		types: {
			string: "文字列",
			number: "数値",
			boolean: "真偽値",
			null: "Null 値",
			json: "JSON 値",
		},
	},
	apiCoverage: {
		operationLedger: {
			title: "操作経路の検証",
			notice:
				"各操作の詳細に検証範囲を表示します。通信テストには模擬応答を使います。",
			appConfirmed: "アプリの操作経路あり",
			unreviewed: "レビュー待ち",
			contractConfirmed: "モック通信テスト済み",
			contractUnverified: "通信テスト待ち",
			providerRecorded: "実機試験の記録がある操作",
			reachability: "アプリの操作経路",
			allReachability: "すべてのレビュー状況",
			scope: "操作範囲",
			allScopes: "すべての操作範囲",
			download: "表示条件で CSV をダウンロード",
			downloadFailed: "CSV をダウンロードできませんでした。",
			scopes: {
				vod: "VOD ワークフロー",
				live: "ライブ",
				settings: "設定",
				shared: "共通",
			},
		},
		providerEvidence: {
			filter: "実機試験",
			all: "すべての操作",
			recorded: "実機試験あり",
			details: "実機試験の記録（{n} 件）",
			notice: "実機試験は記録日時点の結果です。",
			revision: "試験時のアプリのリビジョン",
			encoderRequested: "指定エンコーダー",
			encoderObserved: "実行時エンコーダー",
			runId: "試験 ID",
		},
		postParameters: {
			title: "POST 項目の対応率（監査済み）",
			scope: "GUI {gui} 件 · 自動設定 {automatic} 件",
			definitions:
				"公式定義を確認した POST 操作 {documented} / {total} · SDK {version} · {date}",
			partial: "割合は公式定義を確認できた操作の範囲で集計しています。",
			byFamily: "API 分類ごとの内訳",
			definitionsColumn: "公式定義",
			audited: "GUI / 自動 / 集計対象",
			exclusions:
				"name、description、Smooth Streaming、Marlin、Primetime、PIFF 互換、CMAF DASH の Content Protection、VOD 開始時のトリミング、Progressive TS AES の IV は集計対象外です。SFTP 入力、HLS 字幕の drmId、Progressive WebM の DRM、Stream.outputs も除外します。customData はエンコード作成時のみ集計します。",
			sdkMismatch: "このバージョンの POST パラメーターは監査待ちです。",
		},
		currentNotice:
			"SDK の Encoding API 操作と、現行ソースから読み取れる呼び出しを照合した集計です。動的な呼び出しや実行時・課金時の挙動には別途検証が必要です。",
		sourceConfirmed: "ソースで確認",
		unconfirmed: "ソースから判定できず",
		confirmedOperations: "呼び出しを確認した操作",
		confirmedCreates: "呼び出しを確認した SDK create メソッド",
		currentProvenance:
			"生成: {date} · ソースコミット: {repo} · ソース指紋: {source} · SDK: {sdk} · SDK 指紋: {sdkFingerprint} · 対象: Encoding API",
		sdkMatches: "SDK バージョンは一致しています。",
		sourceEvidence: "ソースの根拠",
		sdkMethod: "SDK メソッド",
		noMatches: "条件に一致するエンドポイントはありません。",
		loading: "API 対応状況の集計を読み込んでいます…",
		loadFailed: "API 対応状況の集計を読み込めませんでした",
		staleWarning:
			"インストール済み SDK は {installed}、調査対象 SDK は {surveyed} で異なります。このスナップショットは SDK 更新に合わせて更新されていません。",
		sdkVersion: "インストール済み SDK",
		surveyedAgainst: "調査対象 SDK: {version}",
		operationsImplemented: "実装済みの API 操作",
		createOperations: "作成（create）操作",
		provenance:
			"調査日: {date} · 調査コミット: {repo}。現在の利用可否は、各機能の設定画面で確認してください。",
		byFamily: "API 分類ごとの操作",
		family: "API 分類",
		total: "総数",
		implemented: "実装済み",
		substituted: "別経路で提供",
		notImplemented: "未実装",
		share: "割合",
		endpoints: "全エンドポイント",
		searchLabel: "エンドポイントを検索",
		searchPlaceholder: "パス・SDK メソッド・根拠ファイル…",
		allFamilies: "すべての API 分類",
		allStates: "全状態",
		matchCount: "{n} 件一致",
		endpoint: "エンドポイント",
		operation: "操作",
		state: "状態",
		channel: "チャンネル",
		note: "備考",
		prev: "前へ",
		next: "次へ",
	},
	settingsCatalog: {
		personal: "自分の表示設定",
		connections: "接続・エンコード",
		playback: "再生・品質",
		automation: "自動化・連携",
		access: "組織・アクセス",
		diagnostics: "詳細・診断",
		accountsCaption: "API キー・リージョン・Encoder バージョン",
		credentialsCaption: "保存先・DRM・外部サービスのキー",
		infrastructure: "エンコード基盤",
		infrastructureCaption: "Cloud Connect・静的 IP・エンコーダープール",
		live: "Live リソース",
		liveCaption: "ストリームキー・Ingest・待機プール",
		playerCaption: "プレビューと視聴解析の設定",
		quality: "品質管理（QC）",
		qualityCaption: "QC の有効化・実行プロファイル",
		enablement: "QC の有効化",
		watchCaption: "新しいファイルの自動取り込み",
		notifications: "通知先",
		notificationsCaption: "Slack・Webhook への通知送信",
		events: "Bitmovin イベント受信",
		eventsCaption: "イベント受信・署名検証・履歴",
		organizations: "組織管理",
		organizationsCaption: "組織とメンバーシップ",
		branding: "組織の表示名とアイコン",
		brandingCaption: "組織全体に表示する名前とアイコン",
		usersCaption: "ユーザーと権限の管理",
		tokensCaption: "スクリプト・CI からのアクセス",
		auditCaption: "ログインと操作の記録",
	},
	settingsBuild: {
		title: "この画面のアプリバージョン",
		scope:
			"この画面を表示している Web アプリの情報です。バックグラウンド処理、別の Web アプリ、Bitmovin エンコーダーのバージョンは含みません。",
		version: "アプリバージョン",
		commit: "コミット",
	},
	settingsX: {
		users: "ユーザー",
		usersCaption: "ユーザーのアカウントと権限を管理します（ADMIN）。",
		resetQueuesUnreachable:
			"データのリセットは完了しましたが、待機中の処理を一部消去できませんでした。新しい処理を開始する前に、システム管理者またはサポート窓口へお問い合わせください。",
		features: "機能",
		player: "プレイヤーと Analytics",
		apiCoverage: "API カバレッジ",
		apiCoverageCaption:
			"API 操作の最新ソース集計と根拠を確認します。過去のパラメーター調査は別欄に表示します。",
		/* Separate workspace, authentication and access, and administrator-only diagnostics. */
		groupAccess: "認証とアクセス",
		groupDiagnostics: "運用管理",
		groupDiagnosticsCaption:
			"利用可能なエンコード機能と配信検証の履歴を確認します。",
		verificationCaption: "配信検証の実行結果",
		playerCaption:
			"VOD/Live のプレビューに使うプレイヤーを選択します。Bitmovin Analytics は Bitmovin Player 選択時のみ利用できます。",
		playerLoadFailed: "プレイヤー設定を読み込めませんでした。",
		playerProvider: "プレビュー用プレイヤー",
		playerProviderHint:
			"hls.js / Shaka Player はライセンス不要です。Bitmovin Player はライセンスキーが必要です。",
		playerProviderNative: "hls.js / Shaka Player（既定）",
		playerProviderBitmovin: "Bitmovin Player（ライセンスキー必須）",
		playerOpenSourceHint:
			"hls.js / Shaka Player のプレビューでは Bitmovin Analytics へデータを送信しません。",
		playerLicenseKey: "Player ライセンスキー",
		publicClientKeyHint:
			"ブラウザーで使用する公開キーです。Bitmovin 側で利用できるドメインを制限してください。",
		analyticsLicenseKey: "Analytics ライセンスキー",
		analyticsKeyHint:
			"Bitmovin Player でのみ使用します。本番とは別のキーを使うと、確認用の再生が本番の視聴データに混ざるのを防げます。",
		playerSaveFailed: "プレイヤー設定の保存に失敗しました。",
		playerSaved: "保存しました。次のページ読み込みから新しい設定が使われます。",
		featuresCaption: "この環境で使う機能のオン・オフを切り替えます。",
		featureQcVmaf: "VMAF ラボと QC",
		featureQcVmafHint:
			"既定はオフです。オフにすると VMAF ラボ、品質基準の編集、ジョブごとの品質確認を非表示にし、新しい計測も作成しません。qc 設定を含むプランは使えません。既存の品質基準で停止・失敗したジョブは、引き続き結果の確認、基準を上書きしての再開、証跡の出力ができます。",
		featureOperationAnalytics: "Liveの操作分析",
		featureOperationAnalyticsHint:
			"組織内のMoQプレビューの開始と結果を記録します。計測を止めても週次レポートは閲覧できます。",
		featuresLoadFailed: "機能設定を読み込めませんでした。",
		featuresSavedReloadHint:
			"保存しました。ナビゲーションとウィザードに反映するにはページを再読み込みしてください。",
		featuresReload: "今すぐ再読み込み",
		reset: "データのリセット",
		resetCaption:
			"削除するデータと設定を選択してください。対象の処理中止と後片付けは自動で行います。この操作は取り消せません。",
		resetDeletes: "選択したデータ {count} 件を削除します",
		resetSelectAll: "すべて選択",
		resetSelectNone: "すべて解除",
		resetAuditReceiptNote:
			"過去の操作履歴は削除し、今回のリセット記録を新たに残します。",
		resetOrganizationOnly:
			"現在の組織のデータのみをリセットします。ユーザーアカウント、組織への所属、他の組織、プラットフォーム設定は保持されます。",
		resetSelectionKept:
			"未選択の種類、保存済みメディア、環境設定ファイル（.env）は保持します。配信の停止に必要な情報は後処理の完了まで一時的に保持します。",
		resetLiveOwnershipPending:
			"対象のライブ配信のエンコーダーと解析の終了、または送信プロセスの停止を確認してからデータを削除してください。",
		resetEditingDataProtected:
			"{count} 件の編集用メディアと履歴を保護しています。これらがある間は、コンテンツライブラリと関連する認証情報をリセットできません。ほかのデータをリセットする場合は、コンテンツライブラリの選択を外してください。",
		resetDependenciesAdded: "関連する種類も選択しました：{categories}。",
		resetDependenciesRemoved: "依存する種類も解除しました：{categories}。",
		resetDeletedCounts: "削除した件数",
		resetSetupRequired:
			"ユーザーを削除しました。初期設定を開き、管理者を作成してください。開かない場合はページを再読み込みしてください。",
		resetOpenSetup: "初期設定を開く",
		resetDeleteContentLibrary: "コンテンツライブラリ",
		resetDeleteChannelAlertRules: "チャンネル固有のアラートルール",
		resetDeleteAlertRules: "共通アラートルール",
		resetDeleteWebhookRegistrations: "Webhook 登録",
		resetDeleteVerificationHistory: "配信検証履歴",
		resetDeleteWatchFolders: "監視フォルダー",
		resetDeleteNotificationRules: "通知ルール",
		resetDeleteNotificationChannels: "通知先",
		resetDeleteStoragePresets: "ストレージ保存先",
		resetDeletePresets: "プリセットと QC プロファイル",
		resetDeleteUsageStatistics: "使用量統計",
		resetDeleteBitmovinAccounts: "Bitmovin アカウント",
		resetDeleteCredentials: "認証情報",
		resetDeleteApiTokens: "API トークン",
		resetDeleteApplicationSettings: "アプリケーション設定",
		resetDeleteSetupCodes: "初期設定コード",
		resetDeleteUsers: "ユーザー",
		resetDeleteVodJobs: "VOD ジョブとマニフェスト履歴",
		resetDeleteLiveChannels: "ライブチャンネルと配信履歴",
		resetDeleteLiveSchedules: "ライブ予約と操作履歴",
		resetDeletePseudoLiveFeeds: "疑似ライブ配信の履歴",
		resetDeleteVmafMeasurements: "VMAF 測定と結果",
		resetFileQcWorkActive:
			"ファイル QC または修正を実行中です。処理が完了してから履歴をリセットしてください。",
		resetDeleteFileQcReports: "ファイル QC レポートと修正履歴",
		resetDeleteStorageChecks: "ストレージ確認履歴",
		resetDeleteWatchFolderHistory: "監視フォルダーの検知履歴",
		resetDeleteAlertHistory: "アラート履歴",
		resetDeleteWebhookHistory: "Webhook 通知履歴",
		resetDeleteAuditHistory: "操作履歴",
		resetKeeps:
			"認証情報、Bitmovin アカウント、ストレージ保存先、プリセット、監視フォルダー、通知、API トークン、ユーザーアカウント、アプリ設定は保持されます。",
		resetPreserves:
			"安全な運用に必要なシステム記録は保持され、削除件数には含まれません。",
		resetBitmovinNote:
			"Bitmovin 側には一切触れません(クラウド上の停止・削除は行わず、保存済みオブジェクトもそのままです)。",
		resetBlockedLocal:
			"VMAF 測定または疑似ライブ配信が実行中です。それぞれの画面で完了を待つか停止してから、データのリセットを再実行してください。",
		resetBlocked:
			"エンコーディングまたはライブ処理が実行中です。表示された処理を停止し、停止完了を待ってからデータのリセットを再実行してください。",
		resetDisarmNote:
			"監視ルール {count} 件を無効化します。検知履歴も削除するため、有効のままでは監視先のすべてのファイルを新規とみなし、課金対象のエンコードを作成してしまいます。監視を再開するときに、必要なルールを有効にしてください。",
		resetBlockedTruncated:
			"{total} 件中 {shown} 件を表示しています。VOD ジョブ、ライブチャンネル、疑似ライブ配信、VMAF ラボの各画面で残りの処理を完了または停止してください。",
		resetAuditUnknown:
			"リセット履歴の保存を確認できませんでしたが、保存されている可能性があります。管理者が確認するまで、下のエンコーディング ID を控えてください。",
		resetDisarmedList:
			"無効化した監視ルール: {rules}。監視を再開するときに、必要なルールを有効にしてください。",
		resetAuditMissing:
			"リセット履歴を保存できませんでした。下のエンコーディング ID を控え、システム管理者またはサポート窓口にお問い合わせください。",
		resetEncodersRecorded:
			"Bitmovin のエンコーディング ID を {count} 件、監査証跡に記録しました。後からリソースを確認する際に参照できます。",
		resetEncodersRecordedTruncated:
			"Bitmovin のエンコーディング ID {total} 件中 {shown} 件を監査証跡に記録しました。残り {omitted} 件は保存されていません。システム管理者またはサポート窓口へお問い合わせください。",
		resetProviderPointersHeading:
			"この画面を離れる前に、次の Bitmovin エンコーディング ID を控えてください。",
		resetProviderPointersTruncated:
			"{total} 件中 {shown} 件のエンコーディング ID を表示しています。残りの ID は監査証跡に保存されていません。システム管理者またはサポート窓口へお問い合わせください。",
		resetProviderResourcesTruncated:
			"クラウドエンコーディングリソース {total} 件中 {shown} 件を表示しています。残りは VOD ジョブとライブチャンネルの各画面で確認してください。",
		resetTemporaryStreamKeysUnconfirmed:
			"データのリセットは完了しましたが、一時ライブストリームキーの後処理を確認できませんでした。新しいライブチャンネルを開始する前に、Bitmovin で一時ストリームキーを確認してください。",
		resetResultReportUnconfirmed:
			"データのリセットは完了した可能性がありますが、結果レポートを確認できませんでした。次の操作を行う前に、現在のデータと Bitmovin のリソースを確認してください。システム管理者またはサポート窓口へ連絡し、確認が終わるまでリセットを再実行しないでください。",
		resetScopedNote:
			"削除対象のチャンネルに紐づくアラートルール {count} 件も削除されます。全チャンネルを対象とするルールは保持されます。",
		resetActivePseudoLive: "疑似ライブ配信 ({status})",
		resetActiveVmaf: "VMAF 測定 ({status})",
		resetActivePseudoLiveNamed: "{channel} · {source} · {date} 開始 ({status})",
		resetActiveVmafNamed: "{name} · {date} 開始 ({status})",
		resetActiveVodVmaf: "VOD 品質測定 · {date} 開始 ({status})",
		resetActiveLiveVmaf: "ライブキャプチャ · {date} 開始 ({status})",
		resetResourceVodJob: "VOD ジョブ",
		resetResourceLiveChannel: "ライブチャンネル",
		resetStatusDraft: "下書き",
		resetStatusQueued: "待機中",
		resetStatusEncoding: "エンコード中",
		resetStatusAwaitingQuality: "品質確認待ち",
		resetStatusCompleted: "完了",
		resetStatusError: "エラー",
		resetStatusCanceled: "キャンセル済み",
		resetStatusQualityFailed: "品質基準未達",
		resetStatusCreated: "作成済み",
		resetStatusPreparing: "準備中",
		resetStatusLive: "配信中",
		resetStatusStopping: "停止処理中",
		resetStatusStopped: "停止済み",
		resetStatusDownloading: "ソース取得中",
		resetStatusSending: "送信中",
		resetStatusMeasuring: "測定中",
		resetReconcileAction: "Bitmovin と照合する",
		resetReconcilePending: "Bitmovin と照合中…",
		resetReconcileHint:
			"停止済み・未開始の状態を照合します。不在のものはアカウントと不存在を確認できた場合のみ解除し、実行中・待機中・確認不能は残します。停止や削除は行いません。",
		resetReconcileDone:
			"照合結果: 停止・未開始・不存在確認 {confirmed} 件、実行中・待機中 {running} 件、確認不能 {unverified} 件。",
		resetBlockedEncoders:
			"クラウドのエンコーディングリソースが動作中の可能性があります。表示されたエンコーディング ID を Bitmovin で確認し、動作中のリソースを停止してからデータのリセットを再実行してください。",
		resetAisaJobLink: "未退避のジョブを開く",
		resetBlockedVerification:
			"以前の処理で作成された配信リソースの後処理を確認できないため、データをリセットできません。システム管理者またはサポート窓口にお問い合わせください。",
		resetConfirmLabel: "確認のため {word} と入力してください。元に戻せません。",
		resetAction: "リセットする",
		resetDone: "リセットが完了しました。",
		resetLoadFailed: "リセット対象を読み込めませんでした。",
		apiTokens: "API トークン",
		live: "ライブ",
		liveChannelsInThisApp: "このアプリのライブチャンネル",
		encodingIdOrPasteOne: "エンコーディング ID(貼り付けも可)",
		deleteStandbyPoolNamed:
			"プール「{name}」を削除しますか? 保持しているスタンバイエンコーディングもすべて削除されます。",
		addProviderAccount: "{provider} アカウントを追加",
		addProviderCloudConnect: "{provider} Cloud Connect アカウントを追加",
		awsInfrastructureSuffix: " · AWS インフラ {id}",
		connectYourOwnProviderAccount:
			"自社の {provider} アカウントを接続すると、そのクラウド環境でエンコードを実行できます。",
		connectedLatency: "接続成功 · {ms}ms",
		couldNotListChannels: "このアプリのライブチャンネルを取得できませんでした",
		deleteProviderAccountNamed:
			"{provider} アカウント「{name}」を削除しますか? 更新 API はないため、変更や復元には再作成が必要です。",
		deleteStreamKeyAssignedTail:
			" このキーは現在 ASSIGNED です。割り当てを解除するまで Bitmovin は削除を拒否します。",
		dnsIntro:
			"ライブエンコーダーに固定のホスト名を割り当てます。再起動で IP が変わっても、送信側のエンコーダーの接続先を変更する必要はありません。",
		encodingIdCopyLabel: "エンコーディング ID",
		encodingIdLine: "エンコーディング {id}",
		encodingWord: "エンコーディング",
		failed: "失敗",
		infrastructureManagedPerAccount:
			"インフラは Bitmovin アカウント単位で管理します。",
		keyCountOne: "キー {count} 個",
		keyCountOther: "キー {count} 個",
		liveResourcesManagedPerAccount:
			"ライブリソースは Bitmovin アカウント単位で管理します。",
		managedCloudSuffix: " · マネージドクラウド",
		noLiveChannelWithEncoding:
			"このアプリのライブチャンネルには、まだ Bitmovin エンコーディングが紐づいていません。下にエンコーディング ID を貼り付けてください。",
		noProviderAccounts: "{provider} の Cloud Connect アカウントがありません",
		notifications: "通知",
		orgLabel: "組織 {id}",
		pasteIdsManuallyBelow: "— 下に ID を手入力してください。",
		perRegionNetworkConfig:
			"この {provider} アカウントのリージョン別ネットワーク設定です。",
		prewarmedPoolSummary:
			"{version} · {region} · ディスク {disk} GB · 目標 {target}",
		prioritySuffix: " · 優先度 {value}",
		releaseStaticIpUsedTail:
			" このアドレスは現在エンコーディングに USED として使われています。",
		reservedKeyIntro:
			"予約済みキーは複数のライブエンコーディングで再利用できるため、送信側のエンコーダーでキーを変更する手間を省けます。Bitmovin は単一エンコーディング用の",
		reservedKeyIntroTail: "キーも発行し、それもここに表示されます。",
		roleArn: "ロール ARN:",
		showingAccounts: "アカウント:{shown}",
		showingMappings: "マッピング:{shown}",
		showingPools: "プール:{shown}",
		showingPoolsNoPaging:
			"プール:{shown}。Bitmovin のプール一覧はページングパラメーターを取りません。",
		showingRecentChannels:
			"直近 {count} 件のチャンネルを表示しています。一覧にない場合は ID を貼り付けてください。",
		showingStaticIps: "静的 IP:{shown}",
		showingStreamKeys: "ストリームキー:{shown}",
		shownOfTotal: "{total} 件中 {shown} 件",
		standbyIntro:
			"配信開始時の待ち時間を減らすため、事前に起動しておくエンコーダーです。待機インスタンスは、プールが存在する間は課金されます。",
		standbyPoolCounts:
			"準備完了 {ready} · 準備中 {preparing} · エラー {error} · 目標 {target}",
		staticIpIntro:
			"静的 IP は LIVE エンコーディングの作成時に関連付けます（Encoding.staticIpId）。ここでアドレスを取得・解放し、ライブチャンネルの作成画面で選択します。",
		templateSuffix: " · テンプレート {name}",
		webhooks: "Webhook",
		infrastructure: "インフラ",
		deleteAccountNamed: "アカウント「{name}」を削除しますか?",
		deleteCredentialNamed:
			"認証情報「{name}」を削除しますか? この認証情報を使う保存先プリセットも削除されます。",
		deleteDnsMapping: "DNS マッピング {name} を削除しますか?",
		deleteAllDnsMappings: "このエンコードから一括削除",
		deleteEncodingDnsMappings:
			"エンコード {id} の DNS マッピング {count} 件をすべて削除しますか？",
		verifyDnsMappingsAfterRemoval:
			"一覧を更新して、残っている DNS マッピングを確認してください。",
		incompleteDnsMappings:
			"マッピングの一覧を取得できませんでした。一覧を更新してから削除してください。",
		deletePoolNamed: "プール「{name}」を削除しますか?",
		deleteStreamKeyNamed: "ストリームキー「{name}」を削除しますか?",
		releaseStaticIp: "静的 IP {name} を解放しますか?",
		deleteRegionSettings:
			"{provider} の {region} リージョン設定を削除しますか?",
		regionSettingsFor: "{name} のリージョン設定",
		schedulesFor: "{name} のスケジュール",
		standbyPoolFor: "{name} のスタンバイプール",
		removePoolId: "プール {id} を削除",
		receivedAt: "{when} に受信",
		holdsKeys: "保持: {names}",
	},
	settingsForms: {
		action: "動作",
		allInfrastructureBelowLivesInThisAccount:
			"以下のインフラはすべて、このアカウントの Bitmovin 組織に属します",
		allLiveResourcesBelowLiveInThis:
			"以下のライブリソースはすべて、このアカウントの Bitmovin 組織に属します",
		at: "時刻",
		awsInfrastructureIdOptional: "AWS インフラ ID(任意)",
		call: "呼び出し",
		cloudConnectInfrastructureIdOptional: "Cloud Connect インフラ ID(任意)",
		cloudConnectRunsBitmovinEncodersInsideYour:
			"Cloud Connect は Bitmovin のエンコーダーを自社のクラウドアカウント内で実行します",
		created: "作成日時",
		defaultsAppliedToNewEncodingsPickFrom:
			"新しいエンコーディングに適用される既定値です。このアカウントのプールから選ぶか、他組織の ID を貼り付けてください",
		delete: "削除",
		descriptionOptional: "説明(任意)",
		details: "詳細",
		duration: "所要時間",
		dynamic10: "動的(10 以下)",
		eachIpServesOneEncodingAtA:
			"1 つの IP は同時に 1 つのエンコーディングにしか使えません:すでに USED の IP でエンコーディングを開始すると、そのエンコーディングは ERROR になります。何も参照していないときだけ解放(削除)してください。",
		eachPoolStartsItsEncodingsFromAn:
			"各プールはテンプレートに従ってエンコーダーを起動し、targetPoolSize の台数を保つよう自動で補充します。不調なインスタンスを削除すると、代わりのインスタンスを準備します。取得すると入力エンドポイントとマニフェスト URL が表示されます。このアプリの管理対象チャンネルには追加できないため、接続情報をコピーして使用してください。",
		edit: "編集",
		eitherTheWholeServiceAccountJsonOr:
			"サービスアカウント JSON 全体、またはメール / キー / プロジェクトに分けて指定します",
		encoding: "エンコーディング",
		encodings: "エンコーディング",
		endpoint: "エンドポイント",
		eventLogNewestFirst: "イベントログ(新しい順)",
		externalIdOptional: "外部 ID(任意)",
		fallbackRegionsCommaSeparated: "フォールバックリージョン（優先順）",
		infrastructure: "インフラ",
		instancesKeptReadyForStreaming1100:
			"配信用に待機させるインスタンス数(1〜100)",
		k12DigitAccountId: "12 桁のアカウント ID",
		label: "ラベル",
		leaveBlankForBitmovinManagedCloud:
			"Bitmovin マネージドクラウドを使う場合は空欄",
		leaveTheValueBlankAndBitmovinGenerates:
			"値を空欄にすると Bitmovin が安全なランダムキーを生成します。自分で指定する場合は、全体で一意かつ推測不可能な値にしてください:キーを知っている人は誰でもライブエンコーディングに配信できます。ASSIGNED のキーは削除できません。まず割り当てを解除するか、エンコーディングを停止してください。",
		live: "ライブ",
		localTimeStoredAsUtcSecondsAre:
			"ローカル時刻。UTC で保存され、秒は無視されます",
		lowercaseLettersDigitsAndDashesMax63:
			"英小文字・数字・ハイフン、最大 63 文字",
		manifest: "マニフェスト",
		modernPathBitmovinAssumesThisRoleNo:
			"推奨の方式です。Bitmovin がこのロールを使ってアクセスするため、固定キーは不要です",
		mustBeASpecificRegionOrExternal:
			"個別のリージョン、または EXTERNAL と Cloud Connect インフラ ID を指定してください。AUTO や、大陸・クラウドサービス全体を表す値は使えません",
		mustBeGloballyUniqueAndUnguessableBlank:
			"全体で一意かつ推測不可能な値にしてください。空欄のほうが安全です",
		name: "名前",
		nameOptional: "名前(任意)",
		onlyForAwsCloudConnectInfrastructuresLeave:
			"AWS Cloud Connect インフラ専用です。Bitmovin マネージドクラウドの場合は空欄",
		pasteThePlainTemplateItIsBase64:
			"テンプレートをそのまま貼り付けてください。送信時に base64 エンコードされます",
		payload: "ペイロード",
		pickOneOfThisAppSLive:
			"このアプリのライブチャンネルから選ぶか、このアプリが作成していないエンコーディングの ID を貼り付けてください",
		poolIdOtherOrg: "プール ID(他組織)",
		processed: "処理時刻",
		processingPending: "未処理",
		provider: "プロバイダー",
		received: "受信時刻",
		region: "リージョン",
		reservedKeysPersistTemporaryOnesAreTied:
			"RESERVED のキーは残り続けます。TEMPORARY のキーは 1 つのエンコーディングに紐づきます",
		retry: "再試行",
		schedules: "スケジュール",
		schedulingPriority0100: "スケジューリング優先度(0〜100)",
		secretConfigured: "シークレット設定済み",
		sentAsXTenantOrgIdOn:
			"すべての API 呼び出しで X-Tenant-Org-Id として送信されます",
		serviceAccountCredentialsJson: "サービスアカウントの認証情報（JSON）",
		signature: "署名",
		signatureUnverified: "署名を確認できず",
		signatureVerified: "検証済み",
		stableBetaOrAPinnedVersion: "STABLE / BETA、またはバージョン固定",
		standingInstancesKeptWarmWhileStarted:
			"プールが STARTED の間、起動済みの状態で待機させるインスタンス数",
		start: "開始",
		status: "ステータス",
		stop: "停止",
		subdomain: "サブドメイン",
		tenantOrgIdOptional: "テナント組織 ID(任意)",
		theLiveEncodingCurrentlyHoldingTheKey:
			"そのキーを現在保持しているライブエンコーディングです。選択するか、ID を貼り付けてください",
		theSubdomainIsOneDnsLabelLowercase:
			"サブドメインは DNS ラベル 1 つです:英小文字・数字・ハイフンで最大 63 文字。マッピングは特定のエンコーディングに属し、Bitmovin にはアカウントレベルの作成・削除がないため、どちらもエンコーディング ID を指定します。稼働中の各チャンネルの詳細ページでも、そのチャンネル自身のマッピングを確認できます。",
		type: "種類",
		unassign: "割り当て解除",
		valueOptional: "値(任意)",
		view: "表示",
		webhooks: "Webhook",
		writeOnlyEncryptedAtRestNeverShown:
			"暗号化して保存します。保存後は値を表示できません",
		writeOnlyPassesThroughToBitmovinNever:
			"Bitmovin に送信し、このアプリには保存しません",
	},
	fields: {
		lmiEnableNielsen:
			"エンコーディング設定で Nielsen の変換を有効にしてください。",
		spekeUrl: "SPEKEエンドポイント",
		spekeApiKey: "APIキー（任意）",
		spekeGatewayRegion: "API Gatewayリージョン（任意）",
		spekeExternalIdMode: "External IDモード（任意）",
		spekeVaultHelp:
			"エンドポイントと認証情報を暗号化保管します。Basic認証はユーザー名とパスワードを両方指定してください。",
		spekeRoleHelp:
			"AWSロールARNを指定する場合は必須です。SPEKE API Gatewayのリージョンを指定してください。",
		lmiScte35Help:
			"SCTE-35を受信Originへ渡します。再生用マニフェストはOrigin側で生成します。",
		lmiPublishingPoint: "公開先URL",
		moqRelayUrl: "MoQ Relay URL",
		moqAuthToken: "認証トークン（任意）",
		moqAuthTokenType: "トークン種別（任意）",
		moqPlaybackUrl: "再生URL（購読専用・任意）",
		lmiPublishingPointHelp:
			"Originの公開先URL（例：https://origin.example/live/channel.isml）。暗号化して保存します。",
		lmiScte35Passthrough: "SCTE-35を引き継ぐ",
		lmiId3Passthrough: "Nielsen ID3 タグをメタデータトラックに送信",
		lmiId3Help:
			"Nielsen の PCM から ID3 への変換で生成したタグを送信します。有効にすると音声セグメントへの書き込みは停止します。入力に含まれる ID3 タグは転送されません。",
		k165535: "1–65535",
		k16ByteCencFairplayContentKey:
			"16 バイトの CENC / FairPlay コンテンツキー。kid はプランに残ります",
		accessKey: "アクセスキー",
		accessKeyId: "アクセスキー ID",
		accountKey: "アカウントキー",
		accountLegacyKeys: "アカウント {number}(旧方式のキー)",
		aes128Exactly16CharactersAes:
			"AES-128 はちょうど 16 文字、AES-256 はちょうど 32 文字。チャンネル開始時に解決し、プランには保存しません",
		apiTokenConfigured: "API トークン設定済み(書き込み専用)",
		azureAuthMethod: "認証方式",
		azureEntraClientSecret: "Microsoft Entra ID · クライアント シークレット",
		azureEntraCertificate: "Microsoft Entra ID · 証明書",
		azureTenantId: "ディレクトリ（テナント）ID",
		azureClientId: "アプリケーション（クライアント）ID",
		azureClientSecret: "クライアント シークレット",
		azureClientCertificate: "PEM 証明書と秘密鍵",
		azureClientCertificateHelp:
			"証明書と暗号化されていない秘密鍵を一つの PEM として貼り付けます。",
		s3StorageClass: "出力のストレージクラス",
		s3Md5MetaTag: "出力の MD5 メタデータキー",
		s3Md5MetaTagHelp:
			"出力ファイルごとの MD5 チェックサムを記録する S3 メタデータキーです。",
		s3ExternalIdMode: "外部 ID の方式",
		s3ExternalIdGlobal: "Bitmovin 管理（Global）",
		s3ExternalIdCustom: "カスタム",
		s3ExternalId: "外部 ID",
		s3ExternalIdHelp: "AWS IAM ロールの信頼ポリシーに設定した値を使います。",
		sftpTransferDetails: "転送の詳細",
		sftpTransferVersion: "転送バージョン",
		sftpConcurrentConnections: "最大同時接続数",
		s3ConnectionDetails: "接続の詳細",
		s3BucketAddressing: "バケットのURL形式",
		s3PathStyle: "パス形式",
		s3VirtualHostedStyle: "仮想ホスト形式",
		s3SigningRegion: "署名リージョン",
		appliesToBitmovinIOBrowsing:
			"Bitmovin の入力・出力に適用します。ストレージを参照するときは、常に V4 署名を使います",
		azureSummary: "{subscription} · {group} · テナント {tenant}",
		bitmovinAssumesThisRoleNoStatic:
			"GLOBAL 外部 ID は Bitmovin が設定します。VOD のバケットとパスは手入力します。",
		contentKey32HexChars: "コンテンツキー(16 進 32 文字)",
		playReadyKeySeed: "PlayReady キーシード（Base64）",
		playReadyKeySeedHelp:
			"30 バイト以上のキーシードを Base64 で入力してください。",
		customerSecretKey: "カスタマーシークレットキー",
		customerSecretKeyId: "カスタマーシークレットキー ID",
		decryptionKeyOptional: "復号キー(任意)",
		externalIdOptional: "外部 ID(任意)",
		firewallId: "ファイアウォール ID",
		hmacAccessKey: "HMAC アクセスキー",
		hmacSecret: "HMAC シークレット",
		host: "ホスト",
		mslStreamId: "ストリーム ID",
		mslEventName: "イベント名",
		mslPublishingUsername: "MSL5 publishing ユーザー名 (Digest)",
		mslPublishingPairBothOrNeither:
			"MSL5 のセグメント送信に使う HTTP Digest 認証のユーザー名です。パスワードと両方を指定するか、両方とも空欄にしてください。片方のみでは、リソース作成時に Bitmovin が拒否します。",
		mslPublishingPassword: "MSL5 publishing パスワード (Digest)",
		mslPublishingOnlyMsl5:
			"MSL5 専用: MSL4 出力にこれらを設定すると Bitmovin が拒否するため、MSL4 チャンネルでは無視されます。書き込み専用 — 保存後は読み取れません。",
		mslEdgeBaseUrlOptional: "配信エッジのベース URL(任意)",
		mslEdgeBaseUrlHint:
			"視聴者向けの Akamai 配信 URL です。https のみ使えます。クエリや末尾のスラッシュは含めないでください。MSL4 は https://<ホスト名>/hls/live/<ストリーム ID>/<イベント名>、MSL5 は Akamai Control Center の表示値を指定します。アプリが /<マニフェスト名> を追加します。",
		kantarServicePassword: "Kantar サービスパスワード",
		kantarServiceUserEncryptedAlongsideThe:
			"Kantar のサービスユーザー。パスワードと共に暗号化され、保存後は読み出せません",
		limitParallelEncodingsOptional: "同時実行エンコーディング数の上限(任意)",
		login: "ログイン名",
		namespace: "ネームスペース",
		network: "ネットワーク",
		networkName: "ネットワーク名",
		nexguardLicense: "NexGuard ライセンス",
		numericAkamaiIdsAreNumbersUnlike:
			"数値で入力します。Akamai の ID は他のプロバイダーと違って数値です",
		ociUserSettingsCustomerSecretKeys:
			"OCI → ユーザー設定 → カスタマーシークレットキー",
		passphrase16Or32Chars: "パスフレーズ(16 文字または 32 文字)",
		password: "パスワード",
		passwordOptional: "パスワード(任意)",
		pasteTheFullKeyFileClient:
			"キーファイル全体を貼り付けてください(client_email、private_key)",
		poisBasicAuthUserEncryptedAlongside:
			"POIS の Basic 認証ユーザー。パスワードと共に暗号化され、保存後は読み出せません",
		port: "ポート",
		portOptional: "ポート(任意)",
		publicBaseUrlsOptional: "公開ベース URL(任意)",
		oneLinePerBucketBucketHttpsCdn:
			"1 バケット 1 行で記述します: bucket = https://cdn.example.com/base。バケットが公開配信されている場所を宣言し、出力先 ACL から導出した URL より優先されます。公開 URL を推定できない Azure コンテナと OCI では必須です。",
		provideAtLeastOneOfPassword:
			"パスワードと復号キーのうち、少なくとも一方を指定してください",
		region: "リージョン",
		regionEndpointEndingInLinodeobjectsCom:
			".linodeobjects.com で終わるリージョンエンドポイント:Bitmovin の GenericS3 として V4 署名で保存されます",
		resolvedByTheLiveWorkerAt:
			"チャンネル開始時に認証情報から取得します。プランには認証情報の参照だけを保存します",
		roleArn: "ロール ARN",
		secretAccessKey: "シークレットアクセスキー",
		secretKey: "シークレットキー",
		securityGroupId: "セキュリティグループ ID",
		serviceAccountJson: "サービスアカウント JSON",
		serviceAccountKeyJson: "サービスアカウントキー JSON",
		signatureVersion: "署名バージョン",
		sshPortOptional: "SSH ポート(任意)",
		storageAccountName: "ストレージアカウント名",
		subnetId: "サブネット ID",
		subnetName: "サブネット名",
		subnetOcid: "サブネット OCID",
		useTls: "TLS を使用",
		username: "ユーザー名",
		webhookUrl: "Webhook URL",
		webhookUrlHint:
			"https:// のみ — パスワードと同様に扱ってください(Slack incoming webhook は投稿権限そのものです)。SECRET_EGRESS_ALLOWED_HOSTS を設定している場合、ホストをそこに含める必要があります",
	},
	webhookReg: {
		delivery: {
			title: "直近24時間の通知",
			scope:
				"Live ハートビートを含む最新500件の署名済み通知を集計します。処理済みは通知処理の完了を確認できた件数です。受信時刻と処理時刻が同じハートビートは、処理状況を判定できません。",
			updated: "更新 {when}",
			sample: "最新500件のみ",
			refresh: "通知状況を更新",
			unavailable: "通知状況を取得できません",
			verified: "署名確認済み",
			pending: "処理状況不明",
			processed: "処理済み",
			latency: "遅延（ms）",
			latencyHint:
				"P50 は中央値、P95 と P99 はそれぞれ95・99パーセンタイルです。欠損や逆転した時刻を除外します。時計のずれは測定値に影響します。画面反映はタブを表示中に届いた署名済み通知のうち最新500件を対象とし、更新待ちの時間を含みます。ハートビートは対象外です。",
			samples: "件数",
			toReceiver: "発生 → 受信",
			toProcessor: "受信 → 処理済み",
			toDisplay: "受信 → 表示（推定）",
			receiver: "受信処理",
			since: "{when} 以降",
			counterHint:
				"毎時0分からこの組織で記録した処理件数です。再試行は別に数えます。組織を特定する前に拒否した通信や記録できなかった処理は含みません。",
			counterMissing: "受信処理の件数を取得できません",
			accepted: "受理",
			duplicates: "重複",
			signatureRejected: "署名不一致",
			limited: "レート制限",
			invalid: "不正なリクエスト",
			failed: "受信エラー",
			processingFailures: "処理エラー",
			comparison: "Bitmovin と照合",
			coverage: "比較可能 {compared} / {total}",
			gapCount: "件数差あり {count}",
			pollCount: "API 先行 {count}",
			emptyComparison: "最近の登録はありません",
			comparisonHint:
				"最新50件の登録を表示します。FIRED は Bitmovin が記録した状態です。送信前に処理が終わる場合があり、HTTP 送信の試行回数は取得できません。差は FIRED から送信抑止と署名確認済みの発報の受信数を引いた値です。集計時刻でも変わるため、差だけでは未達と判断できません。受信総数には解除（RESOLVED）も含みます。API 先行は VOD 工程の完了時に対応する署名済み通知をまだ受信していなかったことを示します。",
			fired: "状態履歴（FIRED）",
			directCount: "直接送信の登録 {count}",
			directHint:
				"エンコーダーから直接届く通知は FIRED との照合から除き、マニフェストごとに署名を確認した受信時刻と処理時刻を表示します。「一部のみ確認」は出力一覧または受信履歴の範囲を確認できない場合です。",
			partialDirect: "一部のみ確認",
			noManifests: "マニフェスト情報なし",
			unmatched: "出力と未照合",
			formatUnknown: "形式不明",
			signedReceipt: "署名付き受信",
			noReceipt: "受信記録なし",
			unconfirmed: "受信状況不明",
			signedTriggers: "受信した発報",
			snapshot: "履歴取得",
			muted: "送信抑止",
			difference: "差",
			apiFirst: "API 先行",
			partial: "一部取得",
			unknown: "取得不可",
			triggered: "発生",
			display: "反映まで（ms）",
			historyHint:
				"発生時刻はハートビートを含む最新50件の署名済み通知が対象です。履歴一覧にはハートビートを含めません。反映時間は受信からこのタブに通知が表示されるまでの推定値です。未計測の項目には「—」を表示します。",
		},
		search: "名前または ID で検索",
		allKinds: "すべての種別",
		noMatches: "条件に一致する登録はありません。",
		finished: "エンコード完了",
		error: "エンコードエラー",
		transferError: "転送エラー",
		encodingStatusChanged: "エンコード状態変更",
		liveInputStreamChanged: "ライブ入力変更",
		liveManifestReady: "ライブマニフェスト準備完了",
		liveEncodingHeartbeat: "ライブハートビート",
		manifestFinished: "マニフェスト作成完了",
		manifestError: "マニフェスト作成エラー",
		creating: "登録中",
		manifestId: "マニフェスト ID",
		delivered: "受信済み",
		lastPoll: "最終照会（Poll）",
		account: "Bitmovin アカウント",
		accountLead:
			"アカウント単位の Webhook 登録です。このアプリの以前の登録と、他のアプリによる登録を含みます。用途を確認し、不要なものだけを削除してください。この画面から新規登録はできません。",
		colKind: "種別",
		colLastDelivery: "最終受信",
		colSubject: "ジョブ / ライブ配信",
		colUrl: "受信 URL",
		confirmExternalUnregister:
			"このアプリの登録ではありません — もう一度クリックで削除",
		external: "外部",
		listFailed: "登録一覧を取得できませんでした。",
		noDelivery: "通知履歴なし",
		noneRegistered: "このアカウントに webhook 登録はありません。",
		noPerEncoding:
			"エンコーディング単位の登録はまだありません — ジョブやライブ配信にエンコーディングが作られると表示されます。",
		noteIngressChanged: "公開アクセス先が変わったため再登録",
		noteIngressUnavailable: "公開アクセス先がないため待機中",
		noteKeyRotated: "署名鍵が更新されたため再登録",
		noteScopeChanged: "アカウントの接続先が変わったため操作を保留",
		noteUnresolved: "登録結果を確認中。自動照合を継続します",
		noteEncoderReplaced: "エンコーダーの変更に伴い旧登録を削除",
		noteEncoderReplacedFailed: "旧エンコーダーの登録を削除できませんでした",
		noteOrphan: "エンコーディングが削除されたため Webhook 登録を削除",
		noteTerminal: "エンコーディングが終了したため Webhook 登録を削除",
		perEncodingLead:
			"ジョブ、ライブ配信、マニフェストに対応する通知を自動登録します。直近 500 件から名前、ID、通知種別で絞り込めます。最終受信はその種別の通知が届いた時刻です。Poll は Webhook と別に行う定期照会です。",
		perEncodingTitle: "エンコーディング単位の登録",
		removeFailed: "削除に失敗しました。",
		reregisterFailed: "再登録を依頼できませんでした。",
		reregisterNow: "今すぐ再登録",
		reregisterRequested:
			"依頼しました — 待機中の登録は {seconds} 秒以内に再試行されます。",
		runSubject: "{name} · 配信 #{seq}",
		selectAccount: "アカウントを選択…",
		statusActive: "登録済み",
		statusDeleted: "削除済み",
		statusFailed: "失敗",
		statusSkipped: "待機中",
		thisApp: "このアプリ",
		title: "アカウント単位の Webhook（Bitmovin → このアプリ）",
		unregister: "登録解除",
		urlCurrent: "現在の公開アクセス先",
		urlStale: "以前の公開アクセス先",
	},
	ingress: {
		snapshotNote:
			"この情報はページを開いた時点のものです。最新の状態は「更新」で確認してください。",
		checked: "確認時刻 {when}",
		legacyRow: "このアプリ(旧・署名なし)",
		mode: "モード",
		modeNamedTunnel: "named tunnel(INGRESS_HOSTNAME)",
		modeNone: "なし",
		modeQuickTunnel: "quick tunnel(cloudflared)",
		modeStatic: "static(PUBLIC_BASE_URL)",
		none: "公開アクセス先がないため、Bitmovin からこのアプリに通知を送れません。{reason}",
		notReported:
			"公開アクセス先の情報を取得できていません。バックグラウンド処理が起動しているか確認してください。",
		receiver: "署名付き通知の受信先",
		receiverHint:
			"エンコーディングごとに自動登録し、個別の受信 URL と署名鍵を使います。署名鍵は表示しません。Bitmovin ダッシュボードから手動登録した Webhook には必要な鍵がないため、通知を受信しても拒否します。",
		secretEnv: "署名検証 有効(BITMOVIN_WEBHOOK_SECRET)",
		secretGenerated: "署名検証 有効(自動生成鍵)",
		secretUnavailable: "署名鍵を利用できません(MASTER_KEY)",
		since: "{when} から",
		stale:
			"最終確認 {when} — バックグラウンド処理が停止している可能性があります。",
		title: "通知を受信する公開アクセス先",
	},
	wizardVod: {
		listDenied: "この一覧を表示する権限がありません。",
		listError: "一覧を取得できません。再試行してください。",
		savedAccount: "保存したアカウントを利用できません。選び直してください。",
		savedCredential: "保存した認証情報を利用できません。選び直してください。",
		pathRequired: "入力ファイルのパスを指定してください。",
		bucketRequired: "バケット名を指定してください。",
		optional: "{title}（任意）",
		configured: "{title}（{count} 件）",
		setting: "{title}　{value}",
		waiting: "通信の再開を待っています。",
		publicRead:
			"公開読み取りを許可します。公開不要なら非公開を選んでください。再生用 URL を登録してもアクセス権は変わりません。",
		privateAcl:
			"ACL は PRIVATE（非公開）です。個別に指定した出力ではその設定が優先されます。",
		aclOmitted:
			"読み込んだプランでは ACL を指定していません。出力ごとの設定はそのまま使います。",
		usePrivateAcl: "PRIVATE に設定",
		hevcSettings: "HEVCv2 の設定を開く",
		changeVersion: "エンコーダーのバージョンを変更",
	},
	wizardSwitch: {
		undo: "元に戻す",
		continue: "新規で続ける",
		pending: "前回の作成結果をご確認ください。",
		target: "「{preset}」に切り替える前に、前回の作成結果を確認してください。",
		ordinary: "通常作成",
		reserved: "予約キー",
		legacy: "旧形式",
		inspect: "作成結果を確認",
		open: "作成済みチャンネルを開く",
		removed: "チャンネルは削除済みです。",
		uncertain:
			"作成結果を確認できませんでした。新しく作成する前にもう一度ご確認ください。",
		unavailable:
			"切り替えできませんでした。下書きとブラウザーの保存設定を確認し、再試行してください。",
	},
	wizard: {
		retiredSftp: "SFTP 出力は廃止されました。別の出力先を選択してください。",
		retiredDolby:
			"AC3 は Dolby Digital、EAC3 は Dolby Digital Plus に変更し、音声設定を確認してください。",
		codecDarPair: "表示アスペクト比の分子と分母を両方設定してください。",
		minGopFrames: "最小GOP長（フレーム）",
		maxGopFrames: "最大GOP長（フレーム）",
		openGop: "オープンGOP",
		sarNumerator: "サンプルアスペクト比の分子",
		sarDenominator: "サンプルアスペクト比の分母",
		displayAspectRatio: "表示アスペクト比",
		darNumerator: "表示アスペクト比の分子",
		darDenominator: "表示アスペクト比の分母",
		qp: "固定量子化係数（QP）",
		strictCbr: "厳密なCBR（目標ビットレート方式）",
		codecBitrateRange:
			"コーデックの最小ビットレートは最大ビットレート以下にしてください（bps）。",
		codecGopRange: "最小GOP長は最大GOP長以下にしてください（フレーム数）。",
		codecSarPair: "サンプルアスペクト比の分子と分母を両方設定してください。",
		scaleFilterDimensionsHelp:
			"フィルター出力の寸法を任意指定します。片方だけなら元の縦横比を維持し、両方空欄なら元の寸法を使います。",
		scaleFilterAlgorithmHelp:
			"このフィルターのアルゴリズムです。空欄はAPIの既定値を使います。後段のコーデックによるサイズ変更は別の設定です。",
		scaleFilterSarHelp:
			"画素のアスペクト比です。分子と分母を両方設定するか、両方空欄にしてください。",
		codecAspectConflict:
			"サンプルアスペクト比と表示アスペクト比は、どちらか一方を設定してください。",
		codecQpRange: "量子化係数の最大値は最小値以上にしてください。",
		codecStrictCbrMode:
			"厳密なCBRでは目標ビットレートを設定し、CRFと固定QPを指定しないでください。",
		crf: "固定品質係数（CRF、0〜51）",
		hlsVideoUri: "動画プレイリストURI",
		hlsVideoUriHelp:
			"任意の.m3u8ファイル名を指定します。空欄なら自動生成します。音声グループ別のバリアントでは{token}を含めてください。Per-Titleはビットレートから名前を生成します。",
		hlsVideoUriLiveHelp:
			"任意の.m3u8ファイル名を指定します。空欄なら自動生成します。Liveではパターンやサブディレクトリーは使用できません。",
		hlsVideoUriPerTitle:
			"Per-Titleでは動画プレイリスト名を個別指定できません。この指定を消し、マニフェストのビットレートから生成される名前を使ってください。",
		onDemandDrmTemplateUnavailable:
			"OnDemand MP4 DRMのYAML出力は利用できません。DRMを維持するにはプランJSONを保存するか、このアプリから実行してください。",
		supplementTemplateUnavailable:
			"追加の字幕やサムネイル、プロバイダー計測を保存するにはプラン JSON を使ってください。",
		dolbyLoudnessTemplateUnavailable:
			"Dolby Loudness は Encoding Template に定義されていません。プラン JSON を使用してください。",
		spekeTemplateUnavailable: "SPEKE設定はプランJSONで保存できます。",
		spekeOtherSystems: "その他のシステムID（任意）",
		spekeProvider: "SPEKE鍵プロバイダー",
		spekeSystems: "DRMシステム",
		spekeSystemsHelp: "鍵プロバイダーが対応するDRMを1つ以上選択してください。",
		spekeContentHelp:
			"省略時はIDが生成されます。Content IDとKIDが同じ場合は同じ鍵を要求します。",
		spekeIvHelp: "FairPlayの場合は必須です。32桁の16進数で指定してください。",
		burnInSrt: "SRT 字幕の焼き込み",
		burnInSrtHelp:
			"入力ファイルから SRT 素材を選択します。字幕が映像に焼き込まれます。",
		burnInSrtNone: "なし",
		subtitleEncoding: "文字コード",

		gcsRegion: "GCSリージョン",
		gcsRegionHint:
			"Google Cloudのリージョンを選択します。未指定はプロバイダー既定値です。",
		segmentNamingTemplate: "セグメント命名テンプレート",
		segmentNamingTemplateHint:
			"指定時はセグメント名より優先されます。例: seg-{rand_chars:8}-%number%.m4s",
		credentialsLoadFailed:
			"認証情報を読み込めませんでした。再試行してストレージの認証情報を選択してください。",
		accountsLoadFailed:
			"Bitmovinアカウントを読み込めませんでした。再試行してアカウントを選択してください。",
		skippedWhileMeasureOnly:
			"「{option}」が有効なため、{feature}は実行されません。ここに保存された設定を使うには、このオプションを無効にしてください。",
		qcMirrorOwnFolder: "測定用コピーを 1 つのフォルダーにまとめる",
		qcMirrorOwnFolderHelp:
			"チェックを外すと、コピーは各レンディションの出力フォルダーにある qc/ に書き込まれます。チェックを入れると、すべてのコピーが下で指定したフォルダーの qc/ に書き込まれます。コピーの名前はレンディションのキーだけで決まるため、レンディションの出力フォルダーが同じジョブが複数ある場合は、ジョブごとにフォルダーを指定してください。指定しないと、先のジョブの測定に使うコピーを、後のジョブが上書きします。",
		qcMirrorFolder: "測定用コピーのフォルダー",
		qcMirrorFolderHelp:
			"ベース出力パスからの相対パスです。コピーはその中の qc/ に書き込まれます。空欄はベース出力パスそのものを指します。",
		qcMeasurementMethodHelp:
			"読み込んだプランで指定されている設定で、ウィザードから選ぶことはできません。フレーム番号による比較にはクラウド実行が必要で、スコアは標準方式と分けて比較します。「標準」を選ぶと、この指定を外します。",
		previewPlacementNeedsJit:
			"プレビューを使うには、生成タイミングを「エンコード開始時」に変更してください。使わない場合は開始時の用途を VOD（既定）に戻してください。",
		encodingModeFromLadder: "ラダーのモード・プリセットを使用",
		encodingModeFromLadderHint: "ラダーでモードまたはプリセットを設定します。",
		noPreset: "なし（エンコーディングモードを使用）",
		copiedPerTitleBitrateFixed:
			"コピー内の Per-Title テンプレートに残っていた固定ビットレートを解除しました。他の設定値と元のジョブは変更していません。",
		copySourceFailed:
			"コピー元のジョブを読み込めません。リンクを確認して再度お試しください。ジョブは作成されていません。",
		copiedJobHint:
			"設定をコピーしました。確認・編集後にエンコードを開始してください。新しいジョブはまだ作成されていません。",
		muxedAudioNone: "同梱しない(映像のみ)",
		muxedAudio: "同梱する音声",
		muxedAudioHint:
			"映像と同じセグメントに含める音声です。音声を含むバリアントには EXT-X-MEDIA グループは不要です。音声を含まないバリアントは、独立した音声コンテナを参照します。",
		muxedAudioFileHint: "映像と一緒にこのファイルへ書き込む音声です。",
		ownContainer: "独立コンテナ",
		ownContainerLabel: "この音声用の独立コンテナを作る",
		ownContainerOnHint:
			"この音声だけのコンテナを作り、EXT-X-MEDIA グループから参照します。この音声を使うすべてのバリアントで映像に音声を同梱する場合を除き、オンのままにしてください。",
		ownContainerOffHint:
			"独立したコンテナを作りません。この音声は、同梱先の映像コンテナの中だけで配信されます。",
		ownContainerOffUncarriedHint:
			"この音声を含む映像コンテナがないため、独立した音声コンテナを作ります。オフのままでは、この音声が配信されません。",
		aManifestInThisPlanMultipliesHls:
			"このプランでは、音声グループごとに HLS バリアントを作成します。各音声レンディションにメディアエントリ（グループ ID / 名前 / URI）、各映像レンディションにバリアントラベルを指定してください。指定しないとマスタープレイリストが不完全になります。設定例は dolby-dv-hdr10-sdr プリセットを参照してください。",
		aPresetWithThatNameAlreadyExists:
			"同名のプリセットが既に存在します。別の名前を指定してください。",
		aclPublicReadNeededForDirectPlayback:
			"ACL PUBLIC_READ（公開読み取りを要求）",
		adaptiveSpatialTransform: "適応的空間変換",
		addAdaptationSet: "アダプテーションセットを追加",
		addAudio: "音声を追加",
		addCenc: "CENC を追加",
		addConcatenation: "連結を追加",
		addContainerFormat: "コンテナ形式を追加",
		addDash: "DASH を追加",
		addDeinterlaceFilter: "フィルターを追加",
		addDolbyStream: "Dolby ストリームを追加",
		addEncoding: "エンコーディングを追加",
		addFairplay: "FairPlay を追加",
		addHls: "HLS を追加",
		addHlsMediaEntry: "HLS メディアエントリを追加",
		addIngestTrack: "Ingest トラックを追加",
		addInputFile: "入力ファイルを追加",
		addKeyframe: "キーフレームを追加",
		addNexguardWatermarking: "NexGuard ウォーターマークを追加",
		addSmooth: "SMOOTH を追加",
		addSource: "ソースを追加",
		addSprite: "スプライトを追加",
		addSubtitle: "字幕を追加",
		addThumbnail: "サムネイルを追加",
		addTrim: "入力クリップを追加",
		addVideo: "映像を追加",
		addWebvttSubtitle: "WebVTT 字幕を追加",
		additionalManifests: "追加マニフェスト",
		addsAProgressiveMp4QcMirrorPer:
			"映像レンディションごとに、画質測定用の QC ミラーファイル（通常は MP4、VP9 は WebM）を出力先の qc/ 配下に作成します。エンコードが FINISHED になった後、libvmaf で元映像と自動的に比較します。レポートは VMAF ラボ (/qc) に表示されます。",
		adoptConfigurationThreshold: "設定採用のしきい値",
		advanced: "詳細設定",
		advancedAv1: "詳細設定(AV1)",
		advancedH264: "詳細設定(H264)",
		advancedH265: "詳細設定(H265)",
		advancedNeededOnlyForMultiAudioGroup:
			"標準VODでは、動画プレイリストのファイル名を指定できます。HLS の音声グループやファイル名の生成に使うラベル、DASH のアダプテーションセットへの振り分けもここで設定します。音声グループやラダーを分けない場合、振り分け設定は空欄のままで構いません。",
		advancedPaddingAspect: "詳細設定(パディング、アスペクト)",
		advancedPlacementHlsAudioGroups: "詳細な配置(HLS 音声グループ)",
		advancedVp9: "詳細設定(VP9)",
		ai: "ai",
		alsoComputePsnr: "PSNR も計算する",
		alsoComputePsnrMoreInformation: "「PSNR も計算する」の説明",
		anEncryptionRowTargetsThisOutputIts:
			"この出力には暗号化が設定されているため、保存先を省略すると DRM 出力側の設定を使います。ここで保存先を指定すると、その設定を上書きします。",
		analysisJson: "analysis.json",
		apiDefaultCtr: "(API 既定は CTR)",
		appliesWhileARenditionUsesTheImplicit:
			"映像トラックを個別に指定していないレンディションに適用されます",
		appliesWhileARenditionUsesTheImplicit2:
			"音声トラックを個別に指定していないレンディションに適用されます",
		apply: "適用",
		aqMode: "AQ モード",
		aqStrength: "AQ 強度",
		arnrMaxFrames: "ARNR 最大フレーム数",
		arnrStrength: "ARNR 強度",
		arnrType: "ARNR 種別",
		aspectMode: "アスペクトモード",
		assetDescriptionFilename: "アセット記述ファイル名",
		attachDolbyVisionMetadata: "Dolby Vision メタデータを添付",
		attachFilter: "フィルターを適用",
		attachmentOrderMattersPositionIsTheCreate:
			"フィルターを適用する順序によって結果が変わります。位置はストリーム上での作成順を示します。フィルターは「ラダー」のフィルター一覧で定義します。",
		audioGroupId: "音声グループ ID",
		audioInputFile: "音声入力ファイル",
		audioLanguage: "音声言語",
		audioMediaUri: "音声メディア URI",
		audioMuxingKind: "音声コンテナの種類",
		audioRenditions: "音声レンディション",
		audioVariantStreams: "音声バリアントストリーム",
		iFrameFilename: "Iフレームプレイリストのファイル名",
		iFrameFilenameHint:
			"複数のレンディションを出力する場合は {token} を含めます。",
		audioVideoSyncMode: "音声 / 映像の同期モード",
		autoEnable: "自動有効化",
		autoLevelSetup: "レベル自動設定",
		av1MaxLevel: "AV1 レベル上限",
		av1MaxLevelHelp:
			"自動選択するレベルの上限です。空欄はプロバイダーの既定値を使います。レベル自動設定が無効の間は効果がありません。",
		av1MaxLevelDisabled:
			"レベル自動設定が無効の間は、AV1 レベル上限の指定に効果がありません。",
		av1DetailPreservation: "細部の保持",
		av1DetailPreservationHelp:
			"フィルムの粒状感や細かな質感を残す調整です。AUTO は同じエンコード内で最大の AV1 出力の画素数の25%以上に適用します。AUTO・ON は VOD の Encoder 2.291.0 以降で利用できます。空欄は API の既定値（OFF）を使います。",
		av1DetailPreservationVersion:
			"AUTO・ON には Encoder 2.291.0 以降が必要です。対応するバージョンを指定するか、細部の保持を OFF にしてください。",
		av1DetailPreservationVersionUnresolved:
			"AUTO・ON には Encoder 2.291.0 以降が必要です。別名から対応バージョンを特定できないため、対応する数値バージョンを指定してください。",
		encoderVersion2294Help:
			"Encoder 2.294.0 は Beta 版です。安定版を使う場合は STABLE を選択してください。",
		addHdr10PlusStream: "HDR10+ 動画を追加",
		hdr10PlusMetadataPath: "HDR10+ メタデータ JSON パス",
		hdr10PlusMetadataHelp:
			"動画と同じ入力ストレージ・バケットにある HDR10+ JSON サイドカーを選択し、このストリームを H.265 レンディションの入力に指定します。",
		embeddedCaptionTimelineConflict:
			"元のタイムコードで字幕を抽出します。タイムラインで編集する場合は、埋め込み字幕ソースを削除してください。",
		hdr10PlusTimelineConflict:
			"HDR10+ は動画ソースを直接使用します。このアプリでは入力タイムラインとの併用にまだ対応していません。通常の入力へ切り替えるか、HDR10+ ストリームを削除してください。",
		av1DetailPreservationOff: "OFF — 通常のエンコード",
		av1DetailPreservationAuto: "AUTO — 解像度に応じて適用",
		av1DetailPreservationOn: "ON — 全レンディションに適用",
		av1HdrMetadataHelp:
			"任意の HDR10 静的メタデータです。マスターディスプレイは G(...)B(...)R(...)WP(...)L(...) 形式です。MaxCLL と MaxFALL は 0〜65535、空欄は未指定になります。",
		autoNull: "自動",
		automaticAdPlacementAllsceneboundaries:
			"広告位置の自動挿入 (allSceneBoundaries)",
		aisaSchedule: "広告キューポイントの時刻指定",
		aisaDefaultLanguage: "英語の解析結果は標準で含まれます。",
		aisaTobacco: "たばこを検出（TOBACCO）",
		aisaAdvisoriesHelp:
			"組織でこの機能が有効になっている必要があります。検出結果は解析ファイルに記録され、映像への注意文の挿入は行いません。",
		aisaAdditionalLanguagesHelp:
			"英語以外に必要な言語を、ja、de のような言語コードで最大 3 つ指定します。複数ある場合はカンマで区切ってください。",
		aisaPosition: "位置（秒）",
		aisaMaxDeviation: "最大許容ずれ（秒）",
		aisaDuration: "長さ（秒・任意）",
		aisaAddCue: "キューポイントを追加",
		aisaRemoveCue: "キューポイントを削除",
		aisaNeedsCue: "キューポイントを 1 件以上追加してください。",
		aisaNonnegativeNumber: "0 以上の数値を入力してください。",
		aisaScheduleHelp:
			"最大許容ずれが 0 の場合、シーン境界への調整は行いません。コーデック間で実際の切断フレームが一致する保証はありません。",
		bFrames: "B フレーム",
		back: "戻る",
		aesKeyFileUri: "鍵ファイル名",
		aesKeyFileUriHelp:
			"暗号化出力からの相対ファイル名を指定し、再生時は認証済みのエンドポイントから鍵を配信してください。",
		base64PublicManifestMetadata: "Base64:公開マニフェストのメタデータ",
		baselinePreset: "比較元プリセット",
		basics: "基本",
		beforeYouStartPresetChecklist: "開始前のチェックリスト",
		bitmovinAccount: "Bitmovin アカウント",
		bitrateBps: "ビットレート (bps)",
		bitrateSelection: "ビットレートの決め方",
		blocked: "ブロック",
		browseStorage: "ストレージを参照…",
		browseThePresetGallery: "プリセットギャラリーを見る",
		bucket: "バケット",
		buckets: "バケット",
		bufsizeBits: "バッファサイズ (bits)",
		cabac: "CABAC",
		campaignAUhd: "campaign-a, uhd",
		change: "変更",
		channelLayout: "チャンネルレイアウト",
		channelName: "チャンネル名",
		heAacSignaling: "シグナリング",
		heAacBitrateLimit: "上限 {bps} bps",
		codecConfigurationName: "コーデック設定名",
		clEnumEmptyClStereo: "CL_* 列挙:空欄 = CL_STEREO",
		clientManifest: "クライアントマニフェスト",
		closedCaptions: "クローズドキャプション",
		cloudRegion: "クラウドリージョン",
		codec: "コーデック",
		codecBufsizeFactor: "コーデックのバッファサイズ係数",
		codecMaxBitrateFactor: "コーデックの最大ビットレート係数",
		codecMinBitrateFactor: "コーデックの最小ビットレート係数",
		colorConfig: "カラー設定",
		colorPrimaries: "原色点",
		colorSpace: "色空間",
		colorTransfer: "伝達特性",
		outputColorRange: "出力カラーレンジ",
		chromaLocation: "色差サンプル位置",
		inputColorOverrides: "入力の色情報を指定",
		inputColorSpace: "入力色空間",
		inputColorRange: "入力カラーレンジ",
		inputColorPrimaries: "入力色域",
		inputColorTransfer: "入力伝達特性",
		drmResourceName: "DRM リソース名",
		drmResourceDescription: "説明",
		drmDestinationAcl: "出力のアクセス権",
		drmInheritAcl: "出力先の設定に従う",
		drmStorageDefaultAcl: "ストレージの既定値",
		drmPrivateAcl: "非公開",
		drmPublicReadAcl: "公開読み取り",
		dolbyDigitalAdvanced: "Dolby 音声メタデータ",
		dolbyLoudnessMode: "ラウドネス処理",
		dolbyLoudnessPassthrough: "音量を維持",
		dolbyLoudnessManual: "手動補正",
		dolbyDialnorm: "ダイアログレベル（dBFS）",
		dolbyPeakLimit: "ピーク上限（dB）",
		dolbyDynamicRangeCompression: "ダイナミックレンジ圧縮",
		dolbyDrcAuto: "自動",
		dolbyLfeLowPassFilter: "LFE ローパスフィルター（120 Hz）",
		dolbyNinetyDegreePhaseShift: "90 度の位相シフト",
		dolbyThreeDbAttenuation: "3 dB の減衰",
		dolbyDrcLineMode: "ラインモードの圧縮",
		dolbyDrcRfMode: "RFモードの圧縮",
		dolbyDrcNone: "オフ",
		dolbyDrcFilmStandard: "映画（標準）",
		dolbyDrcFilmLight: "映画（弱）",
		dolbyDrcMusicStandard: "音楽（標準）",
		dolbyDrcMusicLight: "音楽（弱）",
		dolbyDrcSpeech: "音声会話",
		dolbySurroundMode: "Dolby Surround の信号",
		dolbySurroundExMode: "Dolby Surround EX の信号",
		dolbyDownmixPreferredMode: "ステレオダウンミックス方式",
		dolbyLtRtCenterMixLevel: "Lt/Rt センターミックスレベル",
		dolbyLtRtSurroundMixLevel: "Lt/Rt サラウンドミックスレベル",
		dolbyLoRoCenterMixLevel: "Lo/Ro センターミックスレベル",
		dolbyLoRoSurroundMixLevel: "Lo/Ro サラウンドミックスレベル",
		commaSeparatedEncodingLabelsTagsThatGroup:
			"カンマ区切り:Bitmovin の統計で結果をまとめる Encoding.labels のタグです。空欄 = なし",
		commaSeparatedInTheChosenUnit: "カンマ区切り、選択した単位で指定",
		compareYourBuiltPlanAgainstASample:
			"作成したプランをサンプルや保存済みプリセットと比較します",
		complexityFactor: "複雑度係数",
		configuredInSettingsBitmovinAccounts:
			"設定 → Bitmovin アカウントで登録します",
		container: "コンテナ",
		contentKeyVault: "コンテンツキー（保存済みの認証情報）",
		contentKeyOrSeedVault:
			"コンテンツキーまたはキーシード（保存済みの認証情報）",
		playReadyCredentialHelp:
			"保存済みのコンテンツキーか PlayReady キーシードを選択してください。",
		clearKeyRequiresNoManifests:
			"ClearKey 単体出力を使う場合は、マニフェスト生成を無効にしてください。",
		contentKey32Hex: "コンテンツキー（32 桁の16進数）",
		contentKeyMustBe32Hex:
			"キーは32桁の16進数（16 バイト）で入力してください。",
		enterKeyDirectly: "キーを直接入力…",
		inlineKeyDefaultLabel: "ウィザード入力キー",
		inlineKeyStoredEncrypted:
			"DRM_CENC 認証情報として AES-256-GCM で暗号化して保存します。保存後にキーを再表示することはできません。プランには、その参照先だけが保存されます。",
		saveKeyAndUse: "キーを保存して使用",
		contentKeysStayInTheVaultA:
			"DRM認証情報は暗号化して保存され、各行にはその参照先だけが記録されます。暗号化された出力は、DRM設定の保存先へ書き込まれます。",
		contentReference: "コンテンツ参照",
		copyChromaLoc: "クロマ位置をコピー",
		copyColorRange: "カラーレンジをコピー",
		copyColorSpace: "色空間をコピー",
		copyPreview: "プレビューをコピー",
		copyPrimaries: "原色点をコピー",
		copyTransfer: "伝達特性をコピー",
		couldNotReadTheSelectedFile: "選択したファイルを読み込めませんでした",
		couldNotSaveThePreset: "プリセットを保存できませんでした。",
		cpuUsed: "CPU 使用量",
		creationMode: "作成モード",
		credential: "認証情報",
		credentials: "認証情報",
		current: "現在:",
		dashAdaptationSet: "DASH アダプテーションセット",
		dashAdaptationSetRoutingAppearsHereOnce:
			"「マニフェスト」で DASH のアダプテーションセットを定義すると、ここでレンディションを振り分けられます。Dolby の複数ラダープリセットで使用します。",
		dashOptions: "DASH オプション",
		dashStreamMpd: "DASH (stream.mpd)",
		default: "(既定)",
		default10: "既定 10",
		default6: "既定 6",
		defaultApi: "既定 (API)",
		defaultEnWebvttSegNumberVtt: "既定 en_webvtt_seg_%number%.vtt",
		defaultInitHdr: "既定 init.hdr",
		defaultInitMp4: "既定 init.mp4",
		defaultOutputMov: "既定 output.mov",
		defaultOutputTs: "既定 output.ts",
		defaultOutputWebm: "既定 output.webm",
		encoderDefaultWhenEmpty:
			"任意です。空欄の場合はエンコーダーの既定値を使います。",
		subtitleMuxingDetails: "WebVTT の詳細設定",
		subtitleStartOffsetHint:
			"同じプレイリストにある TS 映像・音声のタイムスタンプオフセットと揃えます。",
		startOffsetS: "開始オフセット (秒)",
		startOffsetHint:
			"MPEG-TS のタイムスタンプを、指定した秒数(整数)だけずらします。空欄の場合はエンコーダーの既定値を使います。",
		defaultSegNumberChk: "既定 seg_%number%.chk",
		defaultSegNumberTs: "既定 seg_%number%.ts",
		addDeliveryMirror: "配信先を追加",
		deliveryMirror: "配信ミラー",
		deliveryMirrors: "追加の配信先(ミラー)",
		defaultSegmentNumberM4s: "既定 segment_%number%.m4s",
		defaultThumbnailNumberJpg: "既定 thumbnail-%number%.jpg",
		defaultVodHighQuality: "既定 VOD_HIGH_QUALITY",
		demoChannelJp: "Demo Channel JP",
		description: "説明",
		destinationPath: "宛先パス",
		dialogueIntelligence: "ダイアログインテリジェンス",
		diffVsPreset: "プリセットとの差分",
		discardImport: "インポートを破棄",
		dismissPresetNotice: "プリセットの通知を閉じる",
		dolbyDvHdr10SdrLaddersRunAs:
			"Dolby DV/HDR10/SDR のラダーは、別々のエンコーディングとして実行し、各コンテナ出力を共通のマニフェストにまとめます。1 つのエンコーディングにダイナミックレンジ形式を混在させると API が拒否します。複数エンコーディングのプランは POST_ENCODING 専用です。JIT を選ぶと、プレビューで PLAN_MULTI_ENCODING_JIT が発生します。行を追加すると、ストリーム・レンディション・キーフレームにエンコーディングの選択欄が表示されます。",
		dolbyVisionMetadata: "Dolby Vision メタデータ",
		dolbyvisionBox: "DolbyVision ボックス",
		drmCencCredentialTheKeyItselfNever:
			"DRM_CENC 認証情報：キー自体はプランに含まれません",
		drmKind: "DRM 種別",
		drmOutputOwnsTheDestination: "保存先は DRM 出力の設定を使います",
		durationS: "長さ (秒)",
		dvProfile: "DV プロファイル",
		dvTrackSignalingOnTheMp4Box: "MP4 ボックス上の DV トラックシグナリング",
		dynamicRangeFormat: "ダイナミックレンジ形式",
		enableAiSceneAnalysis: "本編エンコードで解析する",
		inlineVodAnalysisHelp:
			"本編のエンコード中に解析 JSON を書き出します。本編に広告キューとキーフレームも挿入できます。",
		standaloneVodAnalysis: "クリップ API",
		enableStandaloneVodAnalysis: "クリップ API で解析する",
		standaloneVodAnalysisHelp:
			"元映像を別ジョブで解析します。どの処理でも解析 JSON と 720p HLS を指定の保存先に書き出します。",
		standaloneVodAnalysisMode: "処理内容",
		standaloneVodAnalysisOnly: "解析結果を書き出す",
		standaloneVodAnalysisOnlyHelp:
			"解析 JSON と確認用の 720p HLS を保存します。",
		standaloneVodAnalysisPrepare: "後から使うクリップ素材も保存",
		standaloneVodAnalysisPrepareHelp:
			"後からクリップを生成するための映像も保存します。ライブラリでの生成には「Bitmovin API を利用」の設定が必要です。",
		standaloneVodAnalysisGenerate: "クリップまで自動生成",
		standaloneVodAnalysisGenerateHelp:
			"入力した指示に沿ってクリップも書き出します。",
		standaloneVodAnalysisPrompt: "クリップの抽出指示",
		standaloneVodAnalysisPromptRequired:
			"クリップの抽出指示を入力してください。",
		standaloneVodAnalysisSubtitles: "字幕を付ける",
		standaloneVodAnalysisUnavailable:
			"クリップ API での解析をオフにするか、この環境で機能を有効にしてください。",
		standaloneVodAnalysisTargetRequired:
			"クリップ API を使うには、S3 または GCS サービスアカウントの元映像を 1 件と、対応する保存先を選択してください。",
		enableKantarAudioWatermarking: "Kantar 音声ウォーターマークを有効にする",
		encoderVersion: "エンコーダーバージョン",
		encoding: "エンコーディング",
		encodingLevelKeyframesCutSegmentsAtAd:
			"エンコーディングレベルのキーフレームは、広告挿入時刻(秒)でセグメントを分割します。",
		encodingMode: "エンコーディングモード",
		encodingStartOptions: "エンコーディング開始オプション",
		encodingModePresetConflict:
			"画質プリセットを使う場合は、「エンコーディング開始オプション」の「エンコーディングモード」を「(既定)」に戻してください。",
		mixedEncodingModeGuidance:
			"動画コーデックごとの別ジョブを推奨します。複数のコーデックを同じジョブで使う場合は、プリセットなしの明示設定と共通のエンコーディングモードが必要です。",
		concatAvQualificationError:
			"映像と音声の素材・区間・余白を揃えてください。",
		onDemandClearDrmGuidance:
			"OnDemand DASH の MP4 は、暗号化の有無でエンコード設定を分けてください。DRM が付いた MP4 muxing を、暗号化しないマニフェストから参照することはできません。",
		encryptionMode: "暗号化モード",
		endPictureTiming: "終了ピクチャタイミング",
		endTimecode: "終了タイムコード",
		enterManually: "手入力する",
		fairplayIv32Hex: "FairPlay IV(16 進 32 文字)",
		fairplayUri: "FairPlay URI",
		false: "false",
		fileStream: "ファイルストリーム",
		filename: "ファイル名",
		filenamePattern: "ファイル名パターン",
		filter: "フィルター",
		filterKey: "フィルターキー",
		filtersDeinterlace: "フィルター（適用順）",
		defineAndAttachDeinterlace: "インターレース解除を定義して適用",
		fixTheValidationIssuesAboveBeforeSaving:
			"保存する前に上の検証エラーを解消してください。有効なプランのみプリセットとして保存できます。",
		forcedRenditionAboveHighest: "最上位を超えるレンディションを追加",
		forcedRenditionFactor: "強制レンディションの係数",
		forcedRenditionMode: "強制レンディションのモード",
		fragmentDurationMs: "フラグメント長 (ms)",
		frameRateFps: "フレームレート (fps)",
		frameSelection: "フレーム選択",
		gBRWpLMasteringMetadata: "G(…)B(…)R(…)WP(…)L(…) のマスタリングメタデータ",
		generationTiming: "生成タイミング",
		gridColumnsVtiles: "グリッド列数 (vTiles)",
		gridRowsHtiles: "グリッド行数 (hTiles)",
		groupId: "グループ ID",
		h264PictureTiming: "H264 ピクチャタイミング",
		handleVariableInputFps: "可変入力 FPS を処理する",
		handleVariableInputFpsMoreInformation: "「可変入力 FPS を処理する」の説明",
		hdr: "HDR",
		heightP: "高さ (p)",
		heightPx: "高さ (px)",
		hideImport: "インポートを隠す",
		highComplexityBoundary: "高複雑度の境界",
		hlsOptions: "HLS オプション",
		hlsStreamM3u8: "HLS (stream.m3u8)",
		hlsVariantLabel: "HLS バリアントラベル",
		host: "ホスト",
		hostPortLiveInTheSftpCredential:
			"ホストとポートは SFTP 認証情報で設定します",
		noCredentialNeeded: "認証情報不要",
		httpsAuthFree: "HTTPS(認証なし)",
		thumbnailSampling: "抽出方法",
		thumbnailInterval: "一定間隔",
		thumbnailIntervalSeconds: "サムネイルの間隔（秒）",
		thumbnailWidth: "幅（px）",
		spriteJpegQuality: "JPEG品質（%）",
		iFramePlaylists: "I フレームプレイリスト",
		imageFilename: "画像ファイル名",
		imagesPerFile: "1 ファイルあたりの画像数",
		implicitAudioReadsTheSameObjectAs:
			"音声を個別に指定しない場合は、映像と同じオブジェクトから読み込みます。映像と音声が別々のオブジェクトの場合は、音声用の入力ファイルを指定してください。",
		implicitAudioTrackEncoding: "既定の音声トラック → エンコーディング",
		implicitSet: "（自動設定）",
		implicitVideoTrackEncoding: "既定の映像トラック → エンコーディング",
		importPlanJson: "プラン JSON をインポート…",
		importPlanJsonExpert: "プラン JSON をインポート(上級者向け)",
		incomplete: "不完全",
		infrastructureAdvanced: "インフラ(詳細設定)",
		infrastructureId: "インフラ ID",
		infrastructureRegion: "インフラのリージョン",
		ingestTrackFileStreamOrDolbyStream:
			"ソースステップの Ingest トラック、ファイルストリーム、または Dolby ストリーム",
		initSegment: "初期化セグメント",
		initSegmentNameTemplate: "初期化セグメント名テンプレート",
		framesPerCmafChunk: "CMAFチャンクのフレーム数",
		cmafCompatibility:
			"CMAFはH264/AACのDASHまたはLive Media Ingestに対応します。HLSとDRMは未対応です。",
		injectedIntoBitmovinAccountidTheOneException:
			"選択したアカウントを bitmovin.accountId に設定します。インポート内容をそのまま送信する原則の唯一の例外です",
		inputAudioTrackImplicit: "入力音声トラック（個別指定なし）",
		inputFile: "入力ファイル",
		inputFile1PrimaryRequired: "入力ファイル 1(主ファイル・必須)",
		inputFiles: "入力ファイル",
		inputFormat: "入力形式",
		inputStreamNeedsAVisionMetadataSidecar:
			"INPUT_STREAM には VISION_METADATA のサイドカーストリームが必要です",
		inputVideoTrackImplicit: "入力映像トラック（個別指定なし）",
		intervalDistance: "間隔(距離)",
		intervalStartRecommendedForTrickPlay:
			"トリックプレイには INTERVAL_START を推奨します",
		iv32HexChars: "IV(16 進 32 文字)",
		jobName: "ジョブ名",
		jpgJpegPng: ".jpg / .jpeg / .png",
		justInTimeWithTheEncodingStart: "エンコード開始時",
		k2RungH264AacJitHls: "H264 2 段 + AAC、JIT HLS",
		kantarChannelThisContentIsReportedUnder:
			"このコンテンツを Kantar に報告する際のチャンネル",
		kantarCredential: "Kantar 認証情報",
		kantarLicenseIdInteger: "Kantar ライセンス ID(整数)",
		kantarWatermarkingServiceEndpoint:
			"Kantar ウォーターマークサービスのエンドポイント",
		key: "キー",
		kid32HexChars: "kid(16 進 32 文字)",
		kidIsPublicNeverPasteTheContent:
			"kid は公開情報です。ここにコンテンツキーを貼り付けないでください",
		kind: "種別",
		label: "ラベル",
		labels: "ラベル",
		ladder: "ラダー",
		lang: "言語",
		language: "言語",
		level: "レベル",
		levelHighTier: "レベル High Tier",
		licenseId: "ライセンス ID",
		licenseUri: "ライセンス URI",
		loadFile: "ファイルを読み込む…",
		lossless: "ロスレス",
		loudnessControlAtmos: "ラウドネス制御(Atmos)",
		lowComplexityBoundary: "低複雑度の境界",
		mainReferenceStream: "メイン(基準ストリーム)",
		manifestFilename: "マニフェストのファイル名",
		manifestType: "マニフェスト種別",
		manifests: "マニフェスト",
		masterDisplay: "マスターディスプレイ",
		masterVersion: "マスターバージョン",
		maxBitrateBps: "最大ビットレート (bps)",
		maxBitrateStepSize: "最大ビットレートの刻み",
		maxCtuSize: "最大 CTU サイズ",
		maxKeyframeInterval: "最大キーフレーム間隔",
		maxcll: "MaxCLL",
		maxfall: "MaxFALL",
		mediaUri: "メディア URI",
		mediaVersion: "メディアバージョン",
		metadataInputFileOptional: "メタデータ入力ファイル(任意)",
		metadataSource: "メタデータのソース",
		metadataStream: "メタデータストリーム",
		meteringMode: "メータリングモード",
		minBitrateBps: "最小ビットレート (bps)",
		minBitrateStepSize: "最小ビットレートの刻み",
		minKeyframeInterval: "最小キーフレーム間隔",
		mode: "モード",
		motionEstimation: "動き推定",
		motionSearch: "動き探索",
		motionSearchRange: "動き探索範囲",
		multiLegPlansWhichLegThisManifest:
			"複数のコンテナ形式を使う場合に、このマニフェストで参照する形式を選択します。",
		mustBeReplacedWithYourRealObject:
			"を、開始前に実際のオブジェクトパスに置き換えてください。",
		mvPredictionMode: "MV 予測モード",
		mvSearchRangeMax: "MV 探索範囲の最大値",
		myPresets: "マイプリセット",
		namesThisLadderSVariantEntriesWhen:
			"音声グループごとにバリアントを作る場合に、このラダーのバリアントに付ける名前です。ラダー内で名前を揃えてください（dolby-dv-hdr10-sdr プリセットでは dv81 / sdr）。音声グループが 1 つだけの HLS では不要です。",
		newVodJob: "VOD ジョブを作成",
		nexguardLicense: "NexGuard ライセンス",
		nexguardWatermarking: "NexGuard ウォーターマーク",
		nexguardPayloadId: "NexGuard ペイロード ID",
		next: "次へ",
		noAudioRenditionsVideoOnlyPlansSkip:
			"音声レンディションがありません。映像のみのプランでは、既定の音声入力トラックを使いません。",
		noManifestsSelectedSegmentsWillBeWritten:
			"セグメント出力が含まれていますが、マニフェストが選択されていません。セグメントには再生用プレイリストが付属しません。",
		noVideoRenditionsAudioOnlyPlansAre:
			"映像レンディションがありません。音声のみのプランも有効です(Dolby Atmos マスターなど)。",
		none: "(なし)",
		noneAddOneToExtractJpegThumbnails:
			"なし。追加すると、指定位置でレンディションから JPEG サムネイルを抽出します。",
		noneAddOneToGenerateATiled:
			"未設定です。追加すると、レンディションから指定間隔で画像を取り出してタイル状に並べ、再生位置を探すためのプレビュー画像と WebVTT インデックスを生成します。",
		null: "null",
		offsetS: "オフセット (秒)",
		onDemandProfile: "ON_DEMAND プロファイル",
		oneOrMoreContainerOutputsPerRendition:
			"レンディションごとに 1 つ以上のコンテナ出力を作り、それぞれの暗号化をその場で設定します。1 つのストリームに複数のコンテナを設定できます(per-title H264 サンプルのように DASH 用 fMP4 + HLS 用 TS など)。追加したコンテナには、それぞれ別のリソースキーが割り当てられます。",
		oneTileEveryNUnits: "N 単位ごとに 1 タイル",
		onlyNeededForMultiAudioGroupHls:
			"複数の音声グループを使う HLS（Dolby ラダー）でのみ必要です。dolby プリセットを参照してください。音声グループが 1 つなら既定の配置を使えるため、未設定のままにします。",
		optionalShownInThePresetGallery: "任意:プリセットギャラリーに表示されます",
		optionalVtt: "任意、.vtt",
		output: "出力",
		outputLanguageCodes: "解析結果の追加言語",
		outputPath: "出力パス",
		packaging: "パッケージング",
		paddingAfterS: "後方パディング (秒)",
		paddingBeforeS: "前方パディング (秒)",
		parity: "パリティ",
		partitionedPlansMustAssignEveryRenditionTo:
			"分割プランでは、すべてのレンディションをエンコーディングに割り当てる必要があります",
		pasteAFullEncodingplanEverySdkField:
			"プランJSONを貼り付けるかファイルから読み込み、ウィザードで編集できます。ウィザードで保持できない設定はJSON編集モードで保持します。読み込みだけでは作成・実行せず、テンプレート保存と実行は別の操作です。",
		perRenditionPlacementHlsGroupsDashSets:
			"レンディションごとの配置(HLS グループ / DASH セット)",
		perTitleAndMultiEncodingPlansMust:
			"Per-Title と複数エンコーディングのプランでは、マニフェストをエンコード完了後に生成してください。それ以外の設定はプレビューの検証でエラーになります。",
		perTitleConfiguration: "Per-Title の設定",
		perTitleSavedConfiguration: "保存済みの Per-Title 設定",
		perTitleAutoRepresentations: "レンディションを自動生成",
		perTitleAutoRepresentationsHelp:
			"Bitmovin が入力映像を解析し、ラダーに使う解像度とビットレートを決めます。",
		perTitleFixedRules: "解像度とビットレートを固定する場合の設定",
		perTitleFixedResolutionBitrate: "per-title の固定解像度とビットレート",
		perTitleLeavesBitrateToTheAlgorithm:
			"Per-Title がビットレートを自動で決めます。",
		perTitleSamplesPinRateToNull:
			"Per-Title のサンプルではフレームレートを自動で決めます。",
		perTitleTemplatesLeaveBitrateToThe:
			"per-title のテンプレートはビットレートをアルゴリズムに任せます(マニフェストはエンコード完了後に生成)",
		perTitleVariantUri: "per-title バリアント URI",
		pinnedEncoderVersion: "固定するエンコーダーバージョン",
		pinnedVersion: "バージョンを固定…",
		pinnedVersionEG22660: "固定バージョン(例: 2.266.0)",
		pixelFormat: "ピクセルフォーマット",
		placeholder: "プレースホルダー",
		placeholderPaths: "プレースホルダーのパス",
		placeholdersResolved: "プレースホルダー解決済み",
		placementExtras: "配置と追加設定",
		providerQualityMetadata: "エンコードと同時に PSNR を計算",
		providerQualityMetadataHelp:
			"固定ラダーのうち対応する映像レンディションの PSNR を Bitmovin が計測します。結果はジョブのリソースタブに表示されます。",
		planDefault: "(プランの既定)",
		planIsIncomplete: "プランが未完成です",
		planJson: "プラン JSON",
		planPreview: "プランのプレビュー",
		planValidation: "プランの検証結果",
		resizePlanPreview: "プランのプレビュー幅を変更",
		showPlan: "プランを表示",
		reviewSummary: "ジョブの概要",
		reviewEnabledOptions: "有効な機能",
		reviewInputLocation: "入力の認証情報または保存場所を選択してください。",
		reviewKeyframes: "キーフレーム",
		reviewOutputLocation: "出力の認証情報または保存場所を選択してください。",
		reviewHlsFmp4Version:
			"fMP4 出力（EXT-X-MAP）では、HLS メディアプレイリストのバージョンを 6 以上に設定してください。",
		playreadyLaUrl: "PlayReady LA URL",
		playreadyPssh: "PlayReady PSSH",
		playReadyWrmHeaderXml: "PlayReady WRM ヘッダーのカスタム属性（XML）",
		playReadyWrmHeaderXmlHelp:
			"DRM プロバイダーから提供された公開 XML を入力してください。",
		position: "位置",
		positions: "位置",
		postEncodingAfterFinished: "エンコード完了後",
		preset: "プリセット:",
		preset2: "プリセット",
		presetChecklist: "プリセットのチェックリスト",
		presetConfiguration: "プリセットの設定",
		presetName: "プリセット名",
		chooseFromTemplates: "テンプレートから選択…",
		presetsAreThePythonSampleGoldenPlans:
			"プリセットは代表的な配信構成のサンプルです。下の仮の認証情報とストレージを、使用する環境のもの（設定 → 認証情報で管理）に置き換えてから、Bitmovin アカウントを選択してください。警告が出ていないサンプルのオブジェクトパスも、バケットの構成に合わせて変更が必要な場合があります。JSON を直接書き換える場合は、現在のインポートを破棄し、編集した JSON を再インポートしてください。",
		preview: "プレビュー",
		previewWatchWhileEncodingManifestListsOn:
			"エンコード中の視聴に使うマニフェストの一覧です。開始リクエストに含めて送信します。",
		producesOnlyThePerVideoQcMirror:
			"映像ごとの QC ミラーファイル（通常は MP4、VP9 は WebM。出力先の qc/ 配下）のみを生成します。HLS/DASH のコンテナやマニフェスト、音声出力、サムネイル、スプライト、DRM は作りません。VMAF / PSNR の測定を目的とした構成です。QC ミラーの保存先となるストレージ出力を選択してください。有効な間、配信形式とマニフェストの設定は無効になります。",
		profile: "プロファイル",
		psnrDbRidesTheSameLibvmafPass:
			"PSNR (dB) は VMAF と同じ libvmaf の処理で計算し、レポートに並べて表示します。",
		psyRdo: "Psy RDO",
		psyRdoq: "Psy RDOQ",
		psyTrellis: "Psy トレリス",
		publicInitializationVectorTheKeyStaysIn:
			"公開される初期化ベクトルです。キーは保存済みの認証情報で管理します",
		qpMax: "QP 最大",
		qpMin: "QP 最小",
		quality: "品質",
		rateOvershoot: "レート超過 %",
		rateUndershoot: "レート不足 %",
		rcLookahead: "RC 先読み",
		rePointToOutput: "出力を付け替える",
		realObjectPathExt: "real/object/path.ext",
		referenceFrames: "参照フレーム数",
		relativeToBaseEmptyTheMuxingS:
			"ベースからの相対パス:空欄 = muxing から自動で決まるパス",
		relativeToTheBaseOutputPath: "ベース出力パスからの相対パス",
		relativeToTheBaseOutputPathWhere:
			"ベース出力パスからの相対パス:Kantar の処理レポートが書き込まれる場所です",
		remove: "削除",
		removeContainer: "コンテナを削除",
		removeDolbyVisionMetadata: "Dolby Vision メタデータを削除",
		removeEncryption: "暗号化を削除",
		removeHlsMediaEntry: "HLS メディアエントリを削除",
		removeNexguardWatermarking: "NexGuard ウォーターマークを削除",
		renditionsJoinASetViaTheirDash:
			"各レンディションの「DASH アダプテーションセット」で、所属するセットを指定します。指定しない場合は、映像と音声の組み合わせが自動で設定されます。",
		replaceWithVaultCredential: "保存済みの認証情報に置き換える…",
		reportPath: "レポートのパス",
		reports: "レポート",
		representationType: "Representation 種別",
		requiredEGVideoMp4VideoIsmv: "必須(例: video.mp4 / video.ismv)",
		review: "確認",
		reviewThePlanOnTheRightThe:
			"プランのプレビューを確認してください。操作一覧には、実行予定の内容が実行順に表示されます。",
		routesThisRenditionIntoTheMatchingSet:
			"「マニフェスト → DASH オプション（ラベル振り分け）」で定義したセットに、このレンディションを割り当てます。Dolby の複数ラダープリセットでは、この設定で DV/HDR10/SDR のラダーを分けています。未設定の場合は、映像と音声の組み合わせを自動で設定します。",
		runVmafQcAfterEncoding: "エンコード後に VMAF QC を実行する",
		runVmafQcAfterEncodingMoreInformation:
			"「エンコード後に VMAF QC を実行する」の説明",
		sameObjectAsTheVideo: "(映像と同じオブジェクト)",
		sameObjectAsTheVideoUnlessChanged:
			"変更しない限り、映像と同じオブジェクトです",
		sampleRateHz: "サンプリング周波数 (Hz)",
		samples: "サンプル",
		sao: "SAO",
		saveAsPreset: "プリセットとして保存",
		savedItIsNowInThePreset:
			"保存しました。プリセットギャラリーの「マイプリセット」に登録されています。",
		saving: "保存しています…",
		sceneCutThreshold: "シーンカットのしきい値",
		segmentLengthS: "セグメント長 (秒)",
		segmentNaming: "セグメントの命名",
		selectABaseline: "比較元を選択…",
		selectABitmovinAccountInStep1:
			"基本で Bitmovin アカウントを選択してください。",
		selectAccount: "アカウントを選択…",
		selectCredential: "認証情報を選択…",
		selectFileStream: "ファイルストリームを選択…",
		selectFilter: "フィルターを選択…",
		selectInputFile: "入力ファイルを選択…",
		selectSourceStream: "ソースストリームを選択…",
		selectStream: "ストリームを選択…",
		selectingAnS3CredentialOpensTheBrowser:
			"S3 の認証情報を選ぶと、ストレージの参照画面が開きます",
		selectionMode: "選択モード",
		separateDolbyVisionMetadataSidecarEmptyEmbed:
			"動画と同じ入力ストレージの Dolby Vision XML ファイルを選択します。埋め込みメタデータを使う場合は空欄にします。",
		serverManifest: "サーバーマニフェスト",
		serverUrl: "サーバー URL",
		set: "設定済み",
		setWithManifestTypeForFragmentedMp4:
			"フラグメント化 MP4 ではマニフェスト種別と一緒に指定します。両方空欄 = プログレッシブ",
		severalManifestsOfOneKindAreValid:
			"同じ種類のマニフェストを複数持たせられます。segment-timeline のサンプルは TEMPLATE と TIMELINE の DASH マニフェストを並べて書き出します。",
		showSummary: "概要を表示",
		singleMp4SegmentbaseRepresentationsDashOnDem:
			"単一 MP4 の SegmentBase representation(DASH_ON_DEMAND muxing)",
		skdLicenseTokenUri: "skd:// ライセンストークン URI",
		slices: "スライス数",
		sourceStream: "ソースストリーム",
		sources: "ソース",
		speechThreshold: "音声しきい値 (%)",
		sprite: "スプライト",
		spriteJpg: "sprite.jpg",
		spriteJpgResourceName: "sprite.jpg(リソース名)",
		spriteName: "スプライト名",
		spriteVtt: "sprite.vtt",
		spritesTrickPlay: "スプライト(トリックプレイ)",
		startEncoding: "エンコーディングを開始",
		startEncodingImportedPlan: "エンコーディングを開始(インポートしたプラン)",
		startOptionsAdvanced: "開始オプション(詳細設定)",
		startPictureTiming: "開始ピクチャタイミング",
		startPlacement: "開始時の用途",
		startRequestPertitleBlocksPairThemWith:
			"Per-Title の開始設定は、ラダー側の Per-Title ストリームモードと組み合わせます。マニフェストはエンコード完了後に生成してください。",
		startTimecode: "開始タイムコード",
		startencodingrequestEncodingmodeEmptyApiDefa:
			"エンコーディングモード:空欄の場合はプロバイダーの既定値を使用します。",
		startencodingrequestHandlevariableinputfpsDr:
			"可変フレームレートの入力:フレームを間引くか複製して、映像と音声の同期を保ちます。",
		startencodingrequestTweaksFailsWithDolbyDigi:
			"エンコーダーの詳細調整は Dolby Digital、Dolby Digital Plus、Dolby Atmos の音声と併用できません。送信前にプランを検証します。",
		starting: "開始しています…",
		stream: "ストリーム",
		streamMode: "ストリームモード",
		modeMixed: "混在",
		modePerTitle: "Per-Title",
		intakeQcRequired: "入力 QC で問題のない検査結果を選んでください。",
		intakeQcSource:
			"入力 QC には、バージョン管理を有効にした S3 または Generic S3 の動画を 1 本選んでください。",
		modeStandard: "標準",
		streamModeAll: "ストリームモード(全映像レンディション)",
		strength: "強度",
		subMe: "Sub-ME",
		subMeNumeric: "Sub-ME(数値)",
		submitFailed: "送信に失敗しました",
		subtitleTracksWebvtt: "字幕トラック (WebVTT)",
		subtitleWebvtt: "字幕 · WEBVTT",
		targetQualityCrf: "目標品質 CRF",
		targetQualityQp: "目標品質 QP",
		templateYaml: "Template YAML",
		templateGenerationUnavailable:
			"このプランは Template YAML に変換できません。プラン JSON を利用できます。",
		theInputStreamThisTrimWraps: "このクリップで切り出す入力ストリーム",
		theObjectAStreamReadsWhenIt:
			"ストリームがこのファイルを参照したときに読み込むオブジェクト",
		theObjectDeclaredInInputFilesThis:
			"このストリームが読み込むオブジェクト(入力ファイルで宣言済み)",
		thePlanIsSubmittedAsImportedThe:
			"元のJSONを保持しています。「JSONを編集」で変更し、テンプレートとして保存するか、明示的にジョブを作成してください。プランにアカウントがない場合は、選択中のアカウントを使います。",
		theProcessingReportIsOperationalDataSo:
			"処理レポートは運用データなので、配信出力が公開設定でも通常は PRIVATE で書き込まれます。チェックを外すと、他の宛先と同じようにストレージ出力の公開 / 非公開設定を継承します。",
		theseEncryptionRowsTargetAnOutputKey:
			"レンディションの名前変更または削除により、これらの暗号化設定の対象出力が見つかりません。現在の出力に変更するか、暗号化設定の行を削除してください。そのままでは、参照先が見つからないことを示す警告がプレビューに表示されます。",
		thisPlanHasNoAudioRenditionAdd:
			"このプランには音声レンディションがありません。ラダーステップで追加してください。追加しないとプランは拒否されます(Kantar は音声にウォーターマークを入れます)。",
		thisPlanReferencesNoVaultCredentials:
			"このプランは保存済みの認証情報を参照していません。",
		thumbnail: "サムネイル",
		thumbnailNumberJpg: "thumbnail-%number%.jpg",
		thumbnails: "サムネイル",
		tileColumns: "タイル列数",
		tileHeightPx: "タイル高さ (px)",
		tileWidthPx: "タイル幅 (px)",
		timeBasedSeconds: "時間指定 (秒)",
		timeS: "時刻 (秒)",
		timecodeTrackSmpte12m: "タイムコードトラック (SMPTE-12M)",
		trellis: "トレリス",
		true: "true",
		tuInterDepth: "TU インター深度",
		tuIntraDepth: "TU イントラ深度",
		type: "種類",
		unassigned: "(未割り当て)",
		unit: "単位",
		unset: "(未設定)",
		useInsteadOfRowsColumnsNotBoth:
			"行 × 列の代わりに指定します(両方は指定できません)",
		valid: "有効 ✓",
		variantLabelsMostlyBelongOnVideoRenditions:
			"バリアントラベルは主に映像レンディションに付けます。音声 / 字幕の配置は下のメディアエントリで行います。",
		variantsPerAudioGroup: "音声グループごとのバリアント",
		vaultCredentialTheLicenseItselfNeverEnters:
			"保存済みの認証情報：ライセンス自体はプランに含まれません",
		vaultCredentialTheServiceLoginPasswordNever:
			"保存済みの認証情報：サービスのログイン情報 / パスワードはプランに含まれません",
		videoMuxingKind: "映像コンテナの種類",
		videoRenditions: "映像レンディション",
		visionMetadataStreamsFromTheSourcesStep:
			"ソースステップの VISION_METADATA ストリーム",
		vmafModel: "VMAF モデル",
		vmafOnlySkipDeliveryOutputs: "VMAF のみ(配信出力を作らない)",
		vmafOnlySkipDeliveryOutputsMoreInformation:
			"「VMAF のみ(配信出力を作らない)」の説明",
		vodDefault: "VOD(既定)",
		vodPreview: "VOD + プレビュー",
		watermarkType: "ウォーターマーク種別",
		webvttFileStreamsComeFromTheSources:
			"WEBVTT のファイルストリームはソースステップで定義します",
		webvttIndex: "WebVTT インデックス",
		weightPredictionB: "重み付き予測 (B)",
		weightPredictionP: "重み付き予測 (P)",
		weightedPredictionP: "重み付き予測 (P)",
		widevinePssh: "Widevine PSSH",
		widthOrHeightRequired: "幅または高さが必要です",
		widthOrHeightRequiredOtherIsDerived:
			"幅または高さが必要です。もう一方は自動で決まります",
		withColumnsOrUseImagesFile:
			"列数と併用します。または「1 ファイルあたりの画像数」を使います",
		withRowsOrUseImagesFile:
			"行数と併用します。または「1 ファイルあたりの画像数」を使います",
		wizardSteps: "ウィザードのステップ",
		writeTheReportPrivatelyAclPrivate:
			"レポートを非公開で書き込む (ACL PRIVATE)",
		writeTheReportPrivatelyAclPrivateMore:
			"「レポートを非公開で書き込む (ACL PRIVATE)」の説明",
		yourIdentifierForThisAssetInKantar:
			"Kantar のレポート上でこのアセットを指す識別子",
		yuv420p10leForMain10Hdr10: "MAIN10/HDR10 では YUV420P10LE",
	},
	delivery: {
		galleryTitle: "納品プリセット",
		galleryIntro:
			"ファイル納品向けのプリセットです。プランと、アプリで検証できる要件表が含まれます。読み込むと、要件を満たさない設定をウィザードが警告します。.bitovp-preset.json としてエクスポートすると、自社プラットフォームの納品仕様をファイルで管理できます。同梱されているのは汎用的な例だけで、他社の納品仕様は含みません。",
		importButton: "プリセットファイルを取り込む",
		importing: "取り込み中…",
		importFailed: "取り込みに失敗しました: {error}",
		importSelfDeviations:
			"要件を満たさない設定が {count} 件ある状態で取り込みました。プリセット内のサンプルプランを確認してから利用してください。",
		requirementCol: "要件",
		exportButton: "JSON をエクスポート",
		suggestedGateLine: "推奨 QC ゲート: {metric} ≥ {gte}(参考値)",
	},
	wizardX: {
		dynamicIngest: "動的",
		staticIngest: "静的",
		generateIngestKey: "ストリームキーを生成",
		assignIngestKey: "既存のストリームキーを使う",
		srtListen: "リスナー（待ち受け）",
		srtCall: "コーラー（接続）",
		liveAdSignaling: "広告シグナリング",
		liveDeliveryHeaders: "配信ヘッダー",
		addDrm: "暗号化を追加",
		aesEncryption: "AES 暗号化",
		muxingDetails: "出力の詳細",
		renditionOutputs: "レンディションごとの出力",
		adBoundaryEnabled: "シーンの境界を広告の挿入位置にする",
		adBoundaryCueTags: "キュータグを挿入する",
		importLoadedForEditing:
			"プランをウィザードに読み込みました。内容を確認して作成するか、テンプレートとして保存できます。",
		importPendingCreation:
			"前回のチャンネル作成結果を確認できていません。同じリクエストを再試行するには、元の JSON を使用してください。",
		importReceiptChecking:
			"このタブの以前のチャンネル作成リクエストを確認しています。",
		importReceiptUnavailable:
			"以前の作成リクエストを確認できませんでした。セッションとブラウザーのストレージが利用できる状態で再試行してください。",
		importCannotEditWithoutLoss:
			"このプランにはウィザードで保持できない設定があります。元のJSONを保持しています。「JSONを編集」から変更してください。",
		importAffectedFields: "対象の項目",
		importEditJson: "JSONを編集",
		muxedAudioCarrying: "このセグメントに {key} の音声を含めます。",
		muxedAudioCarryingFile: "このファイルに {key} の音声を含めます。",
		qcDisabledCarriedBlock:
			"このプランは QC/VMAF の設定を含んでいますが、この環境では QC/VMAF がオフのため開始できません。設定を削除して続けるか、設定画面で QC/VMAF を有効にしてください。",
		qcDisabledRemoveBlock: "QC 設定を削除",
		// QC gate editor .
		qcGateHint:
			"画質ごとに判定する場合はすべての画質で基準を満たす必要があります。全体の平均で判定する場合は対象の測定値を平均します。Failure の場合に配信を続けるか、マニフェストの生成を保留するかを選べます。",
		qcGateHintMoreInformation: "QC ゲートの詳細",
		qcGateAddRule: "判定条件を追加",
		qcGateRemoveRule: "判定条件を削除",
		qcGateTargets: "対象の画質（選択しない場合はすべて）",
		qcGateOnFail: "Failure の場合",
		qcGatePsnrOffOption: "{metric}(先に PSNR を有効化)",
		qcGateBlockNeedsPost:
			"保留する場合は全マニフェストの生成時期を「エンコード完了後」にしてください。",
		// Delivery-spec drift banner .
		deliverySpecLoaded: "配信仕様: {name}",
		deliveryCommitmentLabel: "要件を満たさない場合の動作",
		deliveryActiveCommitment: "配信仕様 {specId} を適用中（{mode}）",
		deliveryCommitNone: "画面に警告だけ表示",
		deliveryCommitWarn: "不一致を記録して続行（WARN）",
		deliveryCommitRefuse: "不一致があれば送信しない（REFUSE）",
		deliveryDrift: "「{name}」の要件を満たさない設定が {count} 件あります",
		deliveryDriftShow: "該当する設定を表示",
		deliveryDriftHide: "該当する設定を閉じる",
		deliveryDriftDismiss: "閉じる",
		deliveryDriftRequirement: "要件",
		deliveryDriftFound: "現在の値",
		deliveryDriftAbsent: "(なし)",
		importLiveMustBeObject:
			"ライブチャンネルのプランは JSON オブジェクトである必要があります",
		importMustBeObject: "プランは JSON オブジェクトである必要があります",
		importNotValidJson: "JSON として不正です: {detail}",
		importParseError: "構文エラー",
		reasonUsesUnrepresentedOptions:
			"ウィザードのフォームがまだ表現できないオプションを使っています",
		reasonCannotBeRebuilt: "ウィザードのフォームから再構成できません",
		reasonNotAValidPlan: "有効なエンコーディングプランではありません",
		adaptationSetsCount: "アダプテーションセット({count})",
		aiSceneAnalysis: "AI シーン解析",
		audioNBitrate: "音声 {n} のビットレート",
		audioNSampleRate: "音声 {n} のサンプリング周波数",
		audioWord: "音声",
		bitmovinAccountFromPlan: "プランに含まれる Bitmovin アカウント:",
		c9PairsIvSize: "IV サイズは暗号化モードから自動で決まります: {pairing}",
		completeValidPlanToDiff:
			"「{name}」と差分を取るには、有効なプランを完成させてください。",
		concatenationKey: "連結({key})",
		concatenationStreamsCount: "連結ストリーム({count})",
		couldNotLoadPreset: "プリセットを読み込めませんでした:",
		couldNotLoadPresetNamed: "プリセット「{name}」を読み込めませんでした。",
		deinterlaceFiltersCount: "フィルター設定 ({count})",
		/* Multiple-output labels must not expose internal work-item references. */
		deliveryMirrorsHint:
			"1 回のエンコードで、全レンディションとマニフェストを複数のストレージへ配信します。各ミラーにも同じパス・同じ ACL で書き込みます。",
		derivedPathHint:
			"ベース出力パスからの相対パス:空欄 = 自動で決まるパス「{path}」。per-title の出力には {uuidToken}/{bitrateToken} のプレースホルダーが必要です。",
		destinationBasePathHint:
			"ベース出力パスからの相対パス:空欄 = ベース出力パスの直下(サブフォルダーなし)。",
		enableCodecPerTitle: "{codec} の per-title 設定を有効にする",
		encryptionDrmCount: "暗号化 / DRM({count})",
		extraContainerOf: "{key} の追加コンテナ",
		fieldsDifferOne:
			"「{name}」と {count} 個のフィールドが異なります(プリセット → 現在)。",
		fieldsDifferOther:
			"「{name}」と {count} 個のフィールドが異なります(プリセット → 現在)。",
		identicalToNamed: "「{name}」と同一です。",
		importedPlan: "インポートしたプラン",
		inputFileN: "入力ファイル {n}",
		inputFilesCount: "入力ファイル({count})",
		issueCountOne: "問題 {count} 件",
		issueCountOther: "問題 {count} 件",
		kantarAudioWatermarking: "Kantar 音声ウォーターマーク",
		keyColon: "キー:",
		keyframesAdCuesCount: "キーフレーム:広告キュー({count})",
		labelsAndInfrastructure: "ラベルとインフラ",
		clearCloudConnect: "Cloud Connect の指定を解除",
		addManifest: "マニフェストを追加",
		loadedPreset: "プリセット:",
		loadedPresetTail:
			" をウィザードに読み込みました。サンプルの認証情報は消去しています。「ソース」と「出力」で使用する認証情報を選び、各ステップを確認してから開始してください。",
		loadingNamed: "「{name}」を読み込んでいます…",
		loadingPreset: "プリセットを読み込んでいます",
		locationLabelForSection: "{section}[{index}] の{label}",
		mediaKey: "メディア {key}",
		missingInputParen: "(入力が見つかりません)",
		missingParen: "(見つかりません)",
		multiEncodingPartitionCount: "複数エンコーディングの分割({count})",
		noExtraOptionsFor: "{label} に追加オプションはありません。",
		notDeclaredParen: "(宣言されていません)",
		onSuffix: "(有効)",
		operationsCount: "操作 {count} 件",
		placeholderTokensHint:
			"これらのトークンは実際のオブジェクトパスの代わりです。自分のパスを入力してください。{height}/{bitrate}/{uuid} のような実行時プレースホルダーはプランに残るため、ここには表示されません。",
		placeholdersMustBeReplaced:
			"開始する前に、{count} 個のプレースホルダー値を置き換える必要があります",
		presetDoesNotExist: "(存在しません)。",
		presetFallbackReason:
			"このプリセットには、ステップ形式のウィザードのフォームがまだ対応していません({reason})。編集可能なプランとして読み込まれているので、下で調整してそのまま送信できます。",
		qualityControl: "品質管理",
		removeAdaptationSetN: "アダプテーションセット {n} を削除",
		removeAudioN: "音声 {n} を削除",
		removeConcatenationStreamN: "連結ストリーム {n} を削除",
		removeEncodingN: "エンコーディング {n} を削除",
		removeFilterAttachmentN: "フィルター適用 {n} を削除",
		removeFilterN: "フィルター {n} を削除",
		removeInputFileN: "入力ファイル {n} を削除",
		removeKeyframeN: "キーフレーム {n} を削除",
		removeManifestN: "マニフェスト {n} を削除",
		removeSourceN: "ソース {n} を削除",
		sourceUsedBeforeRemoval:
			"このストリームを参照している項目で別の入力を選んでください。",
		removeStreamKey: "ストリーム {key} を削除",
		removeSubtitleN: "字幕 {n} を削除",
		removeTrimmingStreamN: "入力クリップ {n} を削除",
		removeVideoN: "映像 {n} を削除",
		replacementCredentialFor: "{id} の置き換え先認証情報",
		replacementFor: "{token} の置き換え先",
		samplePlaceholderPaths: "{count} 件のサンプルプレースホルダーパス",
		schemaColon: "スキーマ:",
		setKeyConflictingTypes:
			"セットキー「{key}」はマニフェスト間で型が矛盾しています。どちらかの名前を変えてください。型の不一致は検証でブロックされます",
		setSuffix: "(設定済み)",
		sourceN: "ソース {n}",
		streamsCount: "ストリーム({count})",
		chooseStreamTypeToAdd: "追加するストリームの種類を選択",
		addEmbeddedCaptionSource: "埋め込み字幕を追加",
		sourceTypeIngest: "入力トラック",
		sourceTypeWebvtt: "WebVTT 字幕",
		sourceTypeTtml: "TTML / IMSC 字幕",
		sourceTypeAtmos: "Dolby Atmos",
		sourceTypeVision: "Dolby Vision",
		sourceTypeVisionMetadata: "Dolby Vision メタデータ",
		sourceTypeHdr10Plus: "HDR10+ 動画",
		subtitleWord: "字幕",
		toResolveCount: "未解決 {count} 件",
		tokenPathsLabel: "{token} を使うパス",
		tokenUsedAt: "{token}(使用箇所: {paths})",
		trimSourceKey: "クリップ · {source}({key})",
		trimmingStreamsCount: "入力クリップ({count})",
		videoNBitrate: "映像 {n} のビットレート",
		videoNHeight: "映像 {n} の高さ",
		videoWord: "映像",
		vmafV1DockerWorker: "{model}(VMAF v1:同梱モデル)",
	},
	experiments: {
		alsoMeasureVmafV1: "VMAF v1.0.16 も測定",
		sdkSettings: "NVENC の設定",
		sdkFilter: "設定項目を絞り込む",
		sdkField: "設定項目",
		sdkSelectField: "設定項目を選択",
		sdkSession: "セッション",
		sdkPicture: "ピクチャ",
		sdkFrame: "フレーム番号（0 始まり）",
		sdkValue: "設定値",
		sdkSelectValue: "値を選択",
		sdkApply: "設定を反映",
		sdkCatalogUnavailable: "NVENC の設定を読み込めませんでした。",
		scoringProfile: "選択に使う採点プロファイル",
		reference: "選択対象の素材と区間",
		bitrateCeiling: "実測レート上限（bps）",
		timeCeiling: "処理時間上限（ms）",
		selectBest: "最良の試行を選択",
		selectedTrial: "選択した試行 {id}",
		encodeTime: "処理時間（ms）",
		selectionStatus: {
			no_feasible_candidate: "制約を満たす試行はありません。",
			insufficient_evidence: "判定に必要な計測が不足しています。",
		},
		title: "エンコード実験",
		workerUnavailable: "NVENC を利用できません",
		campaigns: "キャンペーン",
		selectCampaign: "キャンペーンを選択",
		campaignName: "キャンペーン名",
		createCampaign: "キャンペーンを作成",
		moreCampaigns: "キャンペーンをさらに表示",
		source: "登録済み素材",
		selectSource: "素材を選択",
		trialJson: "試行設定（JSON）",
		queueTrial: "試行を投入",
		invalidJson: "試行の JSON を確認してください。",
		sealed: "投入完了",
		pause: "一時停止",
		resume: "再開",
		seal: "投入を完了",
		cancel: "キャンペーンを中止",
		confirmCancel: "中止を確定",
		codec: "コーデック",
		status: "状態",
		measuredRate: "実測映像ビットレート",
		moreTrials: "試行をさらに表示",
		emptyTrials: "投入済みの試行はありません。",
		emptyCampaigns: "キャンペーンはまだありません。",
		states: {
			PENDING: "待機中",
			RUNNING: "実行中",
			SUCCEEDED: "完了",
			FAILED: "失敗",
			CANCELED: "中止",
			REJECTED: "拒否",
			PAUSED: "一時停止中",
		},
	},
	tokens: {
		scope: "アクセス範囲",
		scopeGeneral: "汎用 API · OPERATOR",
		scopeExperimentsRead: "エンコード実験 · 閲覧",
		scopeExperimentsRun: "エンコード実験 · 実行",
		active: "有効",
		dismissSecret: "保存したので閉じる",
		expired: "期限切れ",
		expiresDays: "有効期限(日数、任意)",
		expiresDaysHint: "空欄 = 無期限。",
		intro:
			"Bearer トークンは、スクリプトや CI からこの組織の /api/* を操作するために使います。ここで発行するトークンの権限は OPERATOR が上限で、発行者の現在の権限や所属状態に応じて制限されます。秘密値はハッシュだけを保存し、表示は一度限りです。トークンを使って別のトークンを発行することはできません。",
		lastUsed: "最終使用",
		listHeading: "トークン一覧",
		mint: "トークンを発行",
		mintFailed: "トークンを発行できませんでした。",
		mintHeading: "トークンを発行",
		mintedHint:
			"保存されるのはハッシュだけです。この値は再表示できません。送信方法: Authorization: Bearer <secret>",
		mintedOnce:
			"トークン「{name}」を発行しました。表示を閉じる前に秘密値をコピーしてください:",
		name: "名前",
		never: "未使用",
		noneYet: "トークンはまだありません。",
		revoke: "失効",
		revokeFailed:
			"トークンの失効に失敗しました。トークンはまだ有効です。再試行してください。",
		revokeLatencyHint:
			"失効が保存されると、その後のトークン認証で拒否されます。認証済みのリクエストは処理が完了する場合があります。",
		confirmRevoke: "このトークンを失効させますか?",
		created: "作成",
		expires: "期限",
		listFailed: "トークン一覧を読み込めませんでした。",
		revoked: "失効済み",
		title: "API トークン",
	},
	users: {
		title: "ユーザー",
		intro:
			"個人アカウントごとにロールを設定します。VIEWER は閲覧、OPERATOR はジョブとチャンネルの実行、ADMIN は加えて認証情報・設定・ユーザーの管理を行えます。新規ユーザーには、一度だけ表示される仮パスワードを発行します。初回ログイン時に変更が必要です。",
		createHeading: "ユーザーを作成",
		email: "メールアドレス",
		emailHint: "このアカウントへのログインに使うメールアドレスです。",
		displayName: "表示名",
		role: "ロール",
		create: "ユーザーを作成",
		createFailed: "ユーザーを作成できませんでした。",
		createdOnce:
			"ユーザー「{email}」を作成しました。表示を閉じる前に仮パスワードをコピーしてください:",
		createdHint:
			"仮パスワードの表示は一度限りで、有効期限は72時間です。本人がこのパスワードでログインし、自分のパスワードに変更してください。",
		dismissTempPassword: "渡したので閉じる",
		listHeading: "ユーザー",
		listFailed: "ユーザー一覧を読み込めませんでした。",
		noneYet: "ユーザーがいません。",
		active: "有効",
		inactive: "無効",
		lastLogin: "最終ログイン",
		never: "なし",
		mustChange: "パスワード変更が必要",
		deactivate: "無効化",
		reactivate: "再有効化",
		resetPassword: "パスワードをリセット",
		resetConfirm: "新しい仮パスワードを発行しますか?",
		changeOwnPassword: "自分のパスワードを変更",
		changeRole: "ロールを変更",
		actionFailed: "変更を適用できませんでした。再試行してください。",
		you: "あなた",
	},
	wizardDraft: {
		retainedSettings: "旧形式の下書きの設定を確認できます。",
		legacyWatermarks:
			"この旧形式の下書きでは、映像の通常のウォーターマークのみ保存されました。その他のフィルターの編集内容はエンコード開始前に確認してください。",
		legacyRenditions:
			"この旧形式の下書きではフィルターやレンディションの設定を一部復元できません。元の設定に名前とラベルだけを反映できます。その他の保存済み設定はダウンロードして確認できます。",
		restoreMetadata: "名前とラベルを復元",
		downloadSettings: "保存済み設定をダウンロード",
		available: "保存済みの下書きがあります",
		restore: "復元",
		discard: "破棄",
		help: "このブラウザーに7日間保存します。VOD のフィルター設定（画像のオブジェクトパスや音声ゲインなど）も保存します。秘密値・URL・DRM・テキストオーバーレイの内容・読み込んだ JSON は除外します。",
	},
	templates: {
		protectedInputHint:
			"元の入力パスは非公開です。この設定で使う入力パスを指定してください。",
		useReplacementInputs: "指定した入力パスを使用",
		savedDeliveryHeading: "保存済みの配信プリセット",
		emptyDelivery:
			"保存済みの配信プリセットはありません。下の配信仕様をインポートすると保存できます。",
		savedView: "保存済み",
		deliveryView: "配信プリセット",
		samplesView: "サンプル",
		retry: "再試行",
		loadVodFailed: "VODテンプレートを読み込めませんでした。",
		loadLiveFailed: "Liveテンプレートを読み込めませんでした。",
		loadDeliveryFailed: "保存済みの配信プリセットを読み込めませんでした。",
		deleteFailed:
			"テンプレートを削除できませんでした。もう一度お試しください。",
		deliveryDeleteFailed:
			"プリセットを削除できませんでした。もう一度お試しください。",
		deliveryDeleteBlockedByRules:
			"監視ルールがこのプリセットを参照しています。参照を解除してから削除してください。",
		heading: "テンプレート",
		intro:
			"テンプレートには、繰り返し使うエンコード設定を保存します。実行時に指定するのは素材ファイル・出力プレフィックス・名前で、それ以外は保存した設定を使います。VOD ウィザードでプリセットとして保存すると作成できます。",
		loading: "読み込み中…",
		empty: "テンプレートはまだありません。",
		emptyHint:
			"VOD ウィザードでジョブを設定し、プリセットとして保存すると、ここから実行できるテンプレートとして表示されます。",
		revision: "rev {n}",
		usesAndUpdated: "利用 {uses} 件 · 更新 {date}",
		launch: "起動",
		createVodJob: "VOD ジョブを作成",
		createLiveChannel: "ライブチャンネルを作成",
		edit: "編集",
		delete: "削除",
		confirmDelete: "本当に削除しますか?",
		deleteBlockedByRules:
			"監視フォルダーのルールがこのテンプレートを参照しています。先にルールを削除するか、参照先を変更してください。",
		launchTitle: "「{name}」を起動",
		notAPlan:
			"このテンプレートの本文は有効なエンコーディングプランではありません。",
		sources: "素材",
		hdrPairRequired:
			"差し替える HDR10+ 映像と、その映像に対応する JSON メタデータの両方を選択してください。",
		sourceOriginal:
			"テンプレートの元パスです。そのままなら同じ素材で再実行します。",
		sourceMoved: "今回の実行用に変更されています。",
		browse: "参照",
		noSources: "このプランにはファイル素材がありません(差し替え対象なし)。",
		outputPrefix: "出力プレフィックス",
		outputPrefixPreview: "展開結果: {preview}",
		jobName: "ジョブ名",
		create: "ジョブを作成",
		creating: "作成中…",
		editInWizard: "ウィザードで詳細を編集して作成",
		updateTemplate: "テンプレートを更新",
		updating: "更新中…",
		editingBanner:
			"テンプレート「{name}」を編集中です。更新は次回以降の実行に反映されます。すでに作成したジョブの設定は変わりません。",
		launchLiveTitle: "「{name}」からチャンネルを起動",
		notALivePlan:
			"このテンプレートの本文は有効なライブチャンネルプランではありません。",
		channelName: "チャンネル名",
		createChannel: "チャンネルを作成",
		filterAll: "すべて",
		filterJobs: "ジョブテンプレート",
		filterChannels: "チャンネルテンプレート",
		kindJob: "ジョブ",
		kindChannel: "チャンネル",
		saveAsTemplate: "テンプレートとして保存",
		templateName: "テンプレート名",
		templateSaved: "テンプレート「{name}」として保存しました。",
		saveTemplateFailed: "保存に失敗しました: {error}",
		livePrefixEmpty:
			"展開後の出力プレフィックスが空です。テンプレートの元のパスに書き込むと、前のチャンネルの出力を上書きします。空でないプレフィックスを指定してください。",
		editConflict:
			"読み込み後にこのテンプレートが変更されています。ページを再読み込みして編集をやり直してください。",
	},
	ui: {
		aChannelWithoutAManifestHasNo:
			"このチャンネルには再生用マニフェストがありません。HLS と DASH のいずれか、または両方を有効にしてください。",
		aMovieFileNeedsItsVideoStream:
			"動画ファイルは映像ストリームが位置 0 にあり、ライブストリームと完全に一致(コーデック・解像度・フレームレート)し、音声レイアウトも同じである必要があります。画像 (PNG, JPEG, GIF, BMP, TIFF, WebP など) には再生時間の情報がないため、画像をスケジュールするときは durationInSeconds が必須です。動画では任意です。指定より長いファイルは切り詰められ、短いファイルはループ再生されます。",
		aTimeBasedRescheduleCloudConnectAccounts:
			"。Cloud Connect アカウントは 設定 → インフラ で管理します。",
		accountDefaultRtmpInputResolvedByListing:
			"アカウント既定の RTMP 入力を一覧から選びます。この入力を作成する API はありません。",
		acquisitionPointIdentity: "取得ポイント識別子",
		adAvailOffsetMs: "広告枠オフセット (ms)",
		adBreakLengthSignalledToDownstreamSystems:
			"下流システムへ通知する広告ブレークの長さ",
		adInsertion: "広告挿入",
		adMarkersSource: "広告マーカーの取得元",
		addAudio: "音声を追加",
		addBackup: "バックアップを追加",
		addIngestPoint: "Ingest ポイントを追加",
		addStaticPoint: "静的ポイントを追加",
		addVideo: "映像を追加",
		adinsertionsettingsEnableesammediapointinser:
			"adInsertionSettings.enableEsamMediaPointInsertion",
		all: "すべて",
		allLegs: "（すべてのコンテナ形式）",
		audioGroupId: "音声グループ ID",
		audioLanguage: "音声言語",
		audioMuxingPin: "音声コンテナ形式の指定",
		audioRenditionsAacDdDd: "音声レンディション(AAC / DD+ / DD)",
		autoRestart: "自動再起動",
		autoShutdown: "自動停止",
		automaticallyRestartWhenTheEncodingHitsAn:
			"エンコーディングがエラーになったときに自動で再起動します。自動復旧させる場合は有効にし、停止した状態で原因を調べる場合は無効にしてください。",
		availabilityStartTime: "配信開始時刻",
		back: "戻る",
		backupSrtInputsFailover: "バックアップ SRT 入力(フェイルオーバー)",
		basics: "基本",
		bitmovinAccount: "Bitmovin アカウント",
		bitmovinAposS: "Bitmovin’s",
		bitmovinDialsYourSourceHost: "Bitmovin から送信元ホストへ接続します",
		bitmovinListensYourEncoderCallsTheEncoder:
			"Bitmovin が接続を待ち受けます。送出側から Bitmovin のエンコーダー IP へ接続します",
		bitmovinOvp: "bitovp",
		bitmovinPullsAnHlsSourceUrl: "Bitmovin が HLS のソース URL を取得します",
		bitrateBps: "ビットレート (bps)",
		blocked: "ブロック",
		browse: "参照…",
		browseABucketAndChooseTheSource:
			"バケットを参照してソースファイルを選んでください。",
		browseStorageFillsCredentialBucketKeyThe:
			"ストレージを参照すると、認証情報 / バケット / オブジェクトのキーが入力されます。素材は実行時にローカルへ一時保存します",
		bucket: "バケット",
		bucketNameManual: "バケット名(手入力)",
		byDefaultAMarkerAppearsInThe:
			"既定では、ブレーク開始前にマーカーがプレイリストへ現れます。AWS MediaTailor はブレークが始まってから初めてマーカーを期待するため、MediaTailor(や同種の広告サーバー)がブレークのタイミングを誤る場合はこれを有効にしてください。",
		bytesReadTimeoutS: "バイト読み取りのタイムアウト (秒)",
		bytesWrittenTimeoutS: "バイト書き込みのタイムアウト (秒)",
		c19WhenAnHlsManifestSetsA:
			"HLS マニフェストが program-date-time の SOURCE を設定する場合、このモードと一致していなければなりません。HLS の PDT ソースが食い違うとエンコーディングが失敗します(どちらか一方だけ設定するか、両方を揃えてください)。空欄 = 送信しません。",
		cacheControl: "Cache-Control",
		campaignAUhd: "campaign-a, uhd",
		cancel: "キャンセル",
		cancelTheJobBeforeDeleting: "削除する前にジョブをキャンセルしてください",
		carrierIsFmp4OnlyTsHasNo:
			"の搬送は fMP4 のみです(TS には emsg ボックスがありません)。DASH も fMP4 が必要です。チャンネルが稼働してからチャンネルページでキューを挿入してください。",
		cbcIv16Bytes: "CBC → IV_16_BYTES",
		channelLayout: "チャンネルレイアウト",
		channelName: "チャンネル名",
		clockSynchronizationMode: "クロック同期モード",
		close: "閉じる",
		cloudRegion: "クラウドリージョン",
		codec: "コーデック",
		commaSeparatedEncodingLabelsTagsThatGroup:
			"カンマ区切り:Bitmovin の統計で結果をまとめる Encoding.labels のタグです。空欄 = なし",
		completeTheRequiredFields: "— 必須項目を入力してください —",
		configuredInSettingsBitmovinAccounts:
			"設定 → Bitmovin アカウントで登録します",
		confirm: "確認",
		container: "コンテナ",
		copyPlanJson: "プラン JSON をコピー",
		create: "作成",
		createChannelImportedPlan: "チャンネルを作成(インポートしたプラン)",
		createFailed: "作成に失敗しました",
		createLiveChannel: "チャンネルを作成",
		creating: "作成しています…",
		credential: "認証情報",
		ctrIv8Bytes: "CTR → IV_8_BYTES",
		curlUnavailable: "cURL は利用できません",
		curlNoEndpoint:
			"{kind} に対応する Bitmovin の単一エンドポイントがありません",
		curlVaultFieldsOmitted:
			"暗号化の作成には保存済みの鍵が必要です。履歴には鍵を含めていないため、cURL は利用できません。",
		curlRoleFieldsOmitted:
			"このコマンドの実行に必要な認証情報は、リクエスト履歴に含まれていません。",
		curlUnresolvedPathParams:
			"{kind} の URL パスパラメーターをすべて解決できませんでした",
		curlNoStepEntry: "ステップの記録がありません",
		dagaaaaaaaaapWdwaa: "/DAgAAAAAAAAAP/wDwAA…",
		dashDvrBudgetC8: "DASH DVR の要素数",
		dashManifest: "DASH マニフェスト",
		dashManifestIntervalS: "DASH マニフェストの間隔 (秒)",
		dashManifestsUpdateTimeoutS: "DASH マニフェスト更新のタイムアウト (秒)",
		dashPlayback: "DASH 再生",
		dashTemplateManifest: "DASH TEMPLATE マニフェスト",
		dashTimelineManifest: "DASH TIMELINE マニフェスト",
		decryptionType: "復号方式",
		default: "(既定)",
		defaultExtXDaterange: "(既定 EXT_X_DATERANGE)",
		defaultSinglePeriod: "(既定 SINGLE_PERIOD)",
		defaultXmlBin: "(既定 XML_BIN)",
		defaultsSinglePeriodXmlBin: "(既定 SINGLE_PERIOD / XML_BIN)",
		delayThresholdS: "遅延しきい値 (秒)",
		delete: "削除",
		deleteThisJob: "このジョブを削除しますか?",
		deleteThisVmafReport: "この VMAF レポートを削除しますか?",
		deleting: "削除しています…",
		disablePreAnnouncing: "開始前の予告タグを出さない（広告開始位置のみ出力）",
		disablePreAnnouncingMoreInformation: "予告タグの設定について",
		discardImport: "インポートを破棄",
		dolbyDigital: "Dolby Digital+",
		dolbyDigital2: "Dolby Digital",
		dynamicRtmpEncoderIpApplication: "動的 (rtmp://<encoder-ip>/<application>)",
		eachInputFileIsOneObjectThe:
			"入力ファイルごとに、ジョブが読み込むオブジェクトの認証情報・バケット・パスを指定します。最初のファイルは主となる映像ソースで、必須です。音声マスター、Dolby サイドカー、字幕は追加の入力ファイルとして登録してください。下のストリームからは登録済みのファイルを参照するため、パスの再入力は不要です。",
		eachMediaSegmentImmutableOnceWritten:
			"各メディアセグメント:書き込み後は不変です",
		embedsAnInaudibleKantarWatermarkInThe:
			"聞こえない Kantar ウォーターマークを音声レンディションに埋め込みます。映像のみのプランには埋め込む対象がないため、プラン検証で拒否されます。エンコーディング単位の設定で、1 エンコーディングにつき 1 つだけ指定できます。複数エンコーディングのラダーでは、同じプラン内のすべてのエンコーディングに同じ設定が適用されます。Kantar サービスのログイン情報とパスワードは「設定 → 認証情報」の「Kantar 音声ウォーターマーク」で暗号化して保存します。プランには認証情報の参照先だけが保存され、ログイン情報自体は含まれません。",
		emptyClStereo: "空欄 = CL_STEREO",
		emptyNoDvrWindowLiveEdgeOnly: "空欄 = DVR ウィンドウなし(ライブエッジのみ)",
		emsg: "emsg",
		enableEsamMediaPointInsertion: "ESAM メディアポイント挿入を有効にする",
		enableEsamMediaPointInsertionInThe:
			"チャンネルを開始する「前」に、ライブウィザードの開始オプションで ESAM メディアポイント挿入を有効にしてください。すでに稼働中のエンコーディングでは有効にできません。マッチ時刻は、シグナルをストリームに合わせ込む時刻です(空欄なら可能な限り早く挿入します)。各シグナルのオフセットは、その時刻に対する相対量を PT10S や -PT1.5S のような ISO 8601 期間で指定します。",
		enableScte35AdMarkers: "SCTE-35 を広告マーカーに反映",
		encoderVersion: "エンコーダーバージョン",
		encodingPlacementAdvanced: "エンコーディングの配置(詳細設定)",
		endpointTakesOnlyAnInfrastructureIdIt:
			"エンドポイントはインフラ ID のみを受け取ります。このエンコーディングを別の Cloud Connect (BYOC) インフラへ移します。これは時刻指定の再スケジュールでは",
		esamMediaPointInsertionMoreInformation:
			"「ESAM メディアポイント挿入」の説明",
		esamPoisScte250: "ESAM / POIS (SCTE-250)",
		eventStreamSignalling: "イベントストリームのシグナリング",
		everySourceBeyondTheImplicitVideoAudio:
			"既定の映像・音声トラック以外のソースをまとめた一覧です。追加の入力トラック、WebVTT 字幕サイドカー、Dolby Atmos / Vision / メタデータ入力を設定します。各ストリームは登録済みの入力ファイルを読み込みます。レンディションや字幕トラックからは、「配置と追加設定」でラベルを指定して参照します。",
		/* Explain restart conditions and their effect on delivery before listing API minimum values. */
		everyTimeoutHasAnApiMinimumOf:
			"入力が途切れた・出力が止まった・エンコーダーが応答しないなどの条件を検知すると、エンコーダーを自動で再起動します。再起動中は配信が中断し、視聴者にはストリームの途切れとして見えます。各タイムアウトの最小値は 30 秒で、それより短い値は切り上げではなく拒否されます。",
		extXDaterange: "#EXT-X-DATERANGE",
		failedToListObjects: "オブジェクト一覧の取得に失敗しました",
		failedToLoadCredentials: "認証情報を読み込めませんでした。",
		failoverDelayThresholdS: "フェイルオーバーの遅延しきい値 (秒)",
		ffmpegLoopFeedersReStreamLoop1:
			"ストレージ上の MP4 を、このチャンネルの入力先へ繰り返し送るフィーダーです。セッションは 1 回限りです。停止後にもう一度送る場合は、新しいセッションを作成してください。",
		ffprobeReturnedNoRecognizableFormatOrStream:
			"ffprobe が認識可能なフォーマット / ストリーム情報を返しませんでした。生の出力を下に示します。",
		ffprobeStreams: "ffprobe のストリーム",
		firstConnectTimeoutMin: "初回接続のタイムアウト (分)",
		fixValidationErrorsToCompile:
			"操作一覧を生成するには検証エラーを解消してください。",
		fmp4InitMp4ImmutableForTheLife:
			"fMP4 の init.mp4:チャンネルの存続期間中は不変です",
		framesWrittenTimeoutS: "フレーム書き込みのタイムアウト (秒)",
		gateForInsertingEsamMediaPointsWhile:
			"チャンネル稼働中に ESAM メディアポイントを挿入するための設定です。エンコーダーが SCTE-35 データストリームを少なくとも 1 つ保持し、POIS からの指示によるメディアポイントを適用できるようにします。無効の場合、上の ESAM 設定ではシグナルの報告だけを行います。",
		generateCreatesOneAssignUsesAnAccount:
			"GENERATE は新規に生成し、ASSIGN はアカウントの StreamKey ID を使います",
		generatesDefaultVodManifestsOverThisChannel:
			"このチャンネルの録画に対して既定の VOD マニフェストを生成し、チャンネルが使用中の出力先の隣に書き込みます。",
		guardAudioRenditionsWithAudiostreamcountGt0:
			"入力に音声ストリームがある場合だけ音声を出力する（AUDIOSTREAMCOUNT > 0）",
		guiFirstOnlineVideoPlatformExposingThe:
			"Bitmovin Encoding API の全機能への対応を目指す GUI アプリケーション",
		heightP: "高さ (p)",
		hideImport: "インポートを隠す",
		hint: "ヒント",
		hlsDvrBudgetC8: "HLS DVR の要素数",
		hlsManifest: "HLS マニフェスト",
		hlsManifestIntervalIsDeliberatelyAbsentThe:
			"HLS マニフェストの間隔は意図的にありません。Bitmovin API が未使用と明記しています(メディアプレイリストが変わるたびにマスタープレイリストは再アップロードされます)。",
		hlsManifestsUpdateTimeoutS: "HLS マニフェスト更新のタイムアウト (秒)",
		hlsMediaEntryWritesAnExtX:
			"HLS メディアエントリ:このレンディション用の EXT-X-MEDIA 行を書き出します。グループ ID が音声バリアントを束ね、名前がプレイヤーに表示されるラベル、URI がメディアプレイリストです。音声グループごとにバリアントを増やす場合(dolby プリセット)は音声レンディションごとに必須で、それ以外では指定不要です。",
		hlsMultiVariantPlaylist: "HLS マルチバリアントプレイリスト",
		hlsPlayback: "HLS 再生",
		hlsPull: "HLS プル",
		hlsVariantPlaylist: "HLS バリアントプレイリスト",
		host: "ホスト",
		howMuchOfTheExistingDvrWindow:
			"既存の DVR ウィンドウのうち、リセット後に残す量",
		howOftenTheTagRepeats: "タグを繰り返す間隔",
		identifiesThisEncoderToThePoisScte:
			"このエンコーダーを POIS に識別させます (SCTE-250 AcquisitionPointIdentity)",
		importPlanJson: "プラン JSON をインポート…",
		importedPlanActiveTheFormIsBypassed:
			"インポートしたプランが有効です。フォームは使われず、JSON がそのまま送信されます。",
		incomplete: "不完全",
		/* Explain that automatic shutdown can precede the scheduled end and affect charges. */
		independentOfAutoRestartARestartDoes:
			"条件を満たすとチャンネルを自動で停止します: 入力が一定時間途切れた、合計稼働時間が上限に達した、最初の接続が一定時間なかった。予定している番組終了より前に停止することがあり、停止が完了するまでが課金対象です。自動再起動とは独立しており、再起動してもこれらのタイマーはリセットされません。",
		infrastructureAdvanced: "インフラ(詳細設定)",
		infrastructureId: "インフラ ID",
		infrastructureRegion: "インフラのリージョン",
		ingestPointsExactlyOneModeTheSdk:
			"Ingest ポイント(混在できないため、モードは 1 つだけです)",
		initSegment: "初期化セグメント",
		injectedIntoBitmovinAccountidTheOneException:
			"選択したアカウントを bitmovin.accountId に設定します。インポート内容をそのまま送信する原則の唯一の例外です",
		input: "入力",
		inputIdOrPasteOneFromAnother:
			"入力 ID(他組織のものを貼り付けても構いません)",
		inputKind: "入力方式",
		inputName: "入力名",
		insertExtXProgramDateTimeTags: "EXT-X-PROGRAM-DATE-TIME タグを挿入する",
		intervalSeconds: "間隔 (秒)",
		intervalSegments: "間隔(セグメント数)",
		job: "ジョブ",
		k128Aes128: "128 (AES-128)",
		k1Low: "1% low",
		k1LowMoreInformation: "「1% low」の説明",
		k256Aes256: "256 (AES-256)",
		k30sUnsetApiDefaultNeverSendsAn:
			"間隔は 30 秒以上で指定します。空欄では API の既定値を使います。「再アップロードしない」を選ぶと再アップロードを無効にします。",
		keyLength: "キー長",
		labels: "ラベル",
		ladder: "ラダー",
		latencyMs: "レイテンシ (ms)",
		leaveEveryBoxClearToSendThe:
			"すべてのチェックを外すと既定のセットが送信されます。特定のタグを必要とするプレイヤーやパッケージャがある場合にだけ追加してください。不要な環境では無害に無視されます。",
		lettersOnlyAZAZ3: "英字のみ (a–z, A–Z)、3〜20 文字:^[a-zA-Z]{3,20}$",
		streamKeyManagedByStaticPoint:
			"静的 ingest point の設定(GENERATE / ASSIGN)で決まります。開始リクエスト用のキーは自動で埋めます。",
		listenerBitmovinListensOrCallerBitmovinDials:
			"リスナー(Bitmovin が待ち受け)またはコーラー(Bitmovin が送信元に発信)",
		listenerPort: "リスナーポート",
		listingUnavailableTypeBelow: "一覧を取得できません。下に入力してください",
		noBucketsListedTypeBelow:
			"一覧の取得は成功しましたが、バケットは 0 件でした。バケットがないか、このキーでは一覧を参照できません。バケット名を直接入力してください。",
		liveChannelPlanJson: "ライブチャンネルのプラン JSON",
		liveEdgeOffsetS: "ライブエッジのオフセット (秒)",
		liveEncodingMode: "ライブエンコーディングモード",
		livePresets: "ライブプリセット",
		loadInWizard: "ウィザードに読み込む",
		loadPlan: "プランを読み込む",
		loadingYourPresets: "プリセットを読み込んでいます…",
		localTimeSentAsUtc: "ローカル時刻。UTC で送信されます",
		localTimeSentAsUtcBlankInserts:
			"ローカル時刻。UTC で送信されます。空欄なら可能な限り早く挿入します",
		locationPresets: "保存先プリセット:",
		loopOffsetConfidenceDrift: "ループオフセット · 信頼度 · ドリフト",
		manifestName: "マニフェスト名",
		manifests: "マニフェスト",
		maxAcceptedTransmissionLatencyBothPartiesMax:
			"許容する最大伝送レイテンシ:双方の最大値のうち大きい方が採用されます",
		maximumOverallStreamDuration: "ストリーム全体の最大長",
		meanVmafVsBitrate: "平均 VMAF 対ビットレート",
		meanVmafVsBitrateOneCurvePer:
			"平均 VMAF 対ビットレート · レポートごとに 1 本の曲線",
		mediaSegment: "メディアセグメント",
		millisecondsAddedToTheStreamtimePtsOf:
			"送出シグナルの StreamTime/PTS に加算するミリ秒:負の値はシグナルを前倒しします",
		min: "最小",
		minBitrateBps: "最小ビットレート (bps)",
		minMoreInformation: "「最小」の説明",
		minimumUpdatePeriodMs: "最小更新間隔 (ms)",
		mode: "モード",
		moreInformation: "この項目の説明",
		mostRecentOutputSegmentsToAlign10:
			"位置合わせに使う直近の出力セグメント (10〜600 秒)",
		moveFailed: "移動に失敗しました",
		movflagsFaststart: "-movflags +faststart",
		mpdWrittenForSegmenttemplateRepresentations:
			"SegmentTemplate 表現向けに書き出される MPD",
		mpdWrittenForSegmenttimelineRepresentations:
			"SegmentTimeline 表現向けに書き出される MPD",
		multipleIngestPointsWithAutomaticFailover:
			"自動フェイルオーバー付きの複数 Ingest ポイント",
		mustMatchTheVaultedPassphrase12816:
			"認証情報に保存したパスフレーズと一致させてください（AES-128 は16文字、AES-256 は32文字）。",
		muxingInitFileIntervalS: "muxing 初期化ファイルの間隔 (秒)",
		myPresets: "マイプリセット",
		namedBucketPrefixShortcutsOfferedAsOne:
			"の保存ができます。バケットとプレフィックスの組み合わせに名前を付けたショートカットで、VOD ウィザードの「ストレージを参照…」でワンクリックの選択肢として表示されます。",
		navigateToTheDestinationPrefixThenUse:
			"宛先のプレフィックスまで移動し、それを出力のベースとして使用してください。",
		neverReUploadNull: "再アップロードしない",
		newLiveChannel: "ライブチャンネルを作成",
		next: "次へ",
		noBackupsTheSingleSrtConnectionIs:
			"バックアップなし:単一の SRT 接続が唯一のソースです。",
		noPassphrase: "パスフレーズなし",
		noVideoRenditionsAudioOnlyChannelsAre:
			"映像レンディションがありません。音声のみのチャンネルは例外的です。再生のために映像の段を少なくとも 1 つ追加してください。",
		none: "なし",
		none2: "(なし)",
		not: "ありません",
		oncePerPlaylistWritesOneTagPer:
			"ONCE_PER_PLAYLIST はプレイリストごとに 1 つのタグを書き、*_INTERVAL のモードは繰り返します",
		onlyValidWhenNoCodecConfigSets:
			"どのコーデック設定もエンコーディングモードを指定していないときのみ有効です",
		open: "開く",
		operations: "操作",
		optionalEmptyTheAccountDefaultResolveBy:
			"アカウントに RTMP 入力が1件だけある場合は空欄にできます。複数ある場合は使う入力の ID を入力します。",
		optionalStreamPathId: "ストリームのパス / ID(任意)",
		optionalZoneRegionTagSentWithEvery:
			"すべてのシグナルに付与するゾーン / リージョンのタグ(任意)",
		orTypeBucket: "またはバケットを入力",
		outOfBandAdSignalingTheEncoder:
			"メディアとは別の通信で広告情報を通知します。エンコーダーは検出したすべての SCTE-35 メッセージを POIS に報告し、その応答を適用します。POIS の Basic 認証には、POIS_ENDPOINT 認証情報の ID を指定します。「設定 → 認証情報」で管理してください。ユーザー名とパスワードはプランに含まれず、開始時に取得されます。稼働中にメディアポイントを挿入するには、下の広告挿入設定も有効にしてください。",
		outputCredential: "出力の認証情報",
		outputFolder: "出力フォルダー",
		outputsScte35MarkersSoAnInserted:
			"挿入したキューが下流で見えるように SCTE-35 マーカーを出力します。HLS は fMP4 と TS の両方で動作します。",
		overview: "概要",
		p1MoreInformation: "「p1」の説明",
		passphraseCredential: "パスフレーズの認証情報",
		pasteALivechannelplanEGALive:
			"LiveChannelPlan を貼り付けてください。そのまま送信されます",
		path: "パス",
		pdtSource: "PDT のソース",
		perArtifact: "アーティファクト単位",
		perRenditionMediaPlaylistsRefreshedEverySegm:
			"レンディションごとのメディアプレイリスト:ライブではセグメントごとに更新されます",
		periodOption: "Period のオプション",
		pickALivePresetTheValidatorWarns:
			"LIVE_* のプリセットを選んでください。VOD プリセットには検証で警告が出ます",
		pickAnInputObject: "入力オブジェクトを選択",
		pickAnOutputPrefix: "出力プレフィックスを選択",
		pickOneOfThisProviderSInfrastructures:
			"このプロバイダーのインフラから選ぶか、他組織の ID を貼り付けてください。",
		pickOrTypeABucket: "バケットを選択するか入力してください。",
		pinOneFamilyWhenRenditionsCarryFmp4:
			"レンディションが FMP4 と TS の両方で出力される場合に、参照する形式を指定します",
		pinThisEncodingOntoACloudConnect:
			"このエンコーディングを Cloud Connect (BYOC) のインフラに固定します。Cloud Connect アカウントは 設定 → インフラ で管理します。2 つのフィールドは必ず両方指定してください。ここでのリージョンはインフラ「内部」のリージョンで、エンコーディング自身のクラウドリージョンは自動的に EXTERNAL に切り替わります(Cloud Connect では Bitmovin が要求します)。",
		pinThisEncodingOntoACloudConnect2:
			"このエンコーディングを Cloud Connect (BYOC) のインフラに固定します。Cloud Connect アカウントは 設定 → インフラ で管理します。2 つのフィールドは必ず両方指定してください。ここでのリージョンはインフラ「内部」のリージョンで、チャンネル自身のクラウドリージョンは自動的に EXTERNAL に切り替わります(Cloud Connect では Bitmovin が要求します)。",
		pinnedEncoderVersion: "固定するエンコーダーバージョン",
		pinnedVersion: "バージョンを固定…",
		pinnedVersionEG22660: "固定バージョン(例: 2.266.0)",
		placementMode: "配置モード",
		planJson: "プラン JSON",
		planLevelFilterResourcesAttachThemPer:
			"プラン共通のフィルター設定です。レンディションごとに「配置と追加設定」で適用してください。",
		playerFailedToLoad: "プレイヤーの読み込みに失敗しました",
		playlistTagsAreWrittenAtTheManifest:
			"のプレイリストタグはマニフェストレベルで書き出されます。セグメント内の",
		poisCredentialId: "POIS 認証情報（任意）",
		poisEndpoint: "POIS エンドポイント",
		poisEndpointVaultCredentialUsernamePasswordI:
			"認証が必要な場合は、接続先のユーザー名とパスワードを登録した認証情報を選びます。",
		port: "ポート",
		prefixBreadcrumb: "プレフィックスのパンくず",
		preset: "プリセット",
		programDateTimeSettings: "Program-date-time の設定",
		psnrDb: "PSNR (dB)",
		psnrDb2: "PSNR dB",
		psnrMeanMoreInformation: "「PSNR 平均」の説明",
		publicMaxAge0NoCache: "public, max-age=0, no-cache",
		rawRequest: "リクエスト",
		rawResponse: "レスポンス",
		rawSnapshots: "リクエスト/レスポンス(raw)",
		rawSnapshotsLabel:
			"ステップ {step} — 保存済みの要求・応答（秘密値は除去済み）",
		reUploadSettings: "再アップロードの設定",
		redundantRtmp: "冗長 RTMP",
		refs: "参照",
		relativeToTheChannelSOutputEmpty:
			"チャンネルの出力からの相対パス。空欄 = 収録先のフォルダーそのもの。Bitmovin は default マニフェストが列挙する全 muxing の上位に置かれることを要求するため、指定できるのはそのフォルダーかその親だけです。",
		remove: "削除",
		representationType: "Representation 種別",
		reprioritizeFailed: "優先度の変更に失敗しました",
		requiredForImageContentTruncatesLoopsMovies:
			"画像コンテンツでは必須。動画では切り詰め / ループします",
		requiredForLiveFixedLaddersOnly: "ライブでは必須:固定ラダーのみ",
		reschedule: "reschedule",
		reservedInSettingsInfrastructureConsumedWhen:
			"設定 → インフラ で予約し、エンコーディングの作成時に消費されます。すでに USED の IP を使うとエンコーディングは ERROR になります",
		resourceId: "リソース ID",
		resources: "リソース",
		responseUnavailableStepRanButNoResponse:
			"レスポンスがありません(ステップは実行されましたが、レスポンスが記録されていません)",
		restartIfDashManifestsStopUpdatingFor:
			"DASH マニフェストがこの時間だけ更新されなくなったら再起動します(最小 30 秒)。DASH が主要な出力の場合に設定してください。",
		restartIfHlsManifestsStopUpdatingFor:
			"HLS マニフェストがこの時間だけ更新されなくなったら再起動します(最小 30 秒)。HLS が主要な配信経路で、プレイリストの停止が問題になる場合に設定してください。",
		restartIfNoDataAtAllIs:
			"データがまったく書き込まれない状態がこの時間続いたら再起動します（最小 30 秒）。出力全体の停止を検知するための監視です。",
		restartIfNoFramesAreEncodedFor:
			"フレームがこの時間エンコードされなかったら再起動します（最小 30 秒）。コンテナ出力より前のデコードやエンコード処理の停止を検知します。",
		restartIfNoSegmentsAreWrittenFor:
			"セグメントがこの時間だけ書き込まれなかったら再起動します(最小 30 秒)。セグメント出力に対する最も直接的な「出力停止」監視です。",
		restartOnEncoderError: "エンコーダーエラー時に再起動する",
		restartOnEncoderErrorMoreInformation:
			"「エンコーダーエラー時に再起動する」の説明",
		review: "確認",
		reviewThePlanOnTheRightThe:
			"プランのプレビューを確認してください。操作一覧には、起動準備で作成するリソースが処理順に表示されます。チャンネルを作成すると起動準備が始まり、その後はチャンネルの開始・停止操作を使います。",
		rtmp: "RTMP",
		rtmpEncoderIpLive: "rtmp://<encoder-ip>/live",
		rtmpInputId: "RTMP 入力 ID",
		running: "稼働中",
		s3AzureBlobSftpLiveSegmentsAnd:
			"ライブのセグメントとマニフェストの出力先です",
		sameForAudioLegs: "音声のコンテナ出力も同様に選択します",
		samplePresets: "サンプルプリセット",
		sampleRateHz: "サンプリング周波数 (Hz)",
		scheduleExpression: "スケジュール式",
		schemaDefaultVodWarns: "既定値（VOD_HIGH_QUALITY）",
		sdkPassthroughEGAes128: "Bitmovin API にそのまま渡します(例: AES_128)",
		searchPresets: "プリセットを検索",
		searchTitleDescriptionFamily: "タイトル・説明・ファミリーを検索…",
		secondsWithoutSignalBeforeSwitchingIngestPoi:
			"Ingest ポイントを切り替えるまでの無信号秒数",
		secondsWithoutSignalBeforeSwitchingToA:
			"バックアップへ切り替えるまでの無信号秒数",
		segmentLengthS: "セグメント長 (秒)",
		segmentsWrittenTimeoutS: "セグメント書き込みのタイムアウト (秒)",
		segmenttemplateVsSegmenttimeline:
			"SegmentTemplate と SegmentTimeline の比較",
		selectABitmovinAccountInStep1:
			"基本で Bitmovin アカウントを選択してください。",
		selectAccount: "アカウントを選択…",
		selectBucket: "バケットを選択…",
		selectCredential: "認証情報を選択…",
		// Owner request 2026-08-19: register a credential without abandoning
		// a half-filled wizard. The copy says NEW TAB because the form's
		// state does not survive a route change.
		addCredentialNewTab: "認証情報を追加（新しいタブで開きます）",
		sharedByEveryMuxingFeedsTheC8:
			"すべてのコンテナ出力で共有されます。DVR の要素数に影響します",
		shiftAppliedToTheWindowStart: "ウィンドウ開始位置に適用するシフト量",
		showingTheFirst500InputsOnlyPaste:
			"先頭 500 件の入力のみ表示しています。一覧にない場合は ID を貼り付けてください。",
		shutDownAfterNoInputBytesFor:
			"入力バイトがこの時間途絶えたらシャットダウンします",
		shutDownIfNoEncoderEverConnects:
			"エンコーダーが一度も接続しない場合はシャットダウンします",
		signalProcessingUrlTheEncoderPostsA:
			"シグナル処理の URL:エンコーダーが SCTE-35 メッセージを検出するたびに SignalProcessingEvent を POST します",
		signalingDeliveryAdvanced: "シグナリングと配信(詳細設定)",
		singlePeriodKeepsOneContinuousPeriodMulti:
			"SINGLE_PERIOD は連続した 1 つの period を保ち、MULTI_PERIOD はキューごとに新しい period を分けます(一部の広告サーバーが必要としますが、プレイヤーには負担です)",
		sourceHost: "送信元ホスト",
		sourcePort: "送信元ポート",
		sourceUrl: "ソース URL",
		srt: "SRT",
		srtIsCallerOnlyTheFeederDials:
			"SRT はコーラー専用です:フィーダーが Bitmovin のリスナーに発信します",
		srtListenerPortsAreRestrictedTo2088:
			"SRT の LISTENER ポートは 2088〜2091 に限定されています(Bitmovin の制約)",
		start: "開始",
		starting: "開始しています…",
		staticIpId: "静的 IP の ID",
		staticRtmpsIngest: "静的 ({url})",
		stitchOrderedSourceInputStreamsIntoOne:
			"並べた順にソース入力ストリームを 1 つへ連結します。ちょうど 1 つのソースをメインに指定してください(スケーリング・アスペクト比・FPS・サンプリングレートの基準になります)。レンディションは「配置と追加設定」で選択して結果を読み込みます。",
		stop: "停止",
		stream: "ストリーム",
		streamKey: "ストリームキー",
		streamKeyConfig: "ストリームキーの設定",
		streamTimeoutMin: "ストリームのタイムアウト (分)",
		streamkeyId: "StreamKey ID",
		suggestedFromTheChannelEditable:
			"チャンネルから推測した値です(編集できます)",
		suggestedPresentationDelayMs: "推奨提示遅延 (ms)",
		systemClockTheEncoderClockEmbeddedTimestamps:
			"SYSTEM_CLOCK = エンコーダーのクロック、EMBEDDED = Ingest に含まれるタイムスタンプ",
		theBitmovinInputResourceHoldingTheFile:
			"そのファイルを保持している Bitmovin の入力リソースです。選択するか、ID を貼り付けてください",
		theChannelNameIsAppendedAutomaticallyOutputs:
			"チャンネル名から URL 向けのフォルダー名を生成します。その直下にマニフェストを配置し、映像は video/{heightToken}p、音声は audio/{bitrateToken} に保存します。",
		theMasterM3u8UsuallyShortLivedRendition:
			"マスター .m3u8:通常は短命です(レンディション一覧が変わりうるため)",
		thisReportFinishedWithNoRenditionResults:
			"このレポートはレンディションの結果なしで完了しました。",
		thisSessionOnlyMediaPointsAreNot:
			"(このセッションのみ。メディアポイントはステップログに記録されません。履歴は API 監査ログを参照してください)",
		timeshiftDvrWindowS: "タイムシフト / DVR ウィンドウ (秒)",
		trimASourceInputStreamToA:
			"ソース入力ストリームを部分区間に切り出します(開始リクエストの trimming とは独立した、現行の入力ストリーム方式です)。レンディションは「配置と追加設定」で選択してクリップ結果を読み込みます。",
		ts: "TS",
		tsHlsOnlyAacOnly: "TS の HLS では AAC-LC または HE-AAC 音声を選べます。",
		tsHlsOnlyH264Only: "TS = HLS 専用、H264 専用",
		type: "種類",
		unsetApiDefaultsToTheSegmentDuration:
			"未設定 = API はセグメント長を既定値とします",
		unsetNotWrittenToTheMpd: "未設定 = MPD に書き出しません",
		searchInputsByName: "入力を名前で検索",
		search: "検索",
		prewarmedPoolIds: "プリウォームプール id(このプランのみ)",
		perPlanPoolPinningHint:
			"このエンコーディングをプリウォームプールに固定します — 空のままならアカウント既定が適用されます",
		couldNotListInfrastructures:
			"インフラストラクチャの一覧を取得できませんでした",
		infrastructureFamiliesSkipped:
			"一部のファミリを一覧できませんでした({families})— 該当する場合は id を貼り付けてください",
		noInfrastructuresInAccount:
			"このアカウントに Cloud Connect インフラストラクチャはありません",
		infrastructuresInAccount: "このアカウントのインフラストラクチャ",
		infrastructureIdCopyLabel: "インフラストラクチャ id",
		couldNotListStaticIps: "静的 IP の一覧を取得できませんでした",
		noStaticIpsInAccount: "このアカウントに予約済みの静的 IP はありません",
		staticIpsTruncated:
			"{total} 件中 {shown} 件を表示しています — 一覧にない場合は id を貼り付けてください",
		staticIpsInAccount: "このアカウントの静的 IP",
		staticIpIdCopyLabel: "静的 IP id",
		useCurrentPrefix: "現在のプレフィックスを使う",
		useTheUseAsInputActionOn:
			"ファイル行の「入力として使う」操作を使ってください。",
		usesTheAccountSDefaultRtmpInput:
			"アカウントの入力一覧から、既定の RTMP 入力を自動で選びます。RTMP 入力がない場合や複数ある場合は、推測では選ばず、起動準備をエラーで停止します。",
		usingAPastedIdNotInThe:
			"貼り付けた ID を使用しています。上の一覧にはありません。",
		validateAmpLoad: "検証して読み込む",
		validateSaveAmpCompare: "検証・保存して比較",
		vaultSrtPassphraseRefResolvedAtSpawn:
			"保存済みの SRT_PASSPHRASE 認証情報を参照します。パスフレーズは起動時に取得し、プランには保存しません",
		vaultSrtPassphraseRefThePassphraseItself:
			"保存済みの SRT_PASSPHRASE 認証情報を参照します。パスフレーズ自体はプランに含まれません",
		vaultZixiRefPasswordAndOrDecryption:
			"保存済みの ZIXI 認証情報（パスワードと復号キーのいずれか、または両方）を指定します。必須項目です",
		videoMuxingPin: "映像コンテナ形式の指定",
		videoRenditionsH264H265: "映像レンディション(H264 / H265)",
		vmafLab: "VMAF ラボ",
		vmafLab2: "← VMAF ラボ",
		vodPresetsLivePresetVodWarning:
			"VOD プリセット(LIVE_PRESET_VOD の警告あり)",
		waitForTheReportToFinishBefore:
			"削除する前にレポートの完了を待ってください",
		whenBothAreSetMismatchedModesFail:
			"と一致していなければなりません。両方を設定した場合、モードが食い違うとエンコーディングは失敗します。",
		whereScte35MarkersAreReadFrom: "SCTE-35 マーカーの読み取り元",
		whereThePdtWallClockComesFrom:
			"PDT の実時刻の取得元と書き出し頻度です。ここで指定したソースは、開始リクエストの広告挿入",
		wizardSteps: "ウィザードのステップ",
		xmlBinCarriesTheBinarySpliceInfo:
			"XML_BIN はバイナリの splice info を Signal.Binary として搬送し、XML は解析済みの SCTE-35 を XML 要素として書き出します",
		zixi: "Zixi",
		zixiBroadcasterPull: "Zixi ブロードキャスタから取得",
		zixiCredential: "Zixi の認証情報",
		zixiFeederExampleCom: "zixi-feeder.example.com",
		zoneIdentity: "ゾーン識別子",
	},
	origin: {
		/* Name the output-side observation directly instead of exposing internal observer terminology. */
		title: "出力モニタリング",
		explainer:
			"出力先のメディアプレイリストを直接読み取った結果です。エンコーダーからの状態報告とは別に確認しています。",
		lastFetch: "取得 {at}",
		noneYet:
			"出力モニタリングはまだ始まっていません — チャンネルが稼働中になってから数秒以内に始まります。",
		unavailable:
			"出力の状態を確認できません。出力先の設定とアクセス権を確認してください。",
		summaryUnavailable: "配信先の直接確認不可",
		awaiting: "セグメント待ち",
		playlistReadLimitReached:
			"一部の HLS を完全に確認できません（取得上限 256 KiB）",
		playlistReadLimitHelp:
			"前回の確認で、一部のプレイリストが読み取り上限に達しました。全体を読み取れず、更新が続いているかを確認できていません。この結果では、出力の停止や ENDLIST の有無を判定しません。マニフェストのサイズと DVR 設定を確認してください。Push 通知や定期取得（Poll）とは別の確認結果です。",
		stale: "停滞",
		advancing: "進行中",
		edgeDelay: "エッジ遅延 {s} 秒",
	},
	startup: {
		reSaveForAccount:
			"Bitmovin アカウントが未設定です。プローブを実行するアカウントを選択し、この出力先を保存し直してください",
		runsUnder: "{account} で実行",
		account: "Bitmovin アカウント",
		pickAccount: "アカウントを選択…",
		title: "起動時間",
		explainer:
			"各リージョンで、開始から RUNNING までにかかった時間です。この環境で実行したチャンネルの起動時間を計測しています。キュー時間は、Bitmovin がエンコーダーを割り当てるまでの時間で、エンコード設定の作成にかかった時間とは分けて表示します。",
		window: "期間",
		windowDays: "直近 {days} 日",
		loadFailed: "起動プロファイルを読み込めませんでした。",
		empty: "サンプルはまだありません — 最初のチャンネル起動後に表示されます。",
		region: "リージョン",
		source: "ソース",
		failures: "失敗",
		censored: "打ち切り",
		max: "最大",
		sourceChannel: "チャンネル",
		sourceProbe: "プローブ",
		smallNNote:
			"サンプル数が20未満の行では、P50/P90（中央値／90パーセンタイル）の代わりに最大値と件数を表示します。",
		probeDestination: "プローブ出力先",
		probeDestinationExplainer:
			"起動プローブは、ここで指定した専用の出力先だけに書き込みます。通常の配信先を自動で流用することはありません。検証後に出力を削除するため、保存時に検証用オブジェクトを使って削除権限も確認します。一覧の取得権限だけでは利用できません。",
		abandonAfter: "{minutes} 分で打ち切り",
		noDestinationYet: "プローブ出力先はまだ指定されていません。",
		credential: "認証情報",
		pickCredential: "認証情報を選択…",
		bucket: "バケット",
		prefix: "プレフィックス",
		prefixHint: "8 文字以上 — 短いものは拒否されます",
		abandonDeadline: "打ち切り期限（分）",
		verifyingDelete: "削除権限を検証中…",
		saveDestination: "検証して保存",
		designationFailed: "プローブ出力先を保存できませんでした。",
		deleteVerified: "削除権限を検証し保存しました。",
		runProbes: "起動プローブを実行",
		runProbesExplainer:
			"各プローブは対象リージョンで実際に最小構成のライブエンコーダーを起動し、RUNNING までの時間を測って停止し、出力を削除します。プローブは課金されます。直列に実行され、結果は 1 レンディション構成での計測値です。",
		probeCount: "本数",
		worstCaseLine:
			"最悪ケース: 全プローブが打ち切り期限まで達した場合、{count} 本 × 最大 {perProbe} 分(打ち切り期限+停止待ち)= 計 {minutes} 分のエンコーダー時間が課金されます。",
		acknowledgeWorstCase: "上記の最悪ケースの費用を了承します。",
		launchProbes: "プローブを開始",
		destinationFirst: "先に出力先を指定してください。",
		launchFailed: "起動プローブの実行を登録できませんでした。",
		probesEnqueued:
			"起動プローブの実行を登録しました。計測結果を取得すると、上の表に反映されます。",
		probeList: "プローブ",
		noProbesYet: "プローブはまだ実行されていません。",
		strandedProbe:
			"停止を確認できていません。詳細を開いて停止を再試行してください。確認できるまでデータのリセットは行えません。",
		openProbe: "開く",
	},
	runs: {
		loadFailed: "チャンネルの実行履歴を読み込めませんでした。",
		loading: "配信履歴を読み込み中…",
		empty: "配信はまだありません — このチャンネルは一度も開始されていません。",
		seq: "配信 #{n}",
		window: "{from} → {to}",
		queueSeconds: "キュー {s} 秒",
		heading: "配信履歴",
	},
	uiX: {
		matchCountOne: "一致 {count} 件",
		matchCountOther: "一致 {count} 件",
		opPayloadLabel: "ステップ {step} — 操作の詳細",
		opsListFailed: "操作一覧を読み込めませんでした。",
		opsListLabel: "{name} — 操作一覧",
		scanningThePrefix: "プレフィックス内を確認しています…",
		downsampledExportFull:
			"表示用に間引いています · 全 {frames} フレームの系列はエクスポートしてください",
		perFrameVmaf: "フレームごとの VMAF",
		addOrCheckCredentials: "設定 → 認証情報で追加または確認してください。",
		cacheControlHint:
			"ヘッダーをアップロード時に書き込みます。S3 / GCS / Azure の出力でのみ有効で、他のプロバイダーは無視します(プラン検証が警告します)。空欄 = プロバイダーの既定値。",
		couldNotStartNewRun: "新しい実行を開始できませんでした",
		enterTheBucketName: "— バケット名を入力してください:",
		failedToLoadDnsMappings: "DNS マッピングを読み込めませんでした",
		failedToLoadRegisteredContent: "登録済みコンテンツを読み込めませんでした",
		failedToLoadSchedule: "スケジュールを読み込めませんでした",
		heartbeatHistoryHint:
			"直近 {minutes} 分のパケット増分です。点は入力状態の変化を示します。",
		heartbeatHistoryRunHint:
			"この配信のパケット増分です。点は入力状態の変化を示します。",
		logTailAutoRefreshing: "、自動更新中",
		logTailShowing: "(直近 {count} 行、機密をマスク済み{suffix})",
		loopBoundariesShowing:
			"(直近 {shown} 件 / 全 {total} 件:実時刻とソースのストリーム時刻の対応。VMAF の位置合わせに使用します)",
		thisJobIsUnchanged: "このジョブは変更されていません。",
		vmafOnlyManifestsNote:
			"「VMAF のみ」が有効です（エンコーディングオプション → 品質管理）。映像ごとの QC ミラーファイル（通常は MP4、VP9 は WebM）だけを生成し、HLS/DASH のコンテナとマニフェストは生成しません。配信用のマニフェストを設定するには「VMAF のみ」を無効にしてください。",
		vmafOnlyPackagingNote:
			"「VMAF のみ」が有効です（エンコーディングオプション → 品質管理）。映像ごとの QC ミラーファイル（通常は MP4、VP9 は WebM）だけを出力し、配信用のコンテナ・サムネイル・スプライトは生成しません。これらを設定するには「VMAF のみ」を無効にしてください。",
		pickTwoReportsTail:
			"を開き、レポートを 2 つ以上選択して「{label}」を選んでください。",
		libvmafModelTooltip:
			"比較するレポートでは同じモデルを使用してください。通常は標準視聴条件（推奨）を選択します。",
		dashRepushTooltip:
			"DASH マニフェストを再送信する間隔です(最小 30 秒、「なし」は明示的な null で無効化)。再検証しないキャッシュの背後で MPD を一定間隔で更新させる必要がある場合に設定します。",
		encodingsHoldingAKey:
			"キーを保持しているエンコーディングと、このアプリのライブチャンネル",
		initRepushTooltip:
			"fMP4 の初期化セグメントを再アップロードする間隔です(最小 30 秒、または「なし」)。配信中に init ファイルを失う・壊す可能性のあるオリジン / CDN からの復旧用に設定します。",
		inputIdNoun: "入力 ID",
		inputsInThisAccount: "このアカウントの入力",
		jobOutputPathHint:
			"ジョブ名は自動的に付加されます。出力は <フォルダー>/<ジョブ名> の下に置かれます(映像は video/{heightToken}p、音声は audio/{bitrateToken})。",
		noInputsInAccount:
			"この Bitmovin アカウントには入力がありません。まず作成する(またはエンコーディングを実行する)か、下に ID を貼り付けてください。",
		objectPath: "オブジェクトパス",
		outputFolderLabel: "出力フォルダー",
		outputStep: "出力",
		restartOnFixedSchedule:
			"決まったスケジュール(Unix crontab)で再起動します。24/7 チャンネルの計画メンテナンス用で、障害とは連動しません。",
		shutDownNeverConnects:
			"開始後、この時間内に入力が一度も接続されなければ自動停止します。入力待ちのままになったチャンネルを停止するための設定です。",
		shutDownNoInput:
			"この時間入力が来なければ自動停止します。入力切断後に不要な稼働を続けないための設定です。",
		shutDownTotalRuntime:
			"入力の有無にかかわらず、この合計稼働時間で自動停止します。長さが決まっているイベントの稼働時間を制限するための設定です。",
		defaultEn: '既定 "en"',
		defaultEnglishSample: '既定 "english - sample"',
		defaultStreamIsm: '既定 "stream.ism"',
		defaultStreamIsmc: '既定 "stream.ismc"',
		defaultSubtitle: '既定 "SUBTITLE"',
		defaultSubtitlesEnM3u8: '既定 "subtitles_en.m3u8"',
		emptyAudio: '空欄 = "audio"',
		emptyEnLang: '空欄 = "en"',
		emptyHlsInput: '空欄 = "HLS Input"',
		emptyRedundantRtmpInput: '空欄 = "Redundant RTMP Input"',
		emptySrtInput: '空欄 = "SRT Input"',
		dvrBudgetTooltip:
			"Live DVR/タイムシフトのマニフェストには、まだ取得できる全セグメントが記載されます。Bitmovin が保持できる要素数は合計約54,000です。独立したプレイリストやセグメント化されたDASH表現ごとに（timeshift ÷ セグメント長）個のセグメントが加わります。ウィンドウが長い、セグメントが短い、セグメント一覧が多いほど要素数が増えます。大きなマニフェストは更新に時間がかかるため、ウィンドウは約3時間（10,800秒）以内を推奨します。このゲージは上限の約80%を超えると警告しますが、入力値を自動で切り詰めることはありません。",
		liveEdgeOffsetTooltip:
			"プレイヤーが最新セグメントからどれだけ後ろで再生を始めるか。推奨は ~10–12 秒(セグメント約 2–3 個分 — Bitmovin のリファレンスサンプルは 10–12 を使用)。大きいほど遅延は増えるが ingest/CDN ジッタへのバッファ余裕が増し、小さいほど低遅延だがライブエッジ付近でのリバッファリスクが上がります。",
		hlsLiveEdgeOffsetTooltip:
			"HLS マニフェストへのセグメント公開を遅らせるバッファーの秒数です。プレイヤーの再生開始位置ではありません。小さくすると公開遅延は減りますが、入力・配信の揺らぎに対する余裕も減ります。",
		hlsLiveEdgeOffsetDefaultHint:
			"空欄は配信サービスの既定値（120秒）を使用し、公開遅延が増える場合があります。変更する場合は開始前に秒数を入力してください。",
		hlsTimeshiftDefaultHelp:
			"空欄は配信サービスの既定値を使用します。DVRなしの指定ではありません。",
		emptyStreamM3u8: '空欄 = "stream.m3u8"',
		emptyStreamMpd: '空欄 = "stream.mpd"',
		emptyZixiInput: '空欄 = "Zixi Input"',
		iso6391CommaSeparated: 'ISO 639-1、カンマ区切り:"en" は暗黙に含まれます',
		unixCrontabExample: 'Unix crontab 形式(例: "0 5 * * 1")',
		fixValidationForTemplateYaml:
			"— Template YAML を書き出すには、上の検証エラーを解消してください(プラン JSON は引き続き利用できます)—",
		cancelSelected: "選択したものをキャンセル",
		cancelSelectedCount: "選択したものをキャンセル({count})",
		driftDetectedFullOne:
			"ドリフトを検出しました: ウィンドウ全体でオフセットが {count} フレーム分ばらついています(セグメント別オフセット {offsets})。取得中にエンコーダー / クロックのずれで位置合わせが動いたため、ウィンドウ端付近のスコアは信頼度が下がります。",
		driftDetectedFullOther:
			"ドリフトを検出しました: ウィンドウ全体でオフセットが {count} フレーム分ばらついています(セグメント別オフセット {offsets})。取得中にエンコーダー / クロックのずれで位置合わせが動いたため、ウィンドウ端付近のスコアは信頼度が下がります。",
		esamRejectsTail: "これがないと Bitmovin は挿入を拒否します。",
		ffprobeNoData:
			"ffprobe が認識可能なフォーマット / ストリーム情報を返しませんでした。生の出力を下に示します。",
		ffprobeStreamsCaption: "ffprobe のストリーム",
		inspectBoundedTailRest:
			" を付けて再多重化してください。あるいは、そのままエンコーディングを実行してください。入力全体が読み込まれます。",
		liveToVodTail:
			"録画である必要があります。セグメントの書き込みが続いている間に生成したマニフェストは途中で切れてしまいます。(ステータス: {status})",
		noBrowsableCredential:
			"ストレージを参照できる認証情報がありません。設定で AWS S3 の認証情報を追加してください。",
		asOfSweep: "{when} 時点",
		credentialsUnavailable:
			"認証情報を取得できません。上のエラーを確認してください。",
		deletePresetLabel: "プリセット {label} を削除",
		failedCount: "· 失敗 {count} 件",
		feederSession: "フィーダーセッション",
		feedersAttachRunningOnly:
			"フィーダーを接続できるのは RUNNING または PROVISIONING のチャンネルのみです(ステータス: {status})。作成は拒否されます。",
		ffprobeBoundedTitle:
			"{bucket}/{key}:上限付きの読み取りで ffprobe を実行します(先頭を上限まで読み、必要なら上限付きのリトライを 1 回だけ行います)。部分読み取りでは全体ビットレートを確定できないため、— と表示します。ストリーム別の値と生 JSON は ffprobe の観測値です。",
		healthy: "正常",
		sampleStale:
			"最終取得から一定時間が過ぎているため、このサンプルでは現在の状態を確認できません。",
		ingestStatusBadge: "Ingest {status}",
		lastCueInsertedAt: "最後にキューを挿入した時刻:",
		lastMediaPointInsertedAt: "最後にメディアポイントを挿入した時刻:",
		logTail: "ログの末尾",
		loopBoundaries: "ループ境界",
		newJobQueued: "新しいジョブをキューに追加しました。",
		openJobId: "{id} を開く →",
		pickTwoReportsHead:
			"比較するには、完了済みの VMAF または CAMBI レポートを 2 つ以上選んでください —",
		pidValue: "プロセス ID {pid}",
		priorityRangeHint:
			"{min}〜{max}(既定 {dflt})。数値が大きいほど、組織のキュー内で先に実行されます。そのため、実行が空きを待っている間にしか効果はありません。",
		readBytes: "読み取り {bytes}",
		scanTruncated:
			"{matches}(先頭のみ)。{scanned} 件で走査を打ち切ったため、さらに存在する可能性があります。「さらに読み込む」で走査を続けるか、より狭いフォルダーを開いてください。",
		scanWholePrefix:
			"{matches}。{scanned} 件のオブジェクトを走査し、プレフィックス全体を確認しました。",
		selectCredentialToBrowse: "参照を始めるには認証情報を選択してください。",
		startedStopped: "開始 {started} · 停止 {stopped}",
		stepsFraction: "{done}/{total}",
		targetProtocolMasked: "送信先({protocol};ストリームキーは非表示)",
		thisPollLifetime: "前回からの増分 · 累計 {total}",
		timeshiftResetRunningOnly:
			"タイムシフトをリセットできるのは RUNNING のチャンネルのみです(ステータス: {status})。",
		unhealthy: "異常",
		concurrentCount: "並列 {count}",
		coresCountOne: "{count} コア",
		coresCountOther: "{count} コア",
		driftSpreadTail: "、ばらつきは 1 フレーム以内)。",
		noDriftHead: "ドリフトは検出されていません(セグメント別オフセット",
		bitrateAxis: "ビットレート",
		bitrateAxisWithUnit: "ビットレート (kbps)",
		captureRejected: "取得が拒否されました: {message}",
		capturedFramesLine:
			"取得フレーム {captured} · ソース {source} フレーム @ {fps}",
		copyCoordinate: "{label} をコピー",
		copyLabelledValue: "{label} をコピー: {value}",
		copyUriFor: "{name} の URI をコピー",
		copyValue: "{value} をコピー",
		couldNotListInputs: "このアカウントの入力を取得できませんでした",
		deleteJobNamed: "「{name}」を削除しますか?",
		deleteNJobsOne: "ジョブ {count} 件を削除しますか?",
		deleteNJobsOther: "ジョブ {count} 件を削除しますか?",
		deleteNReportsOne: "レポート {count} 件を削除しますか?",
		deleteNReportsOther: "レポート {count} 件を削除しますか?",
		deletePresetNamed: "プリセット {name} を削除",
		downsampledSeries: "間引き表示 · {total} 系列中 {shown} 系列",
		driftDetectedOne:
			"ドリフトを検出しました: ウィンドウ全体でオフセットが {count} フレーム分ばらついています。VMAF はセグメント単位で位置合わせしており、全体では合わせていません。",
		driftDetectedOther:
			"ドリフトを検出しました: ウィンドウ全体でオフセットが {count} フレーム分ばらついています。VMAF はセグメント単位で位置合わせしており、全体では合わせていません。",
		encodingIdLine: "エンコーディング {id}",
		fromEncodingJob: "元のエンコーディングジョブ:",
		heightAxis: "高さ",
		heightAxisWithUnit: "高さ (px)",
		hlsPlaybackFailed: "HLS の再生に失敗しました({type})",
		idNoun: "ID",
		insertionRejected: "挿入が拒否されました: {message}",
		libvmafThreadsOne: "libvmaf スレッド {count} 本",
		libvmafThreadsOther: "libvmaf スレッド {count} 本",
		loadingList: "{list} を読み込んでいます",
		loopsInWindowOne: "ウィンドウ内のループ {count} 回",
		loopsInWindowOther: "ウィンドウ内のループ {count} 回",
		noDriftDetected:
			"ドリフトは検出されていません(セグメント別オフセット {offsets}、ばらつきは 1 フレーム以内)。",
		noPresetsMatch:
			"「{query}」に一致するプリセットはありません。「dolby」や「per-title」のようなファミリー名で試してください。",
		onlyRunningCanBeMoved:
			"移動できるのは実行中のジョブのみです(ステータス: {status})",
		onlyRunningCanBeReprioritized:
			"優先度を変更できるのは実行中のジョブのみです(ステータス: {status})",
		opsCount: "操作 {count} 件",
		pasteAnIdBelow: "{message}:下に ID を貼り付けてください。",
		presetCountOne: "プリセット {count} 件",
		presetCountOther: "プリセット {count} 件",
		psnrForRendition: "{rendition} の PSNR",
		removeSignalN: "シグナル {n} を削除",
		reportCountOne: "レポート {count} 件",
		reportCountOther: "レポート {count} 件",
		renditionCountOne: "レンディション {count} 件",
		renditionCountOther: "レンディション {count} 件",
		renditionsOmittedOne:
			"{axis}を持たないレンディション {count} 件をラダーから除外しました。",
		renditionsOmittedLabel: "ラダーから省かれたレンディション",
		renditionsOmittedOther:
			"{axis}を持たないレンディション {count} 件をラダーから除外しました。",
		reportShortId: "レポート {id}",
		requestResponseAt: "リクエスト / レスポンス({when})",
		insertionAccepted: "挿入受付",
		insertionUnverified: "反映の記録なし",
		insertionProtocol: "受付記録（詳細）",
		insertionAcceptedHelp:
			"スレート挿入の受付履歴です。配信中の反映状況は提供元の予約一覧とプレビューで確認できます。",
		resourceCreatedByStep: "{id}({step} が作成)",
		runningOn: "実行環境: {parts}",
		savedCount: "保存済み {count} 件",
		scenariosCount: "シナリオ {count} 件",
		scoredUnitsOne: "{total} 単位中 {done} 単位を採点",
		scoredUnitsOther: "{total} 単位中 {done} 単位を採点",
		scte35BinaryMax: "SCTE-35 バイナリ(base64、{max} 文字以内)",
		selectJobNamed: "{name} を選択",
		selectReport: "レポート {label} を選択",
		selectReportUnavailable:
			"レポート {label} を選択(まだ {status} のため選択できません)",
		selectedCount: "{count} 件選択中",
		selectedJobsCount: "選択中のジョブ {count} 件",
		selectedReportsCount: "選択中のレポート {count} 件",
		seriesCount: "{count} 系列",
		seriesShown: "系列({total} 件中 {shown} 件を表示)",
		skippedReportsOne:
			"読み込みに失敗したレポート {count} 件をスキップしました:",
		skippedReportsOther:
			"読み込みに失敗したレポート {count} 件をスキップしました:",
		stepsProgress: "{total} ステップ中 {done} ステップ",
		stoppedSiblingsOne:
			"同じジョブの他のエンコーディング {count} 件を停止しました(このステップが失敗した時点でも課金は継続していました)",
		auditErrorLabel: "Bitmovin 呼び出しエラー",
		stoppedSiblingsLabel: "停止した同一ジョブ内のエンコーディング（ID）",
		stoppedSiblingsOther:
			"同じジョブの他のエンコーディング {count} 件を停止しました(このステップが失敗した時点でも課金は継続していました)",
		toggleSeries: "系列 {label} の表示を切り替え",
		upToNJobsPerBulk: "一括リクエストあたり最大 {max} 件のジョブ",
		upToNReportsCompared:
			"比較できるレポートは最大 {max} 件です。いくつか選択を解除してください",
		upToNReportsPerBulk: "一括リクエストあたり最大 {max} 件のレポート",
		applicationName: "アプリケーション名",
		audioRendition: "音声レンディション",
		backup: "バックアップ",
		bitmovinAccountFromPlan: "プランに含まれる Bitmovin アカウント:",
		couldNotDuplicateInvalidPlan:
			"チャンネル {name} を複製できませんでした。保存されているプランが有効なライブプランではなくなっています。空のフォームから開始します。",
		couldNotDuplicateUnrepresentedOptions:
			"チャンネル {name} を複製できませんでした。プランにフォームで表現できない設定が含まれており、そのまま開くと別のチャンネルになります。空のフォームから開始します。",
		couldNotLoadChannelToDuplicate:
			"複製元のチャンネル {id} を読み込めませんでした。リンクを確認し、再試行してください。",
		countOfLabel: "{label}({count})",
		dashSignalling: "DASH のシグナリング",
		duplicatedFromNamed:
			"「{name}」から複製しました。アカウント・入力・ストリームキーなど必要な項目を修正してから、新しいチャンネルを作成してください。",
		dvrPerLegLabel: "コンテナ出力ごとのセグメント数",
		dvrLegName: "コンテナ出力 {n}",
		dvrLegSegments: "{count} セグメント",
		dvrMathMixed:
			"Σ ceil({timeshift}s / segmentLength) を {renditions} 個のセグメント一覧で合計 = {total} / 約 {budget} 要素",
		dvrMathUniform:
			"ceil({timeshift}s / {segment}s) = {segments} セグメント × {renditions} 個の一覧 = {total} / 約 {budget} 要素",
		dvrMathUniformOne:
			"ceil({timeshift}s / {segment}s) = {segments} セグメント × {renditions} 個の一覧 = {total} / 約 {budget} 要素",
		hlsPlaylistMarkers: "HLS プレイリストマーカー",
		ingestPoint: "Ingest ポイント",
		intervalRequiredFor: "{mode} では間隔が必須です",
		maxInBudgetTimeshift: "このラダーで要素数の上限内に収まる最大タイムシフト:",
		modeField: "モード",
		moreInformationFor: "「{label}」の説明",
		nameField: "名前",
		namedNField: "{item} {n} の{field}",
		noDvrWindowHint:
			"DVR の要素数は未計算です。タイムシフトが空欄の場合は、配信サービスの既定値を使います。タイムシフトに0より大きい値を入力し、有効なセグメント設定を指定すると、マニフェストの要素数を見積もります（上限は約 {budget} 要素）。",
		overBudgetBlocks:
			"要素数が上限の約 {budget} を超えているため、このプランは検証エラーになります。タイムシフトを短くする、セグメントを長くする、レンディションを減らすなどして調整してください。値が自動で丸められることはありません。",
		overBudgetPct: "要素数の上限を超過 +{pct}%",
		pctOfBudget: "要素数の上限に対して {pct}%",
		recommendedSecTail: "({sec} 秒)。Bitmovin の推奨は 3 時間以内です。",
		removeNamedN: "{item} {n} を削除",
		staticPoint: "静的ポイント",
		videoRendition: "映像レンディション",
	},
	ingest: {
		copyPointCoordinate: "{name}（ポイント {n}）の{label}をコピー",
		endpointPending: "起動が完了すると表示されます",
		obsServerUrl: "OBS サーバー URL",
		serverUrl: "サーバー URL",
		availableOnceRunning: "— チャンネルが RUNNING になると表示されます —",
		backupListenerN: "バックアップリスナー {n}",
		bitmovinCallsHost: "Bitmovin が {host}:{port} に接続します",
		dynamicIngestPointHint:
			"動的な Ingest ポイント:フェイルオーバーは自動で切り替わります",
		encoderIp: "エンコーダー IP",
		fullRtmpTarget: "RTMP 送信先(完全形)",
		fullRtmpTargetHint:
			"URL とストリームキーを結合したもの(1 つの文字列で指定するプレイヤー / エンコーダー向け)",
		hlsSourceHint: "Bitmovin がこの HLS ソースを取得します",
		hlsSourceUrl: "HLS ソース URL",
		ingestPointNamed: "Ingest ポイント {name}",
		rtmpPushUrl: "RTMP 送信先 URL",
		rtmpPushUrlHint:
			"エンコーダーの送信先をここに設定してください。下のストリームキーがストリーム名になります",
		srtCallerHint: "エンコーダーはコーラーモードで動作します",
		srtCallerHintWithPassphrase:
			"エンコーダーはコーラーモードで動作します。保存済みの認証情報と同じパスフレーズを指定してください",
		srtCallerTarget: "SRT コーラーの接続先(Bitmovin が待ち受け)",
		srtSourceBitmovinCalls: "SRT ソース(Bitmovin が接続)",
		srtSourceHint:
			"このアドレスでエンコーダーをリスナーモードで動かしてください。Bitmovin から接続します",
		startRequestStreamKeyHint:
			"開始リクエストのストリームキーです(SRT のパスフレーズではありません)",
		staticIngestPointHint:
			"FQDN 固定の Ingest ポイントです。ストリームキーは StreamKey リソースから取得します",
		staticIngestPointNamed: "静的な Ingest ポイント {name}",
		streamKey: "ストリームキー",
		zixiSource: "Zixi ソース",
		zixiSourceHint:
			"Bitmovin がこの Zixi ブロードキャスタから取得します。保存済みの認証情報を使います",
	},
	presetGallery: {
		...liveEvaluationGallery,
		// Family labels + one title/description pair per SAMPLE_PRESETS name
		// (keys ARE the stable preset names — : core is UI-free, the
		// copy lives here; the gallery's totality test fails on a missing pair).
		family: {
			live: "ライブエンコード",
			"ai-scene-analysis": "AI シーン解析",
			"audio-only": "音声のみ",
			"dash-timeline": "DASH セグメントタイムライン",
			dolby: "Dolby Vision & Atmos",
			drm: "DRM",
			filters: "フィルター",
			"fixed-bitrate": "固定ビットレート",
			"forensic-watermark": "フォレンジック・ウォーターマーク",
			hdr10: "HDR10",
			keyframes: "キーフレーム(広告キュー)",
			pertitle: "Per-Title",
			webvtt: "WebVTT 字幕",
		},
		"cmaf-abr": {
			title: "Live Media Ingest · H.264 ABR（CMAF）",
			description:
				"720p と 360p の H.264 映像とステレオ AAC 音声を AWS Elemental MediaPackage v2 などの CMAF オリジンに送信します。",
		},
		"ai-scene-analysis-batch-item": {
			title: "AI シーン解析 — バッチ処理用",
			description:
				"AI シーン解析（AISA）のバッチ処理1回分の設定例です。H264 Per-Title ラダーとアセット記述を使い、HLS+DASH を出力します。",
		},
		"ai-scene-analysis-passthrough": {
			title: "AI Scene Analysis — MP4 パススルー",
			description:
				"映像のみの最小 H264 MP4 に、ja/ko 出力付きの AI Scene Analysis アセット記述を添えた構成(エンコーダー BETA)。",
		},
		"ai-scene-analysis-passthrough-test": {
			title: "AI シーン解析パススルー（検証用）",
			description:
				"AI シーン解析パススルーの検証用設定例です。入力・出力のパスは仮の値です。",
		},
		"ai-scene-analysis-pertitle": {
			title: "AI Scene Analysis — per-title H264",
			description:
				"H264 Per-Title ラダーに、広告挿入位置の自動指定と多言語の AI シーン解析出力を設定します。HLS+DASH はエンコード完了後に生成します。",
		},
		"ai-scene-analysis-pertitle-test": {
			title: "AI シーン解析 Per-Title（検証用）",
			description:
				"Per-Title と AI シーン解析を組み合わせた検証用設定例です。入力・出力のパスは仮の値です。",
		},
		"audio-only-aac-fmp4-hls-dash": {
			title: "音声のみ AAC → fMP4 HLS+DASH",
			description:
				"映像トラックを使わない AAC 専用ラダーです。音声だけのアダプテーションセットと、HLS_V6 の音声バリアントストリームを使います。",
		},
		"cenc-cbc-drm-on-aws": {
			title: "CENC cbcs DRM(Widevine+PlayReady+FairPlay)fMP4、DASH+HLS",
			description:
				"5段の H264 ラダーです。全 fMP4 出力を CENC CBC で暗号化し、Widevine PSSH・PlayReady LA-URL・FairPlay iv/uri を設定します（IV は16バイト）。",
		},
		"dash-template-and-timeline-on-aws": {
			title: "DASH SegmentTemplate と SegmentTimeline の同時出力",
			description:
				"1つのエンコーディングで、同じ fMP4 出力を参照する2つの DASH マニフェストを作成します。ファイル名は template.mpd（TEMPLATE）と timeline.mpd（TIMELINE）です。",
		},
		"deinterlace-filter": {
			title: "デインターレース・フィルターチェーン",
			description:
				"映像ストリームのエンコード前に DEINTERLACE フィルター(自動判定 META_DATA_AND_CONTENT_BASED)を適用。",
		},
		"dolby-atmos-progressive-mp4": {
			title: "Dolby Atmos → プログレッシブ MP4",
			description:
				"音声のみの Atmos DAMF マスターを、ダウンロード用の単一プログレッシブ MP4 にまとめます。マニフェストは作成しません。",
		},
		"dolby-audio-only-atmos-adm": {
			title: "音声のみ Dolby Atmos(ADM)→ HLS+DASH",
			description:
				"ADM BWF Atmos マスターを 448k DOLBY_ATMOS レンディションへ、HLS_V8 音声バリアントストリームと DASH 付き。",
		},
		"dolby-audio-only-atmos-damf": {
			title: "音声のみ Dolby Atmos(DAMF)→ HLS+DASH",
			description:
				"DAMF Atmos マスターを 448k DOLBY_ATMOS レンディションへ、HLS_V8 音声バリアントストリームと DASH 付き。",
		},
		"dolby-dv-3ladder-profile5-dash-ondemand": {
			title: "DV P5 三重ラダー → DASH OnDemand",
			description:
				"同じプラン内の3つのエンコーディングを、単一 MP4 を参照する SegmentBase DASH OnDemand マニフェストにまとめます。DVH1 サンプルエントリを使い、HLS は作成しません。",
		},
		"dolby-dv-atmos-adm": {
			title: "Dolby Vision + Atmos ADM、fMP4 DASH+HLS",
			description:
				"メタデータを含む Dolby Vision の中間素材（メザニン）から、DOLBY_VISION H265 レンディションを作成します。ADM Atmos 音声を組み合わせます。",
		},
		"dolby-dv-atmos-adm-https": {
			title: "Dolby Vision + Atmos ADM(HTTPS 入力)",
			description:
				"DV+ADM 構成の入力を、S3 の代わりに認証不要の HTTPS URL から取得します。",
		},
		"dolby-dv-atmos-damf": {
			title: "Dolby Vision + Atmos DAMF、fMP4 DASH+HLS",
			description:
				"メタデータを含む Dolby Vision の中間素材（メザニン）から、DOLBY_VISION H265 レンディションを作成します。DAMF Atmos 音声を組み合わせます。",
		},
		"dolby-dv-atmos-damf-aac": {
			title: "Dolby Vision + Atmos DAMF + AAC フォールバック",
			description:
				"Atmos に対応しない再生環境向けに AAC ラダーも追加します。HLS では複数の音声グループを使い、グループごとにメディアエントリを設定します。",
		},
		"dolby-dv-atmos-damf-https": {
			title: "Dolby Vision + Atmos DAMF(HTTPS 入力)",
			description:
				"DV+DAMF 構成の入力を、S3 の代わりに認証不要の HTTPS URL から取得します。",
		},
		"dolby-dv-ddp-multi-audio": {
			title: "Dolby Vision + DD+/DD/AAC 多音声",
			description:
				"DV H265 ラダーに、Atmos 由来の DDPLUS・DD・AAC フォールバックを HLS 音声グループと DASH セットへ展開。",
		},
		"dolby-dv-embedded-ddp": {
			title: "Dolby Vision(埋め込みメタデータ)+ DD+",
			description:
				"コンテナ埋め込みメタデータの DV と DDPLUS 5.1 トラック、fMP4 DASH+HLS。",
		},
		"dolby-dv-hdr10-sdr-2ladder-profile81": {
			title: "DV P8.1 + SDR 二重ラダー・マルチエンコーディング",
			description:
				"Dolby Vision Profile 8.1 と SDR を2つのエンコーディングで処理し、共通の DASH アダプテーションセットにまとめます。HLS マスターは音声グループごとにバリアントを作ります（Atmos+AAC）。",
		},
		"dolby-dv-hdr10-sdr-2ladder-profile81-test": {
			title: "DV P8.1 + SDR 二重ラダー（検証用）",
			description:
				"Dolby Vision プロファイル8.1 と SDR の二重ラダーを使う検証用設定例です。入力・出力のパスは仮の値です。",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-dv-sdr-inputs": {
			title: "DV P5 / HDR10 / SDR 三重ラダー(DV + SDR 入力)",
			description:
				"DV と SDR の別々の中間素材を使い、同じプラン内の3つのエンコーディングで処理します。マニフェストはエンコード完了後にまとめます。",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-dv-sdr-inputs-test": {
			title: "DV P5 / HDR10 / SDR 三重ラダー、DV+SDR 入力（検証用）",
			description:
				"DV と SDR の別々の入力を使う三重ラダーの検証用設定例です。入力・出力のパスは仮の値です。",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-single-input": {
			title: "DV P5 / HDR10 / SDR 三重ラダー(単一入力)",
			description:
				"1つの DV 中間素材を、同じプラン内の3つのエンコーディングで処理します。エンコード完了後に、1組の DASH+HLS マニフェストにまとめます。",
		},
		"dolby-dv-hdr10-sdr-3ladder-profile5-single-input-test": {
			title: "DV P5 / HDR10 / SDR 三重ラダー、単一入力（検証用）",
			description:
				"単一入力から三重ラダーを作る検証用設定例です。入力・出力のパスは仮の値です。",
		},
		"dolby-dv-separated-metadata-adm": {
			title: "Dolby Vision 分離メタデータ + Atmos ADM",
			description:
				"DV 映像に、第2の S3 入力から読む独立 VISION_METADATA XML サイドカーを併用 — 複数入力シナリオ。",
		},
		"fixed-bitrate-dash-hls-streamcondition-on-aws": {
			title: "固定ビットレート DASH+HLS + 音声ガード(AWS S3)",
			description:
				"ガード付き H264+AAC fMP4 ラダー上の HLS と DASH マニフェスト。",
		},
		"fixed-bitrate-dash-hls-streamcondition-on-azure": {
			title: "固定ビットレート DASH+HLS + 音声ガード(Azure Blob)",
			description: "二重マニフェストのガード付きラダーを Azure Blob 入出力で。",
		},
		"fixed-bitrate-dash-hls-streamcondition-thumbnail-on-aws": {
			title: "固定ビットレート DASH+HLS + サムネイル(AWS S3)",
			description:
				"ガード付き二重マニフェストラダーに、ストリーム毎のサムネイル抽出を追加。",
		},
		"fixed-bitrate-dash-hls-streamcondition-thumbnail-on-azure": {
			title: "固定ビットレート DASH+HLS + サムネイル(Azure Blob)",
			description: "サムネイル版を Azure Blob 入出力で。",
		},
		"fixed-bitrate-hls-on-aws": {
			title: "固定ビットレート H264+AAC → HLS(AWS S3)",
			description:
				"2段の H264 ラダーと AAC 2トラックを使う基本構成です。fMP4 セグメントと、ジャストインタイムで生成する HLS マニフェスト1本を S3 に出力します。",
		},
		"fixed-bitrate-hls-on-azure": {
			title: "固定ビットレート H264+AAC → HLS(Azure Blob)",
			description:
				"基本構成の入出力を、S3 の代わりに Azure Blob に設定します。",
		},
		"fixed-bitrate-hls-streamcondition-on-aws": {
			title: "固定ビットレート HLS + 音声ガード(AWS S3)",
			description:
				"全音声レンディションに Condition（AUDIOSTREAMCOUNT > 0）を設定し、音声ストリームがない入力では音声出力をスキップします。",
		},
		"fixed-bitrate-hls-streamcondition-on-azure": {
			title: "固定ビットレート HLS + 音声ガード(Azure Blob)",
			description: "AUDIOSTREAMCOUNT ガード版を Azure Blob 入出力で。",
		},
		"fixed-bitrate-hls-vtt-on-aws": {
			title: "fMP4 HLS 上の WebVTT 字幕(AWS S3)",
			description:
				"サイドカー .vtt ファイルストリーム → WEBVTT レンディション → chunked-text muxing + HLS マスターの subtitles media エントリ。",
		},
		"fixed-bitrate-hls-vtt-on-azure": {
			title: "fMP4 HLS 上の WebVTT 字幕(Azure Blob)",
			description: "WebVTT サイドカーチェーンを Azure Blob 入出力で。",
		},
		"hdr10-pertitle": {
			title: "HDR10 per-title(H265 MAIN10 + PQ)",
			description:
				"MAIN10/PQ/BT.2020 とマスタリングメタデータ(master display、MaxCLL/MaxFALL)、per-title autoRepresentations、HLS_V8 + DASH。",
		},
		"keyframes-segment-aligned": {
			title: "広告キュー・キーフレーム — セグメント整合",
			description:
				"広告ブレーク時刻のキーフレームを、セグメント境界に合わせてエンコーディング単位で指定します。セグメント数を変えずに区切る構成です。",
		},
		"keyframes-segment-non-aligned": {
			title: "広告キュー・キーフレーム — 非整合",
			description:
				"セグメント境界に合わない広告ブレーク時刻にキーフレームを指定し、セグメントを途中で分割する構成です。",
		},
		"mp4-fixed-bitrate-hls-on-aws": {
			title: "MP4 byte-range HLS(AWS S3)",
			description:
				"レンディション毎に1つのプログレッシブ MP4 を EXT-X-BYTERANGE で列挙 — 非セグメント HLS 経路。",
		},
		"mp4-fixed-bitrate-hls-on-azure": {
			title: "MP4 byte-range HLS(Azure Blob)",
			description: "byte-range HLS 経路を Azure Blob 入出力で。",
		},
		"mp4-fixed-bitrate-hls-vtt-on-aws": {
			title: "MP4 byte-range HLS 上の WebVTT 字幕(AWS S3)",
			description:
				"WebVTT サイドカーチェーンを単一 MP4 byte-range HLS 版の上で。",
		},
		"mp4-fixed-bitrate-hls-vtt-on-azure": {
			title: "MP4 byte-range HLS 上の WebVTT 字幕(Azure Blob)",
			description: "byte-range WebVTT 版を Azure Blob 入出力で。",
		},
		"nexguard-watermarking": {
			title: "NexGuard フォレンジック・ウォーターマーク(A/B 出力)",
			description:
				"映像ストリームごとに FileMarker OTT ウォーターマークを設定し、A/B バリアントを出力します。ライセンスは保存済みの認証情報で管理します。",
		},
		"pertitle-h264-fmp4-ts-dash-hls-on-aws": {
			title: "Per-Title H264 — fMP4+TS の2形式、DASH+HLS",
			description:
				"固定解像度を指定した Per-Title テンプレートです。全レンディションを fMP4（DASH）と TS（HLS）にまとめ、{height}/{bitrate}/{uuid} を含むパスに出力します。",
		},
		"pertitle-h264-fmp4-ts-drm-on-aws": {
			title: "Per-Title H264 + CENC / FairPlay の2形式",
			description:
				"H264 Per-Title ラダーで、fMP4 出力（DASH）に CENC、TS 出力（HLS）に FairPlay を設定します。",
		},
		"pertitle-h264-mp4-smooth-drm-on-aws": {
			title: "Per-Title H264 → Smooth Streaming + PlayReady",
			description:
				"SMOOTH タイプ MP4 muxing に PlayReady CENC、.ism/.ismc の SmoothStreaming マニフェスト。",
		},
		"pertitle-h264-openapi": {
			title: "Per-Title H264 — 2 系統の配信出力",
			description:
				"プロバイダーの標準的な参照構成を基に、H264 Per-Title ラダーを 2 系統の配信出力へ書き出します。",
		},
		"pertitle-h264-separate-av-inputs": {
			title: "Per-Title H264 — 映像/音声別ソースファイル",
			description:
				"1つの S3 入力を使い、映像ファイルと音声ファイルを別々の入力トラックに割り当てます。映像と音声を分けて処理する設定例です。",
		},
		"pertitle-h265-fmp4-dash-hls-on-aws": {
			title: "Per-Title H265 — fMP4 DASH+HLS、3パスエンコード",
			description:
				"自動解像度と固定解像度を組み合わせた 7 段の H265 Per-Title ラダー。x265 の詳細設定と 3パスエンコードを使用します。",
		},
		"pertitle-h265-fmp4-drm-on-aws": {
			title: "Per-Title H265 + CENC / FairPlay(fMP4)",
			description:
				"H265 Per-Title ラダーに CENC（Widevine+PlayReady）を設定し、同じ fMP4 コンテナから FairPlay 用の出力も作成します。",
		},
		"pertitle-vp9-webm-cenc-drm-on-aws": {
			title: "Per-Title VP9 WebM + Widevine CENC、DASH",
			description:
				"VP9 Per-Title の WebM 出力を CENC（Widevine）で暗号化し、fMP4 音声と組み合わせます。DASH のみの構成です。",
		},
		"pertitle-vp9-webm-fmp4-dash-on-aws": {
			title: "Per-Title VP9 — WebM 映像 + fMP4 音声、DASH",
			description:
				"VP9 Per-Title の WebM 映像と AAC の fMP4 音声を、DASH 専用マニフェストにまとめます。",
		},
	},
	rateCard: {
		label: "ライブ料金カード(JSON)",
		hint: "契約上のライブエンコード料金を、出力解像度別に記録します。実行コストの見積もりに使います。空欄にすると料金カードを削除します。",
		insertExample: "サンプルを挿入",
		exampleBanner: "サンプル値です — 契約の料金に置き換えてください。",
	},
	estimate: {
		invalidDuration:
			"見積もりには、0より大きい実行時間を分単位で入力してください。",
		title: "実行コスト見積もり",
		wizardExplainer:
			"料金カードと仮の実行時間に基づく試算です。実際の請求額とは異なる場合があります。",
		minutesLabel: "分",
		line: "≈ {total} {currency}({perHour} {currency}/時、ティア ≤{tier}p)",
		noRateCard:
			"料金カードが未設定です — 設定 → Bitmovin で追加すると見積もりが表示されます。",
		noVideoLadder:
			"高さが確定している映像レンディションがないため試算できません。",
		exceedsTiers:
			"ラダー({ladder}p)が料金カードの全ティア(最大 {max}p)を超えています — 見積もり不可。",
		invalidMinutes: "実行時間は、0より大きい値を分単位で入力してください。",
		assumeEncodingOnly:
			"エンコード料金のみ（データ転送・ストレージ・フィーダーの料金は含まない）",
		assumeNoIncrements: "最低課金単位は考慮しません",
		assumeNullHeights: "高さ未指定のレンディションは料金区分の選定から除外",
	},
	schedule: {
		upcomingCaption: "今後 7 日間の予約済みスケジュールアクション",
		/* The three times schedule input delivery, program start and channel stop. Channel provisioning begins immediately after creation. */
		enableAtCreation: "番組時刻と自動停止を設定する",
		/* Always distinguish scheduled delivery time from encoder startup time. */
		provisionsNote:
			"チャンネルは作成後すぐに起動準備を開始します（入力送出予定時刻まで待機しません）。",
		/* Use the shared provisioning clause so this hint cannot imply that scheduling delays provisioning. */
		disabledHint: `${PROVISIONS_AT_CREATE}。予定を設定しても、起動時刻は遅くなりません。予定がない場合は、手動停止や稼働時間の上限などで停止します。以下の項目は、後から詳細ページでも設定できます。`,
		streamUpAt: "入力送出予定時刻",
		/* Share the provisioning clause with the ramp hint to keep both statements consistent. */
		streamUpHint: `${PROVISIONS_AT_CREATE}。ここで設定するのは入力送出・番組・停止の予定で、チャンネルの起動時刻ではありません。入力送出予定時刻は、入力を接続しておく時刻の目安です。この時刻までに入力エンドポイントへ映像を送ってください。スレートを有効にすると、この時刻から番組開始まで挿入する予定になります。`,
		programStartAt: "番組開始予定時刻",
		programStartHint:
			"番組の開始予定時刻です。スレートを有効にした場合、この時刻まで挿入する予定になります。",
		programEndAt: "チャンネル停止予定時刻",
		programEndHint:
			"この時刻にチャンネルへ停止を要求します。予定の停止が実行できない場合に備え、稼働時間の上限による停止も設定されます。",
		enableSlate: "番組開始までスレートを挿入",
		slateSource: "スレート素材",
		slateSourceHint:
			"ストレージから素材を選択します。チャンネルの稼働後に登録し、番組開始予定時刻まで挿入する設定です。",
		slatePickPlaceholder: "参照から素材を選択",
		capPreview:
			"稼働時間上限の目安: {minutes} 分。実際の上限は作成時に計算され、到達すると停止を要求します。",
		errIncomplete: "3 つの時刻すべてが必要です。",
		errUpAfterStart: "入力送出予定時刻は番組開始予定時刻より後にできません。",
		errEndBeforeStart:
			"チャンネル停止予定時刻は番組開始より後である必要があります。",
		errNoSlateSource:
			"スレート素材を選択するか、スレートをオフにしてください。",
		errZeroSlateWindow:
			"スレートを挿入する時間がありません。入力送出予定時刻を、番組開始予定時刻より前に設定してください。",
		/* Describe automatic shutdown in terms of its effect: stopping before the planned end. */
		errStreamTimeoutShorterThanSlot:
			"合計稼働時間の自動停止({minutes} 分)が配信枠({slot} 分)より短いため、予定終了前に停止します — その後に予定された停止・スレート・ファイル入力はすべて停止済みのチャンネルへ実行されます。「自動停止」の設定で時間を延ばすか、配信枠を短くしてください。",
		autoShutdownConditionalNote:
			"自動停止の設定 {knobs} により、予定より早く停止する場合があります。入力が途切れる時刻や、一度も接続されない場合の停止時刻は確定できないため、配信枠との比較は行いません。",
		timelineIncomplete: "3 つの時刻が揃うとタイムラインが描画されます。",
		timelineUnordered:
			"時刻の順序が不正です — 修正するとタイムラインが表示されます。",
		timelineAria: "配信枠: 入力送出 {up}、番組開始 {start}、停止 {end}",
		slateCover: "スレート挿入",
		preAirNoSlate: "番組開始前(スレートなし)",
		programWindow: "番組",
		nowMarker: "現在",
		streamUpShort: "入力送出",
		onAirShort: "番組開始",
		endShort: "停止",
		reviewLine: "予定: 入力送出 {up} · 番組開始 {start} · 停止 {end}{slate}",
		reviewSlateSuffix: " · スレートあり",
		/* Explain these prerequisites before the operator starts sending the input stream. */
		slateNeedsIngest:
			"予約済みのスレートは入力の接続待ちです。スレートは受信中の入力にしか挿入できません。入力エンドポイントへ映像またはファイル入力を接続してください。素材の準備が整い、挿入可能な時間帯であれば、自動で挿入を要求します。",
		rampHint: `${PROVISIONS_AT_CREATE}。入力送出予定時刻はスレート・停止・実行上限の基準として使われます。起動準備に数分かかり、その後フィードを受け付けます。`,
		slateIngestHint:
			"スレートは受信中の入力に挿入します。入力がないチャンネルには表示できません。入力送出予定時刻までに外部入力またはファイル入力を接続してください。未接続のまま挿入可能な時間帯が終わると、未実行（MISSED）になります。",
		/* File-fed programs have a dedicated pseudo-live screen; this text directs operators there. */
		feederPointer:
			"外部の入力を接続する代わりに、自分のバケットにあるクリップを番組として流す場合は、ファイル入力(疑似ライブ)の画面から作成します。このステップは外部入力の送出予定とそのスレートを設定する場所です。",
		/* Keep reachable action labels only. Upstream switching has two phases and is distinct from provider input preparation and switching. */
		actionFeederStart: "ファイル入力を開始 — スレートループ (FEEDER_START)",
		actionFeederSwitch: "入力素材を切り替え — 番組 (FEEDER_SWITCH)",
		upcomingTitle: "今後の配信予定",
		upcomingEmpty: "今後 7 日間の予定はありません。",
		upcomingAt: "{at} に {action}",
		cancelFailed: "キャンセルに失敗しました: {error}",
		/* Use operator-facing schedule terms instead of worker implementation vocabulary. */
		title: "スケジュールアクション",
		timelineEvents: "スケジュールイベント",
		explainer:
			"約30秒間隔で予定を確認し、指定時刻に達した操作の実行を要求します。各予定は単発の操作です。遅れすぎた開始・スレートは、番組への影響を避けるため未実行になります。停止は遅れても実行対象です。",
		action: "動作",
		actionStart: "チャンネルを開始 (START)",
		actionStop: "チャンネルを停止 (STOP)",
		actionSlate: "スレートを挿入 (SLATE_IN)",
		fireAt: "実行時刻",
		airAt: "放送開始時刻（デッドライン警報）",
		autoLead: "自動リード（起動実績から実行時刻を計算）",
		autoLeadExplainer:
			"「放送開始時刻 − このリージョンの起動実績の90パーセンタイル − 余裕時間」で実行時刻を求めます。実績が不足する場合は既定の準備時間を使います。手入力の実行時刻がそれより早い場合は、手入力を優先します。",
		autoLeadResolvedP90:
			"自動計算による実行時刻: {at}（このリージョンの起動実績 {n} 件から算出、90パーセンタイルの {p90} 秒 + 余裕時間）。これより早い手入力時刻があれば、そちらを優先します。",
		autoLeadResolvedDefault:
			"自動計算による実行時刻: {at}（実績が不足するため、既定の準備時間 {lead} 秒を使用）。これより早い手入力時刻があれば、そちらを優先します。",
		deadlineMargin: "デッドライン余裕（秒）",
		invalidAirAt: "有効な放送開始時刻を入力してください",
		airAtLine: "放送開始 {at}",
		airAtExplainer:
			"放送開始時刻は任意で、実行時刻とは別物です。実行時刻は開始コマンドを実行する時刻、放送開始は番組がオンエアであるべき時刻。放送開始のマージン（既定 5 分）前までにチャンネルが稼働中でなければ、まだ間に合ううちに警報イベントを 1 回発行します。",
		content: "挿入コンテンツ",
		contentPlaceholder: "READY のコンテンツを選択…",
		contentNoneReady: "このエンコーディングに READY のコンテンツがありません",
		durationSeconds: "再生時間(秒)",
		slateNeedsAccount:
			"スレートのスケジュールにはチャンネルの Bitmovin アカウントが必要です。",
		slateExplainer:
			"スレートは指定時刻に READY の挿入コンテンツを番組へ被せます。コンテンツは現在のエンコーディング上にあります — 下の「コンテンツ挿入」で登録し、READY になるのを待ってください。",
		armButton: "スケジュールを登録",
		arming: "登録中…",
		armFailed: "スケジュールの登録に失敗しました",
		invalidFireAt: "実行時刻を正しく入力してください",
		fireAtPast: "実行時刻は未来を指定してください",
		cancel: "キャンセル",
		upcoming: "予定",
		noneUpcoming: "登録済みのスケジュールアクションはありません。",
		history: "履歴",
		noneHistory: "まだ実行されたものはありません。",
		/* Submission is not confirmed delivery. Feeder startup and provider acceptance require distinct intermediate messages rather than success wording. */
		outcomePending: "実行を要求済み・結果待ち",
		outcomePushing: "送出中・受信状況の取得待ち",
		outcomeIngestConnected:
			"入力接続を確認 — プロバイダーがフィードを受信しています",
		outcomeSlateArmed: "スレート受付済み・放映はプレビューで確認",
		outcomeDelivered: "実行されました",
		outcomeLegacyUnverified: "従来データ — 配信確認なし",
		outcomeFailed: "実行を要求しましたが実行されませんでした",
		outcomeUnknown: "実行要求済み — 結果を確認できませんでした",
		/* Skipping a reservation for a different broadcast run is a protective outcome, not a failure. */
		statusSkippedStaleGeneration: "見送り — 別の回向けの予約でした",
		/* Localize primary state labels and keep raw enum values secondary. */
		statusArmed: "予約済み",
		statusFired: "実行要求済み",
		statusCompleted: "完了",
		statusCanceled: "取り消し済み",
		statusMissed: "未実行",
		statusError: "エラー",
		// Japanese does not inflect for number; both arms carry the same
		// sentence, exactly as `stoppedSiblingsOne`/`Other` already do.
		outcomesFailedOne: "実行されなかったスケジュール {count} 件",
		outcomesFailedOther: "実行されなかったスケジュール {count} 件",
		/* Distinguish scheduled feeder switching from prepared readiness. */
		switchScheduled: "予定 — 未準備",
		switchStaging: "ソースを準備中",
		switchReady: "切替準備完了",
		/* An ended or missing prepared session cannot be ready and is missed when its scheduled time arrives. */
		switchStageFailed: "準備失敗 — 切替されません",
		switchSeam: "切替ギャップ {ms} ms",
		slateDurationLine: "スレート {seconds} 秒",
		capTitle: "最大実行時間",
		capExplainer:
			"配信の稼働時間の上限です。指定した時間に達すると、チャンネルを自動停止します。稼働開始を確認した時点から数えるため、起動準備の遅延で稼働時間が短くなることはありません。空欄は上限なしです。",
		capLabel: "分",
		capNonePlaceholder: "上限なし",
		capSave: "上限を保存",
		capSaveFailed: "上限の保存に失敗しました",
		/* Show the timeline and upcoming schedule first; registration and fired history are expandable. */
		armDisclose: "予約を追加",
		armDiscloseClose: "予約フォームを閉じる",
		historyDisclose: "実行済み・取り消し済みを表示",
		historyDiscloseClose: "実行済み・取り消し済みを隠す",
		capSummary: "上限 {minutes} 分",
		capNone: "上限なし",
		capInvalid: "上限は 1〜10080 分で指定してください",
		capActiveNote: "現在の実行にも約 30 秒以内に反映されます。",
		nextFire: "次: {action} {time}",
	},
	watch: {
		awsOutput: "出力先",
		awsTemplateOutput: "テンプレートの出力先を使用",
		awsSnapshot: "保存済みの出力先を維持",
		awsOutputHelp:
			"選択した出力先に出力フォルダーのテンプレートを追加します。テンプレート内のすべての出力先が置き換わります。",
		awsEdit: "ルールを編集",
		awsSave: "ルールを保存",
		awsReady: "同期済み",
		awsSyncing: "同期待ち",
		awsArn: "転送 Lambda の ARN",
		awsTokenInfo:
			"イベントトークンはサーバーが管理します。初回のみバケットをこの Lambda に接続してください。",
		awsHeldOnly: "承認待ちのアップロードのみ表示",
		awsNoHolds: "このページに承認待ちの項目はありません。",
		awsPrevious: "前のページ",
		awsNext: "次のページ",
		awsApproval: "差分を確認",
		awsApprove: "設定 v{version} で承認・再開",
		awsBefore: "アップロード時",
		awsAfter: "現在の設定",
		awsCharge: "承認すると選択した設定で有料のエンコードが開始されます。",
		awsRevision: "設定 v{version}",
		awsEnable: "{name} の Watch Folder を有効化",
		awsDisable: "{name} の Watch Folder を無効化",
		awsNew: "Watch Folder を追加",
		awsReset:
			"リセットで {name} の検知履歴が消去されました。有効にすると新しいトークンが発行されます。再送されたファイルで再度課金される場合があります。",
		awsAll: "すべての拡張子",
		awsTokenRotated: "イベントトークンを更新しました。",
		awsNoOutput: "出力先を登録",
		awsSyncFailed: "同期失敗",
		presetUnavailable:
			"ページを再読み込みし、利用可能な FULL_PLAN プリセットを選び直してください。",
		credentialUnavailable:
			"選択した認証情報が見つかりません。利用可能な認証情報で監視場所を選び直してください。",
		triggerCredential:
			"開始条件に対応するストレージの認証情報を選ぶか、「定期確認」に変更してください。",
		folderPrefixInvalid:
			"監視場所を選び直してください。プレフィックスの先頭に / を付けず、末尾の / は1つだけにして、全体を1,024バイト以内にしてください。",
		azureAccountInvalid:
			"有効なストレージアカウント名を設定した Azure の認証情報を選んでください。",
		ruleInvalid:
			"監視場所、開始条件、ジョブテンプレートを確認してから、もう一度お試しください。",
		templatePerTitlePrefix:
			"Per-Title では、監視ルールの出力プレフィックスに高さ・幅・ビットレートなどのエンコーダー変数は使えません。{example} のように、ファイルごとに生成する UUID を使ってください。",
		templateInputCount: "入力が1つだけのテンプレートを使用してください。",
		templateNoIngest: "テンプレートに入力ストリームを1つ以上追加してください。",
		templateHdrSidecar:
			"HDR10+ の映像とメタデータ JSON は VOD ジョブで一緒に指定してください。",
		templateCaptionSource:
			"入力映像と同じファイルに埋め込まれた字幕を指定してください。",
		templateAudioCopy:
			"音声をコピーするには VOD ファイルジョブで入力ファイルを解析してください。",
		templateSource:
			"監視では1つのファイルだけを処理できます。複数の素材や固定の素材を使う場合は VOD ジョブを作成してください。",
		templateOutputPath:
			"出力プレフィックスとファイル名を確認し、各出力に重複しない相対パスを指定してください。",
		templateOverlap:
			"出力ファイルが再検知され、繰り返し課金されるおそれがあります。出力先を監視場所と重ならないバケットまたはプレフィックスに変更してください。",
		templateInputKind:
			"テンプレートの入力にはストレージブラウザーで選べるバケットまたはコンテナを指定してください。",
		templateCredential:
			"監視場所の認証情報をテンプレートの入力の種類に合わせてください。Azure では入出力のストレージアカウントも確認してください。",
		templateUnknown:
			"監視場所とテンプレートの入出力設定を確認してから、もう一度お試しください。",
		invalidTemplate: "このテンプレートは監視に使用できません。",
		invalidPlan:
			"テンプレートを開き、廃止されたプリセットや無効な設定を変更してください。",
		retiredOutput: "テンプレートの SFTP 出力を別の出力先に変更してください。",
		retiredCodec:
			"テンプレートの AC3 は Dolby Digital、EAC3 は Dolby Digital Plus に変更してください。",
		reArmCost:
			"{bucket}/{key} を {preset} で再エンコードすると、別のジョブが作成され追加料金がかかる場合があります。",
		reArmDisabled: "このルールは無効です。",
		deleteConfirm:
			"監視フォルダー「{name}」と検知履歴を削除しますか？ 関連ジョブの再試行、QC 失敗後の配信承認、元の映像を使う VMAF 計測に必要な記録が失われます。",

		title: "監視フォルダー",
		explainer:
			"指定したバケットとプレフィックスを監視し、FULL_PLAN プリセットからエンコードジョブを自動で登録します。定期確認または S3、GCS、Azure Blob Storage のアップロード完了通知を起点にできます。",
		noWritesPromise:
			"入力ファイルは読み取り専用で監視し、処理履歴はアプリのデータベースに保存します。",
		name: "ルール名",
		location: "監視場所",
		pickLocation: "バケット / プレフィックスを選択…",
		noLocation: "未選択",
		pickLocationFirst:
			"まず監視するバケットとプレフィックスを選択してください。",
		preset: "ジョブテンプレート(FULL_PLAN プリセット)",
		presetPlaceholder: "プリセットを選択…",
		extensions: "拡張子",
		extensionsHint: "カンマ区切りの許可リスト。空欄 = すべてのオブジェクト。",
		outputTemplate: "出力プレフィックステンプレート",
		outputTemplateHint:
			"トークン(波かっこで記述): basename, ext, date, uuid, rule — 出力はオブジェクトごとのプレフィックス配下に書かれます。",
		trigger: "開始条件",
		triggerHelp:
			"イベントを選ぶとアップロードの完了が起点になります。ルール作成後に通知を転送する関数を設定してください。",
		triggerPoll: "定期確認",
		triggerS3: "S3 イベント（Lambda）",
		triggerGcs: "GCS イベント（Pub/Sub）",
		triggerAzure: "Azure Blob イベント（Event Grid）",
		eventDetails: "イベント設定・オブジェクト",
		eventError: "処理エラー",
		eventSetup: "イベント設定",
		eventSetupGuide: "設定ガイド",
		eventWebhookPath: "Webhook パス",
		eventWebhookPathHelp:
			"コンソールの公開 URL にこのパスを付け、通知を転送する関数に設定してください。",
		copyEventWebhookPath: "Webhook パスをコピー",
		generateEventToken: "トークンを発行",
		rotateEventToken: "トークンを再発行",
		rotateEventTokenConfirm:
			"再発行すると現在のトークンは無効になります。通知を転送する関数のトークンを更新してください。",
		eventToken: "イベント用トークン",
		eventTokenOnce:
			"閉じる前にトークンをコピーし、通知を転送する関数に設定してください。",
		copyEventToken: "イベント用トークンをコピー",
		eventTokenFailed:
			"トークンを発行できませんでした。もう一度お試しください。",
		eventResetTitle: "イベントの受信を再開しますか？",
		eventResetBody:
			"データリセットで「{name}」の処理履歴とトークンが削除されました。ルールを有効にし、イベント用トークンを再発行してください。過去の通知を再送すると再エンコードされ、課金が発生する場合があります。",
		createButton: "ルールを作成",
		createFailed: "ルールの作成に失敗しました",
		noRules:
			"監視ルールがまだありません — ルールを作るまで新しいオブジェクトは検知されません。",
		enabled: "有効",
		disabled: "無効",
		errorBadge: "定期確認エラー",
		countsLine: "投入 {submitted} · 待機 {pending}",
		countsErrorsOne: "エラー {errors}",
		countsErrorsOther: "エラー {errors}",
		reArmConfirm: "本当に再エンコードしますか?もう一度クリック",
		reArmFailed: "再エンコードに失敗しました: {message}",
		redetectConfirmTitle: "このプレフィックス配下を全再検知しますか？",
		redetectConfirmBody:
			"「{name}」はデータリセットで無効化され、処理済みオブジェクトの記録も削除されています。有効化すると、配下のオブジェクトを新規として再検出し、課金対象のエンコードが作成されます。",
		redetectConfirmEnable: "有効化して再検知",
		lastSweep: "最終確認 {time}",
		neverSwept: "確認履歴なし",
		objects: "オブジェクト",
		collapse: "閉じる",
		enable: "有効化",
		disable: "無効化",
		delete: "削除",
		noObjects: "このプレフィックスではまだ何も検知されていません。",
		jobLink: "ジョブ: {status}",
		reArm: "再エンコード",
	},
	alerts: {
		/* Rule editing and resolved alert history belong under diagnostics, separately from open alerts. */
		rulesTitle: "アラートルールと解決済み履歴",
		title: "アラート",
		openBannerLineOne:
			"未解決のアラートが {count} 件あります。下のアラート欄を確認してください。",
		openBannerLineOther:
			"未解決のアラートが {count} 件あります。下のアラート欄を確認してください。",
		fetchFailed: "アラートを読み込めませんでした: {message}",
		resolveButton: "解決にする",
		resolveFailed: "解決に失敗しました: {message}",
		deleteCascadeWarning:
			"ルールを削除すると、そのルールのアラート履歴もすべて削除されます。履歴を残す場合は、ルールを無効化してください。",
		noneOpen: "未解決のアラートはありません。",
		history: "解決済みの履歴",
		noneHistory: "まだ発火していません。",
		openedAt: "{time} に発火",
		addChannelRule: "このチャンネル専用のルールを追加",
		addRuleButton: "チャンネルルールを追加",
		addGlobalRuleButton: "グローバルルールを追加",
		addFailed: "ルールの追加に失敗しました",
		metric: "メトリクス",
		metricInputDisconnected: "入力切断",
		metricHeartbeatStale: "ハートビート停滞",
		metricBitrateBelow: "ビットレート低下",
		metricFpsBelow: "FPS 低下",
		metricProgramStartNoIngest: "番組開始時刻に入力未接続",
		metricOriginManifestStale: "出力マニフェストの停滞",
		metricOriginEndlistPresent: "ライブプレイリストに ENDLIST",
		metricOriginEdgeDelayAbove: "出力遅延がしきい値を超過",
		metricProviderWarning: "エンコーダーの警告/エラーイベント",
		providerMessage: "エンコーダーのメッセージ",
		subjectIngest: "入力",
		subjectDelivery: "出力",
		provenanceHelp:
			"エンコーダー由来のアラートは、エンコーダーの報告に基づきます。出力由来のアラートは、出力先のプレイリストを直接確認した結果です。別々に確認しているため、両者の状態が異なる場合があります。",
		threshold: "しきい値",
		severity: "重大度",
		windowPolls: "判定期間（ポーリング回数）",
		windowLineOne: "{polls} 回",
		windowLineOther: "{polls} 回",
		settingsTitle: "ライブアラートルール",
		settingsExplainer:
			"30秒間隔のハートビート取得時に判定します。検知には、少なくとも取得間隔 × 判定期間のポーリング回数に相当する時間がかかります。グローバルルールは全チャンネルに適用します。チャンネル専用ルールは、各チャンネルのページから追加してください。ルールを削除すると、そのルールのアラート履歴も削除されます。",
		noRules:
			"ルールがありません。アラートを検出するには、先にルールを作成してください。",
		scopeGlobal: "グローバル",
		scopeChannel: "チャンネル",
		disabled: "無効",
		enable: "有効化",
		disable: "無効化",
		delete: "削除",
		confirmDelete: "ルールと履歴を削除しますか?",
	},
	zerr: {
		credMoqRelayUrl:
			"Relay URL は moqt://host[:port][/path] 形式で入力してください。認証情報・クエリ・フラグメントは含められません。",
		credMoqTokenType: "トークン種別を指定する場合は認証トークンが必要です。",
		spekeBasicPair: "Basic認証のユーザー名とパスワードを両方指定してください",
		spekeGatewayRegion: "roleArnにはGatewayリージョンが必要です",
		spekeRoleArn: "AWSロール設定にはroleArnが必要です",
		spekeCustomExternalId: "CUSTOMモードにはexternalIdが必要です",
		spekeGeneratedExternalId: "GENERATEDモードではexternalIdを指定できません",
		diagnosticsSrtInputOnly: "srtInputIdはSRT診断でのみ指定できます",
		diagnosticsTaskDownload: "task診断を指定してダウンロードしてください",
		diagnosticsHttpsDownload:
			"認証情報を含まないHTTPSダウンロードURLを指定してください",

		ociNamespaceCharset: "OCI ネームスペースは小文字の英数字のみです",
		ociRegionShape: "OCI リージョンは ap-osaka-1 のような形式です",
		hostBareHostname:
			"ホストはホスト名のみで指定してください(スキーム・パス・ポート不可)",
		watchRuleName: "ルール名は小文字の英字・数字・ハイフンのみ使用できます",
		watchTemplateToken:
			"出力同士の上書きを避けるため、テンプレートに basename または uuid トークンを含めてください",
		offsetIso8601:
			"offset は ISO 8601 期間で指定してください(例: PT10S、-PT1.500S)",
		binaryRequired: "binary は必須です",
		binaryBase64:
			"binary は base64 エンコードされた SCTE-35 データである必要があります",
		signalsMin: "signal を 1 件以上指定してください",
		inputPathRequired: "inputPath は必須です",
		inputsMin: "input を 1 件以上指定してください",
		// C36 (WP-A1): the two body shapes of a slate registration / preflight.
		inputsOrSource: "inputs と source のどちらか一方だけを指定してください",
		sourceOrInput: "source と input のどちらか一方だけを指定してください",
		streamKeyMin: "手動ストリームキーは 8 文字以上にしてください",
		streamKeyCharset:
			"手動ストリームキーに使えるのは英数字・ドット・アンダースコア・ダッシュのみです",
		subdomainRequired: "subdomain は必須です",
		subdomainMax: "subdomain は 63 文字以内にしてください",
		subdomainCharset: "subdomain に使えるのは小文字英数字とダッシュのみです",
		encodingTemplateRequired: "encodingTemplate は必須です",
		nameRequired: "name は必須です",
		targetPoolSizeMin: "targetPoolSize は 1 以上にしてください",
		targetPoolSizeMax: "targetPoolSize は 100 以下にしてください",
		accessSecretTogether:
			"accessKey と secretKey は両方まとめて指定してください",
		gcsEitherOr:
			"serviceAccountCredentials と serviceAccountEmail/privateKey/projectId は、どちらか一方だけを指定してください。同時には指定できません",
		gcsAllOfTriple:
			"serviceAccountCredentials を指定するか、serviceAccountEmail・privateKey・projectId の 3 つ全てを指定してください",
		requiredUnlessJson: "serviceAccountCredentials を指定しない場合は必須です",
		customDataTooLarge:
			"customData が大きすぎます（JSON に変換した後で {size} 文字。上限は {max} 文字）",
		apiTokenRequired: "API トークンは必須です",
		awsAccountNumberRequired: "AWS アカウント番号は必須です",
		compartmentOcidRequired: "Compartment OCID は必須です",
		encoderVersionRequired: "エンコーダーバージョンは必須です",
		networkRequired: "ネットワークは必須です",
		networkNameRequired: "ネットワーク名は必須です",
		resourceGroupIdRequired: "リソースグループ ID は必須です",
		securityGroupIdRequired: "セキュリティグループ ID は必須です",
		subnetOcidRequired: "Subnet OCID は必須です",
		subnetIdRequired: "サブネット ID は必須です",
		subnetNameRequired: "サブネット名は必須です",
		subscriptionIdRequired: "サブスクリプション ID は必須です",
		tenancyOcidRequired: "Tenancy OCID は必須です",
		tenantIdRequired: "テナント ID は必須です",
		credKeyHex: "16 バイトのコンテンツキーを、32桁の16進数で指定してください",
		credAccessKeyIdRequired: "アクセスキー ID は必須です",
		credAzureClientSecret: "クライアント シークレットは必須です",
		credAzureClientCertificate:
			"PEM 証明書と暗号化されていない秘密鍵を入力してください",
		credS3ExternalId:
			"IAM ロールの信頼ポリシーに設定した外部 ID を入力してください",
		credS3Md5MetaTag:
			"メタデータキーには英数字、ピリオド、アンダースコア、ハイフンを使ってください",
		credAccountKeyRequired: "アカウントキーは必須です",
		credAccountNameRequired: "アカウント名は必須です",
		credBucketNameRequired: "バケット名は必須です",
		credHmacAccessKeyRequired: "HMAC アクセスキーは必須です",
		credHmacSecretRequired: "HMAC シークレットは必須です",
		credHostRequired: "ホストは必須です",
		credMslStreamId: "ストリーム ID は正の整数で入力してください",
		credMslEventName: "イベント名は必須です",
		credLabelRequired: "ラベルは必須です",
		credLoginRequired: "ログイン名は必須です",
		credServiceAccountJson:
			"サービスアカウントキー JSON(client_email、private_key)を指定してください",
		credIamRoleArn:
			"IAM ロール ARN(arn:aws:iam::<account>:role/<name>)を指定してください",
		credValidJson: "有効な JSON を指定してください",
		credNamespaceRequired: "Namespace は必須です",
		credNexguardLicenseRequired: "NexGuard ライセンスは必須です",
		credPasswordRequired: "パスワードは必須です",
		credPasswordOrDecryptionKey:
			"password か decryptionKey の少なくとも一方を指定してください",
		credMslDigestBothOrNeither:
			"Digest のユーザー名とパスワードは両方指定するか、両方とも空欄にしてください。片方だけでは、起動準備時に Bitmovin が拒否します",
		credMslEdgeTooLong: "エッジベース URL は 512 文字以内で入力してください",
		credMslEdgeInvalid:
			"エッジベース URL は絶対 https URL(https://ホスト/パス)で入力してください",
		credMslEdgeScheme:
			"エッジベース URL は https を使用してください — 視聴者は TLS 経由でのみストリームを読み込みます",
		credMslEdgeUserinfo:
			"エッジベース URL に認証情報(user:pass@host)を埋め込まないでください — このリンクは全視聴者に配られます",
		credMslEdgeQuery:
			"エッジベース URL にクエリやフラグメントを含めないでください — 署名付き再生 URL ではなく、イベントのルートを指定します",
		credMslEdgeTrailingSlash:
			"エッジベース URL の末尾にスラッシュを付けないでください — マニフェスト名はアプリが付加します",
		credMslEdgePrivateHost:
			"エッジベース URL には公開ホストを指定してください — localhost やプライベート/リンクローカルアドレスには視聴者が到達できません",
		credRegionRequired: "リージョンは必須です",
		credSecretAccessKeyRequired: "シークレットアクセスキーは必須です",
		credUsernameRequired: "ユーザー名は必須です",
		scheduleFeederDerivedOnly:
			"ファイル入力の予定は、番組スケジュールの作成時に自動設定されます。個別に手動登録することはできません",
		scheduleAirAtStartOnly:
			"放送開始デッドラインは START スケジュールにのみ設定できます",
		scheduleAirAtAfterFireAt: "放送開始時刻は実行時刻より後に設定してください",
		scheduleFireAtRequired:
			"実行時刻は必須です（自動リードで計算する場合を除く）",
		scheduleAutoLeadStartOnly:
			"自動リードは START スケジュールにのみ設定できます",
		scheduleAutoLeadNeedsAirAt: "自動リードには放送開始時刻が必要です",
		scheduleSlateContent:
			"スレートのスケジュールには挿入コンテンツの指定が必要です",
		scheduleSlateDuration: "スレートのスケジュールには再生時間が必要です",
		scheduleSlateAccount:
			"スレートのスケジュールには Bitmovin アカウントの指定が必要です",
		scheduleContentFieldsSlateOnly:
			"コンテンツ関連の項目は SLATE_IN のみで指定できます",
		alertThresholdRequired: "数値系のアラートルールにはしきい値が必要です",
		alertThresholdNotAllowed:
			"しきい値は BITRATE_BELOW と FPS_BELOW でのみ指定できます",
		zTooSmallItemsOne: "1 件以上必要です",
		zTooSmallItems: "{minimum} 件以上必要です",
		zTooBigItemsOne: "1 件以内にしてください",
		zTooBigItems: "{maximum} 件以内にしてください",
		zRequired: "必須です",
		zTooSmallChars: "{minimum} 文字以上で入力してください",
		zTooBigChars: "{maximum} 文字以内で入力してください",
		zTooSmallNumber: "{minimum} 以上を指定してください",
		zTooBigNumber: "{maximum} 以下を指定してください",
		zTooSmallExclusive: "{minimum} より大きい値を指定してください",
		zTooBigExclusive: "{maximum} より小さい値を指定してください",
		zInvalidType:
			"入力値の型が正しくありません({expected} が必要です。受け取った値: {received})",
		zInvalidFormat: "{detail}(形式が正しくありません)",
	},
} as const satisfies Messages;
