#!/usr/bin/env python3
"""S3 索引照合。OCRの結果（ocr.json）→ 採用/黄/灰の判定（matches.json）。標準ライブラリのみ。

大事な約束:
 ・status が ok でない背表紙は照合に進まない（skipped）。
 ・著者・レーベルは採用の根拠にしない（題名の J_T が下限を超えて初めて採用）。
 ・作品どうしで1位と2位を比べる。同じ作品の別の巻は2位として扱わない。
 ・黄は判定しない。黄を採用に格上げする経路は無い。"""
import argparse
import json
import math
import os
import sqlite3
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shelf_common import INDEX_DIR, current_index_path, index_age_days, load_config, log  # noqa: E402
from shelf_normalize import extract_volume, grams, jaccard, normalize_text, title_core  # noqa: E402



def open_index(path):
    return sqlite3.connect("file:%s?mode=ro" % path, uri=True)


# ---------------------------------------------------------------- 候補の取り出し
def _top_by_idf(con, kind, query_grams, n_books, max_df, top):
    if not query_grams:
        return []
    qs = list(query_grams)
    dfs = {}
    for i in range(0, len(qs), 500):
        part = qs[i:i + 500]
        for g, df in con.execute("SELECT gram, df FROM gram_df WHERE kind=? AND gram IN (%s)" % ",".join("?" * len(part)), [kind] + part):
            dfs[g] = df
    use = [g for g in qs if g in dfs and dfs[g] <= max_df]
    score = {}
    for i in range(0, len(use), 200):
        part = use[i:i + 200]
        for g, rid in con.execute("SELECT gram, book_rowid FROM grams WHERE kind=? AND gram IN (%s)" % ",".join("?" * len(part)), [kind] + part):
            score[rid] = score.get(rid, 0.0) + math.log((n_books + 1.0) / (dfs[g] + 1.0))
    return [rid for rid, _ in sorted(score.items(), key=lambda kv: -kv[1])[:top]]


def get_candidates(con, title_grams, author_grams, cfg):
    m = cfg["match"]
    n = con.execute("SELECT COUNT(*) FROM books").fetchone()[0]
    ids = set(_top_by_idf(con, "T", title_grams, n, m["gramMaxDf"], m["candidateTopTitle"]))
    ids |= set(_top_by_idf(con, "A", author_grams, n, m["gramMaxDf"], m["candidateTopAuthor"]))
    rows = []
    ids = list(ids)
    cols = "id,isbn13,title_raw,title_core,volume_num,volume_kind,series,author,author_raw,publisher,pubdate,shelf_code"
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        rows += con.execute("SELECT %s FROM books WHERE id IN (%s)" % (cols, ",".join("?" * len(part))), part).fetchall()
    keys = cols.split(",")
    return [dict(zip(keys, r)) for r in rows]


