# dev.bitovp.stream の自動更新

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

## 更新の判定と復旧

現在のアプリが稼働している間に、候補の依存インストールと Web ビルド、DB クライアント生成、Worker の型チェックを行います。切り替え時に開発用 Web と Worker を停止し、候補専用の PostgreSQL データベースと Redis データに複製します。候補に移行を適用し、別のローカルポートで Web を起動してヘルスチェックを通します。

開発用の選択先を更新してから通常ポートで起動します。Web インスタンスが待ち受けポートを所有し、Web と Worker が候補のディレクトリで動いていることを確認します。Web のコミットとビルド ID は HTTP 応答で照合します。HTTP がビルド情報を返す前の初期導入コミット `bd9b4a6` では、サービスプロセスとポートの照合で記録します。Worker は登録された9つのキューが利用可能になった時点で受け入れます。

候補が失敗した場合は前回のアプリとデータを再開します。切り替え中に処理が途切れた場合も、次の起動で記録を読み、前回の選択先へ復旧します。同じコミットが失敗した場合は再試行まで10分待ちます。新しいコミットが到着すれば次の確認で処理します。

稼働中の世代、直前の復旧候補と直近の失敗ログを保持します。更新処理が所有を確認できた過去のアプリと、その世代の PostgreSQL・Redis の複製を削除します。状態は `~/.local/share/bitovp-dev` にあります。

手動で再確認する場合も同じサービスを呼び出します。

```sh
systemctl --user start --no-block bitovp-dev-main-update.service
journalctl --user --unit bitovp-dev-main-update.service --no-pager -n 30
```

自動更新を一時停止するには `systemctl --user stop bitovp-dev-main-update.timer` を使い、再開するには `systemctl --user start bitovp-dev-main-update.timer` を使います。タイマーの停止中も、起動済みの開発用 Web・Worker は動きます。
