import "server-only";
import type { Locale } from "@/lib/i18n";

const en = {
	back: "VOD jobs",
	file: "Choose or drop an XML or JSON file",
	fileLimit: "Use a UTF-8 file up to 256 KiB.",
	sourceDocument: "Work order document",
	format: "Format",
	template: "Default VOD template",
	documentTemplate: "Use template IDs in the document",
	templateFailed: "Template list unavailable. Reload to retry.",
	mapping: "Mapping profile (JSON)",
	mappingHint: "Leave blank for the built-in work order fields.",
	mappingError: "Enter a valid JSON mapping profile.",
	pricing: "Estimate assumptions",
	repeats: "Monthly repeats of this batch",
	contractRate: "USD per billable encoding minute",
	rateOptional: "Optional. Use your contract rate.",
	contractRateInvalid: "Enter a non-negative USD rate up to 100.",
	billing: "AISA billing",
	contract: "Contract addend",
	payg: "Public pay-as-you-go",
	allowance: "PAYG AISA minutes still available",
	selection: "Apply AISA when queuing",
	flagged: "Flagged orders",
	all: "All orders",
	off: "Off",
	preview: "Preview work orders",
	previewing: "Building preview…",
	review: "Work order preview",
	policyActive: "Region allowlist and public ACL checks active",
	policyInactive: "Public ACL check active. Region allowlist unset.",
	order: "Work order",
	priority: "Priority",
	region: "Encoding regions",
	plan: "Encoding plan",
	operationCount: "Operations",
	encoding: "Estimated billable encoding minutes",
	baseUsd: "Estimated encoding USD",
	estimateInput: "Declared input",
	encodeFactors: "Output × input codec × input bitrate × passes",
	estimateNote:
		"Encoding estimates use declared duration and the shown plan. Unsupported or missing factors give an unknown total. Storage, egress, taxes, allowances and discounts are outside the encoding estimate.",
	scenarioNote:
		"AISA-only estimate for the supplied monthly repeats. All-orders assumes an AISA-enabled template for every order.",
	monthly: "Monthly AISA scenarios",
	scenario: "AISA coverage",
	inputMinutes: "Input minutes",
	addend: "Added billable minutes",
	estimatedUsd: "Estimated USD",
	unknown: "Unknown",
	bundle: "Compatible delivery bundles",
	bundleNote:
		"These S3 deliveries can share one encoding at the same relative paths. Queueing keeps the orders separate.",
	saved: "Billable encoding minutes saved",
	queue: "Queue encoding",
	queueReady: "Queue all eligible orders",
	accepted: "Queued",
	queuing: "Queuing…",
	queued: "Open queued job",
	inspectFailed: "Review job",
	queueFailed: "Check the existing job before continuing.",
	queueUnconfirmed:
		"Queue delivery is unconfirmed. Check the job and preview again to continue.",
	recovered: "Open recovered job",
	receiptPending:
		"An earlier submission is still unresolved. Preview again to check its receipt.",
	receiptFailed:
		"Batch paused. Check the job and preview again once processing resumes.",
	receiptCanceled:
		"This job was canceled. To avoid duplicate charges, prepare a separate document with only unsent orders.",
	receiptGone:
		"The earlier job was removed. To avoid duplicate charges, prepare a separate document with only unsent orders.",
	receiptQuarantined:
		"This row’s receipt could not be verified. Preview again to check it.",
	receiptStorage:
		"Could not read or update the saved work order batch. Restore browser storage and preview again.",
	error: "The work order request failed.",
	previewChanged: "The plan changed. Preview again before queuing.",
	security: {
		AZURE_OUTPUT_ACCOUNT_CHANGED:
			"The Azure storage account changed or is unavailable. Select a credential for the intended storage account, save the template and preview again.",
		PUBLIC_READ: "The plan contains a public output ACL.",
		REGION_OUTSIDE_ALLOWLIST:
			"An encoding or fallback region is outside the deployment allowlist.",
		SUPPLEMENT_SOURCE_UNSUPPORTED:
			"Choose a template without a separate caption source supplement.",
		QC_MIRROR_PATH_UNSUPPORTED:
			"Set a relative, non-empty QC mirror folder in the template.",
		AISA_TEMPLATE_REQUIRED:
			"Choose a template with AISA configured for this order.",
		SOURCE_MAPPING_REQUIRED: "Map each source site in this template.",
		TEMPLATE_NOT_FOUND:
			"This VOD template is unavailable in the current organization.",
		ACCOUNT_MISSING: "Select a template with an available encoding account.",
		NO_ACCOUNT_ID: "Select a template with an encoding account.",
		INPUT_PREPARATION_INVALID:
			"Prepare this input in the VOD wizard before queuing.",
		XML_DTD_DISABLED: "Use XML without a DTD.",
		INVALID_XML: "Enter well-formed XML.",
		INVALID_JSON: "Enter valid JSON.",
		DOCUMENT_TOO_LARGE: "Use a document up to 256 KiB.",
		ORDER_COUNT: "Map between 1 and 40 work orders.",
		DUPLICATE_ORDER: "Order IDs must be unique.",
		NON_SCALAR_FIELD: "The mapped field must resolve to one value.",
		INVALID_FIELD: "Check the mapped field.",
	} as Readonly<Record<string, string>>,
};

