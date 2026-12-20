/**
 * eBay出品下書きシステムの自己検査（外部通信なし）
 * ===================================================================
 * ★本物のDB（data/）を汚さないよう、一時ファイルのDBを使います。
 * ★期待値と実測を並べて出し、1件でも外れたら終了コード1で落ちます。
 * 実行： npx tsc -p tsconfig.ebay-draft.json && node .verify-draft/scripts/ebay-draft-selftest.js
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ★環境変数は、他のファイルを読み込む前に決める
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ebay-draft-selftest-'));
process.env.DATABASE_URL = `file:${path.join(TMP_DIR, 'selftest.db')}`;
process.env.OFFLINE_MODE = 'true';
process.env.LLM_PROVIDER = 'mock';
process.env.EBAY_ENV = 'SANDBOX';
process.env.ALLOW_EBAY_WRITE_OPERATIONS = 'false';

import { run, all } from '../lib/db/client';
import { hasWriteCalls, resetHttpCensus } from '../lib/ebay/http';
import { assertWriteAllowed } from '../lib/ebay/writeGate';
import { marketPriceFor } from '../lib/ebay/draft/marketPrice';
import { WHY_MARKET_SOURCES_UNUSABLE, PRICING_USES_MARKET_DATA } from '../lib/ebay/draft/marketSource';
import { assessCost, decidePrice } from '../lib/ebay/draft/pricing';
import { assertOwnDataOnly } from '../lib/ebay/draft/compliance';
import { breakevenJpy } from '../lib/ebay/draft/costFloor';
import { EMPTY_COST_SETTINGS, loadCostSettings, parseCostSettings } from '../lib/ebay/draft/costSettings';
import { runDrafts, loadStockFromCsv } from '../lib/ebay/draft/run';
import { ensureDraftTables } from '../lib/ebay/draft/store';
import { suggestCategory } from '../lib/ebay/draft/taxonomy';
import { containsForbidden, fitTitle } from '../lib/ebay/draft/text';

const fails: string[] = [];
const rowsOut: string[] = [];
function check(no: string, label: string, expected: unknown, actual: unknown) {
  const e = JSON.stringify(expected);
  const a = JSON.stringify(actual);
  const ok = e === a;
  rowsOut.push(`${ok ? '  OK  ' : '  NG  '} ${no} ${label}\n         期待値: ${e}\n         実測　: ${a}`);
  if (!ok) fails.push(`${no} ${label}`);
}
function throws(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e: any) {
    return e?.name || 'Error';
  }
}

const SETTINGS = parseCostSettings({
  feeRate: 0.1325,
  feeRateSource: 'テスト用に人が入れた値',
  defaultShippingJpy: 3000,
  shippingSource: 'テスト用に人が入れた値',
});

async function main() {
  resetHttpCensus();
  await run(`SELECT 1`);

  // 1. eBay札の源を値付けに渡すと止まる
  check('1a.', "assertOwnDataOnly に 'EBAY' 札を渡すと例外", 'EbayContentInPricingError', throws(() =>
    assertOwnDataOnly([{ label: 'x', origin: 'OWN' }, { label: '注文明細', origin: 'EBAY' }]),
  ));
  check('1b.', "assertOwnDataOnly は 'OWN' だけなら通る", null, throws(() => assertOwnDataOnly([{ label: 'x', origin: 'OWN' }])));
  check('1c.', "assessCost の追加データ源に 'EBAY' が混ざると例外", 'EbayContentInPricingError', throws(() =>
    assessCost({ costJpy: 42000, costSource: 'テスト', settings: SETTINGS, extraSources: [{ label: '過去実売', origin: 'EBAY' }] }),
  ));

  // 2. 廃止の証明
  check('2a.', 'marketPriceFor() を呼ぶと必ず例外（廃止）', 'Error', throws(() => marketPriceFor({ sku: 'S', title: 't' })));
  check('2b.', 'decidePrice() を呼ぶと必ず例外（廃止）', 'Error', throws(() => decidePrice({})));
  check('2c.', '値付けに相場は使わない旗が false・3源とも使えない理由が書いてある', { f: false, n: 3 }, {
    f: PRICING_USES_MARKET_DATA,
    n: Object.values(WHY_MARKET_SOURCES_UNUSABLE).filter((x) => x.length > 10).length,
  });

  // 3. 設定が空なら breakeven は null・下書きはできて売値は空
  const a0 = assessCost({ costJpy: 42000, costSource: 'テスト', settings: EMPTY_COST_SETTINGS });
  check('3a.', '設定が空なら breakeven は null・不明の項目が出る', { b: null, m: ['手数料率', '送料'] }, { b: a0.breakevenJpy, m: a0.missing });
  const emptyFile = path.join(TMP_DIR, 'nonexistent.json');
  check('3b.', '設定ファイルが無ければ全部 null', EMPTY_COST_SETTINGS, loadCostSettings(emptyFile));
  const repoCfg = loadCostSettings();
  check('3c.', '同梱の設定ファイルは既定で全部 null', EMPTY_COST_SETTINGS, repoCfg);

  const sum0 = await runDrafts([{ sku: 'A1', title: 'Item One', brand: 'Acme', gtin: null, costJpy: 42000, qty: 1 }], EMPTY_COST_SETTINGS);
  const d0 = await all(`SELECT price_status, recommended_price_jpy, price_decided_by, breakeven_jpy FROM ebay_listing_drafts WHERE sku='A1'`);
  check('3d.', '設定空でも DRAFT_READY・売値は空・損益分岐点は null', { o: 'DRAFT_READY', p: null, by: 'HUMAN', b: null }, {
    o: sum0.rows[0].outcome,
    p: d0[0]?.recommended_price_jpy ?? null,
    by: d0[0]?.price_decided_by,
    b: d0[0]?.breakeven_jpy ?? null,
  });

  // 4. 算数
  check('4a.', '原価42000・送料3000・手数料13.25% → 51874', 51874, breakevenJpy(42000, 3000, 0.1325));
  check('4b.', 'assessCost も同じ値（51874）', 51874, assessCost({ costJpy: 42000, costSource: 'テスト', settings: SETTINGS }).breakevenJpy);
  check('4c.', '原価5000・送料1500・手数料10% → 7223（切り上げ）', 7223, breakevenJpy(5000, 1500, 0.1));
  check('4g.', '浮動小数の境界：(1000+260)/(1-0.3)=1800.0000000000002 でも 1800（1801にならない）', 1800, breakevenJpy(1000, 260, 0.3));
  check('4d.', 'どれか1つ欠ければ null', [null, null, null], [breakevenJpy(null, 3000, 0.1), breakevenJpy(5000, null, 0.1), breakevenJpy(5000, 3000, null)]);
  check('4e.', '手数料率100%以上は例外', 'Error', throws(() => breakevenJpy(5000, 3000, 1)));
  check('4f.', '設定の検証：手数料率1.2は例外／出どころ無しも例外', ['Error', 'Error'], [
    throws(() => parseCostSettings({ feeRate: 1.2, feeRateSource: 'x' })),
    throws(() => parseCostSettings({ feeRate: 0.1 })),
  ]);

  // 5. 保存された行
  const sum1 = await runDrafts(
    [
      { sku: 'B1', title: 'Item Two', brand: null, gtin: null, costJpy: 42000, qty: 1 },
      { sku: 'B2', title: 'Item Three', brand: null, gtin: null, costJpy: 5000, qty: null },
      { sku: 'BAD', title: 'Bad Cost', brand: null, gtin: null, costJpy: NaN, qty: null },
    ],
    SETTINGS,
  );
  check('5a.', '一括の内訳（READY2・BLOCKED1・ERROR0）', { R: 2, B: 1, E: 0 }, {
    R: sum1.counts.DRAFT_READY,
    B: sum1.counts.DRAFT_BLOCKED,
    E: sum1.counts.ERROR,
  });
  const b1 = await all(`SELECT breakeven_jpy AS b FROM ebay_listing_drafts WHERE sku='B1'`);
  check('5b.', '設定ありで B1 の損益分岐点が51874として保存される', 51874, b1[0]?.b);
  const all1 = await all(`SELECT recommended_price_jpy AS p, price_decided_by AS by, market_median_jpy AS m, market_count AS c, floor_jpy AS f, publish_state AS s FROM ebay_listing_drafts`);
  check('5c.', '全行：売値 null・market/floor null・price_decided_by=HUMAN・publish_state=DRAFT_ONLY', { n: 3, ok: true }, {
    n: all1.length,
    ok: all1.every((r) => r.p === null && r.m === null && r.c === null && r.f === null && r.by === 'HUMAN' && r.s === 'DRAFT_ONLY'),
  });
  const blockedLog = await all(`SELECT sku FROM ebay_draft_price_log WHERE price_status='DRAFT_BLOCKED'`);
  check('5d.', 'DRAFT_BLOCKED の1件が価格ログに残り、下書きの行は作られない', { log: ['BAD'], row: 0 }, {
    log: blockedLog.map((r) => r.sku),
    row: (await all(`SELECT id FROM ebay_listing_drafts WHERE sku='BAD'`)).length,
  });
  const st = await all(`SELECT DISTINCT price_status AS s FROM ebay_listing_drafts`);
  check('5e.', '保存された状態に PRICED 系が無い', ['DRAFT_READY'], st.map((r) => r.s));

  // 5f. 古い形のDBに列が足される
  await run(`DROP TABLE ebay_listing_drafts`);
  await run(`CREATE TABLE ebay_listing_drafts (id TEXT PRIMARY KEY, sku TEXT NOT NULL, price_status TEXT NOT NULL, recommended_price_jpy REAL, publish_state TEXT NOT NULL DEFAULT 'DRAFT_ONLY', created_at TEXT NOT NULL)`);
  await run(`INSERT INTO ebay_listing_drafts (id, sku, price_status, recommended_price_jpy, created_at) VALUES ('old1','OLD','PRICED',9999,'2026-01-01')`);
  const mod: any = require('../lib/ebay/draft/store');
  // ensured 旗は内部状態。別モジュールとして読み直して migration を走らせる
  delete require.cache[require.resolve('../lib/ebay/draft/store')];
  const fresh: any = require('../lib/ebay/draft/store');
  await fresh.ensureDraftTables();
  const cols = (await all(`PRAGMA table_info(ebay_listing_drafts)`)).map((r: any) => r.name);
  check('5f.', '古いDBに price_decided_by / breakeven_jpy / breakeven_basis が足される・古い行は残る', { cols: [true, true, true], old: 1 }, {
    cols: ['price_decided_by', 'breakeven_jpy', 'breakeven_basis'].map((c) => cols.includes(c)),
    old: (await all(`SELECT id FROM ebay_listing_drafts WHERE id='old1'`)).length,
  });
  void mod;
  void ensureDraftTables;

  // 6. 禁止の語がdraft配下のソースに出てこない（grep試験）
  const ROOT = path.join(__dirname, '..', '..');
  const draftDir = path.join(ROOT, 'lib', 'ebay', 'draft');
  const PRICING_NAMES = ['pricing.ts', 'costFloor.ts', 'costSettings.ts', 'compliance.ts', 'marketPrice.ts', 'marketSource.ts'];
  const forbidden = ['ebay_' + 'order_items', 'ebay_' + 'orders', 'ebay_' + 'transactions', 'actual' + 'FeeRate', 'actual' + 'ShippingJpy'];
  const srcs: string[] = [];
  for (const f of fs.readdirSync(draftDir)) if (f.endsWith('.ts')) srcs.push(path.join(draftDir, f));
  srcs.push(path.join(ROOT, 'scripts', 'ebay-draft-run.ts'));
  const pricingOnly = ['ebay_' + 'listings', 'ebay_' + 'sales', 'listing' + 'Profit', "'../" + "http", "'../" + "client"];
  const hit6: string[] = [];
  for (const f of srcs) {
    const text = fs.readFileSync(f, 'utf8');
    for (const w of forbidden) if (text.includes(w)) hit6.push(`${path.basename(f)}:${w}`);
    if (PRICING_NAMES.includes(path.basename(f))) {
      for (const w of pricingOnly) if (text.includes(w)) hit6.push(`${path.basename(f)}:${w}`);
    }
  }
  check('6.', `draft配下のソース${srcs.length}本に eBay由来データの表名・取得関数の語が1つも無い`, [], hit6);

  // 6b/6c. 値付け系ファイルの import 検問（静的）。許すのは ./compliance ./costFloor ./costSettings node:* だけ
  const PRICING_FILES = ['pricing.ts', 'costFloor.ts', 'costSettings.ts', 'compliance.ts', 'marketPrice.ts', 'marketSource.ts'];
  const ALLOWED_IMPORT = /^(\.\/(compliance|costFloor|costSettings)|node:[a-z:_/]+)$/;
  const importsOf = (text: string): string[] => {
    const out: string[] = [];
    const re = /(?:import|export)\s[^;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) out.push(m[1] || m[2] || m[3] || m[4]);
    return out;
  };
  const badImports: string[] = [];
  for (const f of PRICING_FILES) {
    const text = fs.readFileSync(path.join(draftDir, f), 'utf8');
    for (const spec of importsOf(text)) if (!ALLOWED_IMPORT.test(spec)) badImports.push(`${f}:${spec}`);
  }
  check('6b.', '値付け系6本の import 先が ./compliance ./costFloor ./costSettings node:* だけ（DB・http・既存eBay系を読まない）', [], badImports);
  check('6c.', '検問自体の確認：危ない import 文を渡すと検出できる', ["../listingProfit", "../../db/client", "../http"], [
    "import '../listingProfit';",
    "import { all } from '../../db/client';",
    "const h = require('../http');",
  ].flatMap((t) => importsOf(t)));

  // 7. 残す試験：CSV・文章・カテゴリ・通信
  const csvPath = path.join(TMP_DIR, 'in.csv');
  fs.writeFileSync(csvPath, 'sku,title,brand,gtin,cost_jpy,qty\nC1,"Item, with comma",Acme,,12000,2\nC2,Plain,,,abc,\n');
  const csv = loadStockFromCsv(csvPath);
  check('7a.', 'CSV：引用符内のカンマを読める・数字でない原価は NaN', { t: 'Item, with comma', c: 12000, nan: true }, {
    t: csv[0].title,
    c: csv[0].costJpy,
    nan: Number.isNaN(csv[1].costJpy),
  });
  const longTitle = fitTitle('Word '.repeat(40));
  check('7b.', 'タイトルは80文字以内', true, longTitle.title.length <= 80);
  check('7c.', '禁止語の検出が動く', [true, false], [containsForbidden('100% authentic guaranteed'), containsForbidden('Plain item')]);

  // 8. 書き込み系は落ちる
  check('8a.', "assertWriteAllowed('PUBLISH_LISTING') が例外で落ちる", true, throws(() => assertWriteAllowed('PUBLISH_LISTING')) !== null);

  // 9. taxonomy：Sandboxでは通信ゼロ、assertZoneAllowed が先に呼ばれる
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  (globalThis as any).fetch = async () => {
    fetchCalls += 1;
    throw new Error('テスト中に通信が呼ばれた');
  };
  try {
    process.env.EBAY_ENV = 'SANDBOX';
    const t1 = await suggestCategory('Item Three');
    check('9a.', 'Sandbox → NOT_QUERIED・通信0回', { s: 'NOT_QUERIED', r: 'Sandboxでは公式に非対応', f: 0 }, {
      s: t1.status,
      r: t1.status === 'NOT_QUERIED' ? t1.reason : null,
      f: fetchCalls,
    });
    // 台帳を一時的に止めると、Sandboxの判定より先に例外で止まる＝assertZoneAllowedが先
    await run(`UPDATE legal_gates SET status='BLOCKED' WHERE gate_key='EBAY_SELL_OWN_LISTING_READ'`);
    let zoneErr = '';
    try {
      await suggestCategory('Item Three');
    } catch (e: any) {
      zoneErr = e?.name || 'other';
    }
    await run(`UPDATE legal_gates SET status='ALLOWED' WHERE gate_key='EBAY_SELL_OWN_LISTING_READ'`);
    check('9b.', '台帳が止まっていれば assertZoneAllowed が先に例外・通信0回', { e: 'EbayZoneBlockedError', f: 0 }, {
      e: zoneErr,
      f: fetchCalls,
    });
    process.env.EBAY_ENV = 'PRODUCTION';
    const t3 = await suggestCategory('Item Three');
    check('9c.', '本番でも鍵無し(OFFLINE) → NOT_QUERIED・通信0回', { s: 'NOT_QUERIED', f: 0 }, { s: t3.status, f: fetchCalls });
  } finally {
    process.env.EBAY_ENV = 'SANDBOX';
    (globalThis as any).fetch = realFetch;
  }

  // 8b. 書き込み通信が0のまま
  check('8b.', 'hasWriteCalls() がテスト全体を通して false', false, hasWriteCalls());

  // 8c. ソースを読み、書き込みに使える道が無いこと（ebayGet だけは許す）
  // ★__dirname 基準（.verify-draft/scripts の2つ上＝プロジェクトの根）。どこから実行しても同じファイルを読む
  const targets: string[] = [];
  for (const f of fs.readdirSync(draftDir)) {
    if (f.endsWith('.ts')) targets.push(path.join(draftDir, f));
  }
  targets.push(path.join(ROOT, 'scripts', 'ebay-draft-run.ts'));
  const banned: [string, RegExp][] = [
    ['fetch(', /fetch\s*\(/],
    ['method:', /method\s*:/],
    ['axios', /axios/],
    ['http.request', /http\.request/],
    ['https.request', /https\.request/],
    ['XMLHttpRequest', /XMLHttpRequest/],
    ['got(', /\bgot\s*\(/],
    ['node-fetch', /node-fetch/],
    ['ebayAuthPost', /ebayAuthPost/],
    ['ebayReadJobPost', /ebayReadJobPost/],
    ['ebayGetBinary', /ebayGetBinary/],
  ];
  const hits: string[] = [];
  for (const f of targets) {
    const text = fs.readFileSync(f, 'utf8');
    for (const [name, re] of banned) if (re.test(text)) hits.push(`${path.basename(f)}:${name}`);
  }
  check('8c.', `ソース${targets.length}本に通信・書き込みの道（fetch/method/axios/http.request/XMLHttpRequest/got/node-fetch/ebayAuthPost/ebayReadJobPost/ebayGetBinary）が無い`, [], hits);

  console.log('\n===== eBay出品下書き 自己検査 =====');
  console.log(rowsOut.join('\n'));
  console.log(`\n結果: ${rowsOut.length - fails.length} / ${rowsOut.length} 件OK`);
}

main()
  .then(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    if (fails.length) {
      console.log(`★不合格: ${fails.join(' / ')}`);
      process.exit(1);
    }
    console.log('全件OK');
  })
  .catch((e) => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    console.error('テスト実行中に例外:', e);
    process.exit(1);
  });
