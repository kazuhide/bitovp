# bitovp 評価環境の使い方と AWS 配備手順

## 評価を始める方へ

必要なものは管理者から届いた **起動画面の URL、アクセスコード、bitovp のアカウント** の 3 点です。ブラウザだけで起動と停止を操作できます。URL の末尾が `.cloudfront.net/_launcher` の場合も独自ドメインの場合も、操作は同じです。管理者から届いた URL をそのまま使ってください。

1. 起動画面を開きます。URL の末尾は `/_launcher` です。このページをブックマークしてください。
2. アクセスコードを入力して「環境を確認」を押します。ログインの有効時間は 4 時間です。
3. 「停止済み」なら「起動する」を押します。起動すると AWS の利用料金が発生します。「起動を確認中」の間は画面が自動更新されます。
4. **「利用できます」と表示されたら「bitovp を開く」を押します。** bitovp のアカウントでログインします。起動画面のコードとアカウントのパスワードは別々に管理してください。
5. VOD の動画・音声素材は CPU で準備できます。確認用 MP4 の生成、静止画のクリップ化、Live スレートの正規化は利用できません。保存済みの設定でローカル GPU の警告が出た場合は、設定を確認してからジョブを作成してください。クラウドでの処理には別途料金がかかります。

Live の入力には OBS Studio か FFmpeg を使います。手順は[固定 RTMPS で最初の映像を送る](user-guide/USER-GUIDE.ja.md#固定-rtmps-で最初の映像を送る)を参照してください。送出を終えたら、チャンネルの停止も確認してください。

### フォルダーに置いたファイルを自動で処理する

事前に東京リージョンの入力用バケットを管理者に接続してもらいます。ファイルごとに有料のジョブが開始されるため、最初はテスト用の空のフォルダーを使用してください。

1. 「設定」のストレージ認証情報（`/settings/credentials`）で既存の S3 バケットを登録します。「ストレージ」（`/storage`）で書き出す場所を選び、「出力先に使う」で保存します。
2. 入力側の認証情報から「Watch Folder を追加」を押します。「設定」→「監視フォルダー」（`/settings/watch-folders`）でも操作できます。
3. ルール名、監視場所（例 `incoming/`）、開始条件「S3 イベント（Lambda）」、拡張子（例 `mp4,mov`）と入力が 1 件のジョブテンプレートを選択します。拡張子が空欄だと、すべてのファイルが対象になります。
4. 「出力先」で保存した場所を選択し、出力プレフィックステンプレート（例 `rendered/{uuid}/`）を指定します。保存先のプレフィックスにこの値が追加されます。他のルールの入力先も含めて、書き出したファイルを再び取り込まない構成にしてください。
5. ルールを保存して「有効」「同期済み」の両方を確認します。テスト用の動画を 1 件アップロードし、監視フォルダーの検知履歴と VOD ジョブを確認します。「同期済み」だけでは、管理者がバケットの接続を済ませたかどうかは分かりません。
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
4. **「停止済み」を確認してログアウトします。** ブラウザを閉じるだけではサーバーが動き続けます。既定では 60 分間操作がないときと、毎日 22 時（日本時間）に安全停止を試みます。ログイン後の画面表示と、表示中のクリック、タップ、キー入力、ホイール操作をサーバーが確認した時刻を使います。操作の通知は最大 30 秒に 1 回です。監視画面の自動照会、Webhook、画面を開いたままの閲覧では延長しません。処理が残っている場合は停止を見送ります。

**AWS コンソールの EC2「停止」は強制停止扱いです。** ジョブ保護と停止確認を経由しません。停止中に受信できなかった Live の Signed Push Heartbeat の履歴は、再起動後に復元できません。

---

## 配備する管理者へ

初めて環境を作る場合は、[専用 VPC の作成から初期登録まで](AWS-SETUP.ja.md)の手順でまとめて配備できます。以下は各段階を個別に実行する場合と既存環境の運用手順です。

### 事前に用意するもの

環境名は `dev01`、`t01` のように `dev` または `t` と 2〜6 桁の数字の組み合わせです。通知用メールアドレスを用意し、利用する URL を選んでください。どちらの方式でも起動画面、VOD と Live の Webhook、Signed Push Heartbeat、監視フォルダー、Live の監視チャートを使えます。

| 配備方式 | CloudFront 標準ドメイン（`cloudfront`） | 独自ドメイン（`custom`） |
| --- | --- | --- |
| URL | 作成後に自動で決まります。例 `https://d123abc.cloudfront.net` | 指定した名前を使います。例 `https://dev01.eval.example.org` |
| HTTPS | 標準証明書を使用。最低バージョンの設定は `TLSv1` です。 | ACM ワイルドカード証明書を使用。`TLSv1.2_2021` を適用します。 |
| WAF なしで新規作成 | 東京の環境用スタックだけを作成します。 | 東京に環境用、米国東部に証明書と DNS 設定用の共有スタックを作成します。 |
| 共有 WAF で接続元を制限 | 東京に環境用、米国東部に WAF 用の共有スタックを使います。 | 米国東部の共有スタックで証明書と WAF を管理します。 |
| 停止後の起動 | 同じ URL で再開できます。 | 同じ URL で再開できます。 |
| 削除後の再作成 | URL が変わります。 | 同じ環境名とドメインを再利用できます。 |

標準ドメインでも TLS 1.2 と 1.3 で接続できます。**TLS 1.0 と 1.1 の接続を拒否する必要がある場合は、独自ドメインを選んでください。** WAF で接続元を制限しても最低 TLS バージョンは変わりません。

- 独自ドメインでは Route 53 の公開ホストゾーンと評価用のサブドメイン（例 `eval.example.org`）を用意します。公開 DNS と証明書の公開記録（CT ログ）に組織名や案件名を残さない名前を選びます。証明書の発行元を制限する CAA レコードが既にある場合は競合を確認してください。
- 親ドメインを外部 DNS で管理している場合は、Route 53 に `eval.example.org` の公開ホストゾーンを作ります。そのゾーンのネームサーバーをすべて、親側に `eval.example.org` の NS レコードとして登録します。委任が反映されたら、新しいゾーンの ID を `HOSTED_ZONE_ID`、`eval.example.org` を `EVAL_BASE_DOMAIN` に設定します。親ドメイン全体を移す必要はありません。
- 同じアカウントの東京リージョンに、配布用の既存プライベート S3 バケットを指定します。Block Public Access は 4 項目すべてを有効にします。CLI は `bitovp/<tenant>/` 配下にパッケージを書き込みます。SSE-S3 を許可し、評価用の入力バケットとは分けてください。テンプレートは S3 バケットを作成しません。Watch を配備する場合は、同じ配布用バケットを評価終了まで使用し、`bitovp/<tenant>/watch-retirement/` の管理記録をライフサイクル削除の対象から外してください。
- Node.js 24 以上、Git、`s3api put-object` の `--if-match` と `--if-none-match` に対応した AWS CLI v2、Session Manager plugin、`zip`、`tar` が必要です。署名済みイメージを使う場合は GitHub CLI、Docker Buildx、Linux ARM64 の Docker デーモンも用意します。
- 標準構成はテナントごとに東京リージョンで VPC とインターネットゲートウェイを各 1 個作成します。両方の空き枠を確認してから配備します。既存の VPC やゲートウェイは削除しないでください。
- 東京リージョンで VPC Origin、ARM64 EC2、Lambda の予約済み同時実行数 5、CloudFront、EventBridge Scheduler、AWS Budgets の利用枠と権限を確認します。コスト配分タグ `Tenant` を有効化します。タグが付かない料金や反映前の料金はテナント予算に含まれないため、請求全体も確認してください。
- 標準ドメインで WAF を使わない場合は、[東京だけで配備する CLI 実行者用 IAM ポリシー例](../deploy/aws-cpu-demo/cli/iam-policy.cloudfront.example.json) を使えます。Route 53、米国東部（`us-east-1`）の共有スタック、共有用の実行ロールは不要です。独自ドメインの場合は [共有スタックを含むポリシー例](../deploy/aws-cpu-demo/cli/iam-policy.example.json) を使います。標準ドメインに共有 WAF を追加する場合は、共有スタックの操作と共有用ロールを渡す権限も用意してください。Route 53 の権限は不要です。
- 各例の `000000000000`、`Z0123456789`、`dev01`、`private-artifact-bucket`、`existing-input-bucket` を置換します。環境を追加するときは ARN と条件をテナントごとに設定します。Watch の SSM 参照先は `watch-routes/meta` のみで、トークンの取得権限は付与しません。接続と削除の競合を防ぐため、配布用バケットの `bitovp/<tenant>/watch-retirement/*` に限り、管理記録の `s3:GetObject` と `s3:PutObject` を許可します。配備・SSM 実行権限は管理者専用です。評価者に AWS 権限を渡す必要はありません。
- IAM 例は別途用意した CloudFormation 実行ロールを渡す構成です。共有用には作成するリソースの管理権限を付けます。独自ドメインでは ACM と Route 53、共有 WAF を使う場合は WAFv2 が対象です。東京のテナント用には [テンプレート](../deploy/aws-cpu-demo/tenant-stack-ap-northeast-1.yaml) 内のリソースを管理する権限と配布用 `bitovp/dev01/*.zip` への `s3:GetObject` が必要です。初回のサービスリンクロール作成権限も確認します。テナント用実行ロールでの `iam:PassRole` は対象スタックが作るロールに限定し、`iam:PassedToService` は `ec2.amazonaws.com`、`lambda.amazonaws.com`、`scheduler.amazonaws.com` に限定します。CLI から実行ロールを渡す場合の対象サービスは `cloudformation.amazonaws.com` です。

標準ドメインでは東京の CloudFormation 実行ロール `bitovp-dev01-cfn` に [公開 URL を管理する追加ポリシー](../deploy/aws-cpu-demo/cli/iam-policy.cloudfront-endpoint-cfn.example.json) を付けます。アカウント ID と環境名を置き換え、対象を `arn:aws:ssm:ap-northeast-1:000000000000:parameter/bitovp/dev01/endpoint/public-base-url` の 1 件に限定します。

| 用途 | 東京の CloudFormation 実行ロールに追加する 6 権限 |
| --- | --- |
| URL の作成・更新・取得・削除 | `ssm:PutParameter`、`ssm:GetParameters`、`ssm:DeleteParameter` |
| タグの追加・削除・確認 | `ssm:AddTagsToResource`、`ssm:RemoveTagsFromResource`、`ssm:ListTagsForResource` |

この URL は Systems Manager（SSM）の Parameter Store に文字列として保存します。EC2、起動画面用の Lambda、監視フォルダー転送用の Lambda が実行時に使う `ssm:GetParameter` はテンプレートで別に付与します。独自ドメインではこのパラメータを作成しないため、既存ロールへの追加は不要です。

### 初回配備

[Git で `v1.5.0` を取得](AWS-SETUP.ja.md#2-リソースを作る前に確認する)し、リポジトリのルートで操作します。コマンド例の値を実環境に合わせて置き換えてください。以下の一括配備と個別配備は、どちらか一方を選びます。

**標準ドメインで東京のスタック 1 つだけを作る場合**は、次の手順で配備できます。接続元を制限しないため、ログイン画面はインターネットに公開されます。初回から接続元を制限する場合は、[一括配備の手順](AWS-SETUP.ja.md#2-リソースを作る前に確認する)で `ALLOWED_UI_CIDRS` と共有用ロールを設定してください。

```bash
export AWS_PROFILE=eval
export EXPECTED_AWS_ACCOUNT_ID=123456789012
export ARTIFACT_BUCKET=private-artifact-bucket
export ALERT_EMAIL=operator@example.org
export CFN_ROLE_ARN=arn:aws:iam::123456789012:role/bitovp-dev01-cfn
unset HOSTED_ZONE_ID EVAL_BASE_DOMAIN ALLOWED_UI_CIDRS USE_SHARED_WAF WEB_ACL_ARN
export DOMAIN_MODE=cloudfront
scripts/aws-demo.sh setup dev01
```

アカウント、配備元、ドメインの方式、WAF の有無を確認したら `scripts/aws-demo.sh setup dev01 --apply` を実行します。ここから料金が発生します。完了時の URL と [初期登録の手順](AWS-SETUP.ja.md#4-初期管理者を登録する)を使ってください。中断した場合は [初回配備の再開手順](AWS-SETUP.ja.md#途中でターミナルを閉じたとき)を参照します。

`setup` では `--domain-mode cloudfront` または `--domain-mode custom` でも指定できます。環境変数と異なる値は指定できません。WAF の指定に使えるのは `ALLOWED_UI_CIDRS` だけです。

標準ドメインで許可範囲を指定しない場合は、共有スタックの作成と参照を省きます。指定した場合、共有スタックがなければ WAF 専用のスタックを作成します。既存の WAF を使うときは許可範囲の文字列を照合します。既存の共有設定を `setup` で変更することはできません。

**独自ドメインを個別に配備する場合**は、次の例を使います。接続元を制限するには `stack-shared` の前に `ALLOWED_UI_CIDRS` を設定してください。既に共有 WAF があればその制限を引き継ぎます。

```bash
export AWS_PROFILE=eval
export EXPECTED_AWS_ACCOUNT_ID=123456789012
export DOMAIN_MODE=custom
export HOSTED_ZONE_ID=Z0123456789
export EVAL_BASE_DOMAIN=eval.example.org
export ARTIFACT_BUCKET=private-artifact-bucket
export ALERT_EMAIL=operator@example.org
export SHARED_CFN_ROLE_ARN=arn:aws:iam::123456789012:role/bitovp-eval-shared-cfn
export CFN_ROLE_ARN=arn:aws:iam::123456789012:role/bitovp-dev01-cfn
unset USE_SHARED_WAF WEB_ACL_ARN

scripts/aws-demo.sh stack-shared
scripts/aws-demo.sh stack-deploy dev01
scripts/aws-demo.sh deploy dev01 --local
scripts/aws-demo.sh status dev01
scripts/aws-demo.sh launcher-code dev01 --burn
```

1. `stack-shared` は米国東部に共有証明書と CAA を作ります。公開ホストゾーンの存在と、評価用ドメインがそのゾーン内にあることを確認してから作成します。共有スタックの既定名は `bitovp-eval-shared` です。
2. `stack-deploy` でテナントスタック `bitovp-dev01` を作ります。東京の AZ ID `apne1-az3` を除外し、EC2 と NAT を起動するため、この時点から課金が始まります。SNS の購読確認メールを承認します。予算の通知は月 25 USD と 50 USD です。予算通知による利用停止はありません。
   - NAT インスタンスは初回起動時に暗号化したルートディスクを一時的に 1 GiB のスワップ領域として使用します。インストール後に IP 転送とアドレス変換を確認し、スワップを解除してから CloudFormation に成功を通知します。進まない場合はスタックイベントの `Nat` と EC2 のシステムログを確認してください。成功通知の待機期限は 15 分です。
3. `deploy --local` は手元のソースから配備パッケージを作ります。Git 管理下の対象ファイルと除外設定に含まれない新規ソースを送るため、実行前に作業ツリーを確認します。SSM の起動を待ち、EC2 で SHA-256 照合後にビルドします。初回ビルドは時間がかかります。進捗は CLI のコマンド ID で Systems Manager の Run Command から確認できます。
4. `status` で PostgreSQL、Redis、Web、Worker、Gateway がすべて `healthy` であることを確認します。`launcher-code --burn` は初回の受け渡し用コードを端末に表示してから Parameter Store の平文受け渡し用パラメータを削除します。コードは秘密情報として管理します。認証用のハッシュは保持されるため、配布したコードはローテーションまで使えます。
5. 管理者が `AppUrl` の末尾に `/setup` を付けて開き、ほかの人から見えない端末で `scripts/aws-demo.sh setup-code dev01` を実行します。Web の初期管理者を作成してから評価者のアカウントを発行します。

セットアップコードの有効期間は 60 分です。アクセスコードやセットアップコードを共有ログ、画面収録、シェル履歴に残さないでください。新規利用者には起動画面の URL と必要なログイン情報を安全な経路で渡します。

**標準ドメインの環境に後から WAF を追加する場合**は、先に共有 WAF を用意し、次に東京の環境に関連付けます。共有設定だけを更新しても、未接続の環境には反映されません。例の `192.0.2.10/32` は実際に使う公開 IPv4 アドレス範囲に置き換えます。複数なら空白を入れずにカンマで区切ります。

```bash
export DOMAIN_MODE=cloudfront
unset HOSTED_ZONE_ID EVAL_BASE_DOMAIN USE_SHARED_WAF WEB_ACL_ARN
export ALLOWED_UI_CIDRS=192.0.2.10/32
export SHARED_CFN_ROLE_ARN=arn:aws:iam::123456789012:role/bitovp-eval-shared-cfn
scripts/aws-demo.sh stack-shared && scripts/aws-demo.sh stack-deploy dev01
```

既に WAF があり、許可範囲が同じなら `scripts/aws-demo.sh stack-deploy dev01` だけを実行してください。共有スタックに独自ドメインの証明書がある場合も、WAF だけを再利用できます。証明書があるスタックを WAF 専用に戻すことはできません。

証明書だけがあるスタックに WAF を追加するときは、元の独自ドメイン設定で `stack-shared` を実行します。その後、標準ドメインの設定に戻し、許可範囲を指定したまま `stack-deploy` を実行してください。許可範囲の変更はその WAF を使う全環境に影響します。

| 標準ドメインでの `stack-deploy` の指定 | 結果 |
| --- | --- |
| WAF 関連の指定なし | 新規作成時は WAF なし。更新時は既存の `WebAclArn` を維持し、共有スタックを参照しません。 |
| `ALLOWED_UI_CIDRS` を指定 | 共有スタックの `AllowedUiCidrs` と一致することと、出力 `WebAclArn` を確認して関連付けます。 |
| `USE_SHARED_WAF=true` | 既存の共有 WAF を使います。許可範囲も指定した場合は一致が必要です。 |
| `WEB_ACL_ARN` を指定 | 同じ AWS アカウントの CloudFront 用 Web ACL（`us-east-1`、`global/webacl/`）を直接指定します。既存の関連付けを別の ARN に差し替える場合は、この指定が必要です。 |

`WEB_ACL_ARN` は `ALLOWED_UI_CIDRS` や `USE_SHARED_WAF` と併用できません。`USE_SHARED_WAF=false` と許可範囲の同時指定や、既存の WAF を外す指定もできません。標準ドメインの `stack-shared` では空でない `ALLOWED_UI_CIDRS` が必要です。独自ドメインでは `stack-shared` と `stack-deploy` のどちらも、WAF の指定には `ALLOWED_UI_CIDRS` だけを使ってください。

共有 WAF は画面の IP 制限より先に `POST /api/webhooks/*` と `GET /api/health`・`HEAD /api/health` を許可します。Webhook の署名やトークンはアプリで検証します。Web ACL を直接指定する場合も、これらの通知と監視が通る設定を確認してください。

### 運用と再配備

既存環境を起動、停止、再配備するときは、東京のスタックが持つドメイン設定を使います。`DOMAIN_MODE`、`HOSTED_ZONE_ID`、`EVAL_BASE_DOMAIN` の再入力は不要です。`DomainMode` の項目がない旧スタックは `custom` として扱います。

新規作成時もゾーン ID とドメイン名を両方指定すれば従来の独自ドメイン方式になります。新規の `stack-deploy` に限り、方式と DNS 設定をすべて省略しても検証済みの共有証明書と DNS 設定があればそれを引き継げます。標準ドメインを使うには明示的な指定が必要です。

`stack-deploy` で既存環境のドメイン方式を切り替えることはできません。初期設定の世代（`HostBootstrapVersion`）は独自ドメインでは `ssm-only-v1`、標準ドメインでは `ssm-only-v2-cloudfront` です。

旧スタックの「出力」に `HostBootstrapVersion` がない場合や値が異なる場合、現在の CLI は `stack-deploy` による更新を止めます。EC2 の初期化スクリプトの変更で[インスタンスの再起動](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-instance.html#cfn-ec2-instance-userdata)が発生するためです。既存スタックの更新や秘密情報のローテーションには、初回に配備したコミットの CLI とテンプレートを使用してください。新しい初期化処理を適用する場合は、別の環境を作って必要なデータを移行し、動作を確認した後に旧環境を安全停止します。

**標準ドメインで試した後、独自ドメインに移行する場合**は、別の環境名（例 `dev02`）を使います。

1. 既存の共有スタックが WAF 専用の場合は、同じ許可範囲を保ち、`DOMAIN_MODE=custom` と公開ゾーン ID、評価用ドメインを設定して `stack-shared` で証明書を追加します。共有 WAF の `WebAclArn` が変わっていないことを確認してください。
2. 新しい環境名に合わせて IAM ポリシーと実行ロールを追加し、[独自ドメインの初回配備](AWS-SETUP.ja.md)を実行します。利用者、認証情報、テンプレート、監視フォルダーの設定は自動で移りません。
3. 新環境でログイン、VOD、Live と通知を確認します。監視先を切り替える前に新規アップロードを止め、旧環境の保留通知を処理し、元の接続を解除します。新環境で接続と同期を確認してからアップロードを再開してください。
4. 新しい URL とアクセスコードを利用者に渡します。旧環境のジョブが完了したことを確認して安全に停止し、不要になったら [評価終了時の手順](#評価終了時)で削除します。

| 操作 | コマンド |
| --- | --- |
| 起動してヘルス確認 | `scripts/aws-demo.sh up dev01` |
| アプリ、NAT、処理残件、Watch キューの確認 | `scripts/aws-demo.sh status dev01` |
| 安全停止して NAT の停止を待つ | `scripts/aws-demo.sh down dev01` |
| ログ確認 | `scripts/aws-demo.sh logs dev01 worker`（`web`、`gateway` も選択可） |
| 対話シェル | `scripts/aws-demo.sh shell dev01` |
| リリースのタグを指定してビルド | `scripts/aws-demo.sh deploy dev01 --branch v1.5.0` |
| 同一リリースの署名済み ARM64 イメージが公開されている場合に反映 | `scripts/aws-demo.sh deploy dev01 --prebuilt sha256:WEB_DIGEST sha256:WORKER_DIGEST` |

- `up` は東京のスタックから想定した URL と出力 `AppUrl` が一致することを確認してから NAT とアプリを起動します。標準ドメインでは `DistributionDomainName`、独自ドメインでは環境名と `EvalBaseDomain` を使います。不一致の場合は配備先を確認し、EC2 を直接起動しないでください。
- 標準ドメインの `deploy` は稼働中のサービスを止める前に SSM の `/bitovp/dev01/endpoint/public-base-url` と `AppUrl` を照合します。取得に失敗したときや、既存の `.env` に `PUBLIC_BASE_URL` と `PUBLIC_HOST` の片方しかないとき、値が一致しないときは配備を中断します。初回は検証した 2 項目だけを追記し、他の設定を保ったままファイルを置き換えます。独自ドメインではこの SSM パラメータを参照しません。
- `--branch` はローカル Git で解決可能な参照を使います。`--prebuilt` は [署名検証](../scripts/verified-images.mjs) が両イメージのダイジェスト、現在のソースリビジョン、公開処理、アーキテクチャを検証します。取得や検証に失敗した場合は中断します。再配備時は先にイメージを準備し、安全停止の成功後に切り替えます。着手前に復元可能なバックアップを用意してください。
- 初期値は `INSTANCE_TYPE=t4g.xlarge`、`EGRESS_MODE=nat-instance`、`WATCH_FOLDER_LAMBDA_ENABLED=true`、`IDLE_SHUTDOWN_MINUTES=60`、`NIGHTLY_STOP_CRON_JST='cron(0 22 * * ? *)'` です。アイドル判定は 10 分間隔です。EC2 停止後も EBS 料金がかかります。`EGRESS_MODE=nat-gateway` では NAT Gateway の固定料金も継続します。構成や配置先の変更によるディスク置換と既存ルールの切断を防ぐため、CLI は既存テナントの初期構成変更を制限します。
- 同じ `stack-deploy` を再実行しても通常は秘密情報を再生成しません。明示的に更新する場合は保守時間帯に `ROTATE_SECRETS_VERSION=2 scripts/aws-demo.sh stack-deploy dev01` を実行します。新しい鍵を作るときだけ世代を変更します。起動中は Gateway を再作成し、ホスト内の正常性と CloudFront 経由の `/api/health` でランチャーの準備完了を確認します。SSM や公開 URL の確認で中断した場合は、配備・停止処理の終了を確認し、原因を修正して**同じ世代を明示したまま**コマンドを再実行します。停止中は自動起動しません。次回の `scripts/aws-demo.sh up dev01` で新しい鍵の反映と公開 URL を確認します。確認後に新しい初回コードを `launcher-code --burn` で配布します。直前にパラメータを削除した場合は 30 秒以上待ってください。
- EC2 はプライベートサブネット内にあり SSH は閉鎖されています。管理は SSM 経由です。`docker-compose.aws.yml` のみで CPU モード、固定 URL、信頼するプロキシ、Gateway を設定します。EC2 上の `.env`、`.env.gateway`、`.env.migrate` は 0600 のまま管理します。リポジトリの基本 Compose だけで直接起動しないでください。
- 配備中に起動に失敗した場合は、Drain を手動解除せず、原因を修正して同じテナントに `deploy` を再実行します。全 5 サービスが正常になるまで旧版とイメージの参照を `/opt/bitovp/.deploy-pending/previous` に保持します。このディレクトリには秘密情報が含まれます。DB のマイグレーションは巻き戻しません。停止を確認できない処理や所有者の不一致がある場合は再配備を中断します。
- 配備記録導入前の試作版で起動に失敗し、`journal.json` と `install-drain.mjs` が両方なく、Drain だけが残る場合に限り、管理者が SSM から復旧を承認できます。`/run/bitovp-gateway/draining` の `ownerRunId` と当該配備の記録を照合し、`docker inspect` で従来の PostgreSQL と Redis のデータボリュームおよびコンテナ ID を確認します。確証がなければ中断します。
  - `sudo install -d -m 0700 /opt/bitovp/.deploy-pending` の後、同ディレクトリに root 所有、権限 `0600` の `legacy.json` を用意します。内容は `{"ownerRunId":"確認したUUID","postgres":"64桁のID","redis":"64桁のID"}` です。
  - 同一テナントに `deploy` を再実行します。新しい配備処理が所有者と既存ストアを再照合し、排他中とアプリケーション停止後の両方で未完了の処理を検査します。通常の再配備や安全停止の復旧にはこのファイルを使いません。
- 安全停止はリセット後に残った外部処理、Live 再作成前のエンコーダー、SSM への未同期も検査します。VOD ではリセット時の確認印だけで停止を許可しません。各外部 ID について終端確認か、未送信の開始手順と外部 `CREATED` の両方が必要です。
- 安全停止中に失敗した場合はサービスの復旧を試みます。復旧できない場合は `recovery_pending` で新規変更を遮断し続けます。SNS、`journalctl -u bitovp-compose.service`、`systemctl status bitovp-watch-route-sync.socket` とコンテナ状態を調べ、原因を修正します。復旧は SSM から `sudo /opt/bitovp/deploy/aws-cpu-demo/host-scripts/bitovp-aws-safe-stop.sh --resume` で行います。Drain ファイルは手動で削除しないでください。
- `down dev01 --force` とコンソールからの直接停止は例外的な強制停止です。アプリの稼働中処理を保護しません。NAT インスタンスは EC2 状態イベントに加え 15 分間隔でも実状態を照合します。停止確認の前後でアプリの再起動があった場合は NAT の起動を再試行します。

**既存の独自ドメインを更新する前の確認**では、通常更新と秘密情報のローテーションを分けてください。次の手順は既存環境だけで使えます。`--no-execute-changeset` は Lambda の ZIP を S3 にアップロードし、変更セットを作成します。まだスタックには反映しません。

1. 対象の AWS アカウント、東京のスタック ID、`AppInstanceId` を控えます。稼働中のインスタンスで SSM のシェルから `cat /proc/sys/kernel/random/boot_id` を実行し、起動 ID を控えます。EC2 の `UserData` は内容をログに残さず、実際の値を Base64 デコードしたバイト列の SHA-256 だけを記録してください。取得には `ec2:DescribeInstanceAttribute` 権限が必要です。
2. 通常更新では `ROTATE_SECRETS_VERSION` を解除し、`scripts/aws-demo.sh stack-deploy dev01 --no-execute-changeset` を実行します。ローテーション時は同じコマンドの前に `ROTATE_SECRETS_VERSION=2` のように次の世代を指定します。
3. CloudFormation で今回の変更セットを開き、対象スタックと変更内容を照合します。次の `CHANGE_SET_ARN` には同じ変更セットの ARN を指定します。プロパティの値を画面やログに出さないよう、`--query` は省略しないでください。

   ```bash
   aws cloudformation describe-change-set --region ap-northeast-1 --stack-name bitovp-dev01 --change-set-name CHANGE_SET_ARN --include-property-values --query 'Changes[].ResourceChange.[LogicalResourceId,Action,Replacement,Details[].Target.Path]' --output json
   ```

   実機検証では、通常のリソース表示に 23 件が並び、`AppEc2` の置換は `Conditional` でした。同じ ARN で上のコマンドを実行すると、表示は 3 件で、`AppEc2` と VPC は含まれていませんでした。

   `Conditional` が付いた項目は上の結果に出なくても原因を調べます。`AppEc2` では、`SubnetId` が参照する `Private` と、`Private` が参照する `ValidateZone.Zone` に変更がないことを確認します。`UserData` の式も確認し、更新前と更新案のテンプレートからそれぞれ生成したバイト列の SHA-256 を手順 1 の値と照合します。

   ローテーション時は手順 2 で指定した `Secrets` の世代変更と、`AppEc2` のプロパティ変更を区別します。`AppEc2` のプロパティ、参照するサブネットやゾーン、`AppEc2` に渡す値のいずれかが変わる場合は実行しないでください。`PublicBaseUrlParam` が追加される場合や、変更の有無を判断できない場合も実行しないでください。反映する変更がない場合は手順 4 を省略します。
4. 反映する場合だけ、次の例の `CHANGE_SET_ARN` を確認した変更セットの ARN に置き換え、同じ端末で実行します。

```bash
aws cloudformation execute-change-set --region ap-northeast-1 --stack-name bitovp-dev01 --change-set-name CHANGE_SET_ARN
aws cloudformation wait stack-update-complete --region ap-northeast-1 --stack-name bitovp-dev01
```

5. ローテーション時は変更セットを実行しただけでは稼働中の Gateway に新しい鍵が反映されません。更新完了後に **同じ世代** を指定して `stack-deploy` を再実行します。世代が `2` の場合は `ROTATE_SECRETS_VERSION=2 scripts/aws-demo.sh stack-deploy dev01` です。今回は `--no-execute-changeset` を付けません。停止中なら次の `scripts/aws-demo.sh up dev01` で反映と正常性を確認します。
6. 通常更新とローテーションのそれぞれで、更新前後の `UserData` の SHA-256、インスタンス ID、起動 ID を照合します。起動 ID は稼働を続けた場合に比較できます。ローテーションは配信や通知の時間帯を避けて実施し、完了後に CloudFront 経由の `/api/health` が安定して `200` を返すことを確認してください。

   独自ドメインの実機検証では、どちらの更新でも EC2 は再起動せず、通常更新時の応答は 27 回とも `200` でした。ローテーション時は CloudFront が先に新しい鍵に切り替わると `403` が返り、一度 `200` に戻った後、Gateway の再作成中に一時的に `503` が返りました。約 3 秒間隔で確認したところ、最初の `403` から `200` が続くまで約 83 秒かかりました。復旧にかかる時間はこの例より長くなる場合があります。

### 既存 S3 バケットの接続と保留通知

初回に入力用バケットの通知を接続します。接続コマンドは既存の通知設定を維持し、テナントの Lambda に指定したバケットとアカウントだけの呼び出しを許可します。入力用バケットが同一アカウントの東京リージョンにあり、既存通知とプレフィックスが重ならないことを確認します。配布用バケット、出力用バケット、既存の手動連携を誤って指定しないでください。

```bash
scripts/aws-demo.sh watch-attach-bucket dev01 existing-input-bucket --prefix incoming/
scripts/aws-demo.sh watch-routes dev01
scripts/aws-demo.sh watch-replay dev01 --dry-run
```

Lambda は EC2 の停止中も通知を受け取ります。再試行しても届かない通知は SQS に最長 14 日間残ります。接続時に既存の通知設定を同時に編集しないでください。GUI で設定する入力プレフィックスは接続した範囲内にします。`watch-routes` はルールのメタデータだけを表示します。手動で接続した既存ルールは SSM 自動同期の対象外です。東京以外のバケットには定期確認を使います。

#### 保留中の素材を確認して再送する

**再送するとエンコードが始まり、料金が発生することがあります。** 最新の CLI、Forwarder、アプリを同じ版で使い、作業中は別の端末から同じキューを処理しないでください。

1. 上の `--dry-run` でメッセージ ID とすべてのファイルを確認します。1 回で最大 10 件を表示します。表示には SQS の受信を使うため受信回数は増えます。通知の予約、転送、削除は行いません。
2. アプリを起動し、対象組織のオペレーターまたは管理者の API トークンを `BITOVP_API_TOKEN` に安全に設定します。次の例の `MESSAGE_ID` には確認した ID を 1 件だけ指定します。

   ```bash
   MESSAGE_ID='確認したメッセージID'
   scripts/aws-demo.sh watch-replay dev01 --message-id "$MESSAGE_ID"
   ```

3. 端末で通知 ID、全ファイル、設定の版、テンプレートを確認します。テンプレートから引き継いだ出力先と複製先も含め、認証情報の ID、保存場所、フォルダーの命名規則を確認します。**同じメッセージの全件を処理してよい場合だけ**確認コードを入力してください。空欄で Enter を押すと中止できます。設定の版が異なる場合は差分を確認し、現在の設定で処理する場合だけ、同じコマンドに `--allow-current-config` を付けて再実行します。この場合も確認コードが必要です。通知受理後に設定が変わって保留になった行は、監視フォルダー画面で個別に承認します。
4. 終了後は `unset BITOVP_API_TOKEN` を実行し、監視フォルダーの履歴とジョブの状態を確認します。

再送できる出力先は AWS S3 と Google Cloud Storage のバケット、アカウントを固定した Azure Blob Storage のコンテナーです。S3 互換ストレージなど、認証情報の編集だけで保存先が変わる場合は、通知をキューに残します。監視ルールの出力先を固定してから設定の差分を確認してください。この制限は保留通知の再送に適用します。

[標準 SQS の受信順序](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues.html)は保証されません。指定した ID が今回の受信に含まれない場合、別の通知を代わりに処理することはありません。`--dry-run` からやり直してください。宛先や権限を確認できない場合、確認を取り消した場合も再送しません。承認後は同期 Lambda の応答と版違いの承認結果を全件確認してから、[今回受信した通知の受信ハンドル](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_DeleteMessage.html)で削除します。途中で通信に失敗した場合、すでに受理したジョブは取り消せません。履歴をリセットせず、受理済みのファイルと残件を照合して再試行してください。

#### 不要な通知を 1 件だけ除外する

撤収時などに、停止中のルールの通知を再送せずに取り除けます。**対象メッセージに含まれるすべてのファイルが処理不要であること**を確認してください。元の素材は削除されず、受理済みのジョブも止まりません。

対象組織の管理者の API トークンと、対象キューに対する AWS の削除権限が必要です。異なる組織のルールにまたがる通知は除外できません。アップロード時にルールが有効で、拡張子も対象だったことを照合します。ルールを削除した後で同じフォルダーに別のルールを作った場合など、当時の所属を特定できないときは、プラットフォーム所有者でもある管理者が確認します。AWS の直接操作ではアプリの確認が働かないため、キューの削除権限は作業担当者に限定してください。

```bash
scripts/aws-demo.sh watch-replay dev01 --message-id "$MESSAGE_ID" --discard \
  --reason '評価終了、全素材の処理不要を確認' \
  --audit-file "$HOME/discard-$MESSAGE_ID.jsonl"
unset BITOVP_API_TOKEN
```

理由に機密情報を含めず、記録先には管理者が保管する新規ファイルの絶対パスを指定します。端末で全件と理由を確認し、確認コードを入力すると、実行者、理由、通知 ID、対象一覧を記録してから削除を要求します。記録できない場合は削除しません。`discard-approved` の後に `delete-acknowledged` がない場合は削除結果が不明です。記録を残し、キューを再確認してください。

### 配備前の確認

操作別の利用条件は [CPU・GPU・クラウドの機能一覧](LOCAL-GPU.ja.md) で確認できます。

通常の GPU 環境では `BITOVP_LOCAL_GPU_ENABLED` を未設定または `true` のまま使用します。GPU のないホストでは Web と Worker の両方に `false` を設定します。AWS 用の Compose では設定済みです。既存の手動連携ルールは自動的には移行されません。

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

- 標準ドメインで WAF を使わない場合は、東京に環境用スタックだけが作成されることを確認します。WAF を追加したら、許可範囲外からの画面へのアクセスが `403` になり、署名やトークンが正しい Webhook には `200` または `202` が返ることを確認します。
- SSM から標準ドメインの URL を取得できないときは、ランチャーで URL が必要な操作は `503` になり、監視フォルダーの転送は再試行されます。夜間の安全停止、NAT の定期確認と EC2 の状態変更時の処理は URL を取得せずに動作します。
- VMAF の画面を試すときは、管理者が「設定」→「機能」（`/settings/features`）で「VMAF ラボと QC」を有効にします。初期状態では機能が無効なため、`/qc` は 404 を返します。有効化後もローカル GPU の自動選択は表示されません。
- 起動画面とアプリの両方を確認し、停止後も同じ URL で再起動できること、CloudFront の検証ヘッダー不一致が拒否されること、セッション管理と Run Command が使えることを確認します。
- VOD と Live の署名付き Webhook を実送信し、Live の Signed Push Heartbeat とポーリングを区別して確認します。処理中に「安全に停止」が拒否され、完了後に停止できることを確認します。
- Watch Folder の稼働中自動登録、無効中の無視、停止中の SQS 退避、再送の重複防止、版違い保留・承認を確認します。CPU モードの画面で動画・音声の素材準備と GPU 専用機能の制限を確認します。

### 評価終了時

1. 新規アップロードを止め、通知元ごとに `scripts/aws-demo.sh watch-detach-bucket dev01 existing-input-bucket` を実行します。特定の接続だけを外す場合は `--prefix incoming/` を付けます。すべての通知と呼び出し許可を外すと、`watchRetirement.deleteAfter` に削除を再試行できる UTC 時刻が表示されます。
2. **最終解除から 6 時間 5 分**、Lambda と SQS を残します。非同期通知の最大保持 6 時間、実行上限 2 分、配送とキュー件数の反映に 3 分を見込みます。待機中は EC2 を安全停止できます。`scripts/aws-demo.sh status dev01` で期限とキュー件数を確認します。Watch 未配備時は待機不要です。配備済みで解除記録がない場合は、未接続でも初回の `stack-delete` で計時を始め、停止・削除せずに終了します。
3. 期限後にアプリを起動し、SQS に残った通知を 1 件ずつ確認し、必要な通知を再送します。不要な通知は管理者が理由を記録して除外します。ジョブの完了を確認し、DB と必要なデータを退避します。
4. 「設定」→「Bitmovin イベント受信」と提供元で、今回の登録 ID ごとに削除の完了を確認します。削除の再試行中や登録の成否が不明な場合は、アプリと Worker を稼働させて再照合します。解決しない場合は DB を残して管理者が引き継ぎます。他の環境の登録は削除しないでください。
5. **EC2 上の DB と保存データも削除されます。** `CONFIRM_STACK_DELETE=dev01 scripts/aws-demo.sh stack-delete dev01` を実行すると、起動中のアプリで安全停止し、NAT の停止を確認します。恒久廃止時は停止前とサービス停止後に全組織の Webhook 登録を検査します。未解決の登録や削除の再試行がある場合、またはホストがこの検査に対応していない場合は削除しません。旧版では先にアプリとホストを更新してください。停止の前後で呼び出し許可と SQS の可視・処理中・遅延件数を確認し、未処理、確認不能、接続の変更があればスタックを残します。停止後に残件が見つかった場合は `up` と `watch-replay` を行い、再度安全停止を含む削除コマンドを実行してください。

通知の変更には全員が同じバージョンの CLI を使います。接続を追加すると待機記録は無効になり、解除を再実行すると、その時点から待機時間を数え直します。CLI 外の権限変更や同一アカウントからの直接の非同期呼び出しは、CLI には検出できないため行わないでください。行った場合は他の呼び出し元を止めてから、最後の `watch-detach-bucket` を再実行します。編集が中断して `editing` が残った場合は、他の管理者の作業とコマンドが終了したことを確認し、再実行時に表示される `WATCH_EDIT_RECOVERY` をその 1 回だけ指定して接続操作をやり直します。

同じ環境名を再利用する場合は、SSM の同名パラメータを作り直せるよう、**スタックの削除完了から 30 秒以上** 待ってください。標準ドメインでは新しい URL を配布し、登録済みの通知先も見直します。

作成した共有 ACM 証明書、共有 WAF、既存 S3 バケットは残ります。スタック削除完了後、配布用の Lambda ZIP、管理記録とバケット内の旧バージョンは保管ポリシーに従い個別に整理してください。

関連資料は [CloudFront VPC Origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)、[Lambda Function URL と OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)、[SSM Agent の通信](https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-setting-up-messageAPIs.html) を参照してください。
