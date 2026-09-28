// =====================================================================
// 商品状態の判定（Ver3.0 §6：箱傷み・展示品・開封品・輸入品・保証条件不明は別管理し、
// 必要な確認が終わるまで主一覧へ昇格しない）。
//   2026-09-25 監査の実例: 「箱破損・未使用品」「アウトレット 展示品・保証書なし」「アウトレット・B品」
//   「並行輸入品」「海外リテール」「予約分」が推定利益候補に混入していた。
// =====================================================================

const RULES = [
  { code: "BOX_DAMAGE", label: "箱破損・箱傷み", re: /箱(破損|傷|つぶれ|潰れ|汚れ|ダメージ|不良|凹)|外箱(に)?(傷|汚れ|潰れ|難)|パッケージ(破損|傷|難)|[0-9]凹/ },
  { code: "OUTLET", label: "アウトレット", re: /アウトレット|outlet/i },
  { code: "DISPLAY", label: "展示品", re: /展示(品|処分)/ },
  { code: "B_GRADE", label: "B品・訳あり", re: /B品|訳[あア][りリ]|わけあり|難あり|ワケ[アあ][リり]/ },
  { code: "NO_WARRANTY", label: "保証書なし・保証不明", re: /保証書な|保証なし|メーカー保証(対象)?外/ },
  { code: "OPENED", label: "開封品", re: /開封(品|済)|未開封品ではありません/ },
  { code: "IMPORT", label: "並行輸入・海外版", re: /並行輸入|海外(版|仕様|リテール|パッケージ)|輸入品|国内正規品ではありません/ },
  { code: "USED", label: "中古・未使用品", re: /中古|ユーズド|used|未使用品|新古品|美品|リファービッシュ|整備済/i },
  { code: "PREORDER", label: "予約品（今は買えない）", re: /予約|発売予定|入荷予定|お取り寄せ|取り寄せ/ },
];

// 商品名などから状態の注意点を返す。[{code,label}]
export function conditionFlags(...texts) {
  const s = texts.filter(Boolean).join(" ");
  const out = [];
  for (const r of RULES) if (r.re.test(s)) out.push({ code: r.code, label: r.label });
  return out;
}

export function conditionCodes(...texts) {
  return conditionFlags(...texts).map((f) => f.code);
}