# ---------------------------------------------------------------- OCRの読み取り
def read_ocr(entry, cfg):
    """OCRエントリ → 照合用の見え方。"""
    blocks = entry.get("blocks") or []
    titles = [b for b in blocks if b.get("kind") == "title" and normalize_text(b.get("text") or "")]
    titles.sort(key=lambda b: -(b.get("meanConf") or 0))
    others = []
    for b in blocks:
        if b.get("kind") != "other":
            continue
        k = normalize_text(b.get("text") or "")
        if len(k) >= cfg["match"]["otherMinChars"]:
            others.append(k)
    vol_blocks = [b for b in blocks if b.get("kind") == "volume"]
    if titles:
        t = titles[0]
        texts = [t.get("text") or ""] + [v.get("text") or "" for v in (t.get("variants") or []) if v.get("text")]
        conf = t.get("meanConf")
    elif not blocks and entry.get("fullSpineText"):
        texts, conf = [entry["fullSpineText"]], None
    else:
        texts, conf = [], None
    options = []
    for tx in texts:
        core, vn, vk = title_core(tx)
        if core:
            options.append((core, vn, vk))
    # 巻数は「2か所」から取る: ①題名ブロックの文字（読み方の違い=variants も全部）②巻ブロック（信頼度が足りるときだけ）
    # 食い違えば conflict。1か所しか取れなければ solo（decide が追加の守りをかける）
    title_vols = {}
    for c, vn, vk in options:
        if vn is not None:
            title_vols[(vn, vk)] = True
    block_vol, block_conf = None, None
    for b in vol_blocks:
        if (b.get("meanConf") or 0) < cfg["match"]["volumeMinConf"]:
            continue
        v = _volume_from_block(b.get("text") or "")
        if v:
            block_vol, block_conf = v, b.get("meanConf") or 0
            break
    vol, vconf, conflict, nsrc = (None, None), None, False, 0
    confs = []  # 巻を取れた各情報源の信頼度（題名ブロックの信頼度は、そのブロック全体の平均）
    tv = list(title_vols)
    if len(set(n for n, _ in tv)) > 1:
        conflict = True  # 題名の読み方どうしで巻が食い違う
    if tv:
        nsrc += 1
        vol, vconf = tv[0], conf
        confs.append(conf or 0)
    if block_vol:
        nsrc += 1
        confs.append(block_conf or 0)
        if tv and block_vol[0] not in set(n for n, _ in tv):
            conflict = True  # 題名側と巻ブロック側で巻が食い違う
        if not tv:
            vol, vconf = block_vol, block_conf
    return {"options": options, "others": others, "volume": vol, "titleConf": conf,
            "whole": bool(titles and titles[0].get("whole")),
            "volumeSources": nsrc, "volumeConflict": conflict, "volumeConf": vconf, "volumeConfs": confs}


def confusable_volumes(num, pairs):
    """数字1つを取り違えやすい相手に替えたときの巻の集合（元の巻は除く）。pairs は '3-8,1-7' の形。"""
    partner = {}
    for p in str(pairs).split(","):
        if "-" in p:
            x, y = p.split("-", 1)
            partner.setdefault(x, []).append(y)
            partner.setdefault(y, []).append(x)
    outs = {""}
    for ch in str(num):
        outs = {o + c for o in outs for c in [ch] + partner.get(ch, [])}
    outs.discard(str(num))
    return {int(o) for o in outs if o.isdigit() and int(o) >= 1}


def _volume_from_block(text):
    import unicodedata
    t = unicodedata.normalize("NFKC", text).strip()
    if t in ("上", "中", "下"):
        return ({"上": 1, "中": 2, "下": 3}[t], "joge")
    if t.isdigit() and 1 <= int(t) <= 999:
        return (int(t), "num")
    r = extract_volume("x " + t) if t else None
    if r and r["volume_num"]:
        return (r["volume_num"], r["volume_kind"])
    return None


# ---------------------------------------------------------------- 点数
def score_book(view, book, cfg):
    """題名は必ず。著者・レーベルは『読めた項目だけ』。"""
    m = cfg["match"]
    bt = grams(book["title_core"])
    T = max((jaccard(grams(c), bt) for c, _, _ in view["options"]), default=0.0)
    EXPLAIN = m["explainMin"]
    ga, gs, gp = grams(book["author"]), grams(book["series"]), grams(book["publisher"])
    bestA = bestL = 0.0
    a_present = l_present = False
    for o in view["others"]:
        go = grams(o)
        ja = jaccard(go, ga)
        jl = max(jaccard(go, gs), jaccard(go, gp))
        bestA, bestL = max(bestA, ja), max(bestL, jl)
        # 片方の役割でしか説明できないブロックは、もう片方の「読めた」には数えない
        if ja >= EXPLAIN or jl < EXPLAIN:
            a_present = True
        if jl >= EXPLAIN or ja < EXPLAIN:
            l_present = True
    w = [(m["weightTitle"], T, True), (m["weightAuthor"], bestA, a_present), (m["weightLabel"], bestL, l_present)]
    num = sum(wt * s for wt, s, p in w if p)
    den = sum(wt for wt, s, p in w if p)
    S = num / den if den else 0.0
    return {"T": T, "A": bestA, "L": bestL, "combined": S, "aPresent": a_present, "lPresent": l_present}


