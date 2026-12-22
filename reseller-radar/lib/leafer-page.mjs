// =====================================================================
// リーファ（leafer.jp）の商品ページを「人が画面から貼り付けたテキスト」から読み取る純粋関数
// ---------------------------------------------------------------------
//  ・通信しない・DBに触れない・秘密情報を扱わない。入力は貼り付けテキスト1枚だけ（自動取得はしない）。
//  ・取れない値は 0 や空文字で埋めず null にする。捨てた行は skipped に理由つきで残す（黙って捨てない）。
//  ・ASIN と JAN はこのテキストからは取れない。画面ではコピー用の部品で描かれており、
//    貼り付けに乗らない（実物では「ASIN」「JAN」の見出しだけで値が空）。推測せず戻り値にも含めない。
//  ・調査日は「12/22 18:08」のように年が無い（日本時間）。asOf（貼り付けた日・日本時間）から年を補う。
//      - 新しい日付が上。上から下へ歩き、月が前の行より大きくなったら年を1つ減らす。
//      - 先頭行の年は、asOf の前年・同年・翌年の3候補のうち次の順で決める（設計の「先頭が asOf より後なら前年」と
//        「未来行は捨てる」を両立させるための解釈）。
//          1) asOf の翌日から31日以内に入る候補があれば、それは「未来の行」（年をまたぐ未来も含む）
//          2) なければ asOf 以前で一番近い候補
//        最新の履歴行が asOf から60日以上離れたら、年がずれている可能性として warnings に必ず入れる（黙って通さない）。
//      - 補完後の日時が asOf の23:59（日本時間）より後なら skipped（reason: FUTURE_DATE）。
//  ・rankHistory は古い順（computeRankSignal が期待する昇順）。observed_at は「YYYY-MM-DDTHH:MM:00+09:00」。
//  ・戻し方: lib/leafer-*.mjs・scripts/leafer-book.mjs・scripts/test-leafer-book.mjs・scripts/fixtures/leafer/
//    を消せば完全に元に戻る（既存ファイルは無変更）。
// =====================================================================

const NEAR_FUTURE_DAYS = 31;

const pad = (n) => String(n).padStart(2, "0");

