import { createClient } from "@libsql/client";
import path from "path";
import fs from "fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { runMigrations } from "./migrations.mjs";

// 本番（Vercel）は Turso のクラウドDBに接続する。
//   TURSO_DATABASE_URL … 例: libsql://xxxx.turso.io
//   TURSO_AUTH_TOKEN   … Turso の認証トークン
// この2つが無い場合（手元での開発）は、ローカルのファイルDBに保存する。
let client;
let readyPromise;

function rawClient() {
  if (client) return client;
  const url = (process.env.TURSO_DATABASE_URL || "").trim();
  const authToken = (process.env.TURSO_AUTH_TOKEN || "").trim();
  if (url) {
    client = createClient({ url, authToken: authToken || undefined });
  } else if (process.env.VERCEL) {
    // Vercel上でTursoの設定がまだのときの“暫定”運用。
    // /tmp は書き込みできるが一時的（消えることがある）なので、
    // 本番では必ず TURSO_DATABASE_URL / TURSO_AUTH_TOKEN を設定すること。
    client = createClient({ url: "file:/tmp/app.db" });
  } else {
    // 開発用: ローカルのSQLiteファイル
    const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    client = createClient({ url: `file:${path.join(DATA_DIR, "app.db")}` });
  }
  return client;
}

// 表の作成と初期データ投入を一度だけ行う。
function ready() {
  if (!readyPromise) readyPromise = init();
  return readyPromise;
}

