import type { Locale } from "@/lib/i18n";

const en = {
	fileHint:
		"Choose a UTF-8 file up to 2 MiB and 10,000 cues in time order. Use numbered SRT, basic WebVTT, TTML with explicit media times or text ASS. The browser reads this file locally.",
	syntax:
		"Check the subtitle format and time order. Use SRT, WebVTT, TTML with explicit cue times or text ASS.",
	text: "Text and spacing",
	textHint:
		"Review consecutive repetitions, brackets, invisible or replacement characters and cues with no visible text. The suggested limits are adjustable.",
	minGapMs: "Minimum gap (ms)",
	maxHoldMs: "Maximum duration (ms)",
	gapHint:
		"Check the gap since the furthest previous cue end. A value of 0 allows touching cues.",
	holdHint: "Flag each cue displayed longer than this limit.",
	shortGap: "Short gap",
	longHold: "Long duration",
	duplicate: "Repeated text",
	invisible: "Invisible control",
	replacement: "Replacement character",
	blank: "No visible text",
	brackets: "Unpaired brackets",
	speech: "Speech timing",
	speechHint:
		"Select a timed transcript, a local recording or both. Use the same cut and clock as the subtitles. Results are local review aids. They do not change the QC verdict.",
	transcript: "Timed transcript",
	transcriptHint:
		'Use a timed subtitle file or a UTF-8 JSON file up to 2 MiB. For example, {"segments":[{"start":1,"end":2,"text":"Hello","translation":"こんにちは","confidence":0.93}]}. Seconds use decimals. Translation and confidence are optional. Word timestamps use words, word, start and end.',
	reference: "Reference translation",
	referenceHint:
		"Use a translation into the subtitle language with exactly the same times and order as the transcript. Embedded translations can also be used. Matching text does not establish translation quality.",
	audio: "Local audio or video",
	audioHint:
		"Choose a single audio track starting at the timeline origin. PCM WAV supports up to 4 hours. Other supported clips require browser decoding and must be within 64 MiB and 20 minutes. Audio activity is an estimate and may include music.",
	audioFailed:
		"Could not measure this track. Choose a complete PCM WAV or a shorter clip supported by the browser.",
	invalid:
		"Check encoding, timestamps, text and file size. Use a timed UTF-8 file up to 2 MiB.",
	mismatch:
		"Reference times or sequence differ. Choose translations matching every transcript interval.",
	remove: "Remove",
	comparison: "Language match",
	comparisonHint:
		"Use the original text for the same language. For a different language, supply a reference translation or translate the transcript on the server.",
	same: "Same language",
	translation: "Different languages",
	language: "Subtitle language",
	languageHint:
		"Choose the language to translate the transcript into on the server.",
	removeModel: "Clear model translation",
	modelUsed: "Model translation",
	embedded: "In transcript",
	startMs: "Start tolerance (ms)",
	endMs: "End tolerance (ms)",
	limitsHint:
		"Subtract speech time from subtitle time. Positive values indicate later subtitles. Start and end have separate tolerances. Equality is within the selected tolerance.",
	none: "Not measured",
	ready: "Loaded",
	pending: "Reading",
	failed: "Unavailable",
	source: "Evidence",
	sourceHint:
		"Transcript timing uses matched text. Audio timing uses isolated speech-like activity and can include other sounds. The two measurements remain separate.",
	results: "Show intervals",
	filterHint:
		"Review timing exceptions, unresolved matches and possible omissions. The complete list includes annotations and matching text.",
	all: "All intervals",
	review: "Needs review",
	outside: "Outside tolerance",
	unmatched: "Unresolved",
	prev: "Previous intervals",
	next: "Next intervals",
	jump: "Jump to",
	start: "Start",
	end: "End",
	caption: "Subtitle",
	voice: "Speech",
	relation: "Match",
	relationsHint:
		"The summary counts unique text matches in order. It excludes ambiguous matches, ASR confidence below 65% and model translations. Confidence values come from the transcript.",
	confidenceLabel: "ASR confidence",
	matchCount: "Measured pairs",
	timingHint:
		"The median uses signed offsets. The absolute median and 95th percentile show error size. A drift estimate requires at least five matches over 30 seconds.",
	median: "Median",
	absolute: "Median absolute error",
	percentile: "95th percentile",
	trend: "Pattern",
	insufficient: "Too few matches",
	within: "Within tolerance",
	offset: "Consistent offset",
	drift: "Gradual drift",
	local: "Local variation",
	exact: "Text match",
	model: "Model suggestion",
	unresolved: "Unresolved match",
	annotation: "Possible non-dialogue",
	omission: "Possible missing subtitle",
	confidence: "Low ASR confidence",
	repeated: "Ambiguous wording",
	differentNumber: "Different numbers",
	noTranslation: "No reference translation",
	similar: "Similar wording",
	isolated: "Isolated activity",
	multiple: "Multiple intervals",
	noActivity: "No activity detected",
	noCaption: "Activity without subtitles",
	unobserved: "Audio coverage incomplete",
	referenceOnly:
		"Translation accuracy requires review. Audio activity estimates can include music or effects. Source identity is unverified.",
	audioLength: "Measured audio",
	audioTrack: "Audio channels",
	voicePlot: "Subtitle, transcript and estimated activity near the playhead",
	noMatches: "No intervals match this filter",
	trigger: "Check",
	noConfidence: "Not supplied",
	noOffset: "Offset unknown",
	checks: "Local subtitle checks",
};

