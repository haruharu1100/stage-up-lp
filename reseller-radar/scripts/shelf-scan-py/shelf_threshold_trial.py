#!/usr/bin/env python3
"""崩し試験: 本番索引から無作為に作品を取り、題名を崩した入力で 比×差 の格子を評価する。
  python3 -I shelf_threshold_trial.py [--scale 1.0] [--seed 20261223] [--out result.json]
再現できるよう乱数種は固定。誤採用（違う作品・違う巻）が0になる範囲で最も多く採用できる組を選ぶ。"""
import argparse
import copy
import json
import os
import random
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import shelf_match as sm  # noqa: E402
from shelf_common import current_index_path, load_config  # noqa: E402
from shelf_normalize import extract_volume, normalize_author  # noqa: E402

COLS = "id,isbn13,title_raw,title_core,volume_num,volume_kind,series,author,author_raw,publisher"
KEYS = COLS.split(",")
LEVELS = ["exact", "one_char", "30pct", "full"]
RATIOS = [1.0, 1.1, 1.15, 1.2, 1.25, 1.3, 1.4]
GAPS = [0.0, 0.05, 0.10, 0.15, 0.20]
JOGE = {1: "上", 2: "中", 3: "下"}


def rows(con, sql, args=()):
    return [dict(zip(KEYS, r)) for r in con.execute(sql, args)]


def sample(con, rng, scale):
    n = con.execute("SELECT MAX(id) FROM books").fetchone()[0]
    quota = {"comics": int(400 * scale), "bunko": int(400 * scale), "other": int(200 * scale)}
    got = {k: [] for k in quota}
    vol_quota = int(300 * scale)
    vol_got = 0
    seen = set()
    while any(len(got[k]) < quota[k] for k in quota):
        b = rows(con, "SELECT %s FROM books WHERE id=?" % COLS, (rng.randint(1, n),))
        if not b:
            continue
        b = b[0]
        if not b["author"] or not b["title_core"] or b["id"] in seen:
            continue
        ser = b["series"]
        kind = "comics" if ("こみっく" in ser or "c0mics" in ser) else "bunko" if "文庫" in ser else "other"
        if len(got[kind]) >= quota[kind]:
            continue
        if kind == "comics" and b["volume_num"] is None and (len(got[kind]) - vol_got) >= quota["comics"] - vol_quota:
            continue
        seen.add(b["id"])
        got[kind].append(b)
        if kind == "comics" and b["volume_num"] is not None:
            vol_got += 1
    out = [(k, b) for k in got for b in got[k]]
    # 罠: 多作の著者（同じ著者の別作品・スピンオフが多い）
    prolific = [r[0] for r in con.execute("SELECT author FROM books WHERE author!='' GROUP BY author HAVING COUNT(*)>=30")]
    rng.shuffle(prolific)
    traps = []
    for a in prolific[:int(200 * scale)]:
        bs = rows(con, "SELECT %s FROM books WHERE author=? LIMIT 400" % COLS, (a,))
        traps.append(("trap_prolific", rng.choice(bs)))
    # 罠: 同じ題名・同じ巻の別の版
    dup = con.execute("SELECT title_core,author,volume_num FROM books WHERE author!='' GROUP BY 1,2,3 HAVING COUNT(*)>=2 LIMIT 20000").fetchall()
    rng.shuffle(dup)
    for t, a, v in dup[:int(100 * scale)]:
        bs = rows(con, "SELECT %s FROM books WHERE title_core=? AND author=? AND volume_num IS ?" % COLS, (t, a, v))
        traps.append(("trap_edition", rng.choice(bs)))
    return out + traps


def corrupt(text, frac, rng, pool):
    chars = list(text)
    idx = [i for i, c in enumerate(chars) if not c.isspace()]
    if not idx:
        return text
    if frac == "one":
        k = 1
    elif frac >= 1:
        k = len(idx)
    else:
        k = max(1, int(round(len(idx) * frac)))
    for i in rng.sample(idx, min(k, len(idx))):
        for _ in range(10):
            c = rng.choice(pool)
            if c != chars[i]:
                chars[i] = c
                break
    return "".join(chars)


