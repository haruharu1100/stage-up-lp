/**
 * 【廃止済み】商品ごとの海外相場
 * ===================================================================
 * 2026-12-21 に廃止しました。中の計算は全部消してあります。
 *
 * ★理由
 *   以前は、自社の過去実売（eBayの注文取得APIで得た明細）の中央値を「相場」として売値の根拠にしていました。
 *   これは eBay Content（eBayに保存されeBayから取得したデータ）を使って、eBayに出す品物の値段を
 *   提案・モデル化することに当たります。eBay API License Agreement の RESTRICTED ACTIVITIES で、
 *   書面許諾がなければ禁止されています。
 *   出典: https://developer.ebay.com/join/api-license-agreement （2026-12-21 確認）
 *
 * ★戻し方
 *   復活させるには eBay の書面許諾が先に要ります。許諾なしにこの関数を作り直さないでください。
 *   売値は人が決めます。
 */

/** 呼ばれたら必ず止まる。廃止の証明（試験で確認する） */
export function marketPriceFor(..._args: unknown[]): never {
  throw new Error(
    'marketPriceFor は廃止しました。eBay由来のデータで値段を提案・モデル化することは、eBay API License Agreement で書面許諾なしでは禁止です。',
  );
}