const ja: Record<keyof typeof en, string> = {
	fileHint:
		"この端末で UTF-8 の字幕ファイルを読み込みます。上限は 2 MiB、1 万件です。時刻順の連番付き SRT、基本形式の WebVTT、時刻を明示した TTML、テキストの ASS を選んでください。",
	syntax:
		"字幕の形式と時刻順を確認してください。SRT、WebVTT、時刻を明示した TTML、テキストの ASS に対応しています。",
	text: "表記と表示間隔",
	textHint:
		"直前と同じ字幕、括弧の不一致、見えない文字や置換文字、本文が空の字幕を探します。表示間隔と表示時間の基準は変更できます。",
	minGapMs: "最短の表示間隔 (ms)",
	maxHoldMs: "最長の表示時間 (ms)",
	gapHint:
		"先に出た字幕がすべて消えてから次の字幕が出るまでの間隔です。連続表示を許す場合は 0 を選びます。",
	holdHint: "この時間を超えて表示する字幕を抽出します。",
	shortGap: "表示間隔が短い",
	longHold: "表示時間が長い",
	duplicate: "直前と同じ字幕",
	invisible: "見えない制御文字",
	replacement: "置換文字あり",
	blank: "表示する文字なし",
	brackets: "括弧の不一致",
	speech: "発話とのずれ",
	speechHint:
		"字幕と編集内容や開始位置が同じ文字起こしや音声を選んでください。確認結果はこの端末で表示します。保存済みの QC 判定は変わりません。",
	transcript: "時刻付き文字起こし",
	transcriptHint:
		'時刻付き字幕か、UTF-8 の JSON を選びます。上限は 2 MiB です。例 {"segments":[{"start":1,"end":2,"text":"Hello","translation":"こんにちは","confidence":0.93}]}。時刻は秒単位で、対訳と信頼度は省略できます。単語ごとの時刻には words、word、start、end を使います。',
	reference: "対訳ファイル",
	referenceHint:
		"対訳は区間の時刻と順序を文字起こしにそろえてください。文字起こしに含めた対訳も使えます。表記が一致しても訳の正しさは別に確認してください。",
	audio: "手元の音声・映像",
	audioHint:
		"音声が 1 トラックで、映像と開始位置が同じファイルを選んでください。上限は PCM WAV が 4 時間、ブラウザーで音声を取り出せる他の形式が 64 MiB・20 分です。音楽を発話と誤認することがあります。",
	audioFailed:
		"音声を測定できません。PCM WAV か、このブラウザーが対応する短い素材を選んでください。",
	invalid:
		"文字コード、時刻、本文、ファイルサイズを確認してください。UTF-8 の時刻付きファイルに対応しています。上限は 2 MiB です。",
	mismatch:
		"対訳の時刻か順序が異なります。全区間が文字起こしと対応する対訳を選んでください。",
	remove: "解除",
	comparison: "発話と字幕の言語",
	comparisonHint:
		"同じ言語なら原文を照合します。言語が異なる場合は、対訳を読み込むか、サーバー内で文字起こしを翻訳します。",
	same: "同じ言語",
	translation: "異なる言語",
	language: "字幕の言語",
	languageHint: "サーバー内で翻訳するときは、訳文の言語を選びます。",
	removeModel: "モデルの訳を解除",
	modelUsed: "モデルによる翻訳",
	embedded: "文字起こしに付属",
	startMs: "開始の許容範囲 (ms)",
	endMs: "終了の許容範囲 (ms)",
	limitsHint:
		"字幕の時刻から発話の時刻を引いた値です。正の値は字幕の遅れを示します。開始と終了は別々に設定でき、指定した値までは許容範囲に含みます。",
	none: "未測定",
	ready: "読み込み済み",
	pending: "読み込み中",
	failed: "測定できません",
	source: "照合対象",
	sourceHint:
		"文字起こしは文言の対応、音声は単独の発話と推定した区間を使います。音声には発話以外の音も含まれるため、結果は分けて表示します。",
	results: "表示する区間",
	filterHint:
		"ずれが大きい区間、対応が不明な区間、字幕が抜けた可能性のある区間を確認します。全区間には注記や表記が一致した字幕も含みます。",
	all: "全区間",
	review: "要確認",
	outside: "許容範囲外",
	unmatched: "対応不明",
	prev: "前の区間",
	next: "次の区間",
	jump: "移動",
	start: "開始",
	end: "終了",
	caption: "字幕",
	voice: "発話",
	relation: "対応",
	relationsHint:
		"表記と順序から対応が決まる区間を集計します。文字起こしに記録された音声認識の信頼度が 65% 未満の区間や、モデルの訳で照合した区間は集計から除きます。",
	confidenceLabel: "音声認識の信頼度",
	matchCount: "測定した組数",
	timingHint:
		"中央値には正負の符号を付けます。ずれの大きさには絶対値の中央値と 95 パーセンタイルを使います。ずれが徐々に変わるか調べるには 30 秒以上にわたる 5 組以上の対応が必要です。",
	median: "中央値",
	absolute: "絶対誤差の中央値",
	percentile: "95 パーセンタイル",
	trend: "ずれの傾向",
	insufficient: "対応数が不足",
	within: "許容範囲内",
	offset: "一定のずれ",
	drift: "徐々に変化",
	local: "部分的なずれ",
	exact: "表記が一致",
	model: "モデルによる候補",
	unresolved: "対応不明",
	annotation: "注記・歌詞などの可能性",
	omission: "字幕抜けの可能性",
	confidence: "音声認識の信頼度が低い",
	repeated: "表記だけでは対応不明",
	differentNumber: "数値に違いあり",
	noTranslation: "対訳なし",
	similar: "表記が類似",
	isolated: "単独の発話候補",
	multiple: "複数区間が重なる",
	noActivity: "発話候補なし",
	noCaption: "字幕がない発話候補",
	unobserved: "音声の測定範囲が不足",
	referenceOnly:
		"訳の正しさは別に確認してください。発話候補に音楽や効果音が含まれることがあります。検査した映像と同じ素材かどうかは確認していません。",
	audioLength: "測定した音声の長さ",
	audioTrack: "音声のチャンネル数",
	voicePlot: "再生位置付近の字幕、文字起こし、発話候補",
	noMatches: "該当する区間はありません",
	trigger: "確認項目",
	noConfidence: "記録なし",
	noOffset: "ずれは不明",
	checks: "この端末での字幕検査",
};

export type SubtitleCopy = typeof en;
export function subtitleCopy(locale: Locale): SubtitleCopy {
	return locale === "ja" ? ja : en;
}
