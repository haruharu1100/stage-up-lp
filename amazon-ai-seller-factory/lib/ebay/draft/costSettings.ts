/**
 * 費用の設定（COST SETTINGS）
 * ===================================================================
 * 手数料率・既定の送料を、人が書いた設定ファイルから読みます。
 *   場所: config/ebay-cost-settings.json（既定は全部 null）
 * ★null＝「不明」。推測や仮の率で埋めません。
 * ★ここに入れる数字は、人が自分で決めた／自分で調べた物だけ。
 *   eBayのAPIから取ったデータを写して入れないでください（規約上の理由は compliance.ts）。
 */

import fs from 'node:fs';
import path from 'node:path';

export interface CostSettings {
  /** 手数料率（0以上1未満）。null＝不明 */
  feeRate: number | null;
  feeRateSource: string | null;
  /** 既定の送料（円）。null＝不明 */
  defaultShippingJpy: number | null;
  shippingSource: string | null;
}

export const EMPTY_COST_SETTINGS: CostSettings = {
  feeRate: null,
  feeRateSource: null,
  defaultShippingJpy: null,
  shippingSource: null,
};

/** package.json のある所（プロジェクトの根）を、このファイルから上へたどって探す */
function projectRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

export function defaultSettingsPath(): string {
  return path.join(projectRoot(), 'config', 'ebay-cost-settings.json');
}

/** 設定の検証。壊れた値は黙って直さず例外にする */
export function parseCostSettings(raw: any): CostSettings {
  const num = (v: unknown, name: string): number | null => {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`設定の${name}が数字ではありません`);
    return v;
  };
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const feeRate = num(raw?.feeRate, 'feeRate');
  const ship = num(raw?.defaultShippingJpy, 'defaultShippingJpy');
  if (feeRate !== null && (feeRate < 0 || feeRate >= 1)) {
    throw new Error(`設定の手数料率${feeRate}は0以上1未満でなければなりません`);
  }
  if (ship !== null && ship < 0) throw new Error(`設定の送料${ship}は0以上でなければなりません`);
  const feeRateSource = str(raw?.feeRateSource);
  const shippingSource = str(raw?.shippingSource);
  if (feeRate !== null && !feeRateSource) throw new Error('手数料率を入れる時は、出どころ（feeRateSource）も書いてください');
  if (ship !== null && !shippingSource) throw new Error('送料を入れる時は、出どころ（shippingSource）も書いてください');
  return { feeRate, feeRateSource, defaultShippingJpy: ship, shippingSource };
}

/** 設定ファイルを読む。ファイルが無ければ全部不明（null）として扱う */
export function loadCostSettings(file: string = defaultSettingsPath()): CostSettings {
  if (!fs.existsSync(file)) return { ...EMPTY_COST_SETTINGS };
  return parseCostSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
}
