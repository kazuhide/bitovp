import type { Locale } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";

export function timelinePreparationMessage(locale: Locale) {
	return locale === "ja"
		? "「ソース」でクラウド連結またはエンコード用素材を準備してください。"
		: "In Sources, prepare cloud concatenation or an encoding input.";
}

const en = {
	cloud: "Prepare cloud concatenation",
	cloudPending: "Preparing cloud concatenation…",
	cloudReady: "Cloud concatenation ready",
	cloudHelp:
		"Cloud concatenation joins V1 and A1 with Encoder 3.0.0 when you start encoding from Review.",
	gaps: "Preparation creates only a black and silent clip for gaps.",
	noGaps: "There are no gaps, so preparation creates no media.",
	fallback: "Use Prepare encoding input to render the full MP4.",
	unsupported:
		"This edit or encoding configuration cannot use cloud concatenation.",
	version:
		"For supported H.264/AAC edits, enter 3.0.0 under Basics → Encoder version → Pinned version…",
	bake: "Prepare encoding input",
	bakePending: "Preparing encoding input…",
	bakeReady: "Encoding input ready",
	cancel: "Cancel",
	output: "Choose output storage.",
	limit: "Encoding input preparation supports up to one hour.",
	details: "Preparation details",
	bakeHelp:
		"“Prepare encoding input” combines V1 and A1 in output storage at the primary video's resolution and FPS. It re-encodes 8-bit BT.709 SDR to H.264 CRF12 / AAC 320 kbps with some quality loss. Maximum 1 hour and 4 GiB. Editing invalidates this preparation.",
	failed:
		"Preparation failed. Check the sources and output storage, then try again.",
	errors: {
		TIMELINE_CLOUD_UNSUPPORTED: "This edit cannot use cloud concatenation.",
		invalidResponse:
			"The preparation does not match the current edit. Prepare it again.",
		expired: "Preparation expired. Prepare this timeline again.",
		PREPARATION_SOURCE_UNSUPPORTED:
			"Use 8-bit BT.709 SDR video with square pixels and no rotation.",
		PREPARATION_OUTPUT_UNSUPPORTED:
			"Select S3-compatible or GCS HMAC storage with read and write access.",
		PREPARATION_OUTPUT_UNVERIFIED:
			"Could not verify the saved media. Prepare it again.",
		SOURCE_CHANGED:
			"A source changed. Inspect the sources again before preparing.",
		OUTPUT_LIMIT: "The prepared file reached 4 GiB. Shorten the timeline.",
		TIMELINE_INTERVAL_TOO_SHORT:
			"Extend video intervals shorter than one frame.",
		TIMED_OUT: "Preparation timed out. Shorten the timeline and try again.",
	},
};

const ja: typeof en = {
	cloud: "クラウド連結を準備",
	cloudPending: "クラウド連結を準備中…",
	cloudReady: "クラウド連結：準備済み",
	cloudHelp:
		"確認画面でエンコードを開始すると、Encoder 3.0.0 が V1 と A1 を連結します。",
	gaps: "準備時は空白用の黒画面・無音クリップだけを作成します。",
	noGaps: "空白がないため、準備時にファイルは作成しません。",
	fallback: "全編を MP4 にする場合は「エンコード用素材を準備」を選びます。",
	unsupported: "この編集内容またはエンコード設定ではクラウド連結を使えません。",
	version:
		"対応する H.264/AAC 構成でクラウド連結を使うには、「基本」→「エンコーダーバージョン」→「バージョンを固定…」で 3.0.0 を入力してください。",
	bake: "エンコード用素材を準備",
	bakePending: "エンコード用素材を準備中…",
	bakeReady: "エンコード用素材：準備済み",
	cancel: "キャンセル",
	output: "出力ストレージを選択してください。",
	limit: "エンコード用素材の準備は1時間までです。",
	details: "準備の仕様",
	bakeHelp:
		"「エンコード用素材を準備」では V1 と A1 を 1 本にまとめ、出力ストレージに保存します。主映像の解像度と FPS を保ち、8bit・BT.709 SDR を H.264 CRF12／AAC 320 kbps で再エンコードするため、画質が変わります。最大 1 時間かつ 4 GiB。編集を変更すると再準備が必要です。",
	failed:
		"準備できませんでした。素材と出力ストレージを確認して再試行してください。",
	errors: {
		TIMELINE_CLOUD_UNSUPPORTED: "この編集内容ではクラウド連結を使えません。",
		invalidResponse:
			"準備結果が現在の編集内容と一致しません。もう一度準備してください。",
		expired: "準備結果の有効期限が切れました。もう一度準備してください。",
		PREPARATION_SOURCE_UNSUPPORTED:
			"色特性を確認できる8bit・BT.709 SDRの映像が必要です。HDR・10bit・回転付き・アナモルフィック素材は今回の準備に対応していません。",
		PREPARATION_OUTPUT_UNSUPPORTED:
			"読み書きできるS3互換またはGCS HMACの出力ストレージが必要です。",
		PREPARATION_OUTPUT_UNVERIFIED:
			"保存した素材を検証できませんでした。再準備してください。",
		SOURCE_CHANGED:
			"素材が更新されています。素材を再解析して準備してください。",
		OUTPUT_LIMIT:
			"準備する素材が4GiBの上限に達しました。タイムラインを短くしてください。",
		TIMELINE_INTERVAL_TOO_SHORT:
			"1フレームより短い映像区間があります。区間を伸ばしてください。",
		TIMED_OUT:
			"準備が制限時間を超えました。タイムラインを短くして再試行してください。",
	},
};

export function usePreparationLabels() {
	const { locale } = useT();
	return locale === "ja" ? ja : en;
}
