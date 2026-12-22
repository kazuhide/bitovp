# bitovp をローカル PC の Docker で試す

自分の PC だけで使う場合は L1、署名付き通知も受け取る場合は L2、同じ LAN の別の PC からも使う場合は L3 を選びます。L1 から L2 へはデータを残したまま切り替えられます。LAN で共有する予定がある場合は、最初に [L3 の手順](#lan-で画面を共有する)を確認してください。

評価用の AWS サーバーは不要です。実際の VOD エンコードや Live 配信、クラウドでの画質測定、外部ストレージの利用や転送には料金がかかる場合があります。[AWS を含む 5 構成の比較](EVALUATION-GUIDE.ja.md)も参照してください。

## 起動前の準備

ローカルの Docker で Linux コンテナを動かします。Docker Compose 2.30.0 以上を使い、Docker を起動してください。設定ファイルの作成とデータベースの準備はコンテナ内で行います。PC に Node.js、pnpm、OpenSSL を別途インストールする必要はありません。

| 環境 | 準備するもの | 作業場所の例 |
| --- | --- | --- |
| macOS（Apple Silicon、Intel） | Docker Desktop などと Bash | `~/bitovp-eval` |
| Windows 11・10（x86_64） | Docker Desktop の WSL 2 バックエンド。WSL 2 の Bash または Windows の PowerShell 7 以降 | WSL 2 なら `~/bitovp-eval`、PowerShell なら `%USERPROFILE%\bitovp-eval` |
| Linux（x86_64、ARM64） | Docker Engine、Compose プラグインと Bash | `~/bitovp-eval` |

Windows ARM64 は実機検証前で、対応予定です。Docker Engine は 28 以上を推奨します。28 未満では、localhost に限定したポートに同じネットワークの別端末から接続できる場合があります。

メモリは PC 全体で 16 GiB、Docker 用に 8 GiB 以上が目安です。WSL 2 でメモリに上限を設けている場合は `%USERPROFILE%\.wslconfig` の `[wsl2]` にある `memory` の値を確認します。必要な容量と初回ビルドの時間は、PC、ネットワーク、扱う素材によって変わります。

[bitovp v1.5.0 の配布ページ](https://github.com/kazuhide/bitovp/releases/tag/v1.5.0)の「Assets」から `bitovp-v1.5.0.zip` と `SHA256SUMS` をダウンロードします。ダウンロード先で次のコマンドを実行し、表示された値が `SHA256SUMS` の `bitovp-v1.5.0.zip` の行と一致することを確認してください。英字の大文字と小文字は区別しません。一致しない場合は展開せず、ファイル名とリリースを確認してください。

| 環境 | SHA-256 を調べるコマンド |
| --- | --- |
| macOS | `shasum -a 256 bitovp-v1.5.0.zip` |
| Linux、WSL 2 | `sha256sum bitovp-v1.5.0.zip` |
| Windows の PowerShell 7 | `Get-FileHash -Algorithm SHA256 .\bitovp-v1.5.0.zip` |

以下の手順では `up --build` でソースからビルドします。`--prebuilt` を使えるのは、同じリリースと CPU アーキテクチャに対応する署名済みイメージが公開され、[Web と Worker の署名検証](PREBUILT-IMAGES.md#use-an-image-pair)を済ませた設定ファイルがある場合だけです。

ソースを新しいフォルダーに展開し、`docker-compose.yml` がある場所で実行します。Bash 用のスクリプトに実行権限がない場合は、コマンドの先頭に `bash` を付けてください。既存の環境から `.env` や `.env.migrate` をコピーしないでください。Windows では PowerShell と WSL 2 のどちらかに決め、初期化から停止まで同じ作業場所とシェルを使います。

## 自分の PC で起動する

初回は `init` で L1 を作成します。L1 と L2 では管理画面のポートを起動した PC のループバックアドレス（`127.0.0.1`）だけに割り当てます。既定の接続先は `http://localhost:3100` です。ポート 3100 が使用中なら、最初のコマンドだけ `init --port 3110` のように空いている番号を指定してください。

**macOS、Linux、WSL 2 の Bash**

```bash
scripts/local-cpu.sh init
scripts/local-cpu.sh doctor
scripts/local-cpu.sh up --build
scripts/local-cpu.sh status
```

**Windows の PowerShell**

```powershell
pwsh -File scripts/local-cpu.ps1 init
pwsh -File scripts/local-cpu.ps1 doctor
pwsh -File scripts/local-cpu.ps1 up --build
pwsh -File scripts/local-cpu.ps1 status
```

`init` はフォルダー専用の環境名、暗号鍵、データベースのパスワードを生成します。既存の設定は上書きしません。`.env` と `.env.migrate` は対で安全にバックアップし、人に渡したりリポジトリに登録したりしないでください。フォルダーを移動したり、別の環境で使い回したりすると検査に失敗します。

`doctor` で設定を確認し、`up --build` でビルドと起動を行います。`status` で `postgres`、`redis`、`web`、`worker` が `healthy` になったことを確認してください。初期化だけを行う `migrate` と `report-init` は終了コード 0 で停止していれば正常です。

## 初期管理者を登録する

1. **先にブラウザーで `http://localhost:3100/setup` を開きます。** この操作で初回用のセットアップコードが発行されます。ポートを変えた場合や L3 では、起動時に表示された URL を使います。
2. 他の人から画面が見えない端末で、Bash なら `scripts/local-cpu.sh setup-code`、PowerShell なら `pwsh -File scripts/local-cpu.ps1 setup-code` を実行します。
3. 発行から 60 分以内にコードとメールアドレス、表示名、12 文字以上のパスワードを入力します。コードやコードを含むログは共有しないでください。
4. 管理者としてログインし、[アカウントとストレージの登録、最初の VOD・Live](EVALUATION-GUIDE.ja.md#どの環境でも共通の評価手順)に進みます。次回からは登録済みのアカウントを使います。

画質測定とファイル QC は初期状態では非表示で、`/qc` などを開くと 404 が返ります。管理者が「設定」→「品質管理（QC）」で[「VMAF ラボと QC」を有効にして再読み込み](EVALUATION-GUIDE.ja.md#画質測定とファイル-qc-を使う)してください。

コードが見つからないときは、最初に開いた URL とコマンドを実行した環境が同じか確認します。発行時の Web ログが失われた場合は、有効期限が過ぎてから `/setup` を開き直し、`setup-code` を再実行します。データベースや鍵は作り直さないでください。

Live の入力には OBS Studio か FFmpeg を使います。手順は[固定 RTMPS で最初の映像を送る](user-guide/USER-GUIDE.ja.md#固定-rtmps-で最初の映像を送る)を参照してください。送出を終えたら、チャンネルの停止も確認してください。

## 署名付き通知を受け取る

L1 と L3 は外部から通知を受け取らなくても API に定期的に問い合わせて処理を追跡します。Webhook の到着を調べたい場合だけ Quick Tunnel を使います。独自ドメインやルーターのポート開放は不要です。社内のネットワークで外部トンネルの利用が許可されていることを確認してください。

### Quick Tunnel を有効にする

切り替え時にアプリが再起動します。実行中の処理を終え、他の利用者にも新しい処理を始めないよう伝えてください。L1 で `webhook enable` を実行すると L2 に切り替わります。L3 の管理画面は LAN の HTTPS のままです。

公開 URL への初回接続でホスト名を解決できない間は、DNS の反映を最長 10 分待ちます。コマンドが終わるまで再実行しないでください。

| 操作 | Bash | PowerShell |
| --- | --- | --- |
| 有効にする | `scripts/local-cpu.sh webhook enable` | `pwsh -File scripts/local-cpu.ps1 webhook enable` |
| 状態を確認する | `scripts/local-cpu.sh webhook status` | `pwsh -File scripts/local-cpu.ps1 webhook status` |
| 定期照会に戻す | `scripts/local-cpu.sh webhook disable` | `pwsh -File scripts/local-cpu.ps1 webhook disable` |

最初から L2 を使う場合は `init --profile quick-tunnel` を選べます。起動時と有効化時には、トンネルで発行された URL と Worker が保存した受信先が一致することを確認してから、公開 URL に接続します。

- `/api/health` は HTTP `200` で `status` が `ok`、`service` が `bitovp-web` なら正常です。
- `https://<自動発行名>.trycloudflare.com/` は通知受信用です。ブラウザーで開くと HTTP `403` と `This host serves only the webhook receiver` が返ります。管理画面は引き続き `localhost` または LAN 用の URL で開きます。

`webhook status` は受信先、確認時刻、登録件数を表示します。トンネルの再起動で URL が変わると、Worker は変更を検知して再登録を試みます。切り替え後は次の手順で実際に通知が届くか確認してください。

### 今回の実行で通知が届いたか確認する

管理者が「設定」→「Bitmovin イベント受信」（`/settings/webhooks`）を開きます。疎通確認の成功や「登録済み」の表示だけでは、署名付き通知が届いたかは分かりません。受信 URL のトークン、署名鍵、ストリームキーは記録や画面共有に含めないでください。

1. **VOD** は短いジョブを新しく実行し、「エンコーディング単位の登録」でその名前または ID を検索します。今回のジョブと通知種別を照合し、「最終受信」が実行開始後に更新されたことを確認します。「最終照会（Poll）」は API に問い合わせた時刻です。
2. **Live のイベント**を調べるときは対象のチャンネルと配信回を選びます。入力を接続したら「ライブ入力変更」の受信時刻を確認します。マニフェスト準備完了の通知を調べる場合は、対象のマニフェスト ID ごとに確認してください。
3. **Live の Signed Push Heartbeat** は、同じ配信回の「Push Heartbeat 受信ログ」で、新しい受信時刻と計測時刻を確認します。Heartbeat に入力の変化が含まれていても、入力変更の通知が別途届いたことは確認できません。

### 通知が届かないとき

| 確認する機能 | 定期照会で分かることと制限 |
| --- | --- |
| VOD | 通常は単一エンコードを 10 秒ごとに照会します。署名付きの進捗通知などの条件によっては 20 秒または 30 秒待ちます。完了は API の応答で確定します。 |
| Live Heartbeat | 有効な署名付き登録がなければ通常は 30 秒ごとに照会します。登録済みの Push が途切れると、既定の送信間隔 20 秒では 60 秒の猶予を経て定期照会に戻ります。いずれも画面への反映時間を保証する値ではありません。 |
| Live の入力とマニフェスト | 短い入力断は照会の間に見逃すことがあります。マニフェストの状態は調べられますが、未受信の直接通知の履歴は復元できません。 |
| 通知の遅延と件数 | 未受信の通知の遅延は測れません。提供元の `FIRED` 件数と署名確認済みの受信件数の差だけでは未達と判断できません。 |
| 監視フォルダー | ローカルでは定期確認（`POLL`）を使います。既定は 120 秒間隔、最短 60 秒です。キー、サイズ、最終更新時刻が 2 回続けて同じファイルを処理候補とします。Quick Tunnel を有効にしても、S3 のイベント連携は自動で設定されません。 |
| 通知先への送信 | bitovp から外部へ送る通知 Webhook は、受信用のトンネルを使わずに送信できます。 |

ネットワークで Quick Tunnel が遮断されている場合は、`status` と `webhook status` で現在の状態を確認してください。受信先の確認に失敗すると、初回起動時は定期照会への切り替えを、設定の変更時は元の設定への復旧を試みます。復旧を確認できないときは新しい処理を始めず、設定と実行中のジョブを確認してください。署名付き通知が必要なら [AWS の評価環境](AWS-SETUP.ja.md)も選べます。

切り替え中に新しいジョブが始まると、安全のため設定の復元も保留します。`.env.local-cpu.recovery` が残った場合、ファイルには認証情報が含まれます。共有、削除、手作業での上書きは避けてください。

1. `status` と管理画面で残件を確認します。PostgreSQL と Redis を稼働させたまま、ジョブの終了を待ちます。
2. Bash では `scripts/local-cpu.sh webhook recover`、PowerShell 7 では `pwsh -File scripts/local-cpu.ps1 webhook recover` を実行します。元の設定が Quick Tunnel で復旧できない場合は、同じコマンドの末尾に `--disable` を付けて定期照会に戻します。
3. 復旧処理は現在の構成と退避した設定を照合し、安全停止後にサービスを起動します。経路の確認が済むまで退避ファイルを残します。終了コード 3 は処理待ちです。ジョブ終了後に再実行し、`doctor` と `webhook status` で確かめてください。

`webhook disable` はトンネルを停止し、新規登録を止めます。提供元には既存の登録が残る場合があります。「Bitmovin イベント受信」で対象アカウントと登録を照合してください。エンコード単位の登録は処理終了後の自動削除を確認し、残っていれば管理者が提供元でその登録の ID と用途を確認して対処してください。画面の「登録解除」はアカウント単位の登録用です。他の環境が使う登録は削除しないでください。

## LAN で画面を共有する

L3 は別の新しいフォルダーで初期化します。L1 のデータは自動で移りません。LAN 内では HTTPS を使います。管理画面を `http://192.168.1.50:3100` のように平文で公開しないでください。

1. ホストの LAN アドレスと、接続を許す端末の IPv4 範囲を決めます。例では `192.168.1.50` に `bitovp.lan` で接続し、`192.168.1.0/24` からのアクセスを許可します。実際の値に置き換え、各端末で名前を解決できるようにします。
2. 接続先の名前または IP を含む有効なサーバー証明書チェーンと、対応する暗号化されていない秘密鍵を PEM 形式で用意します。各端末で発行元を信頼できることを確認してください。**秘密鍵は Docker のビルド対象から外し、ソースフォルダーの外に保管します。** 例ではホーム直下の `bitovp-eval-tls` に置きます。秘密鍵は端末に配りません。
3. Docker Desktop、WSL 2、Rootless Docker など、接続元 IP が変わる環境では、ホスト側のファイアウォールで指定した範囲からだけ TCP 8443 を許可してください。Windows ではプライベートネットワークの受信規則を確認します。設定後に `--host-fw-confirmed` を付けます。この指定でファイアウォールの設定は変わりません。

**Bash** では次の例を使います。Linux の Docker Engine が接続元 IP を保持する構成では、ゲートウェイが接続元の範囲を確認するため `--host-fw-confirmed` を省けます。

```bash
scripts/local-cpu.sh init --profile lan-tls --lan-bind-ip 192.168.1.50 --lan-host bitovp.lan --lan-cidrs 192.168.1.0/24 --host-fw-confirmed
scripts/local-cpu.sh lan-cert import "$HOME/bitovp-eval-tls/fullchain.pem" "$HOME/bitovp-eval-tls/privkey.pem"
scripts/local-cpu.sh up --build
```

**Windows の PowerShell** では次の例を使います。

```powershell
pwsh -File scripts/local-cpu.ps1 init --profile lan-tls --lan-bind-ip 192.168.1.50 --lan-host bitovp.lan --lan-cidrs 192.168.1.0/24 --host-fw-confirmed
pwsh -File scripts/local-cpu.ps1 lan-cert import "$HOME\bitovp-eval-tls\fullchain.pem" "$HOME\bitovp-eval-tls\privkey.pem"
pwsh -File scripts/local-cpu.ps1 up --build
```

許可した端末で `https://bitovp.lan:8443/setup` を開いてから、[初期管理者を登録](#初期管理者を登録する)します。証明書の警告が出ないこと、許可範囲外の端末からは開けないことを確認してください。共有する人には個別のアカウントを用意します。

- ポートを変更する場合は `init` に `--lan-port` を指定し、ファイアウォールの規則も合わせてください。`--lan-port 443` の場合、URL は `https://bitovp.lan/setup` です。
- Docker の内部ネットワーク `172.31.0.0/24` が LAN や別の環境と重なる場合は、`--lan-subnet` で空いているプライベート IPv4 の `/24` を指定します。
- 初回から署名付き通知も試す場合は `init` に `--webhook` を追加します。証明書を交換する場合は先に `down` で停止し、`lan-cert import` と `up --build` を再実行します。

## 停止と再開

**PC をスリープさせたり Docker を終了したりしても、クラウド側の処理と課金が続く場合があります。** ブラウザーを閉じる前に Live の停止と VOD の終了を確認してください。

1. 新しいジョブの投入を止め、スケジュールや監視フォルダーも確認します。
2. Bash では `scripts/local-cpu.sh down`、PowerShell では `pwsh -File scripts/local-cpu.ps1 down` を実行します。全組織の処理とキューを調べ、アプリの停止後にも再確認してからデータベースを停止します。
3. 処理が残っている場合は停止を保留します。終了コード 3 の場合は、対象の処理を確認して終了を待ち、もう一度 `down` を実行します。異常終了時はサービスの復旧を試みるため、`status` で状態を確認してください。
4. 再開するときは同じフォルダーで `up --build` を実行します。設定と Docker の名前付きボリュームは残ります。`init` のやり直しは不要です。

`down --force` は残件の検査を省いてローカル環境を停止します。`webhook enable --force` は稼働中の作業を中断するおそれがあります。緊急時以外は使わないでください。Docker の画面や `docker compose down` からの直接停止でも安全確認は行われません。

### 設定の検査で止まった場合

- `doctor` を実行し、作業フォルダーと Docker の接続先を確認します。リモートの Docker は使えません。
- `.env` と `.env.migrate` は UTF-8、BOM なし、改行 LF です。`COMPOSE_PROFILES` を追加したり、受信先を手動で書き換えたりしないでください。データベースの設定が一致しない場合は、同じ環境のバックアップを対で確認します。
- macOS と Linux では設定ファイルを所有者だけが読み書きできる権限（`0600`）に保ちます。Windows では他のユーザーに読み取り権限がないことを確認します。
