# bitovp 評価環境の使い方と AWS 配備手順

## 評価を始める方へ

必要なものは、管理者から届いた **起動画面の URL、アクセスコード、bitovp のアカウント** の 3 点です。ブラウザだけで起動と停止を操作できます。

1. 起動画面を開きます。URL の末尾は `/_launcher` です。このページをブックマークしてください。
2. アクセスコードを入力して「環境を確認」を押します。ログインの有効時間は 4 時間です。
3. 「停止済み」なら「起動する」を押します。起動すると AWS の利用料金が発生します。「起動を確認中」の間は画面が自動更新されます。
4. **「利用できます」と表示されたら「bitovp を開く」を押します。** bitovp のアカウントでログインします。起動画面のコードとアカウントのパスワードは別々に管理してください。
5. VOD の動画・音声素材は CPU で準備できます。確認用 MP4 の生成、静止画のクリップ化、Live スレートの正規化は利用できません。保存済みの設定でローカル GPU の警告が出た場合は、設定を確認してからジョブを作成してください。クラウドでの処理には別途料金がかかります。

### フォルダーに置いたファイルを自動で処理する

事前に東京リージョンの入力用バケットを管理者に接続してもらいます。ファイルごとに有料のジョブが開始されるため、最初はテスト用の空のフォルダーを使用してください。

1. 「設定」のストレージ認証情報（`/settings/credentials`）で既存の S3 バケットを登録します。「ストレージ」（`/storage`）で書き出す場所を選び、「出力先に使う」で保存します。
2. 入力側の認証情報から「Watch Folder を追加」を押します。「設定」→「監視フォルダー」（`/settings/watch-folders`）でも操作できます。
3. ルール名、監視場所（例 `incoming/`）、開始条件「S3 イベント（Lambda）」、拡張子（例 `mp4,mov`）と入力が 1 件のジョブテンプレートを選択します。拡張子が空欄だと、すべてのファイルが対象になります。
4. 「出力先」で保存した場所を選択し、出力プレフィックステンプレート（例 `rendered/{uuid}/`）を指定します。保存先のプレフィックスにこの値が追加されます。他のルールの入力先も含めて、書き出したファイルを再び取り込まない構成にしてください。
5. ルールを保存して「有効」「同期済み」の両方を確認します。テスト用の動画を 1 件アップロードし、監視フォルダーの検知履歴と VOD ジョブを確認します。同期済みの表示は、管理者によるバケット接続の完了までは保証しません。
6. 変更するときは「ルールを編集」から「ルールを保存」を押します。停止したいときは入力先のルールを無効にします。再開する場合は同じ場所で有効に戻します。

| 状況 | どうすればよいか |
| --- | --- |
| ルール無効中にアップロードした | 自動処理されません。必要なら有効化してから新しいファイル名でアップロードします。 |
| 有効中にアップロードし、通知が到着する前にルールを無効にした | 通知が保留される場合があります。処理が必要なら管理者に再送を依頼してください。 |
| 評価環境の停止中に有効なルール向けにアップロードした | サーバーは自動で起動しません。通知先が復旧しない場合、再試行後に通知がキューに保管されます。管理者にファイル名とアップロード時刻を伝えてください。 |
| 設定の変更で保留になった | 「差分を確認」でアップロード時と現在の設定を比較します。出力先と課金を確認してから「設定 v… で承認・再開」を押します。保留分は通常の再処理操作で開始できません。 |
| 「同期待ち」「同期失敗」が続く | 追加のアップロードを止め、ルール名、時刻、画面の状態を管理者に伝えます。認証情報やコードを画面写真に含めないでください。 |

リセット後は検知履歴が消えています。イベントを再度有効にする前に管理者と保留通知を確認してください。過去のファイルを再処理すると重複課金の可能性があります。

### 利用を終える

1. VOD、Live、品質計測や処理予約が残っていないことを確認します。意図した処理があれば完了を待ってください。
2. 起動画面に戻り「安全に停止」を押します。「停止を確認中」の間はそのまま待ちます。
3. 「停止できませんでした」と表示されたら、表示された処理を確認します。処理の終了後にもう一度「安全に停止」を押します。判断が難しい場合は管理者に連絡してください。
4. **「停止済み」を確認してログアウトします。** ブラウザを閉じるだけではサーバーが動き続けます。既定では無操作時と毎日 22 時（日本時間）に安全停止を試みます。処理が残っている場合は停止を見送ります。