async function init() {
  const c = rawClient();
  await c.executeMultiple(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base_url TEXT,
      selector_item TEXT,
      selector_name TEXT,
      selector_price TEXT,
      selector_jan TEXT,
      selector_link TEXT,
      selector_image TEXT,
      is_preset INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      supplier_id INTEGER REFERENCES suppliers(id),
      url TEXT NOT NULL,
      ship_method TEXT DEFAULT 'FBA',
      cond_pattern TEXT DEFAULT 'RATE',
      rate_min REAL DEFAULT 20,
      rate_max REAL DEFAULT 100,
      amount_min INTEGER DEFAULT 2000,
      monthly_sales_min INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1,
      last_run TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER REFERENCES tasks(id),
      supplier_name TEXT,
      product_name TEXT,
      jan TEXT,
      asin TEXT,
      buy_price INTEGER,
      amazon_price INTEGER,
      fees INTEGER,
      profit INTEGER,
      profit_rate REAL,
      monthly_sales INTEGER,
      source_url TEXT,
      product_url TEXT,
      image_url TEXT,
      found_at TEXT DEFAULT (datetime('now')),
      hidden INTEGER DEFAULT 0,
      UNIQUE(task_id, jan, buy_price)
    );

    -- 通知の重複防止：JANが空(名前/型番照合)の商品でも、同じ商品(ASIN)が
    -- 何度も溜まらないようASINで一意にする。INSERT OR IGNOREがこれで効く。
    CREATE UNIQUE INDEX IF NOT EXISTS ux_notif_task_asin_buy
      ON notifications(task_id, asin, buy_price);

    CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER REFERENCES tasks(id),
      supplier_name TEXT,
      product_name TEXT,
      jan TEXT,
      asin TEXT,
      buy_price INTEGER,
      amazon_price INTEGER,
      fees INTEGER,
      profit INTEGER,
      profit_rate REAL,
      monthly_sales INTEGER,
      source_url TEXT,
      product_url TEXT,
      image_url TEXT,
      is_deal INTEGER DEFAULT 0,
      found_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS crawl_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER REFERENCES tasks(id),
      items_json TEXT,
      cursor INTEGER DEFAULT 0,
      extracted INTEGER DEFAULT 0,
      matched INTEGER DEFAULT 0,
      notified INTEGER DEFAULT 0,
      errors_json TEXT DEFAULT '[]',
      status TEXT DEFAULT 'running',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS keepa_cache (
      cache_key TEXT PRIMARY KEY,
      result_json TEXT,
      found_at TEXT DEFAULT (datetime('now'))
    );

    -- 探索履歴：一度見た商品を記録し、次回いつ再確認するか（next_check_at）を決める。
    -- 同じ商品(supplier + supplier_product_id)を毎回Keepa照合しないための土台。
    -- NEAR_PROFIT（あと少しで利益）もここに保存し、価格下落時に優先再確認する。
    CREATE TABLE IF NOT EXISTS product_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier TEXT,
      supplier_url TEXT,
      supplier_product_id TEXT,
      title TEXT,
      jan TEXT,
      jan_confidence TEXT,
      model TEXT,
      model_confidence TEXT,
      asin TEXT,
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_checked_at TEXT,
      last_supplier_price INTEGER,
      last_amazon_price INTEGER,
      last_conservative_price INTEGER,
      last_match_status TEXT,
      last_profit_status TEXT,
      last_profit INTEGER,
      last_roi REAL,
      near_profit INTEGER DEFAULT 0,
      near_reason TEXT,
      check_count INTEGER DEFAULT 0,
      next_check_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- 商品の一意キー（同一URLの重複行を防ぐ）。
    CREATE UNIQUE INDEX IF NOT EXISTS ux_product_history_url
      ON product_history(supplier_url);

    -- 再確認の優先取得（next_check_at が過ぎた順に処理）。
    CREATE INDEX IF NOT EXISTS ix_product_history_next
      ON product_history(next_check_at);

    -- 探索候補URL：セール/特価/在庫処分/アウトレット等の“安く買える一覧ページ”を貯める。
    -- 自動で無制限に追加はしない（重複チェック後、priority付きで探索キューに入れる）。
    CREATE TABLE IF NOT EXISTS candidate_source_url (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      supplier_name TEXT,
      kind TEXT,
      discovered_from TEXT,
      priority INTEGER DEFAULT 5,
      status TEXT DEFAULT 'candidate',
      score REAL DEFAULT 0,
      checked_count INTEGER DEFAULT 0,
      verified_count INTEGER DEFAULT 0,
      estimated_profit_count INTEGER DEFAULT 0,
      near_profit_count INTEGER DEFAULT 0,
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_crawled_at TEXT,
      next_check_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ux_candidate_source_url
      ON candidate_source_url(url);

    -- 巡回1回ぶんの「計測」（仕様書Ver3.0 §13：まず計測を追加）。
    -- 効果を語る前の土台。抽出/照合/識別子取得率/重複率/脱落理由/トークン概算を毎回残す。
    -- 既存の巡回結果(findings)には一切触らない“追記専用”の別表なので本番非破壊。
    CREATE TABLE IF NOT EXISTS crawl_run_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      supplier_name TEXT,
      started_at TEXT,
      finished_at TEXT DEFAULT (datetime('now')),
      duration_ms INTEGER,
      extracted INTEGER DEFAULT 0,
      candidates INTEGER DEFAULT 0,
      looked_up INTEGER DEFAULT 0,
      matched INTEGER DEFAULT 0,
      identified INTEGER DEFAULT 0,
      saved INTEGER DEFAULT 0,
      notified INTEGER DEFAULT 0,
      drop_lookup_error INTEGER DEFAULT 0,
      drop_no_match INTEGER DEFAULT 0,
      drop_not_new INTEGER DEFAULT 0,
      drop_no_saleprice INTEGER DEFAULT 0,
      drop_excluded INTEGER DEFAULT 0,
      drop_low_sales INTEGER DEFAULT 0,
      drop_dup_asin INTEGER DEFAULT 0,
      keepa_tokens_before INTEGER,
      keepa_tokens_after INTEGER,
      keepa_refill_rate INTEGER,
      keepa_tokens_used_est INTEGER,
      timed_out INTEGER DEFAULT 0,
      resolved_policy TEXT,
      gate_reason_counts TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS ix_crawl_run_metrics_task
      ON crawl_run_metrics(task_id, created_at);

    -- 「1ボタン検索」の依頼キュー（Ver3.0 §11）。ブラウザを閉じても
    -- Mac常駐ワーカーが継続実行できるよう、依頼と進捗をここに保存する。
    -- lease_expires_at/heartbeat_at で二重実行の排他と障害復帰（再開）を担う。
    -- 既存の findings/tasks には触れない“追記専用”の別表なので本番非破壊。
    CREATE TABLE IF NOT EXISTS search_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT DEFAULT 'queued',      -- queued/running/done/error/canceled
      mode TEXT DEFAULT 'new',           -- 機能フラグ：new=常駐ワーカー / old=旧経路
      source TEXT,                       -- 誰が投入したか（ui/cron/manual）
      idempotency_key TEXT,              -- 二重投入防止キー（分粒度）
      lease_owner TEXT,                  -- 取得したワーカーID
      lease_expires_at TEXT,             -- リース期限（過ぎたら別ワーカーが再開可）
      heartbeat_at TEXT,                 -- 最終心拍
      total_tasks INTEGER DEFAULT 0,
      done_tasks INTEGER DEFAULT 0,
      extracted INTEGER DEFAULT 0,
      matched INTEGER DEFAULT 0,
      saved INTEGER DEFAULT 0,
      notified INTEGER DEFAULT 0,
      message TEXT,
      errors_json TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS ix_search_runs_status
      ON search_runs(status, created_at);
    CREATE INDEX IF NOT EXISTS ix_search_runs_idem
      ON search_runs(idempotency_key);

    -- 「商品」と「店舗オファー」の分離（Ver3.0 §12）。
    --   products        … 商品そのもの（Amazon側の同一物＝ASIN基準）。相場や需要は商品に紐づく。
    --   source_offers   … その商品を「どの店がいくらで売っているか」。同一商品を複数店が持つ。
    --   offer_observations … 価格・在庫・利益の時系列を“追記のみ”で残す（消さない＝値動きが見える）。
    -- これにより「複数店の最安値比較」「商品の相場履歴」「店ごとの値動き」を別々に扱える。
    -- 既存 findings/notifications には一切触れない“追記専用”の別系統なので本番非破壊。
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asin TEXT,
      jan TEXT,
      title TEXT,                       -- Amazon商品名（照合相手の正式名）
      image_url TEXT,
      last_amazon_price INTEGER,        -- 最後に観測したAmazon価格
      last_avg_price_90 INTEGER,        -- 90日平均相場（取れなければNULL）
      last_monthly_sales INTEGER,       -- 直近の月間販売数
      last_price_risk_score INTEGER,    -- 値崩れリスク（0〜）
      offer_count INTEGER DEFAULT 0,    -- この商品を扱う店舗オファー数
      best_offer_price INTEGER,         -- 現時点の最安仕入れ値（全店横断）
      best_offer_supplier TEXT,         -- その最安店の名前
      best_offer_url TEXT,              -- その最安店のURL
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ux_products_asin ON products(asin);
    CREATE INDEX IF NOT EXISTS ix_products_jan ON products(jan);

    CREATE TABLE IF NOT EXISTS source_offers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER,               -- products.id への参照
      asin TEXT,                        -- 検索の便宜のため商品ASINも持つ
      supplier_name TEXT,
      source_url TEXT NOT NULL,         -- 店の商品ページ（オファーの一意キー）
      product_name TEXT,                -- 店側の商品名
      condition TEXT,                   -- 新品/中古
      last_price INTEGER,               -- 最後に観測した仕入れ値
      last_profit INTEGER,              -- 最後に観測した利益
      last_roi REAL,
      last_in_stock INTEGER DEFAULT 1,  -- 1=在庫あり / 0=在庫なし(売切れ)
      observation_count INTEGER DEFAULT 0,
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ux_source_offers_url ON source_offers(source_url);
    CREATE INDEX IF NOT EXISTS ix_source_offers_asin ON source_offers(asin);
    CREATE INDEX IF NOT EXISTS ix_source_offers_product ON source_offers(product_id);

    CREATE TABLE IF NOT EXISTS offer_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id INTEGER,                 -- source_offers.id
      product_id INTEGER,               -- products.id
      asin TEXT,
      supplier_name TEXT,
      source_url TEXT,
      buy_price INTEGER,                -- そのときの仕入れ値
      amazon_price INTEGER,             -- そのときのAmazon価格
      profit INTEGER,
      roi REAL,
      in_stock INTEGER DEFAULT 1,
      observed_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS ix_offer_obs_offer ON offer_observations(offer_id, observed_at);
    CREATE INDEX IF NOT EXISTS ix_offer_obs_asin ON offer_observations(asin, observed_at);
  `);

  // 既存DBに後から列を足す（新規DBは上のCREATEに無いので個別に追加）。
  // 「そのAmazon商品の正式名」を保存し、結果画面で仕入れ元名と並べて表示するため。
  await addColumnIfMissing("findings", "amazon_title", "TEXT");
  await addColumnIfMissing("notifications", "amazon_title", "TEXT");
  // 仕入れ品のコンディション（新品/中古）。中古は中古価格と比較したことを示す。
  await addColumnIfMissing("findings", "condition", "TEXT");
  await addColumnIfMissing("notifications", "condition", "TEXT");
  // どうやってAmazon商品と一致させたか（jan=確実 / model=型番でほぼ確実 / name=名前だけ要確認）。
  // 名前だけの一致は“似た別商品”を掴む危険があるため、画面で強く注意表示する。
  await addColumnIfMissing("findings", "match_type", "TEXT");
  await addColumnIfMissing("notifications", "match_type", "TEXT");
  // 新・照合エンジン（match.mjs）の判定結果。既存列は壊さず追加のみ。
  //   match_status=JAN_VERIFIED/JAN_LOOKUP_UNVERIFIED/MODEL_VERIFIED/MODEL_UNVERIFIED/
  //                ATTRIBUTE_REVIEW/NAME_UNVERIFIED/CONFLICT/NO_MATCH
  //   attribute_conflicts=矛盾属性のカンマ区切り（例 "capacity,packCount"）
  await addColumnIfMissing("findings", "match_status", "TEXT");
  await addColumnIfMissing("notifications", "match_status", "TEXT");
  await addColumnIfMissing("findings", "attribute_conflicts", "TEXT");
  await addColumnIfMissing("notifications", "attribute_conflicts", "TEXT");
  // Keepa 90日相場・値崩れリスク（取得不可はNULL＝でっち上げない）
  await addColumnIfMissing("findings", "avg_price_90", "INTEGER");
  await addColumnIfMissing("notifications", "avg_price_90", "INTEGER");
  await addColumnIfMissing("findings", "price_risk_score", "INTEGER");
  await addColumnIfMissing("notifications", "price_risk_score", "INTEGER");

  // Phase3（合否ゲート厳格化）：判定の根拠と表示区分（A/B/C）を保存する。
  //   display_category = AUTO_PROFIT(利益商品) / ESTIMATED_PROFIT(推定利益候補) / MANUAL_REVIEW(要確認)
  await addColumnIfMissing("findings", "display_category", "TEXT");
  await addColumnIfMissing("findings", "roi", "REAL");
  await addColumnIfMissing("findings", "profit_class", "TEXT");
  await addColumnIfMissing("findings", "fee_status", "TEXT");
  await addColumnIfMissing("findings", "risk_level", "TEXT");
  await addColumnIfMissing("findings", "breakeven_sale_price", "INTEGER");
  await addColumnIfMissing("findings", "stress_drop10_ok", "INTEGER");
  await addColumnIfMissing("findings", "stress_fee500_ok", "INTEGER");
  await addColumnIfMissing("findings", "market_new_price", "INTEGER");
  await addColumnIfMissing("findings", "avg30_new", "INTEGER");
  await addColumnIfMissing("findings", "gate_reasons", "TEXT");

  // Phase6（7日A/B比較）：各巡回がどのエンジン（new=常駐ワーカー / old=旧経路）で
  //   走ったかを計測に刻む。新旧の効果を後から公平に比較するための土台。
  await addColumnIfMissing("crawl_run_metrics", "engine_mode", "TEXT");

  await seedSettings();
  await seedSuppliers();
  await renameSuppliers();
  await ensureExtraSuppliers();
  await removeRetiredSuppliers();

  // 版番号つきマイグレーション（2026-09-25〜）。settings.schema_version に適用済みの版を残す。
  await runMigrations(c, {
    addColumnIfMissing,
    getVersion: async () => {
      const r = await c.execute("SELECT value FROM settings WHERE key = 'schema_version'");
      return r.rows.length ? r.rows[0][0] : 0;
    },
    setVersion: async (v) => {
      await c.execute({
        sql: "INSERT INTO settings (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [String(v)],
      });
    },
  });
}

// すでに存在する列を足そうとするとエラーになるので、無いときだけ追加する。
async function addColumnIfMissing(table, column, type) {
  const c = rawClient();
  try {
    const info = await c.execute(`PRAGMA table_info(${table})`);
    const has = info.rows.some((r) => {
      const o = toObj(r, info.columns);
      return o.name === column;
    });
    if (!has) {
      await c.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  } catch (_) {
    // 追加できない場合は無視
  }
}

async function seedSettings() {
  const c = rawClient();
  const defaults = {
    notify_email: "",
    smtp_host: "",
    smtp_port: "587",
    include_fees: "1",
    referral_rate: "10",
    fba_fee: "450",
    self_ship_fee: "300",
    cron_hour: "8",
    plan: "pro", // テストプレイ中は常にプロ（無制限）
    feature_oneclick_search: "1", // 1ボタン検索(常駐ワーカー)を有効（"0"で旧経路へ戻せる）
    search_engine_mode: "new", // new=常駐ワーカー / old=旧バッチ経路
    feature_catalog_history: "1", // 商品/店舗オファーの追記型カタログを記録（"0"で停止）
  };
  const stmts = Object.entries(defaults).map(([key, value]) => ({
    sql: "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
    args: [key, value],
  }));
  await c.batch(stmts, "write");
}

// 汎用（自動検出）で読める、あとから足した仕入れ先。
// セレクタは空＝自動検出モード。実ページで商品が取れることを確認済み。
const EXTRA_SUPPLIERS = [
  {
    name: "セブンネットショッピング",
    base_url: "https://7net.omni7.jp/",
  },
  {
    name: "エディオン",
    base_url: "https://www.edion.com/",
  },
  {
    name: "ケーズデンキ",
    base_url: "https://www.ksdenki.com/",
  },
  {
    name: "ヤフオク！（新品・未使用のみ）",
    base_url: "https://auctions.yahoo.co.jp/",
  },
  {
    name: "ラクマ（新品・未使用のみ）",
    base_url: "https://fril.jp/",
  },
  {
    name: "メルカリ（新品・未使用のみ）",
    base_url: "https://jp.mercari.com/",
  },
];

// 使わなくなった仕入れ先（商品が取れない・中古専門など）。既存DBからも消す。
const RETIRED_SUPPLIER_NAMES = [
  "au PAY マーケット",
  "ハードオフ ネットモール（中古）", // 中古専門のため、新品のみ方針で除外
];

// 表示名を変更する仕入れ先（旧名 → 新名）。既存DBのタスクを残したままリネームする。
const SUPPLIER_RENAMES = [
  ["ヤフオク！（オークション・中古）", "ヤフオク！（新品・未使用のみ）"],
  ["ラクマ（フリマ・中古）", "ラクマ（新品・未使用のみ）"],
];

async function seedSuppliers() {
  const c = rawClient();
  const countRs = await c.execute("SELECT COUNT(*) AS cnt FROM suppliers");
  const count = Number(countRs.rows[0].cnt || 0);
  if (count > 0) return;

  const presets = [
    {
      name: "ヨドバシ.com",
      base_url: "https://www.yodobashi.com/",
      selector_item: ".js_productBox, .pListBlock li",
      selector_name: ".pName, .js_productName",
      selector_price: ".productPrice, .js_price",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "ビックカメラ.com",
      base_url: "https://www.biccamera.com/",
      selector_item: "li.prod_box, .cssopacity",
      selector_name: ".bcs_title, .prod_ttl",
      selector_price: ".bcs_price, .price",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "楽天市場（検索・セール）",
      base_url: "https://search.rakuten.co.jp/",
      selector_item: ".searchresultitem, .dui-card",
      selector_name: ".title, .content.title",
      selector_price: ".important, .price--OX_YW",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "Yahoo!ショッピング",
      base_url: "https://shopping.yahoo.co.jp/",
      selector_item: "li.LoopList__item, .SearchResult_SearchResult__item",
      selector_name: ".elProductTitle, .SearchResultItemTitle",
      selector_price: ".elPriceNumber, .SearchResultItemPrice",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "駿河屋",
      base_url: "https://www.suruga-ya.jp/",
      selector_item: ".item, .product_box",
      selector_name: ".product-name, .title, .item_name",
      selector_price: ".item_price",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "あみあみ",
      base_url: "https://www.amiami.jp/",
      selector_item: ".newly-added-items__item, .product_box",
      selector_name: ".newly-added-items__name, .product_name",
      selector_price: ".newly-added-items__price, .product_price",
      selector_jan: "",
      selector_link: "a",
      selector_image: "img",
    },
    {
      name: "汎用（自動検出）",
      base_url: "",
      selector_item: "",
      selector_name: "",
      selector_price: "",
      selector_jan: "",
      selector_link: "",
      selector_image: "",
    },
  ];

  const stmts = presets.map((p) => ({
    sql: `INSERT INTO suppliers
      (name, base_url, selector_item, selector_name, selector_price,
       selector_jan, selector_link, selector_image, is_preset, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
    args: [
      p.name,
      p.base_url,
      p.selector_item,
      p.selector_name,
      p.selector_price,
      p.selector_jan,
      p.selector_link,
      p.selector_image,
    ],
  }));
  await c.batch(stmts, "write");
}

