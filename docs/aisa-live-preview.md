---
type: spec
project: bitovp
created: 2026-11-07
status: preview
tags: [aisa, live, preview]
---

# AISA Live Preview

通常の Live 作成画面 `/live/new` の設定に AISA 解析の有効化を追加する。作成、一覧 `/live`、チャンネル詳細 `/live/[id]`、実行履歴を共通にし、AISA 専用の作成フローや上部の3つの切り替えリンクは設けない。解析がある実行には、利用を許可した本人だけに key moments、日本語訳、サムネイルと区間再生を表示する。

## 組織と管理者ロールによる制御

サーバーで `BITOVP_AISA_LIVE_PREVIEW=true` とし、`BITOVP_AISA_LIVE_ORGANIZATION_IDS` に許可する組織の UUID をカンマ区切りで指定する。現在の組織で ADMIN の本人だけが利用できる。全要素の UUID を検査し、1件でも不正なら全員拒否する。組織指定がある場合は旧設定で対象外の組織に入れない。組織リストが空の既存環境では `BITOVP_AISA_LIVE_PREVIEW_USER_ID` の単一管理者設定を引き続き使う。

users 認証で現在の actor と effective user の一致を確認し、代理操作中、OPERATOR、VIEWER、API token、password、none は拒否する。作成画面と詳細画面ではサーバーが許可した本人と組織をセッション再取得後にも照合する。SDKを使うworkerの永続run処理とHTTPユーザーの許可判定は分ける。

作成wizard・旧リンク・SSR/RSC、専用APIの全read/write、録画と子media、翻訳・import、通常channelのAISA作成/操作、AISA保存preset、AISA監査ログを同じserver policyで保護する。AISA対象の対応済みruntime挿入・停止と予約の登録/解除にも本人確認を適用する。通常Liveの状態・Heartbeat等は従来の権限で表示するが、非本人向けchannel/run DTOにはAnalysis ID・snapshot・接続情報を含めない。画面の表示にはserverの許可と現在の本人セッションの一致も必要とし、以前のADMINのcacheだけでは許可しない。

画面をmountした後に本人セッションの確認が成功するまでは、cached owner DTOも表示しない。一度確認した本人の通常のbackground再確認中は、同じ確認済みidentityの選択・playerを維持する。別ユーザー・未認証・確認失敗が確定した時点でprivate表示を外し、再生を停止する。各APIはこの画面状態に依存せず、毎回server側で本人を確認する。

## 通常 Live の追加機能としての表示

作成ウィザードは通常の9ステップを維持する。有効化は開始時の設定として「6. エンコーディング」の「追加機能 → キーモーメントを自動検出する」に配置する。対応スポーツと現在の実装が使う配信構成を開き、構成への同意はここで一度だけ取得する。録画と解析結果の出力を設定するボタンから「4. 出力」へ戻り、既存 Output ID・録画保存先・解析結果保存先を指定できる。ラダー・パッケージング・マニフェスト設定は対応構成の説明とし、同意チェックを繰り返さない。オフに戻した場合は既存の通常配信設定を保持する。

チャンネル詳細は以前の通常 Live の配置・階層・操作を維持する。ヘッダー、配信状態、開始・停止、配信履歴、セクションのナビゲーションを組み替えない。解析が有効な場合だけ既存の見出し行と同じ形で「キーモーメント」を追加する。初期状態は折りたたみ、同じ Analysis/Encoding に属する有効な保存済み結果があれば検出件数を要約に表示する。開くと検出した場面・サムネイル・区間再生・日本語切り替えを確認できる。既存の結果リンクや履歴選択からは対象を開く。AISA Live は解析機能の提供元として補助的に表記し、専用の大きな説明領域は設けない。Analysis ID・モデル・sequence 等の技術情報は折りたたむ。専用の詳細画面には分岐しない。

主目的は通常 Live の配信状況を詳しく確認することとする。AISA の有効化を理由に、配信状態・入力/出力診断・heartbeat と履歴・アラート・既存の運用セクションを外さない。これらを通常の順序で表示し、キーモーメントは補助的な1セクションとして追加する。標準操作の可否は、その操作に必要な実行状態・リソース・設定を個別に確認する。現在の実装経路で未対応の操作はセクション内で理由を説明し、通常 Live 全体を省略する条件にしない。取得していない監視値を正常・0件として表示しない。