def _cand(book, sc):
    return {"isbn13": book["isbn13"], "title": book["title_raw"], "author": book["author_raw"], "series": book["series"],
            "volume": book["volume_num"],
            "scores": {"T": round(sc["T"], 4), "A": round(sc["A"], 4), "L": round(sc["L"], 4), "combined": round(sc["combined"], 4)}}


def _work_cand(work):
    b = work["books"][0][0]
    core = extract_volume(b["title_raw"])["core_raw"]
    sc = work["best"]
    return {"isbn13": None, "title": core, "author": b["author_raw"], "series": b["series"], "volume": None,
            "scores": {"T": round(sc["T"], 4), "A": round(sc["A"], 4), "L": round(sc["L"], 4), "combined": round(sc["combined"], 4)}}


def _result(spine_id, decision, reason, isbn=None, cands=None, work_accepted=False, extra=None):
    r = {"spineId": spine_id, "decision": decision, "isbn13": isbn, "candidates": cands or [], "reason": reason, "workAccepted": work_accepted}
    if extra:
        r.update(extra)
    return r


# ---------------------------------------------------------------- 1冊ぶんの照合
def analyze(entry, con, cfg):
    """索引を引いて作品ごとの点数を出す（閾値に依存しない部分）。早期に決まる場合は {"early": 結果}。"""
    sid = entry.get("spineId")
    view = read_ocr(entry, cfg)
    if not view["options"]:
        return {"early": _result(sid, "none", "題名を読めませんでした")}
    if view["titleConf"] is not None and view["titleConf"] < cfg["match"]["titleMinConf"] and not view["others"]:
        return {"early": _result(sid, "none", "題名の読み取り信頼度が低く、著者・レーベルも読めませんでした")}

    tg = set()
    for c, _, _ in view["options"]:
        tg |= grams(c)
    ag = set()
    for o in view["others"]:
        ag |= grams(o)
    books = get_candidates(con, tg, ag, cfg)
    if not books:
        return {"early": _result(sid, "none", "索引に近い本がありません")}

    # 作品にまとめる（題名の核と著者が同じ）
    works = {}
    for b in books:
        sc = score_book(view, b, cfg)
        w = works.setdefault((b["title_core"], b["author"]), {"books": [], "best": None})
        w["books"].append((b, sc))
        if w["best"] is None or sc["combined"] > w["best"]["combined"]:
            w["best"] = sc
    # 著者欄が空の書誌は、同じ題名の核で著者ありの作品がちょうど1つあれば、その作品の一部とみなす
    # （同じ本の書誌の欠け。別の作品として2位に数えると、正しい本が不採用になる）
    for key in [k for k in works if k[1] == ""]:
        same = [k for k in works if k[0] == key[0] and k[1] != ""]
        if len(same) == 1:
            tgt = works[same[0]]
            src = works.pop(key)
            tgt["books"] += src["books"]
            if src["best"]["combined"] > tgt["best"]["combined"]:
                tgt["best"] = src["best"]
    ranked = sorted(works.values(), key=lambda w: -w["best"]["combined"])
    return {"sid": sid, "view": view, "ranked": ranked}


def compare_works(w1, w2, cfg):
    """1位と別の作品を、『値に差がある項目だけ』で比べる。(点1, 点2)。区別できる項目が無ければ None。
    同じ著者・同じ出版社の本どうしでは A と L が等しく、何も語らないので比較に混ぜない。"""
    m = cfg["match"]
    a, b = w1["best"], w2["best"]
    wts = {"T": m["weightTitle"], "A": m["weightAuthor"], "L": m["weightLabel"]}
    pres = {"T": True, "A": a["aPresent"] or b["aPresent"], "L": a["lPresent"] or b["lPresent"]}
    items = [k for k in "TAL" if pres[k] and abs(a[k] - b[k]) > 1e-9]
    if not items:
        return None
    den = sum(wts[k] for k in items)
    return sum(wts[k] * a[k] for k in items) / den, sum(wts[k] * b[k] for k in items) / den


