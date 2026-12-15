# ネイティブ編集機能の事前診断

クリップの生成前に、編集サービス（Worker）が利用できるツール、モデル、フォント、保存先を確認します。稼働中の環境では「設定 → クリップ編集」で **更新** を押し、**診断の詳細・復帰方法** を開きます。

## 配備前にコマンドで確認する

リポジトリのルートで、用途に合うコマンドを実行します。実行ユーザー、環境設定、ファイルの読み書きとマウントの制限は、配備先の Worker と同じ条件にします。

```sh
# クリップ生成に使う全項目とローカルモデルの接続を確認
pnpm --filter @bitovp/worker native:preflight

# VOD 入力プレビューのツールと保存先だけを確認
pnpm --filter @bitovp/worker native:preflight --vod-input
```

終了コードが 0 で JSON の `ready` が `true` なら、指定した範囲の診断に合格しています。
終了コードが 1 の場合は、`native.checks` の各項目と `localModel` を確認します。
`--vod-input` での `localModel: "NOT_REQUIRED"` は正常です。

## チェック項目

| 項目 | 確認する内容 |
|---|---|
| メディア処理ツール（`MEDIA_TOOLS`） | FFmpeg と ffprobe の実行、短い合成映像の処理 |
| 一時保存先（`SCRATCH`） | 一時ファイルの作成、読み戻し、削除 |
| 入力プレビュー保存先（`VOD_PREVIEW_STORAGE`） | プレビュー用ディレクトリへの書き込み |
| 音声認識（`ASR_RUNTIME`、`ASR_MODEL`） | 実行ファイルの版と必要なオプション、音声認識モデルの一致 |
| 発話検出（`VAD_MODEL`） | 発話区間を検出するモデルの一致 |
| 字幕の時刻調整（`CAPTION_ALIGNMENT`） | Python、依存パッケージ、時刻調整モデル |
| 字幕フォント（`CAPTION_FONT`） | 日本語フォントの一致と FFmpeg / libass による試し描画 |
| ローカルモデル（`localModel`） | Gateway への接続、モデルの登録と GPU の利用準備 |

VOD 入力プレビューでは表の先頭 3 項目を確認します。クリップの生成時は素材と設定に応じて必要な項目を確認します。音声付きの素材で「話のつながりから編集」を選ぶと、字幕をオフにしても音声認識と発話検出が必要です。自動字幕を使う場合は時刻調整とフォントも必要です。音声トラックのない素材では音声認識と字幕の処理を省きます。

## エラーが出たとき

| 表示・コード | 対処 |
|---|---|
| 未導入（`MISSING`） | 該当する実行ファイル、モデル、フォントの配置場所と Worker の検索パスを確認します。 |
| アクセスできません（`ACCESS_DENIED`） | Worker の読み取り・実行権限、保存先の書き込み権限とマウント設定を確認します。 |
| ファイル・版が一致しません（`MISMATCH`） | 配備する版に指定されたファイル、ハッシュ、依存パッケージを照合します。 |
| 確認できません（`FAILED`）、`PREFLIGHT_FAILED` | 実行引数、ツールの起動、タイムアウト、Worker のログを確認して再診断します。 |
| `localModel` が `DISABLED`、`UNAVAILABLE` など | [Gateway の設定](../tools/local-semantic-gateway/README.md)と、利用するモデルや GPU の登録状況を確認します。 |
| 各項目が正常でも `ready` が `false` | `context.uid` と Linux の `context.mountNamespace` を確認します。root での実行は終了コード 1 になります。 |

### systemd での実行条件を照合する

次のコマンドで Worker の設定を確認します。診断用の一時ユニットにはサービス本体と追加設定の制限を引き継ぎ、作業ディレクトリと実行コマンドを候補版に合わせます。環境ファイルの内容はログに出力しないでください。

```sh
systemctl show bitovp-worker.service \
  -p User -p Group -p MainPID -p UMask -p EnvironmentFiles \
  -p WorkingDirectory -p ProtectSystem -p ProtectHome -p PrivateTmp \
  -p ReadOnlyPaths -p ReadWritePaths -p InaccessiblePaths -p NoNewPrivileges
```

配備後は「設定 → クリップ編集」で再度 **更新** を押し、実際に稼働する編集サービスで結果を確認します。診断結果が期限切れの場合も更新してください。モデルのロードと推論は、短い素材で編集案を作成して確認できます。