終了結果の取り込みは読み取り専用とする。選択した過去 run は解析と録画だけに適用し、配信の停止等は常に現在の run を対象とする。`?runId=...#sec-analysis`、VIEWER 投影、ingest とログの権限境界を維持する。VIEWER にも安全な入力/出力の監視値を返し、接続情報・検証を経ていない raw telemetry は返さない。320 / 768 / 1024 / 1440px の画面、通常配信との分岐、初回未検出・履歴選択を検証する。

取り込み時は同じ account の Analysis と backing Encoding がそれぞれ `FINISHED` または `ERROR` であり、対応する最終 snapshot があることを独立に確認する。両方が `FINISHED` の場合は `STOPPED`、どちらかが `ERROR` の場合は channel/run ともに `ERROR` として保存し、実際の provider 状態と取得済みのキーモーメントを保持する。最終結果が存在しても、正常終了したものとして扱わない。取り込みで provider の変更や新規配信を行わない。

### 監視画面の復元の受け入れ条件（2026-11-08）

- AISA 有効時も通常の配信状態・次の操作・入力/エンコーダー/出力診断・アラート・heartbeat 履歴へ移動できる。
- 監視と運用のセクションは共通の階層とナビゲーションを維持し、AISA の結果が未検出・取得失敗でも監視を利用できる。
- 現在の実行の監視と操作は、過去の解析結果を選択しても切り替わらない。
- 非本人の監視 DTO は許可した数値・状態・時刻だけを投影し、Analysis ID・結果・stream key・encoder IP・入力 URL・raw 診断を混ぜない。通常Liveの既存ログと接続情報の権限は維持する。
- 再生リンクの未解決は0件と区別して次の操作にも伝える。配信が進行中でも「最初のセグメント待ち」と誤案内せず、既存の出力監視へ誘導する。警告イベントを省略した VIEWER の監視値は「警告なし」と断定しない。
- キャッシュされた ADMIN の診断を表示する際も、現在のセッションが非 impersonation の OPERATOR 以上であることを確認する。閲覧代理中に対象の会員 role が ADMIN でも、raw 診断の表示を許可しない。
- 標準 Live の回帰テスト、AISA 有効時の監視テスト、権限テスト、型検査、build、実ブラウザー確認を行う。保存済みの実 heartbeat と解析結果を優先し、画面修正のための新しい課金配信は起動しない。

dev SDK `1.289.0-develop.4d2bbf1d` には `StartLiveEncodingRequest.aiSceneAnalysisLive` が存在する。値は boolean ではなく `AiSceneAnalysisLive` の `{ analysisId, outputs }` で、両フィールドは SDK のコメント上 required。serializer と `encoding.encodings.live.start` はこの設定を `/encoding/encodings/{id}/live/start` の body へ送る。通常の Encoding 開始に AISA を設定する SDK 契約があることと、現在のデモ・bitovp が使う経路を区別する。

現在のデモと bitovp は Analysis が backing Encoding を管理する専用 create/start API を使う。この実装経路では対応する配信構成に限定しており、任意ラダー・DRM・ESAM 等を送信前とサーバー側で拒否する。これは現実装の範囲であり、上記 SDK 開始オプションの不存在や Bitmovin 全体の制限を意味しない。通常の Encoding と組み合わせる別経路の Analysis ID 作成・関連付け・停止には、実環境での動作確認が必要となる。通常の設定を受理して裏で捨てる実装はしない。

ユーザーから共有された現在の key moments 対象はサッカー（football）、テニス、アメリカンフットボール。画面の Preview 説明と結果ゼロ件の説明に明記する。対象でも必ず検出されるとは約束せず、未知の category を除外しない。将来の分類拡張を妨げる入力 enum としてスポーツ種別を API へ送らない。

## 実装方針