def comparison_stats(ranked, cfg):
    """別の作品（点の高い順に最大5つ）との比較で、いちばん近いものの (区別できるか, 最小の比, 最小の差)。"""
    distinct = True
    min_ratio, min_gap = float("inf"), float("inf")
    for wk in ranked[1:6]:
        c = compare_works(ranked[0], wk, cfg)
        if c is None:
            return False, min_ratio, min_gap
        c1, ck = c
        min_gap = min(min_gap, c1 - ck)
        min_ratio = min(min_ratio, (c1 / ck) if ck > 0 else float("inf"))
    return distinct, min_ratio, min_gap


def decide(a, cfg):
    """閾値で判定する。"""
    if "early" in a:
        return a["early"]
    m = cfg["match"]
    sid, view, ranked = a["sid"], a["view"], a["ranked"]
    w1 = ranked[0]
    S1 = w1["best"]["combined"]
    S2 = ranked[1]["best"]["combined"] if len(ranked) > 1 else 0.0
    JT = w1["best"]["T"]
    distinct, min_ratio, min_gap = comparison_stats(ranked, cfg)
    top_cands = [_work_cand(w) for w in ranked[:2]]

    if S1 < m["discardBelowS1"]:
        return _result(sid, "none", "近い本が見つかりません（S1=%.2f）" % S1, cands=top_cands)

    ok = (S1 >= m["acceptMinS1"] and distinct and min_ratio >= m["acceptMinRatio"]
          and min_gap >= m["acceptMinGap"] and JT >= m["acceptMinTitleJaccard"])
    if not ok:
        if JT >= m["acceptMinTitleJaccard"]:
            return _result(sid, "maybe", "候補が絞れません（S1=%.2f S2=%.2f）" % (S1, S2), cands=top_cands)
        return _result(sid, "none", "題名が合いません（J_T=%.2f）" % JT, cands=top_cands)

    # 背表紙全体を1ブロックで読んだときは、著者・レーベルの文字が題名に混ざっている。題名の一致をより厳しく見る
    if view["whole"] and JT < m["wholeMinTitleJaccard"]:
        return _result(sid, "maybe", "文字の大きさを分けられず、題名を確定できません（J_T=%.2f）" % JT, cands=top_cands)

    # 取り消し（読めている項目が合わないときだけ）
    b1 = w1["books"][0][0]
    best = w1["best"]
    if best["aPresent"] and best["A"] < m["vetoAuthorBelow"]:
        return _result(sid, "maybe", "著者が合わないため取り消し（J_A=%.2f）" % best["A"], cands=top_cands, extra={"veto": "author"})
    if best["lPresent"] and best["L"] < m["vetoLabelBelow"]:
        return _result(sid, "maybe", "レーベル・出版社が合わないため取り消し（J_L=%.2f）" % best["L"], cands=top_cands, extra={"veto": "label"})

    # ---- 巻数を含めた最終判定
    wbooks = w1["books"]
    has_vol = any(b["volume_num"] is not None for b, _ in wbooks)
    ocr_vol, ocr_kind = view["volume"]
    vext = {"volumeVerify": True} if has_vol else None  # 巻数のある作品は、巻を目で確認してもらう印
    if has_vol:
        if ocr_vol is None:
            return _result(sid, "maybe", "巻数不明", cands=[_work_cand(w1)], work_accepted=True)
        # 巻の読み違えを守る（Tesseractは 3と8・1と7 を取り違える）。守りは同じ作品に巻が複数あるときだけ
        if view["volumeConflict"]:
            return _result(sid, "maybe", "巻数の読みが食い違います（目で確認）", cands=[_work_cand(w1)], work_accepted=True, extra={"volumeCheck": "conflict"})
        if ocr_kind == "num" and min(view["volumeConfs"] or [0]) < m["volumeStrictMinConf"]:
            # 1か所でも、2か所一致でも、巻を読んだ情報源すべてに高い信頼度を要求する（低い信頼度の数字が偶然2か所で一致するのを防ぐ）
            return _result(sid, "maybe", "巻数の読み取りの信頼度が高くありません（目で確認）", cands=[_work_cand(w1)], work_accepted=True, extra={"volumeCheck": "lowconf"})
        if view["volumeSources"] < 2 and ocr_kind == "num":
            others_ = confusable_volumes(ocr_vol, m["volumeConfusablePairs"])
            if any(b["volume_kind"] == "num" and b["volume_num"] in others_ for b, _ in wbooks):
                return _result(sid, "maybe", "巻数を1か所でしか読めず、取り違えやすい数字です（目で確認）", cands=[_work_cand(w1)], work_accepted=True, extra={"volumeCheck": "solo_confusable"})
        pool = [(b, sc) for b, sc in wbooks if b["volume_num"] == ocr_vol and b["volume_kind"] == ocr_kind]
        if not pool:
            return _result(sid, "maybe", "索引に該当巻なし", cands=[_work_cand(w1)], work_accepted=True)
    else:
        pool = wbooks
    if len(pool) == 1:
        b, sc = pool[0]
        return _result(sid, "accept", "採用", isbn=b["isbn13"], cands=[_cand(b, sc)], work_accepted=True, extra=vext)
    # 同じ巻が複数（単行本と文庫・新装版）
    pool = sorted(pool, key=lambda x: -x[1]["L"])
    gap = pool[0][1]["L"] - pool[1][1]["L"]
    if pool[0][1]["lPresent"] and gap >= m["editionMinGap"]:
        b, sc = pool[0]
        return _result(sid, "accept", "採用（レーベルで版を決定）", isbn=b["isbn13"], cands=[_cand(b, sc)], work_accepted=True, extra=vext)
    return _result(sid, "maybe", "版が特定できない", cands=[_cand(b, sc) for b, sc in pool[:2]], work_accepted=True)


