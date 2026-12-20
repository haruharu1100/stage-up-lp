/**
 * 損益分岐点（COST FLOOR）
 * ===================================================================
 * 「これ以下の値段で売ると赤字になる金額」を出します。売値の提案ではありません。
 *   breakeven = ceil( (仕入原価 + 送料) / (1 − 手数料率) )
 * どれか1つでも欠けたら null（出さない）。仮の値では埋めません。
 */

/** 浮動小数の誤差で1円ずれないよう、ごく小さい値を引いてから切り上げる */
function ceilYen(n: number): number {
  return Math.ceil(n - 1e-9);
}

export function breakevenJpy(
  costJpy: number | null,
  shippingJpy: number | null,
  feeRate: number | null,
): number | null {
  if (costJpy === null || shippingJpy === null || feeRate === null) return null;
  if (![costJpy, shippingJpy, feeRate].every((n) => Number.isFinite(n))) return null;
  if (costJpy <= 0 || shippingJpy < 0 || feeRate < 0) return null;
  if (feeRate >= 1) throw new Error(`手数料率が${feeRate}（100%以上）という異常な値です。計算を止めます。`);
  return ceilYen((costJpy + shippingJpy) / (1 - feeRate));
}