- 通常の Web と Worker には公開版の `@bitmovin/api-sdk@1.289.0` を使用する。
- AISA Live の作成・開始・停止は `@bitmovin-internal/api-sdk@1.289.0-develop.4d2bbf1d` を使う。管理者が別途インストールしたパッケージをサーバーの `BITOVP_AISA_LIVE_SDK_PATH` で指定する。未指定時は通常の Node 解決を試す。ライフサイクル操作では版の不一致またはパッケージ不在を 503 として返す。解析一覧・詳細・結果と生成済みクリップの取得は、サーバーから Bitmovin REST API へ直接リクエストする。
- `BITOVP_AISA_LIVE_PREVIEW=true` のときだけ UI/API を公開する。既定は無効。API 側でも gate を評価する。
- AICA の organization-scoped Analysis resource と provider の Encoding 状態を読み、bitovp の LiveChannel/LiveChannelRun に実行単位の Analysis identity・最終状態・最後の有効 snapshot を関連付ける。再放送で結果を混ぜない。API key は server の account store からだけ取得する。
- AISA専用のGET/create/start/stop/ingestはすべて設定された本人ADMINに限定する。list/detail/resultsはingestと任意のupstream fieldを返さない。
- 録画と解析の両 Output に `PRIVATE` ACL を明示する。ACL 非対応 Output や bucket policy の設定まで非公開を保証するものではない。
- 新しい API は既存の proxy、tenant/expected-org 認証、監査方式を使う。署名付き HLS・MP4 URL、stream key、API key、raw SDK error はログや監査に残さない。
- 通常の作成・開始・停止の操作と永続 lifecycle を利用する。内部では create 後の実 ID を記録してから start する。副作用を自動再試行せず、応答不明なら実リソースを再取得して照合する。Analysis の stop/finalize を経ずに通常 Encoding だけを停止しない。
- Encoding と Analysis の終了、final snapshot の有無を別々に表示する。RUNNING はメディア受信や key moments 検出の証拠としない。
- 解析の終了待ちは実行単位の `aisaFinalization` に記録して再確認する。`aisaSnapshot` は provider の結果だけを保持し、内部の失敗証明を混ぜない。両 provider が終了しても失敗した実行は ERROR と理由を保持する。workerの同一runの停止・回収と、本人限定のHTTP操作の許可は別の境界として扱う。
- 開始前のキャンセルは、CREATE 未送信の記録、または同じ run の Analysis と Encoding が両方 CREATED で START 未送信の独立した確認を、別の `NEVER_STARTED` 証明として保存する。証明と実行・ステップ記録が一致するときだけ再開始や削除を許可する。送信結果が不明な場合は許可しない。キャンセル要求の解除は、チャンネルと実行の終端状態・証明と同じ fenced transaction で確定する。
- 作成前に失敗したリソースなしの ERROR は、存在するチャンネル・実行のログが CREATE 未送信を証明する場合に削除できる。実行がまだない場合も、最新の実行が存在しないこと、チャンネルに provider ID と CREATE 送信の記録がないことを確認する。削除トランザクションではチャンネル、最新の実行の順でロック・再読し、その時点の状態と証明を確認してから依存データを削除する。古い実行の停止確認で、新しく開始された実行を削除しない。
- 停止の再試行は、読み取った claim の token・state・generation が同じ場合だけ所有者を更新する。競合で所有者が変わった場合は transaction を戻し、新しい所有者の処理とチャンネルの世代を保持する。
- 通常のチャンネル詳細APIも同じ本人限定policyを使う。非本人にはallowlistの通常監視値と最小の管理対象markerだけを返し、Analysis identity/snapshot、plan本文、compiled payload、接続情報、検証を経ていない raw containerは返さない。

## 機能と API

`/live` は AISA の有無を含む同じチャンネル履歴、`/live/new` は同じ作成画面、`/live/[id]` は同じチャンネル詳細を使う。既存 deep link、複製、通常の作成動作を保持し、以前の AISA ページへのリンクも対応する通常画面へ導く。

## 機能の分割と実装順

| 機能 | 責務 | 依存 |
|---|---|---|
| live-integration | 通常設定の AISA 有効化、実行単位の永続関連付け、共通履歴・詳細、既存3ランの取り込み | 既存 Live lifecycle |
| moment-preview | 認証付き録画 proxy、PDT と解析時刻の変換、サムネイル、区間再生 | 実行の Analysis/Encoding identity |
| local-translation | 原文を保持したローカルモデルの日本語訳、原文 hash と provenance に基づく保存 | 実行の Analysis/Encoding identity |

