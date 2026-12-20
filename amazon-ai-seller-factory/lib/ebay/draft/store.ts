/**
 * 下書きの保存（DRAFT STORE）
 * ===================================================================
 * ★このファイルは「手元のDBに下書きを書く」だけです。
 *   eBayへ出品・価格変更・在庫更新を送る関数は1つもありません。
 *
 * ★売値は人が決めます。recommended_price_jpy と market_* の列は、
 *   古いDBとの互換のため消さずに残しますが、常に null です。
 *   price_decided_by は 'HUMAN' 固定。損益分岐点は breakeven_jpy に入ります。
 *
 * ★表は自分で作ります（CREATE TABLE IF NOT EXISTS）。既存の古いDBには、
 *   足りない列だけ ALTER TABLE ADD COLUMN で足します。
 * ★publish_state は 'DRAFT_ONLY' 固定。
 */

import { insert, newId, nowIso, one, run, all } from '../../db/client';
import type { CostAssessment, DraftStatus } from './pricing';

export const DRAFT_ONLY = 'DRAFT_ONLY' as const;
export const PRICE_DECIDED_BY = 'HUMAN' as const;

let ensured = false;

/** 後から足した列（古いDBに無ければ足す） */
const ADDED_COLUMNS: [string, string][] = [
  ['price_decided_by', `TEXT NOT NULL DEFAULT 'HUMAN'`],
  ['breakeven_jpy', 'REAL'],
  ['breakeven_basis', 'TEXT'],
];

export async function ensureDraftTables(): Promise<void> {
  if (ensured) return;
  await run(
    `CREATE TABLE IF NOT EXISTS ebay_listing_drafts (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL,
      title TEXT,
      description TEXT,
      category_id TEXT,
      category_source TEXT,
      price_status TEXT NOT NULL,
      recommended_price_jpy REAL,
      currency TEXT,
      floor_jpy REAL,
      market_median_jpy REAL,
      market_count INTEGER,
      market_source TEXT,
      text_mode TEXT,
      breakdown_json TEXT,
      publish_state TEXT NOT NULL DEFAULT 'DRAFT_ONLY' CHECK (publish_state = 'DRAFT_ONLY'),
      text_truncated INTEGER,
      text_dropped_words TEXT,
      text_fallback_reason TEXT,
      price_decided_by TEXT NOT NULL DEFAULT 'HUMAN',
      breakeven_jpy REAL,
      breakeven_basis TEXT,
      created_at TEXT NOT NULL
    )`,
  );
  await run(
    `CREATE TABLE IF NOT EXISTS ebay_draft_price_log (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      price_status TEXT NOT NULL,
      reason TEXT,
      breakdown_json TEXT
    )`,
  );
  // 古いDBに足りない列だけ足す
  const have = new Set((await all(`PRAGMA table_info(ebay_listing_drafts)`)).map((r: any) => String(r.name)));
  for (const [name, def] of ADDED_COLUMNS) {
    if (!have.has(name)) await run(`ALTER TABLE ebay_listing_drafts ADD COLUMN ${name} ${def}`);
  }
  await run(`CREATE INDEX IF NOT EXISTS idx_ebay_drafts_sku ON ebay_listing_drafts(sku, created_at)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_ebay_draft_log_draft ON ebay_draft_price_log(draft_id)`);
  await warnIfOldTableShape();
  ensured = true;
}

/** 古い作りの表の警告（止めはしない）。CREATE TABLE IF NOT EXISTS は CHECK 制約を付け直さないため */
async function warnIfOldTableShape(): Promise<void> {
  const row = await one(`SELECT sql FROM sqlite_master WHERE type='table' AND name='ebay_listing_drafts'`);
  const sql = String(row?.sql || '');
  if (!/CHECK/i.test(sql)) {
    console.warn(
      '【注意】この手元のDBは古い作りで、DBの側では公開状態を縛れていません。' +
        'コードの側では DRAFT_ONLY 以外を入れないので出品はされません。' +
        '縛りたい場合は説明書の「戻し方」の手順で表を作り直してください。',
    );
  }
}

export interface DraftToSave {
  sku: string;
  title: string;
  description: string;
  categoryId: string | null;
  categorySource: string;
  status: DraftStatus;
  assessment: CostAssessment;
  textMode: 'AI' | 'RULE';
  textTruncated: boolean;
  textDroppedWords: string[];
  textFallbackReason: string | null;
}

/** 下書きを1件保存し、費用見積りも記録する。返り値は下書きのID。売値は常に空 */
export async function saveDraft(d: DraftToSave): Promise<string> {
  await ensureDraftTables();
  const id = newId('edrf');
  const at = nowIso();
  const breakdownJson = JSON.stringify(d.assessment.breakdown);
  await insert('ebay_listing_drafts', {
    id,
    sku: d.sku,
    title: d.title,
    description: d.description,
    category_id: d.categoryId,
    category_source: d.categorySource,
    price_status: d.status,
    recommended_price_jpy: null,
    currency: 'JPY',
    floor_jpy: null,
    market_median_jpy: null,
    market_count: null,
    market_source: null,
    text_mode: d.textMode,
    text_truncated: d.textTruncated ? 1 : 0,
    text_dropped_words: JSON.stringify(d.textDroppedWords),
    text_fallback_reason: d.textFallbackReason,
    breakdown_json: breakdownJson,
    publish_state: DRAFT_ONLY,
    price_decided_by: PRICE_DECIDED_BY,
    breakeven_jpy: d.assessment.breakevenJpy,
    breakeven_basis: d.assessment.basis,
    created_at: at,
  });
  await insert('ebay_draft_price_log', {
    id: newId('edpl'),
    draft_id: id,
    sku: d.sku,
    decided_at: at,
    price_status: d.status,
    reason: d.assessment.basis,
    breakdown_json: breakdownJson,
  });
  return id;
}

/** 保存済みの下書きを読む（確認用） */
export async function listDrafts(limit = 50) {
  await ensureDraftTables();
  return all(`SELECT * FROM ebay_listing_drafts ORDER BY created_at DESC LIMIT ?`, [limit]);
}

/** 1件が下書きにできなかった／失敗したことを価格ログに1行残す（draft_id は 'ERROR' 固定） */
export async function logDraftError(sku: string, reason: string, status: string = 'ERROR'): Promise<void> {
  await ensureDraftTables();
  await insert('ebay_draft_price_log', {
    id: newId('edpl'),
    draft_id: 'ERROR',
    sku: sku || '(sku空)',
    decided_at: nowIso(),
    price_status: status,
    reason,
    breakdown_json: null,
  });
}
