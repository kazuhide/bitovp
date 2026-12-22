# bitovp の評価環境を選ぶ

初めて試すなら、**自分の PC で起動する L1** から始めてください。ログインして画面を確認するだけなら、クラウドの API キーも公開 URL も不要です。管理者から AWS の起動画面とアクセスコードを受け取った方は、[ブラウザーでの起動と停止](AWS-CPU-EVAL-DEPLOYMENT.ja.md#評価を始める方へ)に進んでください。

ローカルの 3 構成では、評価用サーバーを AWS 上に置く固定費がかかりません。どの構成でも、VOD の本番エンコード、Live 配信、クラウドでの VMAF 測定、S3 などのストレージ利用やデータ転送には、契約に応じて料金がかかります。AWS に配備すると、EC2 を停止してもディスクなどの費用が残ります。

## 何を試したいですか

| 目的 | 構成と管理画面の例 | 受信と監視 |
| --- | --- | --- |
| 自分の PC で VOD や Live を試す | [L1](#自分の-pc-で始める)　`http://localhost:3100` | API への定期照会。外部からの通知を受ける設定は不要 |
| 署名付き Webhook や Live の Signed Push を試す | [L2](LOCAL-CPU-DOCKER.ja.md#署名付き通知を受け取る)　`http://localhost:3100` | Quick Tunnel で通知を受信。管理画面は自分の PC で開く |
| 同じ LAN の複数人で使う | [L3](LOCAL-CPU-DOCKER.ja.md#lan-で画面を共有する)　`https://bitovp.lan:8443` | LAN 用証明書が必要。既定は定期照会。L2 を併用可能 |
| 独自ドメインを用意せずにインターネット経由で使う | [AWS の標準ドメイン](AWS-SETUP.ja.md#1-配備先を決める)　`https://d123abc.cloudfront.net` | CloudFront の URL で署名付き通知を受信。S3 のイベント連携にも対応 |
| 決めたドメイン名を使う、または TLS 1.2 以上に限定する | [AWS の独自ドメイン](AWS-SETUP.ja.md#1-配備先を決める)　`https://dev01.eval.example.org` | 標準ドメインと同じ通知・S3 連携を利用可能。Route 53 の公開ゾーンが必要 |

ローカルで[監視フォルダー](user-guide/USER-GUIDE.ja.md#監視フォルダーの作成)を試す場合は定期確認を選びます。S3 へのアップロードをきっかけに処理したり、サーバー停止中の通知を保留して再送したりする場合は、[AWS の監視フォルダー](AWS-CPU-EVAL-DEPLOYMENT.ja.md#既存-s3-バケットの接続と保留通知)を使ってください。

## 自分の PC で始める

1. [OS 別の準備](LOCAL-CPU-DOCKER.ja.md#起動前の準備)を確認し、Docker と Docker Compose 2.30 以上を用意します。
2. [bitovp v1.5.0 の配布ページ](https://github.com/kazuhide/bitovp/releases/tag/v1.5.0)の「Assets」から `bitovp-v1.5.0.zip` と `SHA256SUMS` をダウンロードします。[ZIP の SHA-256 を照合](LOCAL-CPU-DOCKER.ja.md#起動前の準備)してから新しいフォルダーに展開し、ターミナルで `docker-compose.yml` があるフォルダーを開きます。
3. 使用する環境の行を選び、左から順に実行します。初回はアプリをビルドします。

   | 環境 | 初期化 | 起動 |
   | --- | --- | --- |
   | macOS、Linux、WSL 2 の Bash | `scripts/local-cpu.sh init` | `scripts/local-cpu.sh up --build` |
   | Windows の PowerShell 7 | `pwsh -File scripts/local-cpu.ps1 init` | `pwsh -File scripts/local-cpu.ps1 up --build` |

4. ブラウザーで `http://localhost:3100/setup` を開きます。**画面を開いてから**、Bash では `scripts/local-cpu.sh setup-code`、PowerShell では `pwsh -File scripts/local-cpu.ps1 setup-code` を実行します。[初期管理者を登録](LOCAL-CPU-DOCKER.ja.md#初期管理者を登録する)してログインしてください。

## どの環境でも共通の評価手順

新しい環境では、管理者が初期登録を済ませます。AWS で初期登録する場合は [AWS 用のコード取得手順](AWS-SETUP.ja.md#4-初期管理者を登録する)を使ってください。**公開できる短い試験素材だけを使ってください。** 配布キットの CloudFront では、配信 URL を知る人が映像や音声を取得できます。S3 への保存を非公開にしても視聴者は限定されません。

1. 管理者が「設定」→「[Bitmovin アカウント](user-guide/USER-GUIDE.ja.md#bitmovin-アカウントの登録)」で Encoding API キーを登録します。組織 ID が必要な場合は併せて入力します。接続をテストし、課金先を確認してください。
2. 「設定」→「[認証情報](user-guide/USER-GUIDE.ja.md#入力出力の接続情報)」で S3 などの入力と出力を登録します。素材を読み取れること、出力先に書き込めることを確認します。評価専用の出力フォルダーを使ってください。非公開の S3 に出力する場合は、開始前に[書き込みと再生の設定](#非公開の-s3-に出力して再生する)を確認します。
3. [VOD ジョブ](user-guide/USER-GUIDE.ja.md#vod-ジョブの作成)のアカウントを選びます。東京の評価例では、選択後にリージョンを `AWS_AP_NORTHEAST_1`、エンコーダーを `STABLE` に設定します。音声トラックの言語を素材に合わせて指定し、完了後に HLS と DASH で照合します。新規作成時に音声トラックとマニフェストの両方で言語を省くと、標準の HLS と DASH で `und`（不明）を使います。
4. **画質も測る場合は開始前に** [QC を有効にし](#画質測定とファイル-qc-を使う)、「エンコーディング」で VMAF とバンディングを選び、ローカル CPU を指定します。保存先と課金先を確認したら 1 件だけ開始し、完了後に再生、保存結果、使用したエンコーダーの実バージョンを記録します。
5. Live を初めて試すときは、[固定 RTMPS のサンプル](user-guide/USER-GUIDE.ja.md#固定-rtmps-で最初の映像を送る)から **1 回だけ** 作成します。「確認」で停止予約と運転時間の上限を確認します。作成済みならチャンネルの詳細を開き、OBS Studio か FFmpeg で映像を送ります。署名付き通知も試す場合は配信前に受信先を用意し、[今回の配信の受信履歴](LOCAL-CPU-DOCKER.ja.md#今回の実行で通知が届いたか確認する)を照合します。
6. [Live を停止](user-guide/USER-GUIDE.ja.md#停止起動取消再配信)し、クラウド側の処理が終了したことを確認します。その後で、[ローカル環境を停止](LOCAL-CPU-DOCKER.ja.md#停止と再開)するか、[AWS の起動画面で安全に停止](AWS-CPU-EVAL-DEPLOYMENT.ja.md#利用を終える)します。

5 構成ともローカル GPU を使いません。動画と音声の「エンコード用素材を準備」は CPU で実行できます。確認用 MP4 の生成、静止画の映像クリップ化、Live スレートの自動変換には GPU が必要です。対応する素材や測定方法は [CPU・GPU・クラウドの機能一覧](LOCAL-GPU.ja.md)を参照してください。

### 非公開の S3 に出力して再生する

- **VOD の出力**　「配信用にパッケージする」の「出力」で「ACL PUBLIC_READ（公開読み取りを要求）」のチェックを外します。「ファイルを書き出す」の「保存先」ではチェックを外したままにします。新規ジョブでは、この設定を引き継ぐ出力に `PRIVATE` が自動で指定されます。プラン JSON の編集は不要です。
- **既存のプラン**　「ACL PUBLIC_READ」にチェックが入っていれば外します。共通の ACL が未指定で「PRIVATE に設定」が表示されたら、このボタンを押します。出力ごとの指定が優先されるため、開始前に各出力の ACL を確認してください。
- **書き込み**　新規バケットでは [ACL が既定で無効](https://docs.aws.amazon.com/AmazonS3/latest/userguide/about-object-ownership.html)（`BucketOwnerEnforced`）です。`PRIVATE` ACL を付けた書き込みは `AccessControlListNotSupported` で失敗することがあります。評価専用バケットでは [Block Public Access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html) の 4 項目を有効に保ち、オブジェクト所有者を `BucketOwnerPreferred` に設定します。バケット所有者と同じ AWS アカウントの認証情報で書き込み、対象の出力先に限り [`s3:PutObject` と `s3:PutObjectAcl`](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html) を許可します。Live の HLS 監視や録画の検査には、配信先と録画先で一覧取得（`s3:ListBucket`）と読み取り（`s3:GetObject`）も許可してください。
- **ブラウザー再生**　bitovp で HLS / DASH を再生するには、[CloudFront OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html) を設定し、バケットポリシーで配信用のディストリビューションに読み取りを許可します。配信先の [CORS](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/modifying-response-headers.html) で bitovp を開くオリジンからの取得を許可してください。出力用の認証情報の「公開ベース URL(任意)」（`publicBaseUrls`）に `バケット名 = https://d123abc.cloudfront.net` の形式で配信用の URL を登録します。OAC は CloudFront から S3 へのアクセスを制御します。[視聴者を限定する](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-overview.html)には別途認証が必要です。

#### 保存結果を管理者が照合する

標準の VOD ジョブでは、保存後の ACL を画面で一括確認できません。**再生できても保存の判定は保留**にし、管理者が次の手順で確認します。

1. 出力完了後、今回のジョブだけが書き込んだフォルダーを確認します。検査中は変更しないでください。
2. 配布キットの `bitovp-eval-auditor-iam-policy.json` で `<OutputBucketName>` と `<JobPrefixWithTrailingSlash>` を全て置き換え、確認専用のロールに付与します。プレフィックスは先頭の `/` を省き、末尾の `/` を含めます。出力用の権限とは分け、バケットの ACL、指定範囲の一覧、[各オブジェクトの ACL](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObjectAcl.html) だけを読み取ります。
3. AWS CLI v2 で確認用のロールとリージョンを選び、Node.js のある端末で展開したソースのルートから実行します。例のバケット名とフォルダーは実際の値に置き換えてください。

```sh
node scripts/verify-eval-output-acl.mjs example-output evaluation/sample/result/
```

`"ok": true` で `total`（対象数）、`checked`（照合数）、`ownerOnly`（所有者限定数）がすべて同じ正の数なら、照合時の全件でバケット所有者だけにフルコントロールを許可しています。終了コード 1 は不一致、2 は未確認です。件数と結果を記録します。これは現在のオブジェクト ACL の検査です。バケットポリシー、過去の版、視聴者の認証は別に確認します。

### Live の評価結果を確かめる

- **冗長入力**では、送出機ごとに違う映像と音を使います。片方を止め、もう片方の映像と音に切り替わるまでの時間をプレイヤーで測ってください。切り替え中に無音になることがあります。
- **広告マーカー**は、キューの挿入前後で HLS のメディアプレイリストを比較します。手動で挿入したときは `#EXT-X-CUE-OUT` と `#EXT-X-CUE-IN` が目印です。入力に含まれる SCTE-35 信号から `#EXT-X-DATERANGE` や DASH イベントを生成できるかは、[SCTE-35 の試験手順](verification/scte35.ja.md)に沿って、信号入りの素材で確かめます。
- **録画**は停止後に MP4 を再生し、音声も確認します。再配信したら、前回のファイルが残り、別の保存先に今回の録画ができていることを確かめます。

## 画質測定とファイル QC を使う

標準の SDR 配信例と同梱の `bitovp-vod-private.json` には、測定用の MP4（QC ミラー）がありません。HLS／DASH 向けの fMP4 だけで完了したジョブは、後から QC を有効にしてもこの測定には使えません。画質測定も試す場合は、VOD の開始前に設定してください。再エンコードには別途料金がかかります。ファイル QC は別の試験です。

初期状態では QC 関連のメニューは非表示です。`/qc`、`/qc/files`、`/qc/profiles`、`/qc/compare` を直接開くと 404 が返ります。

1. 管理者（ADMIN）が「設定」→「品質管理（QC）」（`/settings/features`）を開きます。
2. 「QC の有効化」で「VMAF ラボと QC」にチェックを入れます。
3. 「保存しました」と表示されたら「今すぐ再読み込み」を押します。[画質測定とファイル QC の手順](user-guide/USER-GUIDE.ja.md#測定の準備)に進み、VOD の画質測定を手元で実行する場合はローカル CPU を選んでください。
