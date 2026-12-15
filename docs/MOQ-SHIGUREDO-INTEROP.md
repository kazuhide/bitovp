# Bitmovin Live → 時雨堂 MoQ Relay → Player Web X 接続調査

調査日: 2026-11-17。公開仕様・公開ソース・SDK 型の確認と、公開接続先への TLS/ALPN 試験。
bitovp 調査基点: `da31b866166763fda126dcc1cd6ec858d3ab42ce`。

追記（2026-11-18）: 初回の開始要求は MoQ アカウント機能制限で拒否されたが、
解除後は bitovp 経由で実 Encoder `2.293.0` の起動と入力受信を確認した。
最終 Cloudflare 試験は実 Encoder `2.294.0` で受信・録画保存まで確認した。各回の失敗・到達段階は
[実 Encoder 試験結果](MOQ-LIVE-ENCODER-TEST-RESULTS.md)に記録する。
実 Encoder が交渉した ALPN の記録がないため、送信に使われた draft は特定できない。

## 判断

**時雨堂の公開 native QUIC 接続先へ、Bitmovin の公開対応 draft の ALPN を提示した
汎用 QUIC クライアントは接続できなかった。**
本節は公開仕様と汎用クライアントの試験結果であり、実 Encoder の送出 protocol の観測とは分ける。
Bitmovin Encoder の公開対応は
16／18、Player Web X の公開 MoQ デモの選択肢は14／16／18。
時雨堂の DevTools は23、Sora MoQ の公開説明は22で、共通対応は確認できない。
実通信でも `sora-moq.sora-labo.shiguredo.app:443/UDP` は `moqt-23` を選択する一方、
`moqt-16`／`moqt-18` を `no_application_protocol` で拒否した。
別の接続先で旧 draft を併設できるかは、接続先の管理者に確認する必要がある。

時雨堂に **draft 18 または16の評価用接続先** があるか確認するのが、最も変更量の
少ない進め方である。最新 draft のみ提供される場合は、Encoder と Player の両方に
その draft の対応が必要になる。draft 番号や URL の書き換えはプロトコル変換にならない。

## 構成と互換条件

```text
OBS等 → RTMP/SRT → Bitmovin Live Encoder
                        │ native QUIC / MoQT
                        ▼
                  時雨堂 MoQ Relay
                        │ WebTransport / MoQT
                        ▼
                  Player Web X
```