**AWS コンソールの EC2「停止」は強制停止扱いです。** ジョブ保護と停止確認を経由しません。停止中に受信できなかった Live の Signed Push Heartbeat の履歴は、再起動後に復元できません。

---

## 配備する管理者へ

初めて環境を作る場合は、[専用 VPC の作成から初期登録まで](AWS-SETUP.ja.md)の手順でまとめて配備できます。以下は、各段階を個別に実行する場合と既存環境の運用手順です。

### 事前に用意するもの

- Route 53 の公開ホストゾーン、評価用のサブドメイン（例 `eval.example.org`）、通知用メールアドレスを用意します。個別の環境名は `dev01`、`t01` のような抽象コードに限定します。共有 ACM 証明書はワイルドカード 1 枚です。DNS と CT ログに組織名を出さない運用にしてください。ベースドメインに既存の CAA がある場合は競合を先に確認します。
- 同じアカウントの東京リージョンに、配布用の既存プライベート S3 バケットを指定します。Block Public Access は 4 項目すべてを有効にします。CLI は `bitovp/<tenant>/` 配下にパッケージを書き込みます。SSE-S3 を許可し、評価用の入力バケットとは分けてください。テンプレートは S3 バケットを作成しません。Watch を配備する場合は、同じ配布用バケットを評価終了まで使用し、`bitovp/<tenant>/watch-retirement/` の管理記録をライフサイクル削除の対象から外してください。
- Node.js 24 以上、Git、`s3api put-object` の `--if-match` と `--if-none-match` に対応した AWS CLI v2、Session Manager plugin、`zip`、`tar` が必要です。署名済みイメージを使う場合は GitHub CLI、Docker Buildx、Linux ARM64 の Docker デーモンも用意します。
- 標準構成はテナントごとに東京リージョンで VPC とインターネットゲートウェイを各 1 個作成します。両方の空き枠を確認してから配備します。既存の VPC やゲートウェイは削除しないでください。
- 東京リージョンで VPC Origin、ARM64 EC2、Lambda の予約済み同時実行数 5、CloudFront、EventBridge Scheduler、AWS Budgets の利用枠と権限を確認します。コスト配分タグ `Tenant` を有効化します。タグが付かない料金や反映前の料金はテナント予算に含まれないため、請求全体も確認してください。
- [CLI 実行者用 IAM ポリシー例](../deploy/aws-cpu-demo/cli/iam-policy.example.json) の `000000000000`、`Z0123456789`、`dev01`、`private-artifact-bucket`、`existing-input-bucket` を置換します。環境を追加するときは ARN と条件をテナントごとに設定します。Watch の SSM 参照先は `watch-routes/meta` のみで、トークンの取得権限は付与しません。接続と削除の競合を防ぐため、配布用バケットの `bitovp/<tenant>/watch-retirement/*` に限り、管理記録の `s3:GetObject` と `s3:PutObject` を許可します。配備・SSM 実行権限は管理者専用です。評価者に AWS 権限を渡す必要はありません。
- IAM 例は別途用意した CloudFormation 実行ロールを渡す構成です。共有用は ACM、Route 53、WAFv2 の管理権限、テナント用は [テンプレート](../deploy/aws-cpu-demo/tenant-stack-ap-northeast-1.yaml) 内のリソースを管理する権限と配布用 `bitovp/dev01/*.zip` への `s3:GetObject` が必要です。初回のサービスリンクロール作成権限も確認します。テナント用実行ロールでの `iam:PassRole` は対象スタックが作るロールに限定し、`iam:PassedToService` は `ec2.amazonaws.com`、`lambda.amazonaws.com`、`scheduler.amazonaws.com` に限定します。CLI から実行ロールを渡す場合の対象サービスは `cloudformation.amazonaws.com` です。

### 初回配備

リポジトリのルートで操作します。コマンド例の値は事前に実環境に合わせて置き換えてください。

