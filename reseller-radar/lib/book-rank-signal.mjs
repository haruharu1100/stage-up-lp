// =====================================================================
// ランキング履歴 → 「売れ行きの目安」を計算する純粋関数（DB・通信に触れない）
// ---------------------------------------------------------------------
//  ・これは売れた冊数ではない。順位が連続して良くなった回数（売れた可能性の目安）。
//  ・入力は amazon_rank_history の行: { observed_at, sales_rank, rank_category }。
//    observed_at は UTC 文字列（"2026-12-01 03:00:00" 形式。SQLiteのdatetime('now')）として解釈する。
//  ・直近の rank_category と同じ行だけ使う。sales_rank が null の行は数えない。
//  ・期間は「最新観測から historyWindowDays 日さかのぼった範囲」。
// =====================================================================
const DAY = 86400000;

function parseUtc(s) {
  if (s instanceof Date) return s.getTime();
  if (typeof s === "number") return s;
  if (typeof s !== "string") return NaN;
  const t = s.trim();
  if (!t) return NaN;
  const iso = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(t) ? t.replace(" ", "T") : t.replace(" ", "T") + "Z";
  return Date.parse(iso);
}

export function computeRankSignal(rows, cfg, nowMs = Date.now()) {
  const requiredDays = cfg.requiredHistoryDays.value;
  const windowDays = cfg.historyWindowDays.value;
  const maxStale = cfg.maxStaleDays.value;
  const ratio = cfg.dropMinRatio.value;
  const baseline = cfg.salesBaseline && cfg.salesBaseline.value ? cfg.salesBaseline.value.value : null;

  const parsed = (Array.isArray(rows) ? rows : [])
    .map((r) => ({ t: parseUtc(r && r.observed_at), rank: r ? r.sales_rank : null, cat: r ? r.rank_category ?? null : null }))
    .filter((r) => Number.isFinite(r.t) && typeof r.rank === "number" && Number.isFinite(r.rank) && r.rank > 0)
    .sort((a, b) => a.t - b.t);

  const empty = (status) => ({ status, sampleCount: 0, coverageDays: 0, requiredDays, daysShort: requiredDays, latestObservedAgeDays: null, rankDrops: 0, rankDropsPer30d: null, medianRank: null, minRank: null, maxRank: null, latestRank: null, category: null, baseline });
  if (!parsed.length) return empty("INSUFFICIENT_HISTORY");

  const category = parsed[parsed.length - 1].cat; // 直近の rank_category
  const sameCat = parsed.filter((r) => r.cat === category);
  const latestT = sameCat[sameCat.length - 1].t;
  const used = sameCat.filter((r) => r.t >= latestT - windowDays * DAY);

  const coverageDays = (latestT - used[0].t) / DAY;
  let rankDrops = 0;
  for (let i = 1; i < used.length; i++) {
    const a = used[i - 1].rank, b = used[i].rank;
    if ((a - b) / a >= ratio - 1e-9) rankDrops++;
  }
  const ranks = used.map((r) => r.rank).sort((a, b) => a - b);
  const mid = ranks.length >> 1;
  const medianRank = ranks.length % 2 ? ranks[mid] : Math.floor((ranks[mid - 1] + ranks[mid]) / 2);
  const per30d = coverageDays >= 1 ? rankDrops / coverageDays * 30 : null;
  const ageDays = (nowMs - latestT) / DAY;
  const daysShort = Math.max(0, Math.ceil(requiredDays - coverageDays));

  let status;
  if (coverageDays < requiredDays || per30d == null) status = "INSUFFICIENT_HISTORY";
  else if (ageDays > maxStale) status = "STALE";
  else if (baseline == null) status = "BASELINE_UNSET";
  else status = per30d >= baseline ? "MEETS" : "BELOW";

  return {
    status, sampleCount: used.length, coverageDays, requiredDays, daysShort,
    latestObservedAgeDays: ageDays, rankDrops, rankDropsPer30d: per30d,
    medianRank, minRank: ranks[0], maxRank: ranks[ranks.length - 1], latestRank: used[used.length - 1].rank,
    category, baseline,
  };
}