// 数字の掃除。↑ ↓ ￥ , 個 位 ％ と全角を取り除いて数値にする。"-"・空・読めないものは null（0にしない）。
function toNum(raw) {
  if (raw == null) return null;
  let s = String(raw).normalize("NFKC").trim();
  s = s.replace(/[↑↓¥￥,，個位%％\s]/g, "");
  if (s === "" || s === "-" || s === "−" || s === "ー") return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

// 順位の数値化。0以下・小数・読めないものは null（0位は存在しない）
function toRank(raw) {
  const n = toNum(raw);
  return n != null && Number.isInteger(n) && n > 0 ? n : null;
}

// 販売数のセル「47個(23.5)」→ 47（かっこの前だけ）
function toSales(raw) {
  if (raw == null) return null;
  const s = String(raw).normalize("NFKC");
  return toNum(s.split("(")[0]);
}

function parseAsOf(asOf) {
  if (typeof asOf !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOf.trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, mo, d };
}

const wall = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

export function parseLeaferPage(text, { asOf } = {}) {
  const a = parseAsOf(asOf);
  if (!a) return { ok: false, reason: "AS_OF_INVALID" };
  if (typeof text !== "string" || !text.trim()) return { ok: false, reason: "TEXT_EMPTY" };

  const lines = text.normalize("NFKC").split(/\r?\n/).map((l) => l.trim());
  const skipped = [];
  const warnings = [];

  // 商品名: 検索欄（barcode_reader）の次の空でない行
  let title = null;
  const bi = lines.findIndex((l) => l.includes("barcode_reader"));
  if (bi >= 0) {
    for (let i = bi + 1; i < lines.length; i++) {
      if (lines[i]) { title = lines[i]; break; }
    }
  }
  if (title == null) warnings.push("商品名が読み取れませんでした（title=null）");

  // 総合順位・大カテゴリ
  let ranking = { rank: null, category: null };
  for (const l of lines) {
    const m = /^ランキング\s*([\d,]+)\s*位\s*\(([^)]*)\)/.exec(l);
    if (m) { ranking = { rank: toRank(m[1]), category: m[2].trim() || null }; break; }
  }
  if (ranking.rank == null) warnings.push("総合ランキング（○○位(カテゴリ)）が読み取れませんでした");

  // カテゴリの経路と小カテゴリ順位
  let categoryPath = null;
  let subCategoryRank = null;
  for (const l of lines) {
    const m = /^カテゴリ\s+(.+?)\s*(?:\(([\d,]+)\s*位\))?$/.exec(l);
    if (m && m[1].includes(">")) { categoryPath = m[1].trim(); subCategoryRank = m[2] ? toNum(m[2]) : null; break; }
  }

  const emptyCond = () => ({ price: null, payout: null, sellerCount: null, sales3m: null });
  const conditions = { cart: emptyCond(), new: emptyCond(), used: emptyCond(), amazon: emptyCond() };
  const condKey = { "カート": "cart", "新品": "new", "中古": "used", "Amazon": "amazon" };
  let monthlySales = { total: null, new: null, used: null };
  const monthKey = { "合計": "total", "新品": "new", "中古": "used" };
  const hist = [];

  let section = null; // "cond" | "monthly" | "history"
  let historyRows = 0;
  let firstDated = true;
  let year = a.y;
  let prevMonth = null;
  const asOfEnd = wall(a.y, a.mo, a.d, 23, 59);

  lines.forEach((l, idx) => {
    const lineNo = idx + 1;
    if (/^コンディション\s+価格/.test(l)) { section = "cond"; return; }
    if (l.includes("過去1か月目販売数")) { section = "monthly"; return; }
    if (l.includes("▼最安値一覧▼")) { section = "history"; return; }
    if (!l) { if (section === "cond" || section === "monthly" || (section === "history" && (historyRows > 0))) section = null; return; }

    if (section === "cond") {
      const tok = l.split(/\s+/);
      const key = condKey[tok[0]];
      if (!key) return;
      if (tok.length !== 5) { warnings.push(`コンディション表の「${tok[0]}」行の列数が想定と違います（${tok.length - 1}列）: ${l}`); }
      conditions[key] = { price: toNum(tok[1]), payout: toNum(tok[2]), sellerCount: toNum(tok[3]), sales3m: toSales(tok[4]) };
      return;
    }
    if (section === "monthly") {
      const tok = l.split(/\s+/);
      const key = monthKey[tok[0]];
      if (!key) return;
      if (tok.length !== 6) warnings.push(`月ごとの販売数の「${tok[0]}」行の列数が想定と違います: ${l}`);
      monthlySales[key] = { m1: toNum(tok[1]), m2: toNum(tok[2]), m3: toNum(tok[3]), avg: toNum(tok[4]), sum3m: toNum(tok[5]) };
      return;
    }
    if (section === "history") {
      if (/^調査日\s+ランキング/.test(l)) return; // 見出し行
      const m = /^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})\s+(.+)$/.exec(l);
      if (!m) { skipped.push({ line: lineNo, text: l, reason: "NOT_A_HISTORY_ROW" }); return; }
      historyRows++;
      const mo = Number(m[1]), d = Number(m[2]), h = Number(m[3]), mi = Number(m[4]);
      const cols = m[5].trim().split(/\s+/);
      if (cols.length !== 5) { skipped.push({ line: lineNo, text: l, reason: "COLUMN_COUNT" }); return; }
      if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) { skipped.push({ line: lineNo, text: l, reason: "DATE_INVALID" }); return; }

      // 年の補完
      let nearFuture = false;
      if (firstDated) {
        const asOfT = wall(a.y, a.mo, a.d);
        const cands = [];
        for (const yy of [a.y - 1, a.y, a.y + 1]) {
          const c = new Date(Date.UTC(yy, mo - 1, d));
          if (c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) continue; // 存在しない日（例: 平年の2/29）
          cands.push({ yy, diff: (wall(yy, mo, d) - asOfT) / 86400000 });
        }
        if (!cands.length) { skipped.push({ line: lineNo, text: l, reason: "DATE_INVALID" }); return; }
        const fut = cands.find((c) => c.diff > 0 && c.diff <= NEAR_FUTURE_DAYS);
        if (fut) { year = fut.yy; nearFuture = true; }
        else {
          const past = cands.filter((c) => c.diff <= 0).sort((x, y) => y.diff - x.diff)[0];
          if (!past) { skipped.push({ line: lineNo, text: l, reason: "DATE_INVALID" }); return; }
          year = past.yy;
        }
        firstDated = false;
      } else if (prevMonth != null && mo > prevMonth) {
        year -= 1;
      }
      prevMonth = mo;

      const chk = new Date(Date.UTC(year, mo - 1, d));
      if (chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) { skipped.push({ line: lineNo, text: l, reason: "DATE_INVALID" }); return; }
      const t = wall(year, mo, d, h, mi);
      if (nearFuture || t > asOfEnd) { skipped.push({ line: lineNo, text: l, reason: "FUTURE_DATE" }); return; }

      hist.push({
        t,
        row: {
          observed_at: `${year}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00+09:00`,
          sales_rank: toRank(cols[0]),
          rank_category: ranking.category,
          newSellerCount: toNum(cols[1]),
          newLowest: toNum(cols[2]),
          usedSellerCount: toNum(cols[3]),
          usedLowest: toNum(cols[4]),
        },
      });
    }
  });

  hist.sort((x, y) => x.t - y.t);
  const rankHistory = hist.map((h) => h.row);
  if (hist.length) {
    const gap = Math.floor((asOfEnd - hist[hist.length - 1].t) / 86400000);
    if (gap >= 60) warnings.push(`最新の履歴行が基準日（${asOf}）の${gap}日前です。年がずれている可能性があります。--as-of（貼り付けた日）が正しいか確認してください`);
  }
  if (rankHistory.length === 0) warnings.push("最安値一覧（順位履歴）が1行も読み取れませんでした。順位からの目安は出せません");

  return { ok: true, title, ranking, categoryPath, subCategoryRank, conditions, monthlySales, rankHistory, skipped, warnings };
}