[MOQT DevTools](https://moqt-devtools.shiguredo.app/) はブラウザー用クライアントで、
Relay の公開先そのものではない。Encoder の出力先には別途 Relay の接続情報が必要。

### 公開接続先の実通信結果

接続先は Sora MoQ の公開資料 [S3] にある上記ホスト。標準の443/UDPへ、ALPN を
1つずつ提示して4回の QUIC TLS ハンドシェイクを実施した。クライアントは
`aioquic 1.8.0`、サーバー名と証明書を検証し、検証の無効化はしていない。
MoQT SETUP、認証 token、PUBLISH、media object は送信していない。

| 提示した ALPN | 結果 |
|---|---|
| `moqt-23` | TLS handshake 成功、選択された ALPN も `moqt-23` |
| `moqt-18` | 接続拒否: `no_application_protocol`（QUIC error 376 = `0x178`） |
| `moqt-16` | 接続拒否: `no_application_protocol`（同上） |
| `h3` | TLS handshake 成功（WebTransport の HTTP/3 transport に対する確認のみ） |

[生の試験記録](research/moq-shiguredo-alpn-20261117.json)に UTC 時刻と結果を保存した。
16／18ではパケット形式や認証の互換性を試す前に、TLS のアプリケーションプロトコル
交渉で拒否されている。draft ごとに `moqt-<番号>` を使う規則は
[draft 16 §3.1](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-16#section-3.1)／
[draft 18 §3.1](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport-18#section-3.1)にある。
23の成功は MoQT SETUP や配信成功を意味せず、`h3` の成功も WebTransport CONNECT の
成功ではない。この試験は実際の Bitmovin Encoder／Player での接続試験ではない。

初回の ALPN 調査時点では有料 Live 試験を行っていない。その後、必要な MoQ 機能を
bitovp に実装し、ユーザーが許可した Live 起動・映像送信をアプリ経由で実施した。
後続試験の結果を、この汎用クライアントの ALPN 観測と混同しない。

| 確認点 | Bitmovin | 時雨堂 | 判断・必要な確認 |
|---|---|---|---|
| MoQT draft | Encoder: `DRAFT_16`／`DRAFT_18`。公開 Player デモ: 14／16／18 [B1][B2][B3] | 現行クライアント:23。Relay 公開説明:22 [S1][S2][S3] | 公開情報に共通 draft がない。専用評価環境または両 Bitmovin 製品の対応が必要 |
| Transport | Encoder: `moqt://host:port`。Player デモ: HTTPS の WebTransport URL [B1][B3] | JS は WebTransport。Sora 資料の Rust／Python SDK は QUIC／WebTransport [S1][S3] | Encoder 用の native QUIC 接続先・UDP port と、Player 用の HTTPS 接続先・path・証明書を別々に確認 |
| 認証 | `authToken: string`、任意の `authTokenType: number`。URL 中の資格情報は使われない [B1][B2] | C4M。現行 JS は Base64 の CAT を復号し、CBOR/CWT のバイト列を type 1 の SETUP token として送る [S4] | Encoder の文字列→wire byte 変換と SETUP／PUBLISH の token 提示を確認。`authTokenType: 1` だけでは互換性を保証できない |
| Namespace／track | Namespace は1〜32要素のタプル。rendition ごとの media track と `catalog` [B1][B2] | Sora Labo は `[GitHub ID, channel]`。認可対象は `catalog`／`audio`／`video`／`events` [S3] | Encoder の実際の track 名と token scope を照合。`outputPath` がそのまま track 名になるとは仮定しない |
| Media／catalog | H.264＋AAC、fMP4/CMAF と catalog [B1] | 現行 JS の高レベル API は LOC＋WebCodecs。MSF02 parser の packaging 一覧に CMAF はない [S1][S5] | DevTools での CMAF 再生を示す記録はない。Relay が Encoder の object／catalog を透過中継できれば、Player Web X で再生を検証できる |

上表の LOC 対応はクライアントの説明であり、Relay が CMAF を拒否する根拠ではない。
また、同じ `catalog` という track 名でも catalog の中身の互換性は別途確認する。
公開 Player デモの namespace 入力は文字列である。Sora の2要素タプルを `/` や `-`
で結合して渡せるとは仮定せず、使用する Player ビルドの表現方法を確認する。

## 検証環境の入手

Sora Labo の説明にある接続先は `sora-moq.sora-labo.shiguredo.app` [S3]。
DevTools をローカルで起動しても Relay が起動するわけではない。
公開した client ライブラリから Sora MoQ Relay を自前構築する手順は確認できなかった。

Sora Labo の[利用規約第3条](https://github.com/shiguredo/sora-labo-doc/blob/750fcf94b340f73f7440f56645adbc51322af7d3/TERMS.md#L44)
には同一・類似サービス事業者の役職員等の登録制限があり、
[第9条](https://github.com/shiguredo/sora-labo-doc/blob/750fcf94b340f73f7440f56645adbc51322af7d3/TERMS.md#L87)
には性能分析等の第三者への開示制限がある。アカウントを使った配信評価では適用と
許諾範囲を時雨堂に確認し、相互接続用の評価接続先を用意してもらう進め方が適切。
初回の ALPN 調査では Sora Labo への登録・token 発行は行っていない。後続の実 Encoder
試験は token なしの設定で行い、Sora の認可済み配信・object 中継は確認できていない。

時雨堂へ確認する項目:

1. MoQT 18／16の提供可否。native QUIC と WebTransport それぞれの URL、ALPN／protocol、port、path、対応 draft。
2. Encoder が送る token を受け付ける方式。CAT の文字列表現と生バイト、token type、SETUP／PUBLISH／SUBSCRIBE の認可条件。
3. 任意の namespace と rendition track 名の許可。catalog と複数 video rendition、audio の scope。
4. fMP4/CMAF object と Bitmovin catalog の透過中継可否、評価利用と結果共有の範囲。

公開ガイドは MoQ Beta と Encoder `2.292.0` 以上を前提とする [B1]。後続試験では
機能制限解除後の起動受理と実 Encoder `2.293.0` を確認し、Player は公式 MoQ 専用 bundle を固定した。
時雨堂側の最新 draft との互換性は、この起動成功だけでは確定しない。

## 互換条件が揃った後の試験

最初は1 video＋1 audio、H.264／AAC、1秒の fMP4 segment、専用 namespace、
短時間の Live に限定する。MoQ 出力は Live のみで、他の出力種別との併用、DRM、
SCTE-35 は公開ガイドの対象外 [B1]。既存の S3 出力に MoQ を追加する試験にはしない。

まず以下の公式 Cloudflare draft 16 構成を比較用の候補にできる [B1]。
**以下は API の形を示す設定例であり、時雨堂用の動作確認済み設定ではない。**
初回調査では API 送信をしていない。後続の Cloudflare 試験は、専用の資格情報を
bitovp に登録してアプリ経由で実行した。以下の例を時雨堂への配信成功例とは扱わない。

`POST /v1/encoding/outputs/moq` の body:

```json
{
  "name": "MoQ interop baseline",
  "relayUrl": "moqt://draft-16.cloudflare.mediaoverquic.com:443",
  "trackNamespace": ["{{UNIQUE_SINGLE_FIELD_NAMESPACE}}"],
  "draftVersion": "DRAFT_16",
  "authToken": "{{PUBLISH_TOKEN}}"
}
```

各 video／audio stream に対する fMP4 muxing の body:

```json
{
  "streams": [{ "streamId": "{{STREAM_ID}}" }],
  "outputs": [{ "outputId": "{{MOQ_OUTPUT_ID}}", "outputPath": "video/" }],
  "segmentLength": 1.0
}
```

上は video の例。audio には別の stream ID と `audio/` の outputPath を使う。
これらは Bitmovin API の body であり、bitovp の plan JSON や import 用ではない。
時雨堂用には合意した draft と接続先に変更し、認可条件を満たした token を設定する。
Sora の `#msf:...` URI を Encoder の `relayUrl` にコピーするだけでは token 設定にならない。
秘密情報はリポジトリや試験ログに保存しない。

再生 resource の形式は [Player Web X MoQ デモ](https://demo.bitmovin.com/public/pwx-moq/) の
Relay、Namespace、Draft、Catalog で確認した。後続の実試験は bitovp の専用プレビューで行う。
比較用 Cloudflare 構成では Relay が
`https://draft-16.cloudflare.mediaoverquic.com/{{SUBSCRIBE_ONLY_TOKEN}}`、Draft が16、
Catalog が `catalog`、Media types が `audio,video` [B1]。
この path に token を置く方式を時雨堂の認証方式へ一般化しない。
Player 用 token は publish token と分ける。token を含む URL やスクリーンショットは共有しない。

試験の記録は次の順に分ける:

1. **Transport／SETUP:** Encoder と Player それぞれで合意した draft・認証・接続先を記録。
2. **配信／中継:** Relay が namespace／catalog／media track を受理し、購読側へ object を転送することを確認。
3. **再生:** Player が catalog と init/media を解釈し、映像・音声が継続することを確認。
4. **終了:** Live 停止を確認し、必要な試験ログを秘密情報を除いて保存。

SETUP 成功だけでは再生成功としない。遅延値を報告する場合は測定方法と試験条件も記録する。

## bitovp への反映範囲

調査基点では `@bitmovin/api-sdk` は1.288.0で `MoqOutput`／`MoqDraftVersion` が存在する。
一方、[planOutputSchema](../packages/core/src/plan/schema.ts) に `MOQ` destination はなく、
[Web の依存](../apps/web/package.json) は `bitmovin-player` 8系。
SDK の型があることと bitovp のフォーム・plan・Worker・Player が対応することは別である。

初回調査後、実際の Encoder の挙動を確認するため、[実装計画](MOQ-LIVE-ENCODER-TEST-PLAN.md)
に沿って credential 管理、Live 専用 validation、コンパイルと Worker 実行を追加した。
後続では run に結び付いた Player Web X の専用プレビュー、観測グラフ、受信映像の保存も
bitovp に実装した。実 Encoder・Player の試験結果は別途記録し、上記 ALPN 試験や
実装の単体テストを配信・再生成功の代わりにはしない。

## 確認結果と限界

一次資料は HTTPS で取得し、時雨堂のソースは下記 commit に固定した。
公開 DevTools HTML のタイトルは `MOQT DevTools (draft-23)`。
Player デモ HTML では draft の選択と URL parameter の受付が14／16／18である。
公開ページと下記 GitHub commit のデプロイ同一性は確認していない。

設定例はローカルの SDK 1.288.0 の `MoqOutput`／`Fmp4Muxing` で構築・JSON 化し、
参照値と namespace の保持、draft enum を検証した。`node:test` の結果は **3 passed／0 failed**。
SDK による空の `acl`／`ignoredBy` 配列の付加も期待値に含めて確認した。
これは API の受理や wire 上の認証を証明しない。

初回の調査範囲では、画面操作、実再生、QUIC TLS 以降の MoQT SETUP、
WebTransport CONNECT、token 発行、Live 起動・課金処理、性能測定は未実施だった。
後続ではブラウザー画面、有料 Live、Cloudflare token を使った WebTransport 接続まで試験した。
その到達段階と検証が必要な項目は実 Encoder 試験結果に集約し、本節の ALPN handshake 成功を
SETUP・media object 受信・再生成功へ読み替えない。

## 一次資料

- [B1: Bitmovin MoQ Output ガイド](https://developer.bitmovin.com/encoding/docs/media-over-quic-moq-output)（取得した Markdown の updatedAt: 2026-11-03）
- [B2: SDK 1.288.0 MoqOutput](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.288.0/src/models/MoqOutput.ts)／[MoqDraftVersion](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.288.0/src/models/MoqDraftVersion.ts)
- [B3: 公開 Player Web X MoQ デモ](https://demo.bitmovin.com/public/pwx-moq/)（2026-11-17取得 HTML と `moqResource()`）
- [S1: moqt-js README](https://github.com/shiguredo/moqt-js/blob/2b7f494f31496b93e6e545b30d62134df610bb99/README.md)
- [S2: moqt-js 接続処理](https://github.com/shiguredo/moqt-js/blob/2b7f494f31496b93e6e545b30d62134df610bb99/src/connect.ts#L89)（`moqt-23` のみ提示し、選択を確認）
- [S3: Sora MoQ 公開説明](https://github.com/shiguredo/sora-labo-doc/blob/750fcf94b340f73f7440f56645adbc51322af7d3/SORA_MOQ.md)
- [S4: CAT の SETUP token 変換](https://github.com/shiguredo/moqt-js/blob/2b7f494f31496b93e6e545b30d62134df610bb99/src/msf/c4mAuthorization.ts)
- [S5: MSF version／packaging](https://github.com/shiguredo/moqt-js/blob/2b7f494f31496b93e6e545b30d62134df610bb99/src/msf/version.ts#L22)
