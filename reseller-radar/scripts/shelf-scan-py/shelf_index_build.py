#!/usr/bin/env python3
"""openBD の書誌（JSONL）から SQLite 索引を作る／差分更新する。標準ライブラリのみ。
置き場所: ~/ShelfScanIndex/openbd-<取得日>.sqlite （ORICOにもリポジトリにも置かない）
  python3 -I shelf_index_build.py --jsonl ~/ShelfScanIndex/openbd_summary.jsonl [--date 2026-12-23] [--resume]
  python3 -I shelf_index_build.py --update            # coverage.json との差分を openBD から取る
JSONLが取り込み途中でも、そこまでの行で索引を作れる（最後の不完全な行は読まない）。"""
import argparse
import datetime
import json
import os
import shutil
import sqlite3
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shelf_common import INDEX_DIR, load_config, log  # noqa: E402
from shelf_normalize import author_key, grams, normalize_text, title_core  # noqa: E402

SCHEMA = """
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY, isbn13 TEXT UNIQUE, title_raw TEXT, title_core TEXT,
  volume_num INTEGER, volume_kind TEXT, series TEXT, author TEXT, author_raw TEXT,
  publisher TEXT, pubdate TEXT, shelf_code TEXT);
CREATE TABLE IF NOT EXISTS grams(kind TEXT, gram TEXT, book_rowid INTEGER, PRIMARY KEY(kind, gram, book_rowid)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS gram_df(kind TEXT, gram TEXT, df INTEGER, PRIMARY KEY(kind, gram)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
"""


def _record(rec):
    """openBD の summary（または小索引の形）→ 索引の1行。使えなければ None。"""
    isbn = str(rec.get("isbn") or "").strip()
    title = (rec.get("title") or "").strip()
    if not isbn or not title:
        return None
    core, vnum, vkind = title_core(title)
    vol = (rec.get("volume") or "").strip()
    # volume 欄は巻数ではない（棚記号かゴミ）。巻数としては読まない。棚記号らしい短い値だけ控える
    shelf = vol if vol and len(vol) <= 12 and "巻" not in vol else ""
    return (isbn, title, core, vnum, vkind, normalize_text(rec.get("series") or ""),
            author_key(rec.get("author") or ""), rec.get("author") or "",
            normalize_text(rec.get("publisher") or rec.get("pub") or ""),
            str(rec.get("pubdate") or ""), shelf)


def insert_records(con, recs):
    """索引に追加。すでにあるISBNは無視。追加した件数を返す。"""
    added = 0
    cur = con.cursor()
    for rec in recs:
        row = _record(rec)
        if row is None:
            continue
        cur.execute("INSERT OR IGNORE INTO books(isbn13,title_raw,title_core,volume_num,volume_kind,series,author,author_raw,publisher,pubdate,shelf_code) VALUES(?,?,?,?,?,?,?,?,?,?,?)", row)
        if cur.rowcount != 1:
            continue
        rid = cur.lastrowid
        added += 1
        g = [("T", x, rid) for x in grams(row[2])] + [("A", x, rid) for x in grams(row[6])]
        cur.executemany("INSERT OR IGNORE INTO grams(kind,gram,book_rowid) VALUES(?,?,?)", g)
    return added


def rebuild_df(con):
    con.execute("DELETE FROM gram_df")
    con.execute("INSERT INTO gram_df SELECT kind, gram, COUNT(*) FROM grams GROUP BY kind, gram")


def _set_meta(con, **kw):
    for k, v in kw.items():
        con.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (k, str(v)))


def _get_meta(con, k, default=None):
    r = con.execute("SELECT value FROM meta WHERE key=?", (k,)).fetchone()
    return r[0] if r else default


def coverage_missing_ratio(con, coverage_path):
    if not coverage_path or not os.path.exists(coverage_path):
        return None, None
    with open(coverage_path, encoding="utf-8") as f:
        cov = json.load(f)
    # 索引の対象は 9784（日本）だけ。分母も 9784 に限る（それ以外を「未取得」と数えない）
    cov = [i for i in cov if str(i).startswith("9784")]
    have = {r[0] for r in con.execute("SELECT isbn13 FROM books")}
    missing = [i for i in cov if i not in have]
    return (len(missing) / len(cov) if cov else 0.0), missing


def finalize(con, partial, final, index_dir, coverage_path, cfg, date):
    """df を作り、改名し、未取得が少なければ current.json を更新する。"""
    rebuild_df(con)
    rows = con.execute("SELECT COUNT(*) FROM books").fetchone()[0]
    ratio, missing = coverage_missing_ratio(con, coverage_path)
    if missing:  # 取れなかったISBNを記録に残す（openBDに書誌が無いものと思われる）
        with open(os.path.join(index_dir, "missing_9784-%s.txt" % date), "w", encoding="utf-8") as mf:
            mf.write("\n".join(missing) + "\n")
    _set_meta(con, done="1", date=date, rows=rows)
    con.commit()
    con.close()
    os.replace(partial, final)
    maxm = cfg["index"]["maxMissingRatio"]
    if ratio is not None and ratio > maxm:
        log("警告: 未取得が %.2f%%（上限 %.2f%%）。current.json は更新しません: %s" % (ratio * 100, maxm * 100, final))
        return {"path": final, "rows": rows, "missingRatio": ratio, "currentUpdated": False}
    cur = os.path.join(index_dir, "current.json")
    tmp = cur + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"path": final, "date": date, "rows": rows, "missingRatio": ratio}, f, ensure_ascii=False)
    os.replace(tmp, cur)
    return {"path": final, "rows": rows, "missingRatio": ratio, "currentUpdated": True}


