// =====================================================================
// 取扱いに免許・資格が必要な商品の除外（2026-09-28 本人指定）
//   当社は医薬品・医療機器・酒類・たばこ等の販売に必要な許可・届出を持っていない前提（持っていると確認できたものは settings で外せる）。
//   ・確実に該当 → 探索対象から除外（EXCLUDED）
//   ・判定が曖昧（家庭用でも管理医療機器になりうる商品など）→ 利益商品として表示せず「確認待ち」（MANUAL_REVIEW）
//   食品・飲料は lib/category-filter.mjs で別に除外済み。
// =====================================================================
const STRONG_NAME = [
  [/第[123一二三]類医薬品|指定第2類医薬品|要指導医薬品|医療用医薬品|処方箋/, "医薬品（医薬品販売業の許可が必要）"],
  [/高度管理医療機器|管理医療機器|医療機器認証|医療機器承認|医療機器届出番号|医療機器認証番号/, "医療機器（販売業の許可・届出が必要）"],
  [/コンタクトレンズ|カラコン|カラーコンタクト/, "コンタクトレンズ（高度管理医療機器）"],
  [/補聴器/, "補聴器（管理医療機器）"],
  [/動物用医薬品|動物用医療機器/, "動物用医薬品・医療機器"],
  [/(?:^|[^電])たばこ|タバコ(?!ケース)|葉巻|ニコチン/, "たばこ（小売販売業の許可が必要）"],
  [/毒物|劇物/, "毒物劇物（販売業の登録が必要）"],
  [/農薬登録|農林水産省登録第/, "農薬（販売の届出が必要）"],
];
const AMBIGUOUS_NAME = [
  [/血圧計|体温計|婦人体温計|低周波治療器|電位治療器|家庭用マッサージ器|温熱治療器|磁気治療器|吸入器|ネブライザー|パルスオキシメーター|血糖|心電計/, "医療機器に当たる可能性（家庭用でも管理医療機器が多い）"],
  [/医薬部外品|指定医薬部外品/, "医薬部外品（販売に許可は不要だが、効能表示の確認が必要）"],
  [/サプリ|健康食品|プロテイン/, "健康食品（食品扱いの可能性）"],
];
const STRONG_CATEGORY = [
  [/医薬品|医療機器|コンタクトレンズ|補聴器/, "Amazonカテゴリーが医薬品・医療機器"],
  [/たばこ|喫煙具/, "Amazonカテゴリーがたばこ"],
];

// name: 仕入れ先の商品名（＋Amazonのタイトル）、categoryTree: Amazonのカテゴリー名の配列
export function licenseCheck({ name = "", amazonTitle = "", categoryTree = [] } = {}) {
  const text = `${name} ${amazonTitle}`;
  for (const [re, why] of STRONG_NAME) if (re.test(text)) return { level: "EXCLUDE", reason: why };
  const cats = (categoryTree || []).map((c) => (typeof c === "string" ? c : c?.name || "")).join(" > ");
  for (const [re, why] of STRONG_CATEGORY) if (re.test(cats)) return { level: "EXCLUDE", reason: why };
  for (const [re, why] of AMBIGUOUS_NAME) if (re.test(text)) return { level: "AMBIGUOUS", reason: why };
  return { level: "OK", reason: null };
}