実装順は関連付けと契約の確定、録画・翻訳の並列実装、通常 UI への接続、実データでの検証とする。新規作成で用いる限定設定は `start.aiSceneAnalysisLive` に明示し、同じフォームの account/name/input/region/encoderVersion を使う。既存 Output ID、録画と解析の出力 path は既存の出力設定内で指定する。独自の encoding graph は未対応として明示的に拒否する。

## 区間プレビュー

サムネイルは実録画の `anchorInSeconds` のフレームを表示する。クリックすると同じ出力を読み、`startInSeconds`〜`endInSeconds` の間を再生する。

`mediaTimeOriginUnixMs` と HLS の PROGRAM-DATE-TIME を使って解析時刻をプレイヤーの時刻に変換する。対象区間の連続した coverage が確認できない場合は再生可能と見せない。seek は区間内へ制限し、終了位置で pause する。サムネイルの同時デコーダー数・cache 数・待ち時間を制限する。

録画 manifest は固定の Bitmovin endpoint から認証付きで取得する。署名 URL を server 内で隠し、tenant/account/analysis/encoding に束縛した短命の opaque token へ書き換える。子リソースも expected-org を検証する。ユーザー入力の URL proxy、外部 storage への Bitmovin API key 転送、redirect 追従は行わない。

確定した録画の重複取得を減らすため、現在の Analysis が `FINISHED` で、時刻整合性と `ENDLIST` を確認できる media playlist だけを server 内で最大30秒再利用する。認証・現在の組織/account・SDK の Analysis/Encoding 照合は毎回行う。key は組織/account/analysis/encoding の全組合せで、上限は8件・UTF-8合計8MiB。Google署名と実際に発行したproxy tokenの最短期限より5秒早く失効し、同じ暗号化URLを再利用して期限を延ばさない。期限不明、未完了、master、不正な時刻・重複singletonタグの playlist は対象外とする。録画・子mediaのどちらでも非 `FINISHED` を観測すると同じscopeを無効化し、その観測前に始まった取得による再登録も防ぐ。ブラウザー向け `private, no-store` は維持する。この短い再利用期間は録画内容の保持であり、現在の録画APIのHTTP healthを示すものではない。

## 日本語訳

確認した Preview SDK の Live Create/Start/Result には出力言語の指定がない。今回の実結果8件は英語であり、VOD の追加言語 API を Live の対応根拠にしない。

ユーザーの希望により導入済みローカルモデルを優先する。Bitmovin 原文は変更せず、日本語訳を別データとして保存し、表示言語を切り替えられるようにする。tenant/account/analysis/encoding/observation ID・原文 hash・target locale・model・prompt version を保存し、原文の更新や撤回で古い訳を表示しない。翻訳は bitovp のローカルモデルによるものと分かるようにし、失敗時も原文を保持する。ID・時刻・重要度・category は翻訳しない。

既存の OpenAI 互換ローカル推論エンドポイントを `BITOVP_AISA_TRANSLATION_BASE_URL=http://127.0.0.1:<port>/v1`、導入済みモデルを `BITOVP_AISA_TRANSLATION_MODEL`、必要に応じ認証を `BITOVP_AISA_TRANSLATION_TOKEN` で指定する。接続先はサーバー設定のみで loopback に限定し、ユーザーから URL・モデル・provenance を受け取らない。未設定時は原文と保存済み訳の閲覧を維持する。今回のローカル検証では導入済み Qwen を既存の推論ロック・解放確認を守る loopback bridge 経由で利用した。モデルのダウンロードは行わない。

初期表示の DB snapshot と API snapshot の比較では、JSONB の小数往復による最下位桁の差を吸収するため秒値をマイクロ秒精度で比較する。保存された元の時刻・再生対象時刻は書き換えない。identity・原文・改訂・finality の不変性を維持し、実質的に異なる時刻の更新は拒否する。

