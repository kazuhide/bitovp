import type { IntakeCopy } from "@/app/vod/intake/copy";

// The installed site's copy module is server-only. Describe the simulated
// actions, sample-only inputs, and smaller order limit explicitly here.
export function demoIntakeCopy(locale: string): IntakeCopy {
	const t = (en: string, ja: string) => (locale === "ja" ? ja : en);
	return {
		back: t("VOD jobs", "VOD ジョブ"),
		file: "",
		fileLimit: "",
		sourceDocument: t("Work order document", "作業指示"),
		format: t("Format", "形式"),
		template: t("Default VOD template", "既定の VOD テンプレート"),
		documentTemplate: t("Use IDs from the document", "作業指示の ID を使用"),
		templateFailed: t(
			"Reload to get templates.",
			"再読み込みしてテンプレートを取得してください。",
		),
		mapping: t("Mapping profile (JSON)", "項目の対応付け（JSON）"),
		mappingHint: t(
			"Leave blank for the standard fields.",
			"標準の項目を使う場合は空欄にします。",
		),
		mappingError: t(
			"Check the JSON mapping.",
			"対応付けの JSON を確認してください。",
		),
		pricing: t("Estimate assumptions", "試算条件"),
		repeats: t("Batches per month", "月あたりの実行回数"),
		contractRate: t("USD per billable minute", "課金対象 1 分の単価（USD）"),
		rateOptional: t("Optional sample rate", "単価の例（任意）"),
		contractRateInvalid: t(
			"Enter a rate from 0 to 100.",
			"0 から 100 の範囲で入力してください。",
		),
		billing: t("AISA pricing", "AISA の料金体系"),
		contract: t("Contract addend", "契約単価への加算"),
		payg: t("Pay as you go", "従量課金"),
		allowance: t("Remaining AISA minutes", "AISA の残り時間（分）"),
		selection: t("Apply AISA to", "AISA の適用対象"),
		flagged: t("Flagged orders", "指定された作業指示"),
		all: t("All orders", "すべての作業指示"),
		off: t("Off", "オフ"),
		preview: t("Preview work orders", "作業指示を確認"),
		previewing: t("Preparing preview…", "確認中…"),
		review: t("Work order preview", "作業指示の確認"),
		policyActive: t("Regions restricted", "リージョン制限あり"),
		policyInactive: t(
			"Demo destinations only. No permissions are changed.",
			"デモ用の出力先です。実際の権限は変更されません。",
		),
		testBatch: t("Add the test label", "test ラベルを追加"),
		testNote: t(
			"This creates a separate demo batch.",
			"別のデモバッチとして扱います。",
		),
		noProfile: t("Standard fields", "標準項目"),
		usePrevious: t("Reuse mapping from", "対応付けを再利用"),
		resetMapping: t("Use standard fields", "標準項目を使う"),
		retryStandard: t("Retry with standard fields", "標準項目で再確認"),
		restoreMapping: t("Restore mapping", "対応付けを復元"),
		profileActive: t("Custom fields", "カスタム項目"),
		rows: t("orders", "件"),
		loaded: t("Loaded", "読み込み済み"),
		templateIssue: t(
			"Choose a default template or include a template ID.",
			"既定のテンプレートを選ぶか、テンプレート ID を指定してください。",
		),
		duplicate: t("Duplicate order ID", "作業指示 ID の重複"),
		checkMapping: t(
			"No matching orders. Check the mapping.",
			"作業指示が見つかりません。対応付けを確認してください。",
		),
		locate: t("Go to field", "該当項目へ"),
		ready: t("Included", "対象"),
		excluded: t("Needs changes", "要修正"),
		reason: t("Missing or unsupported factors", "不足または未対応の要素"),
		duration: t("Duration", "長さ"),
		weight: t("Output profile", "出力プロファイル"),
		codec: t("Input codec", "入力コーデック"),
		bitrate: t("Input bitrate", "入力ビットレート"),
		pass: t("Passes", "パス数"),
		access: {
			PRIVATE: t("Private requested", "非公開を指定"),
			DEFAULT_PRIVATE: t("Private by default", "既定で非公開"),
			PUBLIC_READ: t("Public read blocked", "公開読み取りを拒否"),
			EXTERNAL: t("Managed by destination", "出力先で管理"),
			UNRESOLVED: t("Unverified ACL", "未確認の ACL"),
		},
		order: t("Work order", "作業指示"),
		priority: t("Priority", "優先度"),
		region: t("Regions", "リージョン"),
		plan: t("Encoding plan", "エンコードプラン"),
		operationCount: t("Operations", "操作数"),
		encoding: t("Estimated billable minutes", "課金対象時間の試算（分）"),
		baseUsd: t("Estimated encoding USD", "エンコード費用の試算（USD）"),
		estimateInput: t("Declared input", "指定した入力"),
		encodeFactors: t(
			"Output × input codec × bitrate × passes",
			"出力 × 入力コーデック × ビットレート × パス数",
		),
		estimateNote: t(
			"Estimates use the declared duration and plan. They exclude storage, transfer, taxes and discounts. Demo jobs are simulated.",
			"指定した長さとプランを使った試算です。保存・転送費用、税、割引は含みません。デモではジョブの動作を再現します。",
		),
		scenarioNote: t(
			"Estimates cover AISA only.",
			"AISA のみを試算しています。",
		),
		monthly: t("Monthly AISA scenarios", "月間 AISA 試算"),
		scenario: t("Coverage", "適用対象"),
		inputMinutes: t("Input minutes", "入力時間（分）"),
		addend: t("Added billable minutes", "追加の課金対象時間（分）"),
		estimatedUsd: t("Estimated USD", "試算（USD）"),
		unknown: t("Unknown", "不明"),
		bundle: t("Compatible outputs", "まとめられる出力"),
		bundleNote: t(
			"Compatible outputs can share one encode. Each order still creates a separate demo job.",
			"同じエンコードで生成できる出力です。デモジョブは作業指示ごとに作成します。",
		),
		saved: t("Billable minutes saved", "短縮できる課金対象時間（分）"),
		queue: t("Queue demo job", "デモジョブを登録"),
		queueReady: t("Queue all eligible orders", "対象の作業指示を一括登録"),
		accepted: t("Queued", "登録済み"),
		queuing: t("Queuing…", "登録中…"),
		queued: t("Open queued job", "登録したジョブを開く"),
		inspectFailed: t("Review job", "ジョブを確認"),
		queueFailed: t(
			"Check the job before retrying.",
			"ジョブを確認してから再試行してください。",
		),
		queueUnconfirmed: t(
			"Preview again to check delivery.",
			"再確認して登録状況を調べてください。",
		),
		recovered: t("Open recovered job", "復元したジョブを開く"),
		receiptPending: t(
			"A previous request is pending. Preview again.",
			"前回の処理が続いています。再確認してください。",
		),
		receiptFailed: t(
			"Check the job before continuing.",
			"続行する前にジョブを確認してください。",
		),
		receiptCanceled: t(
			"Canceled. Submit only unsent orders.",
			"キャンセル済みです。未登録分だけを送信してください。",
		),
		receiptGone: t(
			"Job removed. Submit only unsent orders.",
			"ジョブが削除されました。未登録分だけを送信してください。",
		),
		receiptQuarantined: t(
			"Receipt unavailable. Preview again.",
			"登録結果が不明です。再確認してください。",
		),
		receiptStorage: t(
			"Check tab storage and preview again.",
			"タブの保存領域を確認して再度お試しください。",
		),
		error: t(
			"Could not process these orders.",
			"作業指示を処理できませんでした。",
		),
		previewChanged: t(
			"The plan changed. Preview again.",
			"プランが変わりました。再確認してください。",
		),
		security: {
			DEMO_SAMPLE_REQUIRED: t(
				"Choose one of the sample video paths.",
				"サンプル動画のパスを指定してください。",
			),
			TEMPLATE_NOT_FOUND: t(
				"Choose an available VOD template.",
				"利用可能な VOD テンプレートを選んでください。",
			),
			AISA_TEMPLATE_REQUIRED: t(
				"Choose an AISA template or turn AISA off.",
				"AISA 対応のテンプレートを選ぶか、AISA をオフにしてください。",
			),
			ACCOUNT_MISSING: t(
				"Choose the demo account.",
				"デモアカウントを選んでください。",
			),
			SOURCE_MAPPING_REQUIRED: t(
				"Check the input mapping.",
				"入力の対応付けを確認してください。",
			),
			PUBLIC_READ: t(
				"Public access is disabled.",
				"公開設定は使用できません。",
			),
			LOCAL_GPU_DISABLED: t(
				"Switch to GPU mode.",
				"GPU モードに切り替えてください。",
			),
			QC_DISABLED: t("Enable QC first.", "QC を有効にしてください。"),
			XML_DTD_DISABLED: t("Remove the DTD.", "DTD を削除してください。"),
			INVALID_XML: t("Check the XML.", "XML を確認してください。"),
			INVALID_JSON: t("Check the JSON.", "JSON を確認してください。"),
			DOCUMENT_TOO_LARGE: t(
				"Shorten the document.",
				"作業指示を短くしてください。",
			),
			ORDER_COUNT: t(
				"Enter one to five orders.",
				"作業指示を 1〜5 件で入力してください。",
			),
			DUPLICATE_ORDER: t(
				"Use unique order IDs.",
				"作業指示 ID を重複しない値にしてください。",
			),
			NON_SCALAR_FIELD: t(
				"Map a single value.",
				"1 つの値を指定してください。",
			),
			INVALID_FIELD: t("Check this field.", "項目を確認してください。"),
		},
	};
}