const ja: typeof en = {
	back: "VOD ジョブ",
	file: "XML または JSON ファイルを選択・ドロップ",
	fileLimit: "UTF-8、最大 256 KiB",
	sourceDocument: "作業指示",
	format: "形式",
	template: "既定の VOD テンプレート",
	documentTemplate: "作業指示内のテンプレート ID を使用",
	templateFailed:
		"テンプレート一覧を取得できません。ページを再読み込みしてください。",
	mapping: "マッピングプロファイル（JSON）",
	mappingHint: "空欄の場合は標準の作業指示フィールドを使用します。",
	mappingError: "有効な JSON マッピングプロファイルを入力してください。",
	pricing: "試算条件",
	repeats: "このバッチの月間実行回数",
	contractRate: "課金対象エンコード 1 分あたりの USD",
	rateOptional: "任意。契約単価を入力してください。",
	contractRateInvalid: "0〜100 の USD 単価を入力してください。",
	billing: "AISA 課金方式",
	contract: "契約に基づく課金分数加算",
	payg: "公開従量単価",
	allowance: "今月利用できる AISA 無償分数",
	selection: "投入時の AISA 適用",
	flagged: "指定案件のみ",
	all: "全件",
	off: "無効",
	preview: "投入前に確認",
	previewing: "プランを確認中…",
	review: "作業指示の確認",
	policyActive: "許可リージョン・公開 ACL を検査",
	policyInactive: "公開 ACL を検査。許可リージョンは未設定",
	order: "作業指示",
	priority: "優先度",
	region: "エンコードリージョン",
	plan: "エンコードプラン",
	operationCount: "操作数",
	encoding: "推定課金エンコード分数",
	baseUsd: "推定エンコード費用（USD）",
	estimateInput: "申告入力情報",
	encodeFactors: "出力 × 入力コーデック × 入力ビットレート × パス数",
	estimateNote:
		"入力尺の申告値とプランから試算します。倍率の根拠が不足する場合は不明と表示します。ストレージ・転送・税・無料枠・割引はエンコード試算の対象外です。",
	scenarioNote:
		"入力した月間実行回数に基づく AISA 費用の試算です。全件適用は各案件に AISA 対応テンプレートがある場合を想定します。",
	monthly: "月間 AISA 費用の比較",
	scenario: "対象",
	inputMinutes: "入力分数",
	addend: "追加課金分数",
	estimatedUsd: "推定費用（USD）",
	unknown: "不明",
	bundle: "束ねられる納品",
	bundleNote:
		"同じ相対パスを使う S3 納品は 1 回のエンコードで配布できます。一括投入でもジョブは案件ごとに作成します。",
	saved: "削減できる課金エンコード分数",
	queue: "エンコードを投入",
	queueReady: "投入可能な案件を一括投入",
	accepted: "投入済み",
	queuing: "投入中…",
	queued: "投入済みジョブを開く",
	inspectFailed: "ジョブを確認",
	queueFailed: "既存ジョブの状態を確認してから続けてください。",
	queueUnconfirmed:
		"キューへの登録を確認できません。ジョブの状態を確認し、もう一度投入前確認を実行してください。",
	recovered: "復元したジョブを開く",
	receiptPending:
		"先の投入結果を確認中です。もう一度投入前確認を実行すると、受領記録を確認できます。",
	receiptFailed:
		"一括投入を停止しました。ジョブの状態を確認し、処理の再開後にもう一度投入前確認を実行してください。",
	receiptCanceled:
		"このジョブはキャンセルされています。二重課金を避けるため、未投入の案件だけを別の作業指示にまとめてください。",
	receiptGone:
		"先に投入したジョブは削除されています。二重課金を避けるため、未投入の案件だけを別の作業指示にまとめてください。",
	receiptQuarantined:
		"この行の受領記録を確認できません。もう一度投入前確認を実行してください。",
	receiptStorage:
		"受付記録を読み書きできません。ブラウザーの保存設定や空き容量を確認し、もう一度投入前確認を実行してください。",
	error: "作業指示を処理できませんでした。",
	previewChanged: "プランが変わりました。再度確認してから投入してください。",
	security: {
		AZURE_OUTPUT_ACCOUNT_CHANGED:
			"Azure ストレージ アカウントが変更されたか、利用できません。対象のストレージ アカウントに合う認証情報を選び、テンプレートを保存してから再度投入前確認を実行してください。",
		PUBLIC_READ: "プランに公開読み取りの ACL が含まれています。",
		REGION_OUTSIDE_ALLOWLIST:
			"プランまたはフォールバックのリージョンが許可範囲外です。",
		SUPPLEMENT_SOURCE_UNSUPPORTED:
			"別ファイルの字幕を参照する補助設定のないテンプレートを選択してください。",
		QC_MIRROR_PATH_UNSUPPORTED:
			"テンプレートの QC ミラーに有効な相対フォルダを設定してください。",
		AISA_TEMPLATE_REQUIRED: "AISA を設定済みのテンプレートを指定してください。",
		SOURCE_MAPPING_REQUIRED:
			"テンプレートの各入力箇所にファイルを割り当ててください。",
		TEMPLATE_NOT_FOUND:
			"現在の組織で利用できる VOD テンプレートを指定してください。",
		ACCOUNT_MISSING:
			"利用可能なエンコードアカウントを持つテンプレートを選択してください。",
		NO_ACCOUNT_ID: "エンコードアカウントを含むテンプレートを指定してください。",
		INPUT_PREPARATION_INVALID:
			"VOD ウィザードで入力を準備してから投入してください。",
		XML_DTD_DISABLED: "DTD のない XML を使用してください。",
		INVALID_XML: "正しい形式の XML を入力してください。",
		INVALID_JSON: "正しい形式の JSON を入力してください。",
		DOCUMENT_TOO_LARGE: "256 KiB 以下のファイルを使用してください。",
		ORDER_COUNT: "1〜40 件の作業指示を指定してください。",
		DUPLICATE_ORDER: "作業指示 ID は重複できません。",
		NON_SCALAR_FIELD: "マッピング先が単一の値を返すように指定してください。",
		INVALID_FIELD: "マッピングしたフィールドを確認してください。",
	},
};

export function intakeCopy(locale: Locale) {
	return locale === "ja" ? ja : en;
}

export type IntakeCopy = typeof en;