| API | 内容 |
|---|---|
| GET `/api/live/analyses?bitmovinAccountId=...&offset=0&limit=25` | account 内の Analysis 一覧（最大100件/ページ） |
| POST `/api/live/analyses` | `{bitmovinAccountId, analysis}` を検証して作成 |
| GET `/api/live/analyses/[analysisId]?bitmovinAccountId=...` | ingest を含まない詳細 |
| POST `/api/live/analyses/[analysisId]/actions` | `{bitmovinAccountId, action: start/stop, esVersion?, aicaVersion?}`。override は start のみ |
| GET `/api/live/analyses/[analysisId]/ingest?bitmovinAccountId=...` | 本人ADMIN向けRTMP/SRT接続情報 |
| GET `/api/live/analyses/[analysisId]/results?bitmovinAccountId=...` | `{availability: available, snapshot}` または `{availability: pending}` |
| GET `/api/live/analyses/[analysisId]/clips` | 同一実行の生成済みクリップ一覧 |
| GET `/api/live/analyses/[analysisId]/clips/[clipId]/renders/[renderId]` | 指定したレンダーの状態と照合できた元映像区間 |
| GET/HEAD `/api/live/analyses/[analysisId]/clips/[clipId]/renders/[renderId]/media` | 同一レンダーの短命な署名付き MP4 を認証付きで中継 |
| POST `/api/live-channels` | 通常と同じ作成。明示した `start.aiSceneAnalysisLive` の場合は専用 lifecycle を永続化して enqueue |
| POST `/api/live-channels/[id]/actions` | AISA の場合は新しい実行の開始・停止・起動キャンセル。開始時の graph に依存する他の操作は個別に未対応と表示 |
| POST `/api/live-channels/import-analysis` | `{bitmovinAccountId, analysisId}`。独立した最終状態検証後に既存 run を共通履歴へ取り込む。provider write なし |
| GET/HEAD `/api/live/analyses/[analysisId]/recording` と `/recording/media` | tenant/account/analysis/encoding に束縛した認証付き HLS 読み取り |
| GET/POST `/api/live/analyses/[analysisId]/translations` | 本人ADMINによる保存訳の閲覧/ローカル翻訳。原文は保持 |

旧 `/live/analyses` は通常履歴へ、関連付け済みの旧解析詳細リンクは `?runId=<exact run ID>` を保持して同じチャンネル詳細へ移動する。通常ページで所属 channel と AISA binding を検証し、不明・別 channel の run は 404 とする。再放送後も古いリンクを最新 run へ置き換えない。旧 Analysis actions API から関連付け済み run を変更することは拒否し、共通 lifecycle の操作を使用する。取り込み済みの終了 run は読み取り専用とする。

### 通常 Live の監視・運用との共存

AISA 有効の管理対象 run も、既存 worker の Encoding heartbeat poll・実行単位の履歴保存・アラート評価を使う。監視画面はこの保存値を読み、Poll と署名検証済み Push を既存の鮮度判定で選択する。VIEWER 向けには既存の heartbeat receipt allowlist を再利用し、時刻・状態・数値だけを返す。既知 run がある場合は別の配信の channel mirror へフォールバックしない。通常のマニフェスト URL を解決できない場合は件数を「不明」とし、取得済みの録画・区間再生は「キーモーメント」内に置く。

| 操作 | 現在の AISA 管理対象 run |
|---|---|
| 入力・出力・エンコーダー監視、heartbeat 履歴、アラート、配信履歴 | 通常と同じ位置で表示。未取得・鮮度切れを正常と表示しない |
| アラート操作・ルール、疑似ライブ feeder | 既存の権限・現在 run・publisher 占有制御を使用 |
| 互換 MPEG-TS の登録・手動挿入・挿入停止・予約解除 | 現在の Encoding に対する通常 API を使用。検査・CONNECTED の鮮度・run と effect fence を維持 |
| 停止とスレート挿入の予約・ローカル予約取消 | 現在 run と fence に束縛した通常の予約経路を使用。停止は Analysis の終了処理を通す |
| 開始予約 | 現在の scheduler に Analysis finalization の確認がないため未対応。解析終了後の通常の手動開始を案内 |
| クリップ自動変換 | 既存変換 job が run に束縛されないため、AISA run では queue 前に拒否。互換素材の直接登録を利用 |
| timeshift リセット・自動停止変更・時間上限変更・SCTE-35・ESAM・Live to VOD・VMAF | セクションと説明を残し、現在の統合で未対応の操作を無効化。SDK 全体の制限とは表現しない |

診断 API の元の account は、通常 Encoding の作成・開始 audit に加えて、専用 Analysis 作成の成功 audit に記録された同じ Analysis ID と Encoding ID の組からも確定できる。現在のチャンネル設定や caller 指定の account では代用しない。欠落・競合した provenance では診断を実行しない。