def match_one(entry, con, cfg):
    return decide(analyze(entry, con, cfg), cfg)


# ---------------------------------------------------------------- 全体
def match_all(ocr_list, spines, index_path, cfg=None, now=None):
    """spines は spines.json（status を見る）。status != ok は照合しない。"""
    cfg = cfg or load_config()
    status = {s["id"]: s.get("status", "ok") for s in (spines or [])}
    notes = {s["id"]: s.get("notes", []) for s in (spines or [])}
    warnings = []
    if index_path and index_age_days(index_path, now) >= cfg["match"]["indexStaleDays"]:
        warnings.append("索引が %d 日以上古いです。--update で更新してください" % cfg["match"]["indexStaleDays"])
    con = None
    out = []
    try:
        for e in ocr_list:
            sid = e.get("spineId")
            st = status.get(sid, e.get("status", "ok"))
            if st != "ok":
                out.append(_result(sid, "skipped", "読取不可（%s）" % st))
                continue
            if con is None:
                con = open_index(index_path)
            try:
                out.append(match_one(e, con, cfg))
            except Exception as ex:  # 1冊の失敗で全体を止めない。灰にして続行
                out.append(_result(sid, "none", "照合でエラー: %s" % type(ex).__name__, extra={"matchError": True}))
    finally:
        if con is not None:
            con.close()
    return out, warnings


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ocr", required=True)
    ap.add_argument("--spines")
    ap.add_argument("--index", help="省略すると ~/ShelfScanIndex/current.json の索引")
    ap.add_argument("--out", required=True)
    ap.add_argument("--config")
    a = ap.parse_args()
    idx = a.index or current_index_path()
    if not idx or not os.path.exists(idx):
        log("索引がありません。shelf_index_build.py で作ってください")
        sys.exit(2)
    ocr = json.load(open(a.ocr, encoding="utf-8"))
    spines = json.load(open(a.spines, encoding="utf-8")) if a.spines else []
    res, warns = match_all(ocr, spines, idx, load_config(a.config) if a.config else None)
    for w in warns:
        log("警告: " + w)
    json.dump(res, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
