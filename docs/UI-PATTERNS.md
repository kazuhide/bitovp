# bitovp 作成画面のデザイン規約

Live と VOD の作成画面は、初めて使う人が次の操作を見つけられ、既存のプランを編集する人が変更箇所を確かめられる構成にする。公開デモでも同じ部品と操作順を使う。

## 設定を置く場所と操作の順序

| 規約 | 実装時の判断 | 例 |
|---|---|---|
| DP-1 画面の責務 | 値を編集する場所は一つに絞る。他の画面では結果と編集先を示す | ID3 の転送を編集するのは Nielsen の設定欄。出力には有効な転送の摘要と編集リンクを置く |
| DP-2 依存項目 | 親を選んだら直下に従属項目を出す。親を外すと保存値が失われる場合、対象を示し取り消せるようにする | 以前のプランに残った ID3 の転送は、親がなくても確認や解除ができるようにする |
| DP-3 説明 | 補足は「?」で読めるようにする。次の判断に必要な情報は操作のそばに残す | 課金開始、公開範囲、停止条件、権限不足、データ消失、入力エラーは閉じた説明だけに置かない |
| DP-4 任意設定 | 空のグループは閉じ、見出しに「（任意）」を一度付ける。設定済みなら安全な摘要を出す | 再生確認用 URL の見出しには HLS、DASH などの形式を示す。署名付き URL は出さない。直す必要のある設定は開く |
| DP-5 初期値 | 推奨方式は先頭に置き、選択肢の名前と実際の方式を一致させる | 通常の新規 Live は固定 RTMPS。読み込んだ RTMP、動的入力、SRT やアカウントの指定は維持する |
| DP-6 選び直し | 同じタブで選択する。設定を引き継ぎ、切替直前の状態を一度だけ戻せるようにする | Live のプリセット間で名前とアカウントを維持する。切替先の既存下書き、送信中、作成結果の照会待ちを保護する |
| DP-7 言葉 | 操作と対象を明記する。別の欄は機能名で案内する | 「出力設定」「複製先を追加」。ナビゲーションの順序番号、H.265、#EXT-X-DATERANGE、上級者用 JSON の正式な識別子は保持する |
| DP-8 共通部品 | 単独チェックはラベルと横並びにする。折りたたみの余白は本文に付ける | ラベルでチェック、ヘルプで説明、見出しで開閉。どの操作も他の操作を発火させない |

### プレビューと移動

- `WizardStepBar` と `WizardStepButtons` はそのモードに存在するステップを使う。先頭に「戻る」、最終に「次へ」を置かない。途中は `secondary`、塗りつぶす主ボタンは最終的な作成・実行だけにする。入力途中は中立色で示す。
- 「次の入力」は修正できる項目へ案内する。同じステップでは「項目へ移動」でスクロールし、別のステップでは移動先の名前を示す。`goToWizardField` で対象が描画された後に親の開閉を解き、フォーカスを入力欄へ移す。小画面ではプレビューを閉じたときに起点へ戻る通常動作と、項目へ進む操作を区別する。
- 確認画面では同じ原因を一度だけ示す。利用者が直せるラベルと移動先を用意する。見積もり、番組時刻、実行上限を区別する。作成で起動準備が始まることと課金の可能性を、最終操作の直前に伝える。
- 画面を開閉しただけで送信値を変更しない。未指定、明示的な OFF、ON を区別する。確認できなかった一覧を空の一覧として扱わない。通常 RTMP の自動解決は現在のアカウントで全件を確認して候補が一つのときだけ使う。明示指定時は作成直前にも同じ入力を照合する。

### テーマと読みやすさ

[テーマの解決](../apps/web/src/lib/theme.ts)で Cookie が空、未指定、不正なら Paper にする。初期表示だけで Cookie を書き換えない。既存の選択と system の OS 追従を維持する。

Paper と Neon で通常、ホバー、選択、フォーカス、エラーを確認する。通常の文字、補足、入力例、リンクは実効背景と 4.5 対 1 以上、操作に必要な枠、チェック状態、フォーカス表示は隣接する面と 3 対 1 以上を確保する。装飾線と操作に必要な境界を分け、後者には `border-control-edge` など用途別の色を使う。薄い色の無効ボタンにだけ理由を書かない。

### 共通部品の使い分け

[CheckboxField](../apps/web/src/components/ui/checkbox-field.tsx) は固有の ID、ラベル、必要に応じた補足、エラーを受け取る。`Field` の中に重ねると説明と読み上げ名が重複する。複数の選択肢をまとめるときはグループ名と各選択肢の名前を分ける。

[Collapsible](../apps/web/src/components/ui/collapsible.tsx) を基本とし、既存の状態で開閉を制御する場合にも、見出しと本文の余白を分離する。以下は余白を与える位置の例。

```tsx
<details>
  <summary>{title}</summary>
  <div className="space-y-3 p-3">{children}</div>
</details>
```

`details` 自体に `space-y-3` を付けると、閉じても見出しの下に余白が残る。閉時の検査では見出し末尾のマージンが 0 であること、本体の高さから見出し高と上下の枠・内余白を引いた差の絶対値が 1 CSS px 以内であることを確かめる。

## 変更時に確認すること

| 検査 | 検出する回帰と例外 |
|---|---|
| [wizard-ui-patterns.test.ts](../apps/web/src/__tests__/wizard-ui-patterns.test.ts) | JSX を構文解析して `details` 直下の余白指定、`Field` 内の単独チェックと二重ラベル、UUID 型の入力例を検出する。Live の数値と「再アップロードしない」を一緒に扱う欄、DRM の SPEKE システム複数選択だけは対応するファイルと構造の組で区別する |
| [wizard-step-labels.test.ts](../apps/web/src/__tests__/wizard-step-labels.test.ts) | 日英で `aisaLive.configureOutput`、`liveOutputs.destinationHelp`、`fields.lmiEnableNielsen`、`wizard.encodingModeFromLadderHint`、`wizard` と `ui` の `selectABitmovinAccountInStep1` を検査する。表示値の「ステップ1」「4. 出力」などを拒否する。既存の翻訳キー名は維持する |
| [wizard-controls.test.tsx](../apps/web/src/components/ui/wizard-controls.test.tsx)・[wizard-step-bar.test.tsx](../apps/web/src/components/wizard-step-bar.test.tsx) | ラベルと説明の独立、無効理由、初期表示、Tab 順、端の操作を確認する |
| [live-preset-select.test.tsx](../apps/web/src/app/live/new/live-preset-select.test.tsx)・[rtmp-input.test.tsx](../apps/web/src/app/live/new/rtmp-input.test.tsx) | 切替、復元、作成結果の照会と新規作成の区別、アカウント変更、逆順の応答、ページ欠落、確認後の候補差し替えを試す |
| [theme-contrast.test.ts](../apps/web/src/lib/theme-contrast.test.ts)・[wizard-layout.ts](../tests/browser/wizard-layout.ts)・[公開デモの操作試験](../scripts/site-smoke.mjs) | 実効色、実際の開閉、リサイズ、フォーカス、再読込後の状態を確認する |

静的検査に新しい例外が必要なら、対象と理由を明記し、同じ構造が別の場所で誤って通らない負例を加える。行番号やファイル全体で検査を除外しない。日英両方で 320、390、768、1279、1280、1440 px と 150% 拡大を確認する。長いラベル、ヘルプ、プレビュー幅の両端、タッチ操作、キーボード移動を含める。