def build_from_jsonl(jsonl, index_dir=INDEX_DIR, date=None, coverage=None, resume=False,
                     batch_bytes=8_000_000, fail_after_rows=None, cfg=None):
    """JSONL → 索引。fail_after_rows はテスト用（途中で落として .partial を残す）。"""
    cfg = cfg or load_config()
    date = date or datetime.date.today().isoformat()
    os.makedirs(index_dir, exist_ok=True)
    final = os.path.join(index_dir, "openbd-%s.sqlite" % date)
    partial = final + ".partial"
    if not resume and os.path.exists(partial):
        os.remove(partial)
    con = sqlite3.connect(partial)
    con.executescript(SCHEMA)
    offset = int(_get_meta(con, "jsonl_offset", 0)) if resume else 0
    total = 0
    while True:
        # 一度に読みすぎないよう、batch_bytes ぶんずつ
        recs, new_off = _read_chunk(jsonl, offset, batch_bytes)
        if new_off == offset:
            break
        total += insert_records(con, recs)
        offset = new_off
        _set_meta(con, jsonl_offset=offset)
        con.commit()
        if fail_after_rows is not None and total >= fail_after_rows:
            con.close()
            raise RuntimeError("テスト用の中断")
    return finalize(con, partial, final, index_dir, coverage, cfg, date)


def _read_chunk(path, offset, limit):
    recs = []
    with open(path, "rb") as f:
        f.seek(offset)
        used = 0
        while used < limit:
            line = f.readline()
            if not line or not line.endswith(b"\n"):
                break
            used += len(line)
            offset += len(line)
            s = line.strip()
            if s:
                try:
                    recs.append(json.loads(s))
                except ValueError:
                    pass
    return recs, offset


def openbd_fetch(isbns, timeout=60):
    """openBD から summary を取る（通信）。取れなかった ISBN は返さない。"""
    url = "https://api.openbd.jp/v1/get?isbn=" + ",".join(isbns)
    req = urllib.request.Request(url, headers={"User-Agent": "shelf-scan-index/1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode("utf-8"))
    return [d["summary"] for d in data if d and d.get("summary")]


def update_index(index_dir=INDEX_DIR, coverage=None, fetch=openbd_fetch, jsonl=None, date=None,
                 cfg=None, max_isbns=None):
    """現在の索引を .partial にコピーし、coverage との差分を openBD から取って足し、改名する。
    取得の大きさは既定500。失敗したら250に減らして続ける（それでも失敗なら止める）。"""
    cfg = cfg or load_config()
    date = date or datetime.date.today().isoformat()
    coverage = coverage or os.path.join(index_dir, "coverage.json")
    with open(os.path.join(index_dir, "current.json"), encoding="utf-8") as f:
        src = json.load(f)["path"]
    final = os.path.join(index_dir, "openbd-%s.sqlite" % date)
    partial = final + ".partial"
    shutil.copyfile(src, partial)
    con = sqlite3.connect(partial)
    ratio, missing = coverage_missing_ratio(con, coverage)
    if max_isbns:
        missing = missing[:max_isbns]
    size = cfg["index"]["fetchBatchSize"]
    min_size = cfg["index"]["fetchBatchSizeMin"]
    i = 0
    sizes_used = []
    while i < len(missing):
        chunk = missing[i:i + size]
        try:
            recs = fetch(chunk)
        except Exception as e:  # 通信失敗など。まず大きさを減らす
            if size > min_size:
                log("取得に失敗（%s）。1回の件数を %d → %d に減らします" % (type(e).__name__, size, min_size))
                size = min_size
                continue
            con.close()
            raise
        sizes_used.append(len(chunk))
        if jsonl:
            with open(jsonl, "a", encoding="utf-8") as jf:
                for r in recs:
                    jf.write(json.dumps(r, ensure_ascii=False) + "\n")
        insert_records(con, recs)
        con.commit()
        i += len(chunk)
    res = finalize(con, partial, final, index_dir, coverage, cfg, date)
    res["batchSizes"] = sizes_used
    res["fetchSizeFinal"] = size
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jsonl", default=os.path.join(INDEX_DIR, "openbd_summary.jsonl"))
    ap.add_argument("--index-dir", default=INDEX_DIR)
    ap.add_argument("--coverage", default=os.path.join(INDEX_DIR, "coverage.json"))
    ap.add_argument("--date")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--update", action="store_true")
    a = ap.parse_args()
    if a.update:
        res = update_index(a.index_dir, a.coverage, jsonl=a.jsonl, date=a.date)
    else:
        res = build_from_jsonl(a.jsonl, a.index_dir, a.date, a.coverage, a.resume)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
