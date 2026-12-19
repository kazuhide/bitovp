# bitovp でローカル GPU が必要な機能

**GPU のない環境でも、VOD の素材準備、ファイル QC、VOD の画質測定をローカル CPU で実行できます。** ここでいう「ローカル」は bitovp の Worker が動くホストを指します。利用者の端末に GPU があっても、Worker の GPU 専用機能は有効になりません。

CPU モードでも、VOD の本番エンコードと Live の配信処理はクラウドで実行します。ローカルで計算する場合も、素材の取得や結果の保存にはストレージへの接続が必要です。クラウドの処理、ストレージ、データ転送には料金がかかる場合があります。

## VOD・Live・ライブラリ

| やりたいこと | CPU モードでの利用方法 |
| --- | --- |
| VOD の素材を確認し、タイムラインを編集する | 素材の解析（`PROBE`）、使用範囲の指定、クリップの差し替えができます。 |
| VOD の動画と音声を 1 本の MP4 にまとめる | **「エンコード用素材を準備」**（`TIMELINE_PREPARE`）を選びます。Worker が CPU で処理し、出力ストレージに保存します。 |
| タイムラインの確認用 MP4 を生成する | `PREVIEW` にはローカル GPU が必要です。プレビューを作らずに素材を準備できます。 |
| 静止画を VOD の映像トラック（V1）に置く | 静止画のクリップ化（`IMAGE_PREPARE`）にはローカル GPU が必要です。ロゴフィルターへの画像指定は可能です。 |
| Live に映像を送る | [固定 RTMPS で最初の映像を送る](user-guide/USER-GUIDE.ja.md#固定-rtmps-で最初の映像を送る)の手順で OBS Studio か FFmpeg を使えます。bitovp の疑似ライブ送出（Feeder）とその予約送出にはローカル GPU が必要です。 |
| Live にスレートを挿入する | 静止画と、入力仕様に合う MPEG-TS 動画はそのまま登録できます。自動変換（`NORMALIZE`）には GPU が必要です。入力接続後に変換が必要と判定された動画は、仕様に合わせてから登録してください。 |
| ライブラリでクリップを作成する | ローカル GPU と、別途設定したローカル言語モデルが必要です。 |

CPU モードで「エンコード用素材を準備」を使うときは次の条件を確認してください。

- 対応する 8 bit・BT.709 SDR の映像を AV1（CRF 24）に変換します。映像の幅・高さとフレームレートは主映像と同じです。音声がある場合は AAC 320 kbps です。
- 長さは 1 時間以内、出力は 4 GiB 未満に収めてください。編集し直したら再度準備します。
- 映像と音声を独立して扱うクラウド連結（`CLOUD_CONCATENATION`）はこの説明の対象外です。

## 画質測定

管理者が「設定」→「機能」で「VMAF ラボと QC」を有効にしてください。初期設定はオフです。この設定はファイル QC にも必要です。

| 測定 | ローカル CPU | クラウド | 条件 |
| --- | --- | --- | --- |
| VOD の VMAF・PSNR（SDR） | 可 | 可 | 元映像と比較対象が必要です。クラウド実行にはプロファイルと予算を指定します。 |
| VOD の HDR VMAF | 可 | 不可 | VMAF ラボで HDR モデル、既存の HLS 出力、ローカル CPU を選択します。PSNR は併用できません。 |
| バンディング検出（CAMBI） | 可 | 不可 | 単独なら参照映像は不要です。VMAF と同時に測定するときもローカルを選びます。 |
| Live の VMAF キャプチャ | 不可 | 不可 | GPU モードで、稼働中の疑似ライブの Feeder 素材を参照します。外部入力だけでは測定できません。 |

CPU モードでは実行先に **「ローカルCPU」**（`LOCAL / CPU`）を選びます。**「ローカル（GPUを自動選択）」**（`LOCAL / AUTO`）は GPU モード専用です。GPU モードで自動選択した場合も、モデルや判定条件によって CPU で計算することがあります。

VMAF ラボでフレーム番号による比較を行う場合は、既存の MP4 出力とクラウド実行が必要です。API で参照映像の前処理（`LOSSLESS_DISPLAY_SCALE_REMUX`）を指定する場合は `LOCAL / AUTO` が必要です。

## ファイル QC と修正

入力・出力ファイルの検査とレポートの確認は CPU モードで利用できます。修正はレシピごとに条件が異なります。

| 修正レシピ | 必要な処理 | レシピ ID |
| --- | --- | --- |
| 2 パスのラウドネス補正 | ローカル CPU | `LOUDNESS_2PASS_NORMALIZE` |
| タイムコードを再多重化 | ローカル CPU、MOV 出力 | `REMUX_TIMECODE` |
| 選択した音声をコピーして再多重化 | ローカル CPU | `REMUX_AUDIO_PASSTHROUGH` |
| 逆テレシネ | ローカル GPU | `INVERSE_TELECINE` |
| ハードテレシネ | ローカル GPU | `HARD_TELECINE` |
| ピラーボックスを追加 | ローカル GPU | `PILLARBOX_SCALE_PAD` |
| 中間コーデックに変換 | ローカル GPU | `NORMALIZE_INTERMEDIATE_CODEC` |

## 管理者向け設定と切り替え

AWS 評価環境は CPU モードに設定済みです。標準の Compose で CPU モードに切り替える場合は、次の順に進めてください。

1. 新しいジョブの投入を止め、実行中の処理が終わるのを待つか、安全に停止します。
2. **VMAF 専用 Worker を使用している場合**は、その Worker を停止し、自動起動も解除します。専用 Worker は CPU モードでは起動できません。通常の Worker に VMAF とファイル QC の処理を戻します。[専用 Worker からの切り替え手順（英語）](OPERATIONS.md#dedicated-qc-worker) も参照してください。
3. `.env` の `BITOVP_AVC_ENCODER` と `BITOVP_VAAPI_DEVICE` の指定を外し、Web と通常の Worker に以下の設定を適用します。

```dotenv
BITOVP_LOCAL_GPU_ENABLED=false
VMAF_QUEUE_OWNER=worker
VMAF_DECODE_BACKEND=cpu
VMAF_SCORING_BACKEND=cpu
BITOVP_LOCAL_SEMANTIC_ENABLED=0
```

4. 変更したサービスを再作成します。停止前の待機ジョブは引き継がれます。通常の Worker が正常になったら、短いテスト素材でローカル CPU の VMAF 測定とファイル QC が完了することを確認してから、通常の投入を再開します。

### 設定上の注意

- `BITOVP_LOCAL_GPU_ENABLED` は `false` または `0` で CPU モード、未設定・`true`・`1` で GPU モードです。GPU モードでは [Worker のハードウェア設定](LOCAL-AVC.md) も確認してください。
- 上記の VMAF 設定は省略時も `cpu` です。どちらかに `cpu` 以外を指定した場合や、`BITOVP_LOCAL_SEMANTIC_ENABLED=1` の場合は起動時にエラーになります。
- 切り替え後も既に開始したクラウド処理の監視・停止・リソース解放と、既存 Feeder の停止 API は利用できます。Feeder の自動再開は行いません。
- CPU モードでは GPU が必要な操作を画面から隠すか無効にします。例えば、確認用 MP4 の生成を API に直接要求すると `409 LOCAL_GPU_DISABLED` が返ります。保存済みのテンプレートや監視フォルダーで画質測定に `LOCAL / AUTO` を指定している場合は、実行先を変更してから投入してください。再試行で設定を変更できないときは、対応する実行先を選んで新しく作成します。

## 開発者向けの検証

リポジトリのルートで `pnpm test:local-gpu` を実行します。依存パッケージと Lean のバージョン管理ツール elan が必要です。Lean のバージョンはリポジトリで指定しています。

[Lean のモデル](../verification/lean/aws-evaluation/LocalGpu.lean) が示す利用条件と、[Web・API・Worker の共通判定](../packages/core/src/local-gpu.ts) および VOD の投入前判定を照合します。環境変数は未設定、`true`、`1`、`false`、`0` の 5 通りです。VMAF、PSNR、CAMBI は、測定を指定しない場合を含めて全 8 通りの組み合わせで確認します。

不一致があれば、設定と処理名を表示して検査を終了します。Lean が証明するのはモデル上の許可条件です。実機のコーデック、個々の画面からの呼び出し、クラウドでの処理結果は別途テストします。