```bash
export AWS_PROFILE=eval
export HOSTED_ZONE_ID=Z0123456789
export EVAL_BASE_DOMAIN=eval.example.org
export ARTIFACT_BUCKET=private-artifact-bucket
export ALERT_EMAIL=operator@example.org
export SHARED_CFN_ROLE_ARN=arn:aws:iam::000000000000:role/bitovp-eval-shared-cfn
export CFN_ROLE_ARN=arn:aws:iam::000000000000:role/bitovp-dev01-cfn

scripts/aws-demo.sh stack-shared
scripts/aws-demo.sh stack-deploy dev01
scripts/aws-demo.sh deploy dev01 --local
scripts/aws-demo.sh status dev01
scripts/aws-demo.sh launcher-code dev01 --burn
```

1. `stack-shared` は `us-east-1` に共有証明書と CAA を作ります。必要な場合は実行前に `ALLOWED_UI_CIDRS` を空白なしの IPv4 CIDR カンマ区切りで設定します。指定すると WAF が有効になります。`POST /api/webhooks/*` と `GET /api/health`・`HEAD /api/health` を先に許可します。Webhook の署名やトークンはアプリ側で検証します。WAF を後から変更する場合は既存の配信への関連付けも確認してください。
2. `stack-deploy` でテナントスタック `bitovp-dev01` を作ります。東京の AZ ID `apne1-az3` を除外し、EC2 と NAT を起動するため、この時点から課金が始まります。SNS の購読確認メールを承認します。予算の通知は月 25 USD と 50 USD です。予算通知による利用停止はありません。
   - NAT インスタンスは初回起動時に暗号化したルートディスクを一時的に 1 GiB のスワップ領域として使用します。インストール後に IP 転送とアドレス変換を確認し、スワップを解除してから CloudFormation に成功を通知します。進まない場合はスタックイベントの `Nat` と EC2 のシステムログを確認してください。成功通知の待機期限は 15 分です。
3. `deploy --local` は手元のソースから配備パッケージを作ります。Git 管理下の対象ファイルと除外設定に含まれない新規ソースを送るため、実行前に作業ツリーを確認します。SSM の起動を待ち、EC2 で SHA-256 照合後にビルドします。初回ビルドは時間がかかります。進捗は CLI のコマンド ID で Systems Manager の Run Command から確認できます。
4. `status` で PostgreSQL、Redis、Web、Worker、Gateway がすべて `healthy` であることを確認します。`launcher-code --burn` は初回の受け渡し用コードを端末に表示してから Parameter Store の平文受け渡し用パラメータを削除します。コードは秘密情報として管理します。認証用のハッシュは保持されるため、配布したコードはローテーションまで使えます。
5. 管理者が最初に `https://dev01.eval.example.org/setup` を開きます。別の端末で `scripts/aws-demo.sh shell dev01` を実行し、次のコマンドで初回限定のセットアップコードを確認します。Web の初期管理者を作成してから評価者のアカウントを発行します。

```sh
sudo sh -c 'cd /opt/bitovp && docker compose -f docker-compose.yml -f deploy/aws-cpu-demo/docker-compose.aws.yml logs web | grep setup-code'
```

セットアップコードの有効期間は 60 分です。アクセスコードやセットアップコードを共有ログ、画面収録、シェル履歴に残さないでください。新規利用者には起動画面の URL と必要なログイン情報を安全な経路で渡します。

### 運用と再配備