// あとから足した仕入れ先を、既存DB（すでに初期データ入り）にも同じ名前が
// 無ければ追加する。seedSuppliers は空DBのときしか動かないため、
// これで本番の既存DBにも新しい仕入れ先が反映される。
async function ensureExtraSuppliers() {
  const c = rawClient();
  for (const s of EXTRA_SUPPLIERS) {
    const exists = await c.execute({
      sql: "SELECT 1 FROM suppliers WHERE name = ? LIMIT 1",
      args: [s.name],
    });
    if (exists.rows.length) continue;
    await c.execute({
      sql: `INSERT INTO suppliers
        (name, base_url, selector_item, selector_name, selector_price,
         selector_jan, selector_link, selector_image, is_preset, enabled)
       VALUES (?, ?, '', '', '', '', '', '', 1, 1)`,
      args: [s.name, s.base_url],
    });
  }
}

// 仕入れ先の表示名を、旧名から新名にリネームする（タスクはそのまま残す）。
// 新名がすでに存在する場合は、重複を避けて旧名の方を消す。
async function renameSuppliers() {
  const c = rawClient();
  for (const [oldName, newName] of SUPPLIER_RENAMES) {
    const oldRs = await c.execute({
      sql: "SELECT id FROM suppliers WHERE name = ?",
      args: [oldName],
    });
    if (!oldRs.rows.length) continue;
    const newRs = await c.execute({
      sql: "SELECT id FROM suppliers WHERE name = ?",
      args: [newName],
    });
    if (newRs.rows.length) {
      // 新名が既にあるなら旧名は削除（重複防止）。
      await c.execute({ sql: "DELETE FROM suppliers WHERE name = ?", args: [oldName] });
    } else {
      await c.execute({
        sql: "UPDATE suppliers SET name = ? WHERE name = ?",
        args: [newName, oldName],
      });
    }
  }
}