作成の `analysis` は `name`、`input`（RTMP streamKey、HLS url、既存 Input の REFERENCE inputId と任意 streamKey）、任意 `cloudRegion`/`encoderVersion`、`recording.outputs`、`outputs`。Output は既存 Encoding Output の `outputId` と `outputPath` を指定し、inline credential resource は受け付けない。HLS は ongoing playlist と PDT mapping が必要。`encoderVersion` の空欄は省略、ES/AICA override は Start 時の header として分ける。

共通 client contract は `apps/web/src/lib/aisa-live/contracts.ts`。公開型は `AisaAnalysis`、`AisaAnalysisPage`、`AisaCreateBody`、`AisaActionBody`、`AisaResultSnapshot`、`AisaResultsResponse`、`AisaIngest`。schema は `aisaCreateBodySchema`、`aisaActionBodySchema`、`aisaAnalysisSchema`、`aisaResultSchema`、`aisaIngestSchema`。typed schema parse で upstream の余剰 field を削除する。

`AisaAnalysis` は `{analysisId, encodingId, status, name?, createdAt?, inputId?}`。
`AisaIngest` は `{rtmpIngest?: {encoderIp, streamKey, application?}, srtIngest?: {mode: LISTENER, encoderIp, port}}`。
`AisaResultSnapshot` は UI と Worker の既存の結果形式を維持する。サーバーは `/results/latest` と、ページングされたキーモーメント・観測・ソース欠落を取得してこの形式に変換する。前後の結果ヘッドが同一であることを確認してから採用する。キーモーメントの要約・状態、観測の改訂番号、現在の受信範囲は任意項目として保持する。累積形式の保存済み結果も表示できる。

`apps/web/src/lib/aisa-live/snapshots.ts` の `applyAisaSnapshot(previous, snapshot)` は新旧 snapshot を比較し、古い、または同一 sequence の更新では前回値を保持する。実行の同一性、時刻原点、終了確定状態、観測とキーモーメントの改訂順序を検証する。撤回された項目の履歴を reducer に保持し、poll 失敗時は最後に受理した結果を表示する。

表示と polling、翻訳対象の基準は親コンポーネントが受理した同じ snapshot とする。再入場時に fresh な古い query cache があっても、既知の DB final result を隠さない。DB snapshot の更新も同じ reducer を通し、拒否した更新の警告は維持する。

サーバー側の `aisaLiveClientForAccount(ctx, accountId, versions?)` は、認証済み account の API key と組織で API クライアントを作る。作成・開始・停止の呼び出し時だけ SDK を読み込む。結果未生成は `LIVE_ANALYSIS_RESULT_NOT_AVAILABLE` を確認できた場合に pending として返す。

## 検証

- Vitest: 入力検証、未知 field 削除、sports 制限の説明、snapshot 撤回/改訂/identity/finality、gate、tenant account、ingest role、action state と audit の秘密除外。
- 固定 SDK の作成・開始・停止と、REST の結果ページング・同一性・正規化を合成 HTTP 応答で検証する。
- UI の作成・一覧・詳細・pending/empty/error・read-only を component tests とブラウザーで確認する。
- 通常 Live の作成と履歴に統合され、AISA がない実行には解析問い合わせが発生しないことを確認する。未対応設定は provider write 前に拒否する。
- 既存3つの実ラン（サッカー4件、テニス0件、アメフト4件）は実 ID・日時・最終結果を保って取り込み、provider write や新規 queue を発生させない。
- 実録画からサムネイルを表示し、クリック後の開始位置・区間外 seek・終了停止をブラウザーで確認する。PDT 不在、欠落、期限切れ、tenant 切り替えは fail closed。
- 導入済みのローカルモデルで実観測文を日本語へ翻訳し、原文保持、hash 不一致時の無効化、失敗表示、VIEWER/OPERATOR の境界を確認する。
- 既存 Live 作成、権限/route coverage、i18n、SDK externalization、typecheck/build を実行する。
- `rtk proxy pnpm --filter @bitovp/web exec vitest run <変更に対応するtest>`。
- `rtk proxy pnpm --filter @bitovp/web typecheck`。
- `rtk proxy pnpm --filter @bitovp/web build`。
- `rtk proxy pnpm exec biome check --error-on-warnings <変更ファイル>`。

