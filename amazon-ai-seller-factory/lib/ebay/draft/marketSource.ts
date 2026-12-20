/**
 * 【廃止済み】相場データ源の台帳
 * ===================================================================
 * 2026-12-21 に廃止しました。値付けに相場は使いません。
 * 以前あった MARKET_SOURCES と availableMarketSources() は消してあります。
 * ここには「3つの源がなぜ使えないか」だけを残します。
 *
 * 出典: https://developer.ebay.com/join/api-license-agreement （2026-12-21 確認）
 */

export const PRICING_USES_MARKET_DATA = false as const;

export const WHY_MARKET_SOURCES_UNUSABLE: Readonly<Record<'MARKETPLACE_INSIGHTS' | 'BROWSE' | 'OWN_SALES', string>> = {
  MARKETPLACE_INSIGHTS:
    'Restricted API（市場動向・販売数量を返すAPI）。選ばれた開発者にだけ付与され、値付けツールへの利用は Section 8.5 で別途の書面許諾が必要。',
  BROWSE: '他社の出品価格との比較にあたり、eBay Content を値付けに使うことになる。書面許諾なしでは不可。',
  OWN_SALES:
    '自社の過去実売であっても、eBayのAPIから取得した明細は eBay Content（eBayに保存されeBayから取得したデータ）。値付けに使うと禁止行為に当たる。',
};