// 使わなくなった仕入れ先を、既存DBから削除する。
// その仕入れ先で作られたタスクと、その結果（巡回結果・通知・ジョブ）もまとめて片付ける。
async function removeRetiredSuppliers() {
  const c = rawClient();
  for (const name of RETIRED_SUPPLIER_NAMES) {
    const rs = await c.execute({
      sql: "SELECT id FROM suppliers WHERE name = ?",
      args: [name],
    });
    if (!rs.rows.length) continue;
    const supId = rs.rows[0][0];
    const tasksRs = await c.execute({
      sql: "SELECT id FROM tasks WHERE supplier_id = ?",
      args: [supId],
    });
    for (const row of tasksRs.rows) {
      const tid = row[0];
      await c.execute({ sql: "DELETE FROM findings WHERE task_id = ?", args: [tid] });
      await c.execute({ sql: "DELETE FROM notifications WHERE task_id = ?", args: [tid] });
      await c.execute({ sql: "DELETE FROM crawl_jobs WHERE task_id = ?", args: [tid] });
      await c.execute({ sql: "DELETE FROM tasks WHERE id = ?", args: [tid] });
    }
    await c.execute({ sql: "DELETE FROM suppliers WHERE id = ?", args: [supId] });
  }
}

// 1行を「列名→値」の素直なオブジェクトに変換する（JSON応答・プロパティ参照用）。
function toObj(row, columns) {
  const o = {};
  for (let i = 0; i < columns.length; i++) o[columns[i]] = row[i];
  return o;
}

