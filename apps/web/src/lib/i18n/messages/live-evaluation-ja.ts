export const liveEvaluation = {
	general: "一般配信",
	operations: "伝送・運用",
	platforms: "外部オリジン連携・実験",
	chooseStorage:
		"S3、S3 互換、Google Cloud Storage、Azure Blob の認証情報を選び、バケットまたはコンテナを指定してください。",
	region:
		"日本から送出する場合は、選択できれば AWS_AP_NORTHEAST_1（東京）も候補になります。",
	followOutput: "配信先に合わせる",
	noAudio: "映像のみ",
	path: "出力先フォルダー　{path}",
	reuse:
		"このフォルダーは作成済みのチャンネルで使用しています。新しいフォルダーを生成してください。",
	overwrite:
		"同じフォルダーに同名で配信すると、既存のファイルを上書きするおそれがあります。",
	outside:
		"配信先の外に録画するため、再配信時の保存先が変わります。初回は {first}、2回目の例は {next} です。",
	confirm: "録画先を確認しました",
	billing:
		"作成すると配信の準備が始まり、映像を送る前から料金が発生することがあります。送出を止めてもブラウザーを閉じても配信は続くため、試験後にチャンネルを停止してください。",
	requested: "指定リージョン・エンコーダー",
	processing: "処理クラス",
	inputs: "{kind}（{count}系統）",
	fixed: "固定 RTMPS",
	dynamic: "動的 RTMP",
	generated: "配信のたびに送出機のキーを更新します。",
	assigned: "割り当てを確認した後、送出機の設定を再利用できます。",
	reserved: "予約キー",
	shutdown: "自動停止",
	first: "初回接続待ち {minutes} 分",
	idle: "入力断 {seconds} 秒",
	limit: "配信時間の上限 {minutes} 分",
	unlimited: "配信時間の上限なし",
	paths: "出力パス",
	recording: "録画先",
	relay: "専用の取り込み先のルートは再配信時も共通です。",
	isolated: "再配信時は配信回ごとに別のフォルダーへ保存します。",
	demo: "デモで参照できる保存先は模擬の S3 と S3 互換ストレージです。実際の映像送出やエンコーダーへの接続は行いません。",
} as const;

export const liveEvaluationSetup = {
	"ott-1080p-abr": "1080p 4段の標準配信",
	"ott-1080p-abrHelp":
		"30 fps の映像を固定 RTMPS で送り、HLS と DASH の両方で画質の切り替えを確認します。",
	"ott-1080p60-sports": "スポーツ向け 1080p60",
	"ott-1080p60-sportsHelp":
		"60 fps の送出元を用意し、アカウントで Custom Live を利用できるか確認してください。",
	"low-latency-fmp4": "2秒セグメントの配信",
	"low-latency-fmp4Help":
		"2秒のセグメントで HLS と DASH の遅延を測ります。再生端末のバッファーも遅延に影響します。",
	"srt-redundant": "SRT の主系・予備系",
	"srt-redundantHelp":
		"2088 番と 2089 番に SRT で別々に送り、主系を切断して予備系への切り替えを確認します。",
	"redundant-rtmps-dvr": "RTMPS 2系統と10分の追いかけ再生",
	"redundant-rtmps-dvrHelp":
		"異なるキーで2系統に送出します。10分を超えたら巻き戻しを試してください。",
	"scte35-ad-dvr": "SCTE-35 広告マーカー",
	"scte35-ad-dvrHelp":
		"手動でキューを挿入し、HLS の広告区間を確認します。入力に含まれる SCTE-35 信号の伝送は別途確認してください。",
	"live-archive-mp4": "ライブ配信と MP4 録画",
	"live-archive-mp4Help":
		"配信する映像と音声を各1本録画します。配信を停止してから MP4 ファイルを再生してください。",
	"cmaf-abr-30fps": "MediaPackage v2 向け（CMAF・30 fps）",
	"cmaf-abr-30fpsHelp":
		"固定 RTMPS で入力し、Live Media Ingest の取り込み先に映像3段と音声1本を1.6秒の CMAF セグメントで送ります。",
} as const;

export const liveEvaluationGallery = {
	"ott-1080p-abr": {
		title: liveEvaluationSetup["ott-1080p-abr"],
		description: liveEvaluationSetup["ott-1080p-abrHelp"],
	},
	"ott-1080p60-sports": {
		title: liveEvaluationSetup["ott-1080p60-sports"],
		description: liveEvaluationSetup["ott-1080p60-sportsHelp"],
	},
	"low-latency-fmp4": {
		title: liveEvaluationSetup["low-latency-fmp4"],
		description: liveEvaluationSetup["low-latency-fmp4Help"],
	},
	"srt-redundant": {
		title: liveEvaluationSetup["srt-redundant"],
		description: liveEvaluationSetup["srt-redundantHelp"],
	},
	"redundant-rtmps-dvr": {
		title: liveEvaluationSetup["redundant-rtmps-dvr"],
		description: liveEvaluationSetup["redundant-rtmps-dvrHelp"],
	},
	"scte35-ad-dvr": {
		title: liveEvaluationSetup["scte35-ad-dvr"],
		description: liveEvaluationSetup["scte35-ad-dvrHelp"],
	},
	"live-archive-mp4": {
		title: liveEvaluationSetup["live-archive-mp4"],
		description: liveEvaluationSetup["live-archive-mp4Help"],
	},
	"cmaf-abr-30fps": {
		title: liveEvaluationSetup["cmaf-abr-30fps"],
		description: liveEvaluationSetup["cmaf-abr-30fpsHelp"],
	},

	"mediapackage-v1": {
		title: "MediaPackage v1 向け（HLS / TS）",
		description:
			"HLS プレイリストと H.264・AAC を多重化した TS を非公開の S3 互換フォルダーに保存します。外部オリジンへの転送は別途設定します。",
	},
	msl5: {
		title: "Akamai MSL5（CMAF）",
		description:
			"既存の MSL5 ストリームへ 720p で配信します。配信先に合わせて形式を選択してください。",
	},
	moq: {
		title: "MoQ（200 ミリ秒のセグメント）",
		description:
			"対応するリレーとプレイヤーで Media over QUIC を試します。開始前に仕様のバージョンを確認してください。",
	},
} as const;
