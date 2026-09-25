// =====================================================================
// 同一ASINの重複候補から「最も安い仕入れ値」を残すための純粋関数。
// ---------------------------------------------------------------------
// 【背景・不具合】従来は seenAsin（Set）で「先に見つけたASIN」を残し、後から
//   現れた別店舗の“より安い”オファーを問答無用で捨てていた。これは仕様書Ver3.0
//   §7・§14（同ASINで店舗A=8,000円・後続B=6,000円→Bを捨てない）に反する。
//   全消し→再挿入の蓄積方式では「最後に入った行」が残るだけで、安い順は保証されない。
//
// 【方針（Phase1・最小修正）】商品(ASIN)単位で「これまでに見た最安の仕入れ値」を
//   保持し、それ以上（=安くない）候補はスキップ、安い候補だけを採用して置き換える。
//   店舗オファーの完全分離（source_offers テーブル）はPhase3で行うが、まずは
//   「安い店舗を取り逃がさない」という結果面の正しさをここで担保する。
// =====================================================================

/**
 * 既存の最安仕入れ値に対して、新しい候補が「安くない」＝重複としてスキップしてよいか。
 * @param {number|null|undefined} existingBuyPrice これまでの最安仕入れ値（無ければ null）
 * @param {number|null|undefined} newBuyPrice      新しい候補の仕入れ値
 * @returns {boolean} true=スキップ（既存を残す） / false=採用（置き換える）
 */
export function shouldSkipAsDuplicate(existingBuyPrice, newBuyPrice) {
  const prev = toPrice(existingBuyPrice);
  const next = toPrice(newBuyPrice);
  if (prev == null) return false; // 既存が無い → 必ず処理する（初出）
  if (next == null) return true; // 新候補の価格が不明 → 既存（価格あり）を優先
  return next >= prev; // 既存以上に高い/同額 → スキップ。安いときだけ採用。
}

/**
 * 2つの仕入れ値のうち安い方を返す（null は「価格なし」として弱く扱う）。
 */
export function cheaperBuyPrice(a, b) {
  const x = toPrice(a);
  const y = toPrice(b);
  if (x == null) return y;
  if (y == null) return x;
  return x <= y ? x : y;
}

function toPrice(v) {
  if (v == null) return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}
