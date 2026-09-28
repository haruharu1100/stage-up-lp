// 商品そのものではない出品（全経路で照合の前に外す・2026-09-28）
//   実例: 「まごころ長期修理保証…専用加入料」（楽天・型番一致）、「ダイソン掃除機 修理 依頼 … 修理料金」（Yahoo!・JAN一致で条件付き候補に保存されていた）
//   「メーカー保証1年」のような保証の表記だけでは外さない。「パンク修理キット」等の商品も外さない。
export const SERVICE_LISTING_RE = /長期修理保証|延長保証|修理保証|保証[^。]{0,10}加入|加入料|専用加入|修理(?:依頼|料金|窓口|受付|サービス|代金|代行|のご依頼)|点検サービス|クリーニングサービス|設置工事|取付工事|工事費|リサイクル料|下取り|引取り|回収料|サービス料|本体別売|本体なし|本体は含まれ/;
// 商品種別（カテゴリ）で見るサービス出品（2026-09-28 公式APIの実データで確認）
//   Yahoo!: 47906「修理全般」（ダイソン掃除機の修理依頼がJAN一致で入っていた）／カテゴリ名に「修理」「リフォーム」「サービス」「保証」
//   楽天: 550695（「まごころ長期修理保証…専用加入料」の検索結果10件すべてがこのカテゴリ。名前はジャンルAPIが応答せず未取得）
export const SERVICE_GENRE_IDS = { yahoo: new Set(["47906"]), rakuten: new Set(["550695"]) };
export const SERVICE_GENRE_NAME_RE = /修理|リフォーム|サービス|保証|工事|点検|クリーニング|レンタル/;
// item: { name, source, genreId, genreName }。名前だけ渡しても使える
export function isServiceListing(nameOrItem, item = null) {
  const it = typeof nameOrItem === "object" && nameOrItem ? nameOrItem : { ...(item || {}), name: nameOrItem };
  if (SERVICE_LISTING_RE.test(String(it.name || ""))) return true;
  const g = it.genreId != null ? String(it.genreId) : null;
  if (g && it.source === "yahoo_api" && SERVICE_GENRE_IDS.yahoo.has(g)) return true;
  if (g && it.source === "rakuten_api" && SERVICE_GENRE_IDS.rakuten.has(g)) return true;
  if (it.source === "yahoo_api" && it.genreName && SERVICE_GENRE_NAME_RE.test(it.genreName)) return true;
  return false;
}
