// =====================================================================
// DBマイグレーション（版番号つき・追記のみ・既存データを壊さない）。
// ---------------------------------------------------------------------
//   settings.schema_version に適用済みの版を記録する。各版は冪等（何度流しても同じ）。
//   ロールバック: 追加した表・列は旧コードから参照されないため、旧コードに戻しても動く。
//   データの巻き戻しが必要なときは ~/backups/reseller-radar/turso-*.db から復元する。
// =====================================================================

export const SCHEMA_VERSION = 15;

export const MIGRATIONS = [
  {
    version: 1,
    name: "2026-09-25 秘密情報をDBから削除・キュー/取得記録/候補履歴/KPI/実績の表を追加",
    sql: [
      // 秘密情報はDBに置かない（Macの secrets.env へ移設済み）
      `DELETE FROM settings WHERE key IN ('keepa_key','sp_client_id','sp_client_secret','sp_refresh_token','smtp_pass','smtp_user','rakuten_app_id','rakuten_access_key','yahoo_client_id','admin_password_hash','session_secret')`,

      // 永続キュー：取得した候補を1件ずつ保存し、未処理位置から再開する
      `CREATE TABLE IF NOT EXISTS crawl_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        offer_key TEXT NOT NULL,          -- 取得元+店舗+商品ID（店舗別オファーの一意キー）
        task_id INTEGER,
        supplier_id INTEGER,
        supplier_name TEXT,
        source TEXT,                      -- rakuten_api / yahoo_api / html
        payload_json TEXT,                -- 取得時の商品データ（名前・価格・URL・送料・在庫…）
        price INTEGER,
        status TEXT DEFAULT 'pending',    -- pending / done / failed / skipped
        attempts INTEGER DEFAULT 0,
        last_error TEXT,
        result TEXT,                      -- 処理結果の理由コード
        enqueued_at TEXT DEFAULT (datetime('now')),
        last_seen_at TEXT DEFAULT (datetime('now')),
        processed_at TEXT,
        next_check_at TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_crawl_queue_offer ON crawl_queue(offer_key)`,
      `CREATE INDEX IF NOT EXISTS ix_crawl_queue_status ON crawl_queue(status, enqueued_at)`,

      // 取得1回ごとの結果（正常／失敗／正当な0件を区別）
      `CREATE TABLE IF NOT EXISTS source_fetch_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER,
        supplier_id INTEGER,
        method TEXT,                      -- api / html / none
        page INTEGER,
        outcome TEXT,                     -- OK / EMPTY_RESULT / BLOCKED / ERROR_PAGE / NO_STRUCTURE / FETCH_ERROR / WAITING_CREDENTIALS / TERMS_UNVERIFIED / PROHIBITED
        reason TEXT,
        http_status INTEGER,
        items INTEGER DEFAULT 0,
        new_items INTEGER DEFAULT 0,
        fetched_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS ix_fetch_log_time ON source_fetch_log(fetched_at)`,

      // 候補の状態変更の履歴（失効の根拠を残す）
      `CREATE TABLE IF NOT EXISTS candidate_status_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target TEXT,                      -- findings / notifications
        target_id INTEGER,
        asin TEXT,
        old_status TEXT,
        new_status TEXT,
        reason_code TEXT,                 -- PRICE_MISREAD / PRICE_UP / SOLD_OUT / CONDITION / SET_MISMATCH / STALE / AMAZON_PRICE_DOWN …
        reason_text TEXT,
        evidence_json TEXT,
        decided_by TEXT,
        decided_at TEXT DEFAULT (datetime('now'))
      )`,

      // Keepa実消費とキャッシュ命中（日別）
      `CREATE TABLE IF NOT EXISTS keepa_usage_daily (
        day TEXT PRIMARY KEY,
        calls INTEGER DEFAULT 0,
        tokens_consumed INTEGER DEFAULT 0,
        cache_hits INTEGER DEFAULT 0,
        cache_misses INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now'))
      )`,

      // KPI（日別）
      `CREATE TABLE IF NOT EXISTS kpi_daily (
        day TEXT PRIMARY KEY,
        fetch_ok INTEGER, fetch_failed INTEGER, fetch_empty INTEGER, fetch_waiting INTEGER,
        new_products INTEGER, rediscovered_products INTEGER,
        matched INTEGER, queue_pending INTEGER, queue_oldest_wait_min INTEGER,
        verified_candidates INTEGER, conditional_candidates INTEGER, conditional_breakdown TEXT,
        expected_profit_sum INTEGER, purchasable_qty_known INTEGER,
        keepa_tokens INTEGER, keepa_cache_hit_rate REAL,
        expired_price INTEGER, expired_mismatch INTEGER, expired_cost INTEGER, expired_other INTEGER,
        first_result_sec INTEGER,
        primary_kpi INTEGER,              -- 再確認後も購入条件と利益条件を満たす重複なし新規商品数
        detail_json TEXT,
        computed_at TEXT DEFAULT (datetime('now'))
      )`,

      // 実際の仕入れ・販売・運用費（実現利益の計算用。自動購入はしない）
      `CREATE TABLE IF NOT EXISTS purchases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchased_on TEXT, asin TEXT, sku TEXT, jan TEXT, supplier TEXT, product_name TEXT,
        qty INTEGER, unit_cost INTEGER, shipping INTEGER DEFAULT 0, other_cost INTEGER DEFAULT 0,
        note TEXT, import_batch TEXT, created_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS sales_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        posted_on TEXT, order_id TEXT, sku TEXT, asin TEXT, txn_type TEXT, qty INTEGER,
        product_sales INTEGER DEFAULT 0, shipping_credits INTEGER DEFAULT 0, promo INTEGER DEFAULT 0,
        selling_fees INTEGER DEFAULT 0, fba_fees INTEGER DEFAULT 0, other_fees INTEGER DEFAULT 0,
        other INTEGER DEFAULT 0, total INTEGER DEFAULT 0,
        raw_json TEXT, import_batch TEXT, row_hash TEXT, created_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_sales_ledger_hash ON sales_ledger(row_hash)`,
      `CREATE TABLE IF NOT EXISTS opex_monthly (
        month TEXT PRIMARY KEY, amount INTEGER, note TEXT, updated_at TEXT DEFAULT (datetime('now'))
      )`,
    ],
    columns: [
      ["findings", "offer_key", "TEXT"],
      ["findings", "rank_drops_30", "INTEGER"],
      ["findings", "market_monthly_sold", "INTEGER"],
      ["findings", "supplier_shipping", "INTEGER"],
      ["findings", "cost_status_json", "TEXT"], // 費用ごとの 確認済み/見積/未確認 と根拠
      ["findings", "unknown_costs", "TEXT"],
      ["findings", "price_source", "TEXT"],
      ["findings", "in_stock", "INTEGER"],
      ["findings", "variant_status", "TEXT"],
      ["findings", "condition_flags", "TEXT"],
      ["findings", "supplier_observed_at", "TEXT"],
      ["findings", "amazon_observed_at", "TEXT"],
      ["findings", "status_reason_code", "TEXT"],
      ["findings", "expired_at", "TEXT"],
      ["findings", "first_found_at", "TEXT"],
      ["findings", "rediscovered", "INTEGER"],
      ["findings", "purchasable_qty", "INTEGER"],
      ["findings", "run_id", "INTEGER"],
      ["notifications", "status", "TEXT"],
      ["notifications", "invalid_reason", "TEXT"],
      ["notifications", "invalidated_at", "TEXT"],
      ["search_runs", "kind", "TEXT"],
      ["search_runs", "target_json", "TEXT"],
      ["search_runs", "first_result_at", "TEXT"],
      ["search_runs", "stop_reason", "TEXT"],
      ["search_runs", "queue_remaining", "INTEGER"],
      ["search_runs", "cancel_requested", "INTEGER"],
      ["tasks", "next_page", "INTEGER"],
      ["tasks", "last_fetch_outcome", "TEXT"],
    ],
  },
  {
    version: 2,
    name: "2026-09-25 findings を店舗オファー単位で一意に",
    sql: [`CREATE INDEX IF NOT EXISTS ix_findings_offer ON findings(offer_key)`, `CREATE INDEX IF NOT EXISTS ix_findings_asin ON findings(asin)`],
    columns: [],
  },
  {
    version: 3,
    name: "2026-09-25 KPI計測の開始時刻",
    sql: [`INSERT OR IGNORE INTO settings (key, value) VALUES ('kpi_started_at', datetime('now'))`],
    columns: [],
  },
  {
    version: 4,
    name: "2026-09-25 取得できない取得元はタスク数をまとめて1行で記録",
    sql: [],
    columns: [["source_fetch_log", "task_count", "INTEGER"]],
  },
  {
    version: 5,
    name: "2026-09-26 経路別の計測・優先順位・Keepa前の絞り込み・未確認費用の損益分岐",
    sql: [
      // ASINごとの直近の採算（Keepa照合の結果）。次に同じ商品が来たとき、Keepaを使う前に
      // 「未確認費用を0円としても利益基準に届かない価格か」を判定する（届かなければ保留・理由を記録）。
      `CREATE TABLE IF NOT EXISTS asin_economics (
        asin TEXT PRIMARY KEY,
        jan TEXT,
        match_status TEXT,
        sale_price INTEGER,               -- 保守的販売想定価格
        costs_ex_buy INTEGER,             -- 仕入値と仕入送料を除く費用（未確認分は0円＝下限）
        observed_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS ix_asin_econ_jan ON asin_economics(jan)`,
    ],
    // 列を足した後に流すSQL（新しい列を使う索引）
    postSql: [
      `CREATE INDEX IF NOT EXISTS ix_crawl_queue_prio ON crawl_queue(status, priority, enqueued_at)`,
      `CREATE INDEX IF NOT EXISTS ix_crawl_queue_processed ON crawl_queue(processed_at)`,
    ],
    columns: [
      ["crawl_queue", "route", "TEXT"], // SALE（在庫処分・特価・セール）/ OUTLET（アウトレット・訳あり）/ NORMAL
      ["crawl_queue", "priority", "INTEGER DEFAULT 0"],
      ["crawl_queue", "keepa_tokens", "INTEGER"], // この1件の照合で実際に消費したKeepaトークン
      ["crawl_queue", "last_asin", "TEXT"],
      ["crawl_queue", "last_match_status", "TEXT"],
      ["crawl_queue", "first_enqueued_at", "TEXT"],
      ["findings", "breakeven_json", "TEXT"], // 未確認費用の合計が何円までなら利益基準を満たすか
      ["findings", "package_dims_json", "TEXT"], // Keepaの梱包寸法・重量
      ["findings", "route", "TEXT"],
      ["keepa_usage_daily", "tokens_left_last", "INTEGER"],
      ["keepa_usage_daily", "tokens_left_min", "INTEGER"],
      ["keepa_usage_daily", "wait_minutes", "INTEGER"],
      ["kpi_daily", "route_metrics_json", "TEXT"],
      ["kpi_daily", "report_json", "TEXT"],
    ],
  },
  {
    version: 6,
    name: "2026-09-26 出品可否（出品制限）の確認結果",
    sql: [],
    columns: [
      ["findings", "listing_status", "TEXT"], // ALLOWED / APPROVAL_REQUIRED / RESTRICTED / UNKNOWN
      ["findings", "listing_reasons", "TEXT"],
      ["findings", "listing_checked_at", "TEXT"],
    ],
  },
  {
    version: 7,
    name: "2026-09-27 ブランド別の出品可否・配分クラス（60/20/20）",
    sql: [
      `CREATE TABLE IF NOT EXISTS asin_listing (
        asin TEXT PRIMARY KEY,
        brand TEXT,
        brand_key TEXT,
        status TEXT,                      -- ALLOWED / APPROVAL_REQUIRED / RESTRICTED / UNKNOWN
        reasons TEXT,
        checked_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS ix_asin_listing_brand ON asin_listing(brand_key)`,
      `CREATE TABLE IF NOT EXISTS brand_listing (
        brand_key TEXT PRIMARY KEY,
        brand_label TEXT,
        aliases_json TEXT,
        allowed INTEGER DEFAULT 0,
        approval INTEGER DEFAULT 0,
        restricted INTEGER DEFAULT 0,
        unknown INTEGER DEFAULT 0,
        status TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
      )`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('alloc_started_at', datetime('now'))`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('alloc_shares', '60,20,20')`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('daily_inflow_cap', '2500')`,
    ],
    columns: [
      ["crawl_queue", "alloc_class", "TEXT"],
      ["crawl_queue", "brand_key", "TEXT"],
      ["findings", "alloc_class", "TEXT"],
      ["findings", "brand", "TEXT"],
      ["asin_economics", "brand", "TEXT"],
      ["kpi_daily", "alloc_metrics_json", "TEXT"],
    ],
    postSql: [`CREATE INDEX IF NOT EXISTS ix_crawl_queue_alloc ON crawl_queue(status, alloc_class, priority)`],
  },
  {
    version: 8,
    name: "2026-09-27 出品可能枠はASIN単位の確認のみ・枠の穴埋めを別記録",
    sql: [],
    columns: [
      ["crawl_queue", "alloc_basis", "TEXT"], // ASIN（この出品者・日本・新品で出品制限を確認済み） / BRAND_HINT（ブランドの多数派＝探索の参考） / NONE
      ["crawl_queue", "alloc_slot", "TEXT"], // どの枠として取り出したか（枠と実際のクラスが違えば穴埋め）
      ["crawl_queue", "refreshed_at", "TEXT"], // 期限切れ前後に仕入れ価格・在庫を取り直した時刻
      ["asin_listing", "condition_type", "TEXT"],
      ["asin_listing", "marketplace_id", "TEXT"],
    ],
  },
  {
    version: 9,
    name: "2026-09-27 商品とオファーの結び付き履歴・逆引き探索・供給量の記録・探索方法の比較",
    sql: [
      // 商品(ASIN)と店舗オファーの結び付き。上書きせず追記する（last_asin の上書き・未記録で履歴が消えた問題の再発防止）
      `CREATE TABLE IF NOT EXISTS offer_asin_links (
        offer_key TEXT NOT NULL,
        asin TEXT NOT NULL,
        relation TEXT NOT NULL,           -- matched（最終判定のASIN）/ alternative（同程度に一致した別候補）/ economics（採算を記録したASIN）/ legacy（旧データから復元）
        match_status TEXT,
        first_at TEXT DEFAULT (datetime('now')),
        last_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (offer_key, asin, relation)
      )`,
      `CREATE INDEX IF NOT EXISTS ix_links_asin ON offer_asin_links(asin)`,
      // 逆引き探索の対象（このアカウントで出品可能と確認したASIN）
      `CREATE TABLE IF NOT EXISTS target_products (
        asin TEXT PRIMARY KEY,
        jan TEXT, model TEXT, brand TEXT, title TEXT,
        sale_price INTEGER, costs_ex_buy INTEGER,
        max_buy INTEGER,                  -- 未確認費用を0円とした場合の「検討できる仕入れ値の上限」（全ゲート）
        listing_status TEXT, listing_checked_at TEXT,
        searches INTEGER DEFAULT 0, offers_found INTEGER DEFAULT 0, offers_under_cap INTEGER DEFAULT 0,
        last_searched_at TEXT, updated_at TEXT DEFAULT (datetime('now'))
      )`,
      // 店舗オファーの観測（1日1行）。再入荷・継続して仕入れられるかの判断に使う
      `CREATE TABLE IF NOT EXISTS offer_daily_seen (
        offer_key TEXT NOT NULL,
        day TEXT NOT NULL,
        price INTEGER, in_stock INTEGER, jan TEXT,
        PRIMARY KEY (offer_key, day)
      )`,
      `CREATE INDEX IF NOT EXISTS ix_daily_seen_jan ON offer_daily_seen(jan)`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('method_compare_started_at', datetime('now'))`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('reverse_share', '30')`,
      // 旧データから結び付きを復元
      `INSERT OR IGNORE INTO offer_asin_links (offer_key, asin, relation, match_status, first_at, last_at)
         SELECT offer_key, asin, 'legacy', match_status, COALESCE(first_found_at, found_at), found_at FROM findings WHERE offer_key IS NOT NULL AND asin IS NOT NULL`,
      `INSERT OR IGNORE INTO offer_asin_links (offer_key, asin, relation, match_status)
         SELECT offer_key, last_asin, 'matched', last_match_status FROM crawl_queue WHERE last_asin IS NOT NULL`,
    ],
    columns: [
      ["findings", "supply_type", "TEXT"], // ONE_OFF（1回限り）/ RECURRING（継続して仕入れられそう）/ UNKNOWN
      ["findings", "supply_evidence", "TEXT"],
      ["findings", "expected_monthly_sales", "REAL"],
      ["findings", "expected_sales_basis", "TEXT"],
      ["kpi_daily", "method_metrics_json", "TEXT"],
      ["crawl_queue", "reverse_asin", "TEXT"],
    ],
  },
  {
    version: 10,
    name: "2026-09-28 逆引きの安値隔離・卸データ経路・比較の区切り",
    sql: [
      // 仕入れ値がAmazon価格の2割未満のオファーは捨てずに隔離し、商品内容を確認してから戻す
      `CREATE TABLE IF NOT EXISTS reverse_quarantine (
        offer_key TEXT PRIMARY KEY,
        target_asin TEXT, payload_json TEXT, price INTEGER, sale_price INTEGER,
        status TEXT DEFAULT 'HELD',       -- HELD（確認待ち）/ RELEASED（JAN一致で照合へ戻した）/ NEEDS_HUMAN（JANが無く人の確認が必要）/ REJECTED
        reason TEXT, created_at TEXT DEFAULT (datetime('now')), reviewed_at TEXT
      )`,
      // 卸データ（NETSEA・マルモトネット・メーカー/卸のCSV/API）の商品
      `CREATE TABLE IF NOT EXISTS wholesale_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT, supplier TEXT, sku TEXT, url TEXT,
        jan TEXT, model TEXT, name TEXT,
        unit_price_ex_tax INTEGER, unit_price_incl_tax INTEGER, tax_rate REAL,
        lot_qty INTEGER, lot_price_incl_tax INTEGER, lot_shipping INTEGER,
        landed_unit_cost INTEGER,         -- (ロット税込 + ロット送料) ÷ ロット数。送料不明なら送料を含まない値で shipping_known=0
        shipping_known INTEGER,
        stock_qty INTEGER, stock_status TEXT,
        net_sale_allowed INTEGER,         -- 卸側の「ネット販売可否」（不明は NULL）
        asin TEXT, asin_candidates TEXT, listing_status TEXT,
        sale_price INTEGER, costs_ex_buy INTEGER, max_buy INTEGER,
        status TEXT,                      -- QUEUED / OVER_CAP / NOT_ON_AMAZON / NOT_LISTABLE / NET_SALE_NG / NO_JAN / UNKNOWN_PRICE ...
        reason TEXT, keepa_tokens INTEGER DEFAULT 0,
        imported_at TEXT DEFAULT (datetime('now')), batch TEXT,
        UNIQUE(source, supplier, sku)
      )`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('reverse_rules_v2_at', '2026-09-28 04:45:00')`,
    ],
    columns: [],
  },
  {
    version: 11,
    name: "2026-09-28 逆引きの延べ/重複除去・卸データの実列対応と仕入れ先ごとのAmazon販売可否",
    sql: [
      `CREATE TABLE IF NOT EXISTS reverse_entrance_log (
        offer_key TEXT NOT NULL, target_asin TEXT NOT NULL, reason TEXT NOT NULL,
        times INTEGER DEFAULT 1, first_at TEXT, last_at TEXT,
        PRIMARY KEY (offer_key, target_asin, reason)
      )`,
      // 仕入れ先ごとの Amazon 販売の可否（「ネット販売可」だけでは決めない。仕入れ先の回答などの根拠があるものだけ CONFIRMED）
      `CREATE TABLE IF NOT EXISTS wholesale_supplier_terms (
        source TEXT NOT NULL, supplier TEXT NOT NULL,
        amazon_sale TEXT DEFAULT 'UNKNOWN',   -- CONFIRMED / NO / UNKNOWN
        evidence TEXT, confirmed_at TEXT,
        PRIMARY KEY (source, supplier)
      )`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('ship_to_prefecture', '')`,
    ],
    columns: [
      ["wholesale_items", "is_test", "INTEGER DEFAULT 0"],
      ["wholesale_items", "price_observed_at", "TEXT"],
      ["wholesale_items", "delivery_terms", "TEXT"],
      ["wholesale_items", "discount_note", "TEXT"],
      ["wholesale_items", "direct_send", "INTEGER"],
      ["wholesale_items", "outlet", "INTEGER"],
      ["wholesale_items", "amazon_sale", "TEXT"],
    ],
  },
  {
    version: 12,
    name: "2026-09-28 出品できない商品も含めた完全リサーチ（出品制限の前の判定・ブランドごとの申請条件）",
    sql: [
      // ブランドごとの出品許可の申請条件（セラーセントラルの申請画面で確認した内容。本人の出品アカウント=REMERCI）
      `CREATE TABLE IF NOT EXISTS brand_requirements (
        brand TEXT PRIMARY KEY,
        account TEXT,                     -- 確認した出品アカウント（REMERCI）
        status TEXT,                      -- APPROVAL_REQUIRED / NOT_ACCEPTING / ALLOWED
        docs TEXT,                        -- 必要書類（画面の文言をそのまま）
        min_units INTEGER,                -- 合計購入数の下限
        invoice_window TEXT,              -- 書類の日付条件
        asin_checked TEXT, checked_at TEXT, note TEXT
      )`,
      `INSERT OR REPLACE INTO brand_requirements (brand, account, status, docs, min_units, invoice_window, asin_checked, checked_at, note) VALUES
        ('Panasonic', 'REMERCI', 'APPROVAL_REQUIRED',
         'メーカーまたは販売業者が発行した納品書または領収書1通以上／出品用アカウント情報と一致する名前と住所／メーカーまたは販売業者の名前と住所／合計購入数30ユニット以上／価格情報は省略可／取引業者に連絡して検証する場合あり',
         30, '2026/04/01以降（180日以内）', 'B00Y1U86HO', '2026-09-28 07:30:00',
         '新品・中古・再生品・コレクター商品すべてブランド登録により出品許可が必要。申請フォームは開いただけで送信していない')`,
      // 本人方針の切り替え時刻（変更前後を別集計にする。主指標は遡って書き換えない）
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('profit_first_at', datetime('now'))`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('alloc_mode', 'profit')`,
    ],
    columns: [
      // 出品制限で落とす前の判定（出品できない商品も「許可さえあれば利益条件を満たすか」を残す）
      ["findings", "pre_listing_category", "TEXT"],
      ["target_products", "research_only", "INTEGER DEFAULT 0"], // 出品許可が必要な対象（調査のために逆引きする）
    ],
  },
  {
    version: 13,
    name: "2026-09-29 経路別の作業時間・誤候補の再発防止の修正時刻",
    sql: [
      // 修正（人が外した候補を自動で戻さない・N個セットの入数）の反映時刻。経路別の成果はこの前後を分けて集計する
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('fix_20260929_at', '2026-09-29 03:45:00')`,
    ],
    columns: [
      ["crawl_queue", "process_ms", "INTEGER"], // 1件の照合にかかった時間（ミリ秒・再試行分は足し込み）
    ],
  },
  {
    version: 14,
    name: "2026-09-29 継続供給の指標（利益候補ごと・1日1行）と比較条件の固定",
    sql: [
      `CREATE TABLE IF NOT EXISTS supply_metrics (
        finding_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        computed_at TEXT DEFAULT (datetime('now')),
        asin TEXT, jan TEXT, offer_key TEXT,
        per_order_qty INTEGER,          -- 1回に購入できる数量（不明はNULL）
        reappear_days_7d INTEGER,       -- 直近7日で在庫ありとして見えた日数（継続供給の証明ではない）
        shops_same_band INTEGER,        -- 同じJANを仕入れ上限以下・在庫ありで見た店舗数（直近7日）
        monthly_procurable INTEGER,     -- 月間仕入れ可能数量（根拠が無ければNULL）
        amazon_monthly_sellable INTEGER,-- Amazonで現実的に売れる月間数量（販売実績が無ければNULL）
        unit_profit_confirmed INTEGER,  -- 1個あたりの費用込み利益（費用が全部確認できた時だけ）
        monthly_profit INTEGER,         -- 月間利益見込み（数量不明は0）
        one_off INTEGER DEFAULT 0,      -- 単発（在庫処分1点など）＝継続利益に足さない
        one_off_profit INTEGER,         -- 単発利益（費用込みで確定した時だけ）
        buy_price INTEGER, amazon_price INTEGER, in_stock INTEGER, name_hash TEXT, -- 監視（変化があった時だけ再確認）
        basis TEXT,
        PRIMARY KEY (finding_id, day)
      )`,
      // 10/4の比較終了まで、検索配分・利益基準・採用価格の基準は変えない（誤商品・計算不具合の修正だけ・修正時刻で前後を分ける）
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('compare_frozen_until', '2026-10-04 03:00:00')`,
      `INSERT OR IGNORE INTO settings (key, value) VALUES ('watch_findings', '4200,4205,4221')`,
    ],
    columns: [],
  },
  {
    version: 15,
    name: "2026-09-29 卸の販路条件（Amazon販売可否）を商品・仕入れ先ごとに根拠つきで保存／購入推奨に上げない理由",
    sql: [
      // CSVの「ネット販売可」はAmazon販売許可の証拠にしない。根拠は 仕入れ先の規約・商品ページの販売条件・仕入れ先の回答 の3種類だけ
      `CREATE TABLE IF NOT EXISTS wholesale_channel_terms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL, supplier TEXT NOT NULL,
        sku TEXT, jan TEXT,               -- 両方NULL＝仕入れ先全体の条件
        kind TEXT NOT NULL,               -- SUPPLIER_TERMS（仕入れ先の規約）/ PRODUCT_PAGE（商品ページの販売条件）/ SUPPLIER_REPLY（仕入れ先からの回答）
        amazon TEXT NOT NULL,             -- YES / NO / UNKNOWN
        evidence TEXT NOT NULL,           -- 文言の要旨（原文に近い形）
        url TEXT, observed_at TEXT, recorded_at TEXT DEFAULT (datetime('now')), recorded_by TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS ix_channel_terms ON wholesale_channel_terms(source, supplier)`,
    ],
    columns: [
      ["wholesale_items", "channel_status", "TEXT"],     // AMAZON_OK / AMAZON_NG / PENDING（販路条件確認待ち）
      ["wholesale_items", "channel_evidence", "TEXT"],
      ["wholesale_items", "min_order", "TEXT"],          // 最低注文額（列または出荷条件の文章から。読めなければNULL＝不明）
      ["wholesale_items", "purchase_blockers", "TEXT"],  // 購入推奨に上げない理由（税込ロット額・最低注文額・送料・1個原価・在庫・Amazon販売条件の不明）
    ],
  },
  {
    version: 16,
    name: "2026-12-14 Amazon順位・Buy Box価格の履歴（SP-API照合用・追加のみ）",
    sql: [
      // 照合のたびに1行（同じASINは6時間に1行まで）。貯めるだけで判定には使わない
      `CREATE TABLE IF NOT EXISTS amazon_rank_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asin TEXT NOT NULL,
        observed_at TEXT NOT NULL DEFAULT (datetime('now')),
        sales_rank INTEGER, rank_category TEXT,
        price_buybox INTEGER, offers_new INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS ix_rank_history_asin ON amazon_rank_history(asin, observed_at)`,
    ],
    columns: [],
  },
];

// db.js から呼ばれる。client は @libsql/client、hasColumn(table,col) を渡す。
export async function runMigrations(client, { addColumnIfMissing, getVersion, setVersion }) {
  const current = Number(await getVersion()) || 0;
  const applied = [];
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    for (const sql of m.sql) await client.execute(sql);
    for (const [t, c, type] of m.columns) await addColumnIfMissing(t, c, type);
    for (const sql of m.postSql || []) await client.execute(sql);
    await setVersion(m.version);
    applied.push(m.version);
  }
  return { from: current, to: Math.max(current, ...applied, 0), applied };
}
