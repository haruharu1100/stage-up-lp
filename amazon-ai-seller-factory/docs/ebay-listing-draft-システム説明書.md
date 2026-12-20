# eBay出品 下書きシステム 説明書（規約内に作り替え後・2026-12-21）

## これは何か
在庫の一覧（DBの商品表、またはCSV）から、eBay出品用の「下書き」を作る仕組みです。
1件ごとに、損益分岐点 → カテゴリ照会 → タイトル・説明文 → 保存、の順に進みます。

**売値は出しません。売値は人が決めます。**
**eBayへの出品・価格変更・在庫更新は一切しません。** 手元のDBに下書きを残すだけです（publish_state は DRAFT_ONLY 固定）。

## なぜ作り替えたか（条文の出典）
出典: https://developer.ebay.com/join/api-license-agreement （2026-12-21 に全文で確認）

- 定義: eBay Content ＝ eBayに保存され、eBayから取得した情報・データ・画像など全部。
  「eBayとは独立に適法に得た情報」は含まれない。
- 禁止（書面許諾がなければ不可）: eBay Content を、単独でも第三者情報と組み合わせても、
  eBayに出す品物の値段の提案・モデル化に使うこと。
- 他に: 値付けツールを作るには、Restricted APIs について別に書面許諾が要る（Section 8.5）。

以前の実装は、自社の過去実売（eBayの注文取得APIで得た明細）の中央値を売値の根拠にしていました。
これは eBay Content を値付けに使うことに当たるため、**eBay由来のデータを値付けの計算に一切入れない**形に変えました。

## 今のやり方
- 使うのは「eBayとは独立に得た情報」だけ: 仕入原価・人が決めた送料・人が決めた手数料率。
- 出すのは損益分岐点（これ以下の値段だと赤字になる金額）。売値の提案ではありません。
  `損益分岐点 = (仕入原価 + 送料) ÷ (1 − 手数料率)` を円未満切り上げ。
  例: 原価42,000円・送料3,000円・手数料率13.25% → 51,874円
- 設定は `config/ebay-cost-settings.json`（既定は全部 null）。null のままなら損益分岐点は出ません（推測で埋めない）。
  数字を入れる時は出どころ（feeRateSource / shippingSource）も必ず書きます。
  **eBayのAPIから取ったデータを写して入れないでください。**
- eBay由来のデータが値付けに渡ったら、`lib/ebay/draft/compliance.ts` の `assertOwnDataOnly` が止めます。
- **限界**: 機械で強制できているのは「札（OWN/EBAY）が付いた物」だけです。`assessCost` の `extraSources` は
  呼び出し側の自己申告で、札の付け忘れや偽りは検知できません。補うため、自己検査で値付け系6本の import 先が
  `./compliance` `./costFloor` `./costSettings` `node:*` だけであること（DB・通信・既存のeBay系を読まない）を静的に確かめています。
- 「この読み（自分で入れた数字だけの損益分岐点なら禁止に当たらない）」が正しいかは**不明**です。
  最終確認はeBayへの照会が必要です。規約台帳は UNKNOWN のままです。

## 状態
| 状態 | 意味 |
|---|---|
| DRAFT_READY | 下書きができた。売値は空欄。人が決める |
| DRAFT_BLOCKED | 下書きを作れない（sku/title/仕入原価が無い等）。価格ログに理由が残る |
| ERROR | その1件の処理が失敗（原因を記録して次へ進む） |

PRICED / PRICE_ON_HOLD / NOT_PROFITABLE は廃止しました（売値を出す概念そのものを消した）。

## 廃止したもの
- `marketPrice.ts`: 呼ぶと必ず例外。中の計算は全部消した。
- `marketSource.ts`: 3つの相場源の台帳を消し、使えない理由だけを残した
  （Marketplace Insights＝Restricted API／Browse＝他社価格比較／自社実売＝eBay Content）。
- `pricing.ts` の `decidePrice`: 呼ぶと必ず例外。`assessCost` に置き換え。

## 保存される内容
`ebay_listing_drafts` の `recommended_price_jpy` と `market_*` の列は、古いDBとの互換のため残してありますが**常に空**です。
新しく `price_decided_by`（'HUMAN'固定）・`breakeven_jpy`・`breakeven_basis` が入ります。
古いDBには、足りない列だけ自動で足します（既存の行は消えません）。

## 使い方
```
cd "/Volumes/ORICO/保存用/hp用/hp-auto-system/amazon-ai-seller-factory"
npx tsc -p tsconfig.ebay-draft.json
node .verify-draft/scripts/ebay-draft-run.js --csv <ファイル>   # 列: sku,title,brand,gtin,cost_jpy,qty
node .verify-draft/scripts/ebay-draft-run.js --from-db
node .verify-draft/scripts/ebay-draft-selftest.js               # 自己検査（外部通信なし）
```

## 戻し方
新規ファイルを消します: `lib/ebay/draft/*.ts`（10本）・`scripts/ebay-draft-run.ts`・`scripts/ebay-draft-selftest.ts`・
`tsconfig.ebay-draft.json`・`config/ebay-cost-settings.json`・この説明書・生成物のフォルダ `.verify-draft/`。
手元のDBの `ebay_listing_drafts` と `ebay_draft_price_log` を DROP。eBay側には何も作っていないので後始末は不要です。
