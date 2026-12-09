# dev.bitovp.stream の自動更新

公開 dev 環境の旧手順です。本番は [main からの自動配備](../deploy/main/README.md) を使用します。

開発環境は公開リポジトリの `main` を約2分おきに確認します。新しいコミットがあれば、そのコミットの Git アーカイブからビルドします。x1pro のユーザーサービスが更新を行います。

開発環境の Web は `127.0.0.1:3185` を使います。Next.js の内部ポートは `13185`、開発用 PostgreSQL は `15485`、Redis は `16385` です。ソース、データ、pnpm のキャッシュ、認証設定は `~/.local/share/bitovp-dev` に保存します。最初の管理者アカウントには開発環境のセットアップ画面を使います。

## 初回セットアップ

Linux のユーザー systemd、PostgreSQL 17 のコマンド、Redis、FFmpeg、Git、Corepack 付き Node.js 24 以上を用意します。ログアウト中も更新するホストでは、対象ユーザーの systemd マネージャーが常駐していることを確認します。x1pro では現在の一般ユーザーでこれらを利用できます。

レビュー済みの `scripts/dev-main.mjs` をホストの一時ディレクトリに置き、実行します。

```sh
/opt/bitovp/node/bin/node /absolute/path/dev-main.mjs install
```

`bitovp-dev-main-update.timer` と開発用サービスが対象ユーザーに登録され、初回のビルドが始まります。更新後のループバック確認手順を以下に示します。

```sh
systemctl --user is-active bitovp-dev-main-update.timer
/opt/bitovp/node/bin/node ~/.local/share/bitovp-dev/dev-main.mjs status
curl --fail http://127.0.0.1:3185/api/health
```

外から開く場合は、`dev.bitovp.stream` を開発用のループバックポート `http://127.0.0.1:3185` にルーティングし、そのホスト名に認証を適用します。ビルドやデータベースの操作に Cloudflare の認証は不要です。Dev の管理者セットアップには、この Web サービスのユーザージャーナルに出る一時コードを使います。コードは外部に共有しません。

## メディアとローカル推論

`~/.local/share/bitovp-dev/integrations.env` には、開発環境で使用する `FFMPEG_PATH`、`FFPROBE_PATH` と、[ローカル推論 Gateway の接続設定](../tools/local-semantic-gateway/README.md)を記載できます。このファイルはサービス実行ユーザーが所有するモード 0600 の通常ファイルにします。

既存の環境に追加する場合は、次の候補を作成する前にレビュー済みのアップデーターで、初回セットアップと同じ `install` を実行してください。

アップデーターは候補構成を作るときにこの設定を読み込み、その世代の Web と Worker が同じ設定を使います。許可する項目は上記の実行ファイルと Gateway 接続用の6項目です。設定ファイルは Git の管理外に置きます。

## 認証付きスモークテスト

管理者の初回セットアップ後に、開発ホストで Bubblewrap を利用できることを確認し、次を実行します。

```sh
/opt/bitovp/node/bin/node ~/.local/share/bitovp-dev/dev-main.mjs configure-smoke
```

スモークテスト専用の組織と OPERATOR アカウントを開発用データベースに作成します。Playwright が指定する Chromium ヘッドレス版を開発用ディレクトリに取得し、次回以降は再利用します。ブラウザーは Bubblewrap でプロセスとファイルシステムを隔離し、専用プロファイルに書き込みます。公開後にループバックから通常のログインを行い、VOD・Live の一覧と専用の小さな MP4 の再生を確認します。匿名アクセスの拒否と、認証後の範囲要求も確認します。テスト用の素材はインストール済みのソースに含まれ、クラウドへの送信やエンコードは発生しません。

`status` の `authenticatedSmoke` に、検証対象のコミット、ビルド ID、時刻と結果が表示されます。検証は一時的なユーザーサービスで動き、75秒を超えたらブラウザーも停止します。失敗時には処理段階を記録し、次の自動確認で再試行します。専用のテストデータが消えた場合は `configure-smoke` で補い、改めて検証できます。既存の開発環境に追加する場合は、レビュー済みの新しいインストーラーで `install` を再実行してから設定します。

## 更新の判定と復旧

現在のアプリが稼働している間に、候補の依存インストールと Web ビルド、DB クライアント生成、Worker の型チェックを行います。切り替え時に開発用 Web と Worker を停止し、候補専用の PostgreSQL データベースと Redis データに複製します。候補に移行を適用し、別のローカルポートで Web を起動してヘルスチェックを通します。

検証を通過したら、候補の設定とビルド成果物をディスクに同期して切り替えを確定します。Worker が候補のディレクトリで起動し、9つのキューが利用可能になってから通常ポートで Web を起動します。Worker の起動処理がキューの準備を記録し、実行中のサービスと照合します。Web インスタンスが待ち受けポートを所有することを確認し、コミットとビルド ID を HTTP 応答で照合します。HTTP がビルド情報を返す前の初期導入コミット `bd9b4a6` では、サービスプロセスとポートの照合で記録します。

切り替えの確定前に失敗した場合は、前回のアプリとデータを再開します。Redis の保存に失敗した場合も、その世代の Redis を使って再開します。確定後に起動や公開確認が失敗した場合は、確定済みの PostgreSQL と Redis を使い、同じ候補の起動からやり直します。管理者による変更と Worker の処理をその世代に保持します。復旧とキューの準備確認は GitHub への接続前に行います。実行中の Worker についてキューの準備を確認できない場合は、その Worker を一度再起動します。

確定前に同じコミットが失敗した場合は、候補を作り直すまで10分待ちます。新しいコミットが到着すれば次の確認で処理します。PostgreSQL のアプリ用ロールのパスワードは同じ開発環境内の世代間で共有し、既存環境では選択中の世代の認証情報を引き継ぎます。

稼働中の世代と直前の世代、直近の失敗ログを保持します。切り替えの復旧が完了した後、更新処理が所有を確認できた過去のアプリと、その世代の PostgreSQL・Redis の複製を削除します。状態は `~/.local/share/bitovp-dev` にあります。

手動で再確認する場合も同じサービスを呼び出します。

```sh
systemctl --user start --no-block bitovp-dev-main-update.service
journalctl --user --unit bitovp-dev-main-update.service --no-pager -n 30
```

自動更新を一時停止するには `systemctl --user stop bitovp-dev-main-update.timer` を使い、再開するには `systemctl --user start bitovp-dev-main-update.timer` を使います。タイマーの停止中も、起動済みの開発用 Web・Worker は動きます。
