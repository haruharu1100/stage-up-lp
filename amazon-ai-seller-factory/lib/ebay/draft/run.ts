/**
 * 在庫 → 下書き 一括作成（RUN）
 * ===================================================================
 * 1件ずつ「損益分岐点 → カテゴリ照会 → 文章 → 保存」を行います。売値は出しません（人が決める）。
 * 1件が失敗しても全体は止めず、その1件を理由つきで記録して次へ進みます。
 *
 * ★eBayへの出品・価格変更・在庫更新は一切しません。下書きを手元のDBに残すだけです。
 */

import fs from 'node:fs';
import { all } from '../../db/client';
import { assessCost, type DraftStatus } from './pricing';
import { loadCostSettings, type CostSettings } from './costSettings';
import { suggestCategory } from './taxonomy';
import { draftText } from './text';
import { saveDraft, logDraftError } from './store';

export interface StockItem {
  sku: string;
  title: string;
  brand: string | null;
  gtin: string | null;
  costJpy: number;
  qty: number | null;
}

export interface RunRowResult {
  sku: string;
  title: string;
  outcome: DraftStatus | 'ERROR';
  /** 損益分岐点。null＝設定が足りず出せない。売値ではない */
  breakevenJpy: number | null;
  reason: string;
  draftId: string | null;
  textMode: 'AI' | 'RULE' | null;
  categoryNote: string;
}

export interface RunSummary {
  total: number;
  counts: Record<DraftStatus | 'ERROR', number>;
  rows: RunRowResult[];
}

/** DBの products から在庫を読む */
export async function loadStockFromDb(): Promise<StockItem[]> {
  const rows = await all(
    `SELECT id, title, brand, gtin, supplier_price_jpy FROM products
      WHERE title IS NOT NULL AND TRIM(title) != ''`,
  );
  return rows.map((r) => ({
    sku: String(r.id),
    title: String(r.title),
    brand: r.brand ?? null,
    gtin: r.gtin ?? null,
    costJpy: Number(r.supplier_price_jpy),
    qty: null,
  }));
}

/** 引用符つきを扱える最小のCSV分解（1行分） */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** CSV（列: sku,title,brand,gtin,cost_jpy,qty）から在庫を読む */
export function loadStockFromCsv(path: string): StockItem[] {
  const text = fs.readFileSync(path, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return [];
  const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idx = (n: string) => head.indexOf(n);
  const need = ['sku', 'title', 'cost_jpy'];
  for (const n of need) {
    if (idx(n) < 0) throw new Error(`CSVに必須の列「${n}」がありません（列: sku,title,brand,gtin,cost_jpy,qty）`);
  }
  return lines.slice(1).map((l) => {
    const c = splitCsvLine(l);
    const g = (n: string) => (idx(n) >= 0 ? c[idx(n)] || '' : '');
    return {
      sku: g('sku'),
      title: g('title'),
      brand: g('brand') || null,
      gtin: g('gtin') || null,
      costJpy: g('cost_jpy') === '' ? NaN : Number(g('cost_jpy')),
      qty: g('qty') === '' ? null : Number(g('qty')),
    };
  });
}

/** 在庫の一覧から下書きを作る。売値は常に空（人が決める） */
export async function runDrafts(
  items: StockItem[],
  settings: CostSettings = loadCostSettings(),
): Promise<RunSummary> {
  const counts: RunSummary['counts'] = { DRAFT_READY: 0, DRAFT_BLOCKED: 0, ERROR: 0 };
  const rows: RunRowResult[] = [];

  for (const it of items) {
    try {
      const blockReason = !it.sku || !it.title
        ? 'sku か title が空です'
        : !Number.isFinite(it.costJpy) || it.costJpy <= 0
          ? '仕入原価が数字として読めない（または0以下）ため、下書きを作れません'
          : null;
      if (blockReason) {
        counts.DRAFT_BLOCKED += 1;
        await logDraftError(it.sku, blockReason, 'DRAFT_BLOCKED');
        rows.push({
          sku: it.sku,
          title: it.title,
          outcome: 'DRAFT_BLOCKED',
          breakevenJpy: null,
          reason: blockReason,
          draftId: null,
          textMode: null,
          categoryNote: '',
        });
        continue;
      }
      const assessment = assessCost({ costJpy: it.costJpy, costSource: '在庫表の仕入原価', settings });
      const cat = await suggestCategory(it.title);
      const text = await draftText({ title: it.title, brand: it.brand, qty: it.qty });
      const categoryNote =
        cat.status === 'QUERIED' ? `${cat.categoryId}（${cat.categoryName}）` : `未照会：${cat.reason}`;

      const draftId = await saveDraft({
        sku: it.sku,
        title: text.title,
        description: text.description,
        categoryId: cat.status === 'QUERIED' ? cat.categoryId : null,
        categorySource: cat.status === 'QUERIED' ? 'TAXONOMY_API' : `NOT_QUERIED: ${cat.reason}`,
        status: 'DRAFT_READY',
        assessment,
        textMode: text.mode,
        textTruncated: text.truncated,
        textDroppedWords: text.droppedWords,
        textFallbackReason: text.fallbackReason,
      });
      counts.DRAFT_READY += 1;
      rows.push({
        sku: it.sku,
        title: text.title,
        outcome: 'DRAFT_READY',
        breakevenJpy: assessment.breakevenJpy,
        reason: assessment.basis,
        draftId,
        textMode: text.mode,
        categoryNote,
      });
    } catch (e: any) {
      counts.ERROR += 1;
      try {
        await logDraftError(it.sku, String(e?.message || e));
      } catch {
        // 記録にも失敗しても、全体は止めない（結果の表には理由が残る）
      }
      rows.push({
        sku: it.sku,
        title: it.title,
        outcome: 'ERROR',
        breakevenJpy: null,
        reason: String(e?.message || e),
        draftId: null,
        textMode: null,
        categoryNote: '',
      });
    }
  }
  return { total: items.length, counts, rows };
}