旧スタックの「出力」に `HostBootstrapVersion` がない場合、現在の CLI は `stack-deploy` による更新を止めます。EC2 の初期化スクリプトの変更で[インスタンスの再起動](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-instance.html#cfn-ec2-instance-userdata)が発生するためです。既存スタックの更新や秘密情報のローテーションには、初回に配備したコミットの CLI とテンプレートを使用してください。新しい初期化処理を適用する場合は、別の環境を作って必要なデータを移行し、動作を確認した後に旧環境を安全停止します。

| 操作 | コマンド |
| --- | --- |
| 起動してヘルス確認 | `scripts/aws-demo.sh up dev01` |
| アプリ、NAT、処理残件、Watch キューの確認 | `scripts/aws-demo.sh status dev01` |
| 安全停止して NAT の停止を待つ | `scripts/aws-demo.sh down dev01` |
| ログ確認 | `scripts/aws-demo.sh logs dev01 worker`（`web`、`gateway` も選択可） |
| 対話シェル | `scripts/aws-demo.sh shell dev01` |
| Git の参照を固定してビルド | `scripts/aws-demo.sh deploy dev01 --branch origin/main` |
| 同一リリースの署名済み ARM64 イメージを反映 | `scripts/aws-demo.sh deploy dev01 --prebuilt sha256:WEB_DIGEST sha256:WORKER_DIGEST` |

- `--branch` はローカル Git で解決可能な参照を使います。`--prebuilt` は [署名検証](../scripts/verified-images.mjs) が両イメージのダイジェスト、現在のソースリビジョン、公開処理、アーキテクチャを検証します。取得や検証に失敗した場合は中断します。再配備時は先にイメージを準備し、安全停止の成功後に切り替えます。着手前に復元可能なバックアップを用意してください。
- 初期値は `INSTANCE_TYPE=t4g.xlarge`、`EGRESS_MODE=nat-instance`、`WATCH_FOLDER_LAMBDA_ENABLED=true`、`IDLE_SHUTDOWN_MINUTES=60`、`NIGHTLY_STOP_CRON_JST='cron(0 22 * * ? *)'` です。アイドル判定は 10 分間隔です。EC2 停止後も EBS 料金がかかります。`EGRESS_MODE=nat-gateway` では NAT Gateway の固定料金も継続します。構成や配置先の変更によるディスク置換と既存ルールの切断を防ぐため、CLI は既存テナントの初期構成変更を制限します。
- 同じ `stack-deploy` を再実行しても通常は秘密情報を再生成しません。明示的に更新する場合は保守時間帯に `ROTATE_SECRETS_VERSION=2 scripts/aws-demo.sh stack-deploy dev01` を実行します。新しい鍵を作るときだけ世代を変更します。起動中は Gateway を再作成し、ホスト内の正常性と CloudFront 経由の `/api/health` でランチャーの準備完了を確認します。SSM や公開 URL の確認で中断した場合は、配備・停止処理の終了を確認し、原因を修正して**同じ世代を明示したまま**コマンドを再実行します。停止中は自動起動しません。次回の `scripts/aws-demo.sh up dev01` で新しい鍵の反映と公開 URL を確認します。確認後に新しい初回コードを `launcher-code --burn` で配布します。直前にパラメータを削除した場合は 30 秒以上待ってください。
- EC2 はプライベートサブネット内にあり SSH は閉鎖されています。管理は SSM 経由です。`docker-compose.aws.yml` のみで CPU モード、固定 URL、信頼するプロキシ、Gateway を設定します。EC2 上の `.env`、`.env.gateway`、`.env.migrate` は 0600 のまま管理します。リポジトリの基本 Compose だけで直接起動しないでください。
- 配備中に起動に失敗した場合は、Drain を手動解除せず、原因を修正して同じテナントに `deploy` を再実行します。全 5 サービスが正常になるまで旧版とイメージの参照を `/opt/bitovp/.deploy-pending/previous` に保持します。このディレクトリには秘密情報が含まれます。DB のマイグレーションは巻き戻しません。停止を確認できない処理や所有者の不一致がある場合は再配備を中断します。
- 配備記録導入前の試作版で起動に失敗し、`journal.json` と `install-drain.mjs` が両方なく、Drain だけが残る場合に限り、管理者が SSM から復旧を承認できます。`/run/bitovp-gateway/draining` の `ownerRunId` と当該配備の記録を照合し、`docker inspect` で従来の PostgreSQL と Redis のデータボリュームおよびコンテナ ID を確認します。確証がなければ中断します。
  - `sudo install -d -m 0700 /opt/bitovp/.deploy-pending` の後、同ディレクトリに root 所有、権限 `0600` の `legacy.json` を用意します。内容は `{"ownerRunId":"確認したUUID","postgres":"64桁のID","redis":"64桁のID"}` です。
  - 同一テナントに `deploy` を再実行します。新しい配備処理が所有者と既存ストアを再照合し、排他中とアプリケーション停止後の両方で未完了の処理を検査します。通常の再配備や安全停止の復旧にはこのファイルを使いません。
- 安全停止は、リセット後に残った外部処理、Live 再作成前のエンコーダー、SSM への未同期も検査します。VOD ではリセット時の確認印だけで停止を許可しません。各外部 ID について終端確認か、未送信の開始手順と外部 `CREATED` の両方が必要です。
- 安全停止中に失敗した場合はサービスの復旧を試みます。復旧できない場合は `recovery_pending` で新規変更を遮断し続けます。SNS、`journalctl -u bitovp-compose.service`、`systemctl status bitovp-watch-route-sync.socket` とコンテナ状態を調べ、原因を修正します。復旧は SSM から `sudo /opt/bitovp/deploy/aws-cpu-demo/host-scripts/bitovp-aws-safe-stop.sh --resume` で行います。Drain ファイルは手動で削除しないでください。
- `down dev01 --force` とコンソールからの直接停止は例外的な強制停止です。アプリの稼働中処理を保護しません。NAT インスタンスは EC2 状態イベントに加え 15 分間隔でも実状態を照合します。停止確認の前後でアプリの再起動があった場合は NAT の起動を再試行します。

### 既存 S3 バケットの接続と保留通知

初回に入力用バケットの通知を接続します。入力用バケットが同一アカウントの東京リージョンにあり、既存通知とプレフィックスが重ならないことを確認します。配布用バケット、出力用バケット、既存の手動連携を誤って指定しないでください。

```bash
scripts/aws-demo.sh watch-attach-bucket dev01 existing-input-bucket --prefix incoming/
scripts/aws-demo.sh watch-routes dev01
scripts/aws-demo.sh watch-replay dev01 --dry-run
scripts/aws-demo.sh watch-replay dev01
```

- 接続コマンドは自テナントの Lambda に対象バケット・アカウント限定の許可を追加し、既存通知とマージします。通知設定を同時に編集しないでください。以降は GUI でルールを操作します。`watch-routes` はメタデータのみを表示します。GUI の入力プレフィックスは接続した範囲内にしてください。
- 停止中も対象ファイルはバケットに残ります。Lambda が通知を再試行し、失敗が続けば SQS に退避します。キューの保持期間は 14 日です。`--dry-run` は最大 10 件を確認します。実行時はアプリを起動してから、通常の `watch-replay` を 1 件ずつ実行します。Lambda の同期呼び出しで関数エラーと処理結果を検証した後にメッセージを削除します。
- 版違い時は、オペレーターまたは管理者の API トークンを `BITOVP_API_TOKEN` に安全に設定し、再度 `watch-replay dev01` を実行して差分を確認します。承認する場合に限り `scripts/aws-demo.sh watch-replay dev01 --allow-current-config` を実行します。使用後は `unset BITOVP_API_TOKEN` を実行してください。通知受理後の版変更で保留された行は、監視フォルダー画面から承認します。
- 既存の手動 Watch Folder 連携はこの SSM 自動同期の対象外です。東京以外の既存バケットは定期確認を利用します。

再取得時に別の通知が届くことがあります。`--allow-current-config` を指定しても、今回のメッセージ ID、対象ファイル、変更前後の設定を確認し、端末に表示された確認コードを入力するまでは版違いのファイルを投入しません。対象が異なる場合は空欄で Enter を押します。承認しなかった通知はキューに残ります。

### 配備前の確認

操作別の利用条件は [CPU・GPU・クラウドの機能一覧](LOCAL-GPU.ja.md) で確認できます。

通常の GPU 環境では `BITOVP_LOCAL_GPU_ENABLED` を未設定または `true` のまま使用します。GPU のないホストでは Web と Worker の両方に `false` を設定します。AWS 用の Compose はこれを自動設定します。既存の手動連携ルールは自動的には移行されません。

開発用の検証には Docker、Node.js 24、pnpm、Elan と Lean 4.36.0 を使います。下記の検証ではクラウドの処理を開始しません。ホスト用の npm 依存関係は専用ディレクトリにインストールされます。

```sh
pnpm install --frozen-lockfile
pnpm --filter @bitovp/db build
npm ci --prefix deploy/aws-cpu-demo/host-scripts --ignore-scripts --no-audit --no-fund
pnpm test:aws-demo
pnpm test:aws-demo:services
pnpm test:aws-demo:lean
```

Lean は有効期間、世代の照合、停止根拠、復旧時の受付遮断、再送、GPU 利用条件を検証します。サービス検証は一時的な PostgreSQL と Redis を使用し、組織分離、ロック、Unix ソケット、停止判定 SQL、BullMQ の状態を確認します。

### AV1 入力の受け入れ確認

テストアカウントでの実エンコードには料金が発生します。事前に許可を得た検証環境で、CPU モードの VOD タイムラインに動画を置き、別の音声を割り当てて素材を準備します。静止画や確認用 MP4 は使用しません。

1. 準備結果のプロファイルが `AV1_CPU_AAC320_SDR8_V1` であることを確認します。生成した MP4 の映像は AV1、音声は AAC 48 kHz です。
2. 準備した MP4 をテスト用 VOD の入力にして短い出力を生成し、エンコード ID、入力情報、終了状態を記録します。
3. `FINISHED` を確認後、出力の先頭・切り替え箇所・末尾で映像と音声を確認します。入力の受け入れに失敗した場合は、設定を変えて再投入する前に処理を止めてエラーを記録します。

### 初回の実機確認

- VMAF の画面を試すときは、管理者が「設定」→「機能」（`/settings/features`）で「VMAF ラボと QC」を有効にします。初期状態では機能が無効なため、`/qc` は 404 を返します。有効化後もローカル GPU の自動選択は表示されません。
- 起動画面とアプリの両方を確認し、停止後も同じ URL で再起動できること、CloudFront の検証ヘッダー不一致が拒否されること、セッション管理と Run Command が使えることを確認します。
- VOD と Live の署名付き Webhook を実送信し、Live の Signed Push Heartbeat とポーリングを区別して確認します。処理中に「安全に停止」が拒否され、完了後に停止できることを確認します。
- Watch Folder の稼働中自動登録、無効中の無視、停止中の SQS 退避、再送の重複防止、版違い保留・承認を確認します。CPU モードの画面で動画・音声の素材準備と GPU 専用機能の制限を確認します。

### 評価終了時

1. 新規アップロードを止め、通知元ごとに `scripts/aws-demo.sh watch-detach-bucket dev01 existing-input-bucket` を実行します。特定の接続だけを外す場合は `--prefix incoming/` を付けます。すべての通知と呼び出し許可を外すと、`watchRetirement.deleteAfter` に削除を再試行できる UTC 時刻が表示されます。
2. **最終解除から 6 時間 5 分**、Lambda と SQS を残します。非同期通知の最大保持 6 時間、実行上限 2 分、配送とキュー件数の反映に 3 分を見込みます。待機中は EC2 を安全停止できます。`scripts/aws-demo.sh status dev01` で期限とキュー件数を確認します。Watch 未配備時は待機不要です。配備済みで解除記録がない場合は、未接続でも初回の `stack-delete` で計時を始め、停止・削除せずに終了します。
3. 期限後にアプリを起動し、SQS に残った通知を `watch-replay` で処理します。ジョブの完了を確認し、DB と必要なデータを退避します。
4. **EC2 上の DB と保存データも削除されます。** `CONFIRM_STACK_DELETE=dev01 scripts/aws-demo.sh stack-delete dev01` を実行すると、起動中のアプリで安全停止し、NAT の停止を確認します。停止の前後で呼び出し許可と SQS の可視・処理中・遅延件数を確認し、未処理、確認不能、接続の変更があればスタックを残します。停止後に残件が見つかった場合は `up` と `watch-replay` を行い、再度安全停止を含む削除コマンドを実行してください。

通知の変更には全員が同じ版の CLI を使います。接続を追加すると待機記録は無効になり、解除を再実行すると、その時点から待機時間を数え直します。CLI 外の権限変更や同一アカウントからの直接の非同期呼び出しは、CLI には検出できないため行わないでください。行った場合は他の呼び出し元を止めてから、最後の `watch-detach-bucket` を再実行します。編集が中断して `editing` が残った場合は、他の管理者の作業とコマンドが終了したことを確認し、再実行時に表示される `WATCH_EDIT_RECOVERY` をその 1 回だけ指定して接続操作をやり直します。

共有 ACM、共有 WAF、既存 S3 バケットは残ります。スタック削除完了後、配布用の Lambda ZIP、管理記録とバケット内の旧バージョンは保管ポリシーに従い個別に整理してください。

関連資料は [CloudFront VPC Origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)、[Lambda Function URL と OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)、[SSM Agent の通信](https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-setting-up-messageAPIs.html) を参照してください。
