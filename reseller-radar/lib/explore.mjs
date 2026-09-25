// =====================================================================
// 探索候補URLの生成（セール/特価/在庫処分/アウトレット/型落ち等）。
//
// 方針（ユーザー指示に準拠）:
//   - 「安く買える一覧ページ」を優先仕入れ先ごとに作る。
//   - 無制限自動追加はしない → cap で件数を制限し、priority を付ける。
//   - 中古・ジャンクは除外（フリマ/オークションは priority 最低。完全停止はしない）。
//   - ジャンル固定はしない → 実データで利益が出たブランド/ジャンルを seed に使えるようにする。
// =====================================================================

// セール系の修飾語（新品の値下げ在庫を狙う）。中古/ジャンクは含めない。
export const SALE_MODIFIERS = Object.freeze([
  "アウトレット",
  "型落ち",
  "訳あり 新品",
  "在庫処分",
  "セール",
  "数量限定",
  "まとめ買い",
]);

// 優先仕入れ先。priority が小さいほど先に探索する（検索枠を厚く配る）。
//   build(keyword) は「新品のみ・安い順」を狙ったURLを返す。
export const PRIORITY_SUPPLIERS = Object.freeze([
  {
    name: "Yahoo!ショッピング",
    priority: 1, // JAN(HIGH)取得率が最も高い＝AUTO化しやすい
    // 新品のみ(used=0)＋安い順(price)
    build: (kw) => `https://shopping.yahoo.co.jp/search?p=${encodeURIComponent(kw)}&used=0&sort=%2Bprice`,
  },
  {
    name: "楽天市場（検索・セール）",
    priority: 2,
    // 新品のみ(used=0)＋価格が安い順(sid... 楽天は sf=... 使用可)。安全にkeywordのみ＋used=0。
    build: (kw) => `https://search.rakuten.co.jp/search/mall/${encodeURIComponent(kw)}/?used=0`,
  },
  {
    name: "セブンネットショッピング",
    priority: 3,
    build: (kw) => `https://7net.omni7.jp/search/?keyword=${encodeURIComponent(kw)}`,
  },
  {
    name: "ヨドバシ.com",
    priority: 3,
    build: (kw) => `https://www.yodobashi.com/?word=${encodeURIComponent(kw)}`,
  },
  {
    name: "エディオン",
    priority: 4,
    build: (kw) => `https://www.edion.com/item_list.html?keyword=${encodeURIComponent(kw)}`,
  },
  {
    name: "ケーズデンキ",
    priority: 4,
    build: (kw) => `https://www.ksdenki.com/shop/goods/search.aspx?search=x&keyword=${encodeURIComponent(kw)}`,
  },
]);

// フリマ/オークション（中古が主。新品もあるが priority 最低で少量だけ）。
export const LOW_PRIORITY_SUPPLIERS = Object.freeze([
  {
    name: "ヤフオク！（新品・未使用のみ）",
    priority: 8,
    build: (kw) => `https://auctions.yahoo.co.jp/search/search?p=${encodeURIComponent(kw)}&istatus=1`, // istatus=1=新品
  },
  {
    name: "メルカリ（新品・未使用のみ）",
    priority: 9,
    build: (kw) =>
      `https://jp.mercari.com/search?keyword=${encodeURIComponent(kw)}&status=on_sale&item_condition_id=1`,
  },
]);

// 実データで利益/一致が出やすいブランド seed（既存タスク由来。ジャンル固定ではなく“起点”）。
// ここは供給側で自由に差し替え可能。空でも SALE_MODIFIERS 単独では生成しない（漠然としすぎるため）。
export const SEED_BRANDS = Object.freeze([
  "タニタ",
  "オムロン",
  "ブラウン シェーバー",
  "フィリップス シェーバー",
  "パナソニック 電池",
  "象印",
  "タイガー魔法瓶",
  "サーモス",
  "アイリスオーヤマ",
  "山善",
]);

// 中古・ジャンクを示す語（keyword に混ぜない）。
const USED_WORDS = /中古|ジャンク|used|美品|良品|訳あり品(?!新品)|傷/i;

/**
 * セール探索候補URLを生成する。
 * @param {object} opts
 *   - brands       起点ブランド配列（省略時 SEED_BRANDS）
 *   - modifiers    セール修飾語配列（省略時 SALE_MODIFIERS の一部）
 *   - includeLowPriority  フリマ/オークションも少量含めるか（既定 false）
 *   - cap          生成上限件数（無制限自動追加を防ぐ。既定 60）
 * @returns {Array<{url,supplierName,kind,discoveredFrom,priority}>}
 */
export function buildSaleCandidates(opts = {}) {
  const brands = (opts.brands && opts.brands.length ? opts.brands : SEED_BRANDS).filter(Boolean);
  // 修飾語は絞る（多すぎるとKeepa/取得コストが膨らむ）。既定は代表4種。
  const modifiers = opts.modifiers && opts.modifiers.length
    ? opts.modifiers
    : ["アウトレット", "型落ち", "在庫処分", "セール"];
  const cap = opts.cap ?? 60;
  const suppliers = opts.includeLowPriority
    ? [...PRIORITY_SUPPLIERS, ...LOW_PRIORITY_SUPPLIERS]
    : [...PRIORITY_SUPPLIERS];

  const out = [];
  const seen = new Set();
  // ブランド優先で回す（1ブランドにつき全仕入れ先×修飾語）。cap で頭打ち。
  outer: for (const brand of brands) {
    if (USED_WORDS.test(brand)) continue; // 中古語を含む起点は除外
    for (const mod of modifiers) {
      const kw = `${brand} ${mod}`.trim();
      if (USED_WORDS.test(kw)) continue;
      for (const sup of suppliers) {
        const url = sup.build(kw);
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({
          url,
          supplierName: sup.name,
          kind: "sale",
          discoveredFrom: `seed:${brand}/${mod}`,
          priority: sup.priority,
        });
        if (out.length >= cap) break outer;
      }
    }
  }
  // priority 昇順（=良い仕入れ先が先頭）に並べて返す。
  return out.sort((a, b) => a.priority - b.priority);
}
