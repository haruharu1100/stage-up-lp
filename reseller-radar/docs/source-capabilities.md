# 取得元ごとの利用条件の確認記録（Ver3.0 §6・§16）

最終確認日: 2026-09-25（確認者: Claude Code / 所有者の再確認が必要な項目は「未確認」）
正本のコード: `lib/source-policy.mjs`（ここと食い違ったらコードを優先せず、この記録を確認して直す）

| supplier_id | 取得元 | 画面(HTML)の自動取得 | 根拠 | 公式API | 状態 |
|---|---|---|---|---|---|
| 3 | 楽天市場 | **禁止（確認済み）** | 楽天ショッピングサービスご利用規約 第7条(7)「当社の事前の許可を得ることなく、自動化された手段（自動購入ツール・ロボットなどこれらに準ずる手段）を用いて商品を購入すること（商品ページ上の情報取得等を含む）」 https://www.rakuten.co.jp/doc/info/rule/ichiba_shopping.html （2026-09-25 本文を取得して確認） | 楽天市場商品検索API `https://openapi.rakuten.co.jp/ichibams/api/IchibaItem/Search/20260701`（applicationId＋accessKey必須、hits≤30、page≤100） https://webservice.rakuten.co.jp/documentation/ichiba-item-search | 公式APIの認証情報待ち |
| 4 | Yahoo!ショッピング | **未確認** | LINEヤフー共通利用規約・Yahoo!ショッピングガイドラインの公式ページから、自動取得の可否を明記した条文を確認できなかった（2026-09-25）。第三者記事には「禁止」とあるが公式条文では未確認 | 商品検索API v3 `https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch`（appid必須、results≤50、1クエリー/秒、janCode・inStock・shipping を返す） https://developer.yahoo.co.jp/webapi/shopping/v3/itemsearch.html ／ 利用約款 https://developer.yahoo.co.jp/webapi/shopping/api_contract.html（所有者が同意して登録） | 公式APIの認証情報待ち |
| 8 | セブンネットショッピング | **未確認** | 規約ページを取得できず（2026-09-25） | なし | 停止中（所有者が規約を確認し `SOURCE_HTML_ALLOWED=8` を設定すれば再開） |
| 13 | ヤフオク！ | **未確認** | 同上。加えて一覧の抽出が壊れている（商品名が「1」「2」等） | なし（オークションは即決・在庫の確認が必要） | 停止中 |
| 1,2,5,6,11,12,14,15 | その他 | 未確認 | — | — | 巡回対象外 |

## 運用ルール
- 取得に成功した実績だけを根拠に「利用可能」とはしない。
- 楽天は所有者が許可を得ない限り、HTMLの自動取得（商品ページ・検索ページとも）を行わない。コードでも常に不可。
- 未確認の取得元は、所有者が利用条件を確認したうえで Mac の `secrets.env` に `SOURCE_HTML_ALLOWED=8` のように列挙したときだけ使う（確認日と根拠をこの表に追記すること）。
- 中継サービス（r.jina.ai 等）は使わない（2026-09-25 廃止。ブロック画面を正常ページとして受け取っていた）。