// ---- 共通クエリ関数（すべて非同期） ----

// 変更系（INSERT / UPDATE / DELETE）。lastId と changes を返す。
export async function run(sql, args = []) {
  await ready();
  const rs = await rawClient().execute({ sql, args });
  return {
    lastId: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : null,
    changes: rs.rowsAffected || 0,
  };
}

// 1行取得。無ければ null。
export async function get(sql, args = []) {
  await ready();
  const rs = await rawClient().execute({ sql, args });
  return rs.rows.length ? toObj(rs.rows[0], rs.columns) : null;
}

// 複数行取得。
export async function all(sql, args = []) {
  await ready();
  const rs = await rawClient().execute({ sql, args });
  return rs.rows.map((r) => toObj(r, rs.columns));
}

// 複数の変更系をまとめて実行（トランザクション）。
export async function batch(stmts) {
  await ready();
  return rawClient().batch(stmts, "write");
}

// ---- 設定の読み書き ----

export async function getSetting(key) {
  const row = await get("SELECT value FROM settings WHERE key = ?", [key]);
  return row ? row.value : null;
}

export async function setSetting(key, value) {
  await run(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value == null ? "" : String(value)]
  );
}

export async function getAllSettings() {
  const rows = await all("SELECT key, value FROM settings");
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// ---- Keepa照合キャッシュ（トークン節約用） ----
// 同じJAN・商品名・ASINの照合結果を一定時間ためておき、
// 何度も巡回しても Keepa を再び呼ばずに済むようにする。
// 「見つからなかった」結果もためておく（無駄な再照合を防ぐため）。
const KEEPA_CACHE_TTL_HOURS = 6;

// Keepa の実消費（応答の tokensConsumed）とキャッシュ命中をプロセス内で数え、
// flushKeepaUsage() で日別表 keepa_usage_daily へ足し込む（2026-09-25〜・推定ではなく実測）。
export const keepaCounters = { calls: 0, tokens: 0, hits: 0, misses: 0, waitMinutes: 0, tokensLeftLast: null, tokensLeftMin: null };
// 1件ごとのKeepa消費を数えるための入れ物（2026-09-26）。processQueue が1件ずつ keepaItemScope.run({tokens:0}) で包む。
export const keepaItemScope = new AsyncLocalStorage();
export function recordKeepaCall(tokensConsumed) {
  keepaCounters.calls++;
  const t = Number(tokensConsumed);
  if (Number.isFinite(t) && t > 0) {
    keepaCounters.tokens += t;
    const item = keepaItemScope.getStore();
    if (item) item.tokens += t;
  }
}
// Keepa残量（/token で実測）と補充待ちの時間を記録する
export function recordKeepaTokensLeft(left, waitedMinutes = 0) {
  if (typeof left === "number") {
    keepaCounters.tokensLeftLast = left;
    keepaCounters.tokensLeftMin = keepaCounters.tokensLeftMin == null ? left : Math.min(keepaCounters.tokensLeftMin, left);
  }
  if (waitedMinutes > 0) keepaCounters.waitMinutes += waitedMinutes;
}
export async function flushKeepaUsage() {
  const c = { ...keepaCounters };
  if (!c.calls && !c.hits && !c.misses && c.tokensLeftLast == null && !c.waitMinutes) return c;
  keepaCounters.calls = keepaCounters.tokens = keepaCounters.hits = keepaCounters.misses = keepaCounters.waitMinutes = 0;
  keepaCounters.tokensLeftLast = keepaCounters.tokensLeftMin = null;
  await run(
    `INSERT INTO keepa_usage_daily (day, calls, tokens_consumed, cache_hits, cache_misses, tokens_left_last, tokens_left_min, wait_minutes, updated_at)
     VALUES (date('now','+9 hours'), ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(day) DO UPDATE SET calls = calls + excluded.calls, tokens_consumed = tokens_consumed + excluded.tokens_consumed,
       cache_hits = cache_hits + excluded.cache_hits, cache_misses = cache_misses + excluded.cache_misses,
       tokens_left_last = COALESCE(excluded.tokens_left_last, tokens_left_last),
       tokens_left_min = CASE WHEN excluded.tokens_left_min IS NULL THEN tokens_left_min WHEN tokens_left_min IS NULL THEN excluded.tokens_left_min ELSE MIN(tokens_left_min, excluded.tokens_left_min) END,
       wait_minutes = COALESCE(wait_minutes, 0) + COALESCE(excluded.wait_minutes, 0),
       updated_at = excluded.updated_at`,
    [c.calls, c.tokens, c.hits, c.misses, c.tokensLeftLast, c.tokensLeftMin, c.waitMinutes]
  );
  return c;
}

export async function getKeepaCache(cacheKey) {
  const row = await get(
    "SELECT result_json, found_at FROM keepa_cache WHERE cache_key = ?",
    [cacheKey]
  );
  if (!row) {
    keepaCounters.misses++;
    return undefined; // 未キャッシュ
  }
  // 期限切れ判定
  const foundAt = new Date((row.found_at || "").replace(" ", "T") + "Z");
  const ageMs = Date.now() - foundAt.getTime();
  if (isFinite(ageMs) && ageMs > KEEPA_CACHE_TTL_HOURS * 3600 * 1000) {
    keepaCounters.misses++;
    return undefined; // 古いので使わない
  }
  try {
    keepaCounters.hits++;
    return JSON.parse(row.result_json); // null（見つからず）も有効な値として返る
  } catch (_) {
    return undefined;
  }
}

export async function setKeepaCache(cacheKey, value) {
  await run(
    `INSERT INTO keepa_cache (cache_key, result_json, found_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(cache_key) DO UPDATE SET
       result_json = excluded.result_json,
       found_at = excluded.found_at`,
    [cacheKey, JSON.stringify(value == null ? null : value)]
  );
}