def make_input(b, level, rng, pool):
    v = extract_volume(b["title_raw"])
    core = v["core_raw"]
    if level == "exact":
        t = core
    elif level == "one_char":
        t = corrupt(core, "one", rng, pool)
    elif level == "30pct":
        t = corrupt(core, 0.3, rng, pool)
    else:
        t = corrupt(core, 1.0, rng, pool)
    if b["volume_num"] is not None:
        t += (". %s巻" % JOGE.get(b["volume_num"], "上")) if b["volume_kind"] == "joge" else " %d" % b["volume_num"]
    others = [normalize_author(b["author_raw"])]
    label = b["series"] or b["publisher"]
    if label:
        others.append(label)
    blocks = [{"id": "b0", "kind": "title", "text": t, "meanConf": 90, "variants": []}]
    blocks += [{"id": "b%d" % (i + 1), "kind": "other", "text": o, "meanConf": 80, "variants": []} for i, o in enumerate(others)]
    return {"spineId": "x", "blocks": blocks, "fullSpineText": t}


def classify(con, result, truth):
    if result["decision"] != "accept":
        return "yellow" if result["decision"] == "maybe" else "gray"
    if result["isbn13"] == truth["isbn13"]:
        return "correct"
    r = rows(con, "SELECT %s FROM books WHERE isbn13=?" % COLS, (result["isbn13"],))[0]
    if r["title_core"] == truth["title_core"] and r["author"] == truth["author"]:
        return "wrong_edition" if r["volume_num"] == truth["volume_num"] else "wrong_volume"
    return "wrong_work"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=20261223)
    ap.add_argument("--out", default=os.path.expanduser("~/ShelfScanIndex/threshold_trial.json"))
    a = ap.parse_args()
    idx = current_index_path()
    con = sm.open_index(idx)
    cfg = load_config()
    rng = random.Random(a.seed)
    t0 = time.time()
    cases = sample(con, rng, a.scale)
    pool = [c for _, b in cases[:300] for c in b["title_raw"] if "぀" <= c <= "鿿"]
    print("サンプル %d 件 (%.0fs)" % (len(cases), time.time() - t0), flush=True)
    analyses = []
    for ci, (cat, b) in enumerate(cases):
        for lv in LEVELS:
            e = make_input(b, lv, rng, pool)
            analyses.append((cat, lv, b, sm.analyze(e, con, cfg)))
        if ci % 100 == 0:
            print("分析 %d/%d (%.0fs)" % (ci, len(cases), time.time() - t0), flush=True)
    # 誤採用になった入力の「実際の差・比」（最もゆるい設定で誤採用になるもの全部）
    loose = copy.deepcopy(cfg)
    loose["match"]["acceptMinRatio"], loose["match"]["acceptMinGap"] = 1.0, 0.0
    wrong_stats = []
    for cat, lv, b, an in analyses:
        res = sm.decide(an, loose)
        k = classify(con, res, b)
        if k in ("wrong_work", "wrong_volume", "wrong_edition"):
            dist, mr, mg = sm.comparison_stats(an["ranked"], loose)
            wrong_stats.append({"kind": k, "level": lv, "cat": cat, "truth": b["title_raw"], "gap": mg, "ratio": mr})
    print("誤採用の実際の差・比:")
    for w in sorted(wrong_stats, key=lambda w: w["gap"]):
        print("  差=%.4f 比=%.3f %s %s %s" % (w["gap"], w["ratio"], w["kind"], w["level"], w["truth"]))
    print("最大の差=%.4f" % max([w["gap"] for w in wrong_stats] or [0]), flush=True)
    grid = []
    for r in RATIOS:
        for g in GAPS:
            c2 = copy.deepcopy(cfg)
            c2["match"]["acceptMinRatio"], c2["match"]["acceptMinGap"] = r, g
            cnt = {k: 0 for k in ["correct", "wrong_work", "wrong_volume", "wrong_edition", "yellow", "gray"]}
            by_level = {lv: {k: 0 for k in cnt} for lv in LEVELS}
            wrong_examples = []
            for cat, lv, b, an in analyses:
                res = sm.decide(an, c2)
                k = classify(con, res, b)
                cnt[k] += 1
                by_level[lv][k] += 1
                if k in ("wrong_work", "wrong_volume") and len(wrong_examples) < 5:
                    wrong_examples.append({"level": lv, "truth": b["title_raw"], "got": res["isbn13"], "cat": cat})
            grid.append({"ratio": r, "gap": g, **cnt, "byLevel": by_level, "wrongExamples": wrong_examples})
    json.dump({"index": idx, "seed": a.seed, "cases": len(cases), "inputs": len(analyses), "grid": grid, "wrongStats": wrong_stats}, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("比\\t差\\t正採用\\t誤:別作品\\t誤:別巻\\t別版\\t黄\\t灰")
    for x in grid:
        print("%.2f\\t%.2f\\t%d\\t%d\\t%d\\t%d\\t%d\\t%d" % (x["ratio"], x["gap"], x["correct"], x["wrong_work"], x["wrong_volume"], x["wrong_edition"], x["yellow"], x["gray"]))


if __name__ == "__main__":
    main()