デモリポジトリはread-only。既存の終了済み有料試行と実録画を使って履歴・区間再生を確認し、追加の課金Liveや再送出はしない。ローカル検証結果を検出精度の証明にしない。利用者の指示により、最終treeのレビューとCI成功後にmainへ統合する。リリースノート・changelogは追加しない。

## ローカルでの起動

未配布の最新版は `bitmovin-openapi-clients` の `typescript-internal` からビルドし、生成したパッケージを bitovp 本体とは別の場所へインストールする。ビルドしたソースのリビジョンと tarball の digest を記録し、SDK の版が上記の固定版と一致することを確認する。

```sh
cd /path/to/bitmovin-openapi-clients/typescript-internal
npm install --ignore-scripts
npm run build
npm pack --ignore-scripts --pack-destination /path/to/sdk-artifacts
npm install --prefix /path/to/aisa-preview --ignore-scripts \
  /path/to/sdk-artifacts/bitmovin-internal-api-sdk-1.289.0-develop.4d2bbf1d.tgz
```

同じ固定版が private registry に配布済みの場合は、管理者の認証済み npm 設定で取得してもよい。`@bitmovin-internal:registry=https://bitmovin.jfrog.io/artifactory/api/npm/npm-local/` を scope 設定に使い、公開の依存パッケージは通常の registry から取得する。private registry の認証は `JFROG_NPM_TOKEN` の環境変数参照を持つ npm 設定で行い、token 値をコマンドやリポジトリへ保存しない。例えば次のように専用 prefix を指定する。

```sh
npm install --prefix /path/to/aisa-preview --ignore-scripts \
  @bitmovin-internal/api-sdk@1.289.0-develop.4d2bbf1d
```

組織単位で利用する場合は、bitovp のサーバー環境（ローカルではリポジトリ直下の `.env`）に次の設定を入れる。

```dotenv
BITOVP_AISA_LIVE_PREVIEW=true
BITOVP_AISA_LIVE_ORGANIZATION_IDS=<許可する組織のUUID>
BITOVP_AISA_LIVE_PREVIEW_USER_ID=
BITOVP_AISA_LIVE_SDK_PATH=/path/to/aisa-preview/node_modules/@bitmovin-internal/api-sdk
```

組織単位に移行する際は、古いユーザー指定を空にしておく。組織指定を空に戻した場合に、意図せず旧設定でアクセスが再開するのを防げる。機能を停止するときは `BITOVP_AISA_LIVE_PREVIEW=false` にする。設定変更後は新規ジョブを作成せず、許可した組織の管理者、同じ組織の閲覧者、対象外の組織へ切り替えた管理者の順に作成画面を開き、最初の管理者だけに項目が表示されることを確認する。既存の解析結果がある場合は、組織変更後に以前の結果や映像が残らないことも確認する。

既存の Bitmovin account を設定して `pnpm dev` で起動後、`/live/new` の通常設定から AISA を有効にする。SDK のパスは browser からは指定できない。container で使う場合は、その container から読み込める場所へ SDK と依存を配置する。通常の install/build には private SDK は不要。

実 SDK の送受信形式だけを確認する場合:

```sh
BITOVP_AISA_LIVE_SDK_PATH=/path/to/aisa-preview/node_modules/@bitmovin-internal/api-sdk \
  node scripts/aisa-live-sdk-contract.mjs
```

このスクリプトは合成応答の fake transport を使い、cloud Analysis を開始しない。SDK 共存、3 input 形式、非公開 ACL、bodyless start/stop、override の分離、最新結果と pending code を確認する。新版の feature 設定、要求した時計と実効時計の区別、警告・source gap、および認証付き media descriptor API の送受信契約も検証する。これらの追加 SDK 機能を bitovp の UI/API へ公開する変更は含まない。

本番 build 後に同じ SDK の環境変数を指定し、`node scripts/aisa-live-built-sdk-check.mjs` を実行できる。生成された Turbopack route で、一覧と詳細が SDK に依存せず、作成では固定 SDK を実行時に読み込み、不在なら 503 となることを確認する。account store、監査、HTTP は合成データを使用する。
