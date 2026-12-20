/**
 * 費用の見積り（旧：値付け）
 * ===================================================================
 * ★このファイルは売値を一切出しません（2026-12-21 作り替え）。
 *   理由: eBay の API License Agreement は、eBay Content（eBayから取得したデータ）を使って
 *   eBayに出す品物の値段を提案・モデル化することを、書面許諾なしでは禁じています。
 *   以前の実装は自社の過去実売（eBay経由で取得した注文明細）の中央値で売値を決めており、これに当たります。
 *   出典: https://developer.ebay.com/join/api-license-agreement
 *
 * ★今やること
 *   自社の仕入原価＋人が設定に入れた送料・手数料率だけで「損益分岐点」を出す。
 *   売値は人が決める。eBay由来のデータは入れない（compliance.ts が機械で止める）。
 */

import { assertOwnDataOnly, type TaggedSource } from './compliance';
import { breakevenJpy } from './costFloor';
import type { CostSettings } from './costSettings';

/** 下書きの状態。売値を出す概念（PRICED等）は廃止 */
export type DraftStatus = 'DRAFT_READY' | 'DRAFT_BLOCKED';

export interface CostBreakdown {
  costJpy: number;
  costSource: string;
  shippingJpy: number | null;
  shippingSource: string;
  feeRate: number | null;
  feeSource: string;
  breakevenJpy: number | null;
}

export interface CostAssessment {
  /** 損益分岐点。null＝設定が足りないので出せない */
  breakevenJpy: number | null;
  /** 根拠の説明（人が読む） */
  basis: string;
  /** 設定が足りなくて不明の項目 */
  missing: string[];
  breakdown: CostBreakdown;
}

export interface CostInput {
  /** 仕入原価（円） */
  costJpy: number;
  /** 原価の出どころ（例：「在庫表の仕入原価」） */
  costSource: string;
  settings: CostSettings;
  /** 追加で値付けに渡すデータ源（札付き）。EBAY が入っていれば止まる */
  extraSources?: TaggedSource[];
}

export function assessCost(input: CostInput): CostAssessment {
  const s = input.settings;
  const sources: TaggedSource[] = [
    { label: '仕入原価', origin: 'OWN' },
    { label: '送料（人が設定に入れた値）', origin: 'OWN' },
    { label: '手数料率（人が設定に入れた値）', origin: 'OWN' },
    ...(input.extraSources || []),
  ];
  assertOwnDataOnly(sources);

  const missing: string[] = [];
  if (s.feeRate === null) missing.push('手数料率');
  if (s.defaultShippingJpy === null) missing.push('送料');

  const be = breakevenJpy(input.costJpy, s.defaultShippingJpy, s.feeRate);
  const basis =
    be === null
      ? `設定が足りないため損益分岐点を出していません（不明: ${missing.join('・')}）。仮の値では埋めません。`
      : `(原価${input.costJpy}円 + 送料${s.defaultShippingJpy}円) ÷ (1 − 手数料率${s.feeRate}) を切り上げ。` +
        `出どころ: 原価=${input.costSource}／送料=${s.shippingSource}／手数料率=${s.feeRateSource}`;
  return {
    breakevenJpy: be,
    basis,
    missing,
    breakdown: {
      costJpy: input.costJpy,
      costSource: input.costSource,
      shippingJpy: s.defaultShippingJpy,
      shippingSource: s.shippingSource ?? '設定なし（不明）',
      feeRate: s.feeRate,
      feeSource: s.feeRateSource ?? '設定なし（不明）',
      breakevenJpy: be,
    },
  };
}

/** 廃止。売値の提案は規約上できないため、呼ばれたら必ず止まる */
export function decidePrice(..._args: unknown[]): never {
  throw new Error(
    'decidePrice は廃止しました。eBay Content を使った値付けは、eBay API License Agreement で書面許諾なしでは禁止です。売値は人が決めます。',
  );
}
