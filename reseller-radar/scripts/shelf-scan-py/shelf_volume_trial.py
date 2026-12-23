#!/usr/bin/env python3
"""巻の読み違え試験: 巻の数字だけを 3↔8・1↔7 で取り違えた入力で、別の巻を採用しないか確かめる。
  python3 -I shelf_volume_trial.py [--n 1500] [--seed 20261223] [--out result.json]
本番索引から、巻の数字に 1/3/7/8 を含むコミックを無作為に取り、次の入力を作る（OCRの信頼度は高い 95/90 とする=取り違えても自信ありげに返す想定）:
  A 正しい巻（巻ブロックだけ）           … 対照
  B 取り違えた巻（巻ブロックだけ）       … 守りの本命（1か所しか読めない）
  C 取り違えた巻（題名の文字の中だけ）   … 同上
  D 題名は正しい・巻ブロックは取り違え   … 2か所の食い違い
  E 題名は取り違え・巻ブロックは正しい   … 2か所の食い違い
  G F と同じだが信頼度が低い（題名70・巻80）… 低い信頼度の偶然の一致を塞げているか
  H 正しい巻を2か所で読んだが信頼度が低い    … 塞ぐ代償（黄になる）
  F 2か所とも同じ取り違え               … 守れない（2か所が同じ誤読をする場合）。正直に数える
      ★F の行は「信頼度90〜95での取り違えを仮定した結果」であり、その仮定は実測で確かめていない（実測は shelf_volume_ocr_trial.py）。
        測った数字ではなく、仮定の数字として読むこと。
守りなし（volumeStrictMinConf=0・取り違え対なし）との比較も出す（食い違い判定は外せないので D・E の off は「守りなし」ではない）。誤採用が0にならない入力があれば、閾値を緩めず、そのまま報告する。"""
import argparse
import copy
import json
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import shelf_match as sm  # noqa: E402
from shelf_common import current_index_path, load_config  # noqa: E402
from shelf_normalize import extract_volume, normalize_author  # noqa: E402

COLS = "id,isbn13,title_raw,title_core,volume_num,volume_kind,series,author,author_raw,publisher"
KEYS = COLS.split(",")
SWAP = {"3": "8", "8": "3", "1": "7", "7": "1"}


def swapped(n):
    return int("".join(SWAP.get(c, c) for c in str(n)))


def entry(b, title_vol, block_vol, tconf=90, bconf=95):
    v = extract_volume(b["title_raw"])
    t = v["core_raw"] + ((" %d" % title_vol) if title_vol is not None else "")
    blocks = [{"id": "b0", "kind": "title", "text": t, "meanConf": tconf, "variants": []},
              {"id": "b1", "kind": "other", "text": normalize_author(b["author_raw"]), "meanConf": 80, "variants": []}]
    label = b["series"] or b["publisher"]
    if label:
        blocks.append({"id": "b2", "kind": "other", "text": label, "meanConf": 80, "variants": []})
    if block_vol is not None:
        blocks.append({"id": "bv", "kind": "volume", "text": str(block_vol), "meanConf": bconf, "variants": []})
    return {"spineId": "x", "blocks": blocks, "fullSpineText": t}


def classify(con, res, truth):
    if res["decision"] != "accept":
        return "yellow" if res["decision"] == "maybe" else "gray"
    if res["isbn13"] == truth["isbn13"]:
        return "correct"
    r = con.execute("SELECT title_core,author,volume_num FROM books WHERE isbn13=?", (res["isbn13"],)).fetchone()
    if r[0] == truth["title_core"] and r[1] == truth["author"] and r[2] == truth["volume_num"]:
        return "correct"  # 同じ巻の別の版
    return "wrong_volume" if (r[0] == truth["title_core"] and r[1] == truth["author"]) else "wrong_work"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=1500)
    ap.add_argument("--seed", type=int, default=20261223)
    ap.add_argument("--out", default=os.path.expanduser("~/ShelfScanIndex/volume_trial.json"))
    a = ap.parse_args()
    con = sm.open_index(current_index_path())
    cfg = load_config()
    off = copy.deepcopy(cfg)
    off["match"]["volumeStrictMinConf"] = 0
    off["match"]["volumeConfusablePairs"] = ""
    rng = random.Random(a.seed)
    mx = con.execute("SELECT MAX(id) FROM books").fetchone()[0]
    cases = []
    seen = set()
    while len(cases) < a.n:
        r = con.execute("SELECT %s FROM books WHERE id=?" % COLS, (rng.randint(1, mx),)).fetchone()
        if not r:
            continue
        b = dict(zip(KEYS, r))
        if b["id"] in seen or not b["author"] or not b["title_core"] or b["volume_kind"] != "num" or not b["volume_num"]:
            continue
        if not any(c in SWAP for c in str(b["volume_num"])):
            continue
        seen.add(b["id"])
        cases.append(b)
    scen = {
        "A_正しい巻(巻ブロックのみ)": lambda b: entry(b, None, b["volume_num"]),
        "B_取違え(巻ブロックのみ)": lambda b: entry(b, None, swapped(b["volume_num"])),
        "C_取違え(題名の中のみ)": lambda b: entry(b, swapped(b["volume_num"]), None),
        "D_題名正・巻ブロック取違え": lambda b: entry(b, b["volume_num"], swapped(b["volume_num"])),
        "E_題名取違え・巻ブロック正": lambda b: entry(b, swapped(b["volume_num"]), b["volume_num"]),
        "F_2か所とも同じ取違え(信頼度90/95・仮定)": lambda b: entry(b, swapped(b["volume_num"]), swapped(b["volume_num"])),
        "G_2か所とも同じ取違え(信頼度70/80・仮定)": lambda b: entry(b, swapped(b["volume_num"]), swapped(b["volume_num"]), tconf=70, bconf=80),
        "H_正しい巻・2か所一致(信頼度70/80)": lambda b: entry(b, b["volume_num"], b["volume_num"], tconf=70, bconf=80),
    }
    result = {}
    for name, mk in scen.items():
        cnt = {"on": {}, "off": {}}
        for b in cases:
            an = sm.analyze(mk(b), con, cfg)
            for mode, c in (("on", cfg), ("off", off)):
                k = classify(con, sm.decide(an, c), b)
                cnt[mode][k] = cnt[mode].get(k, 0) + 1
        result[name] = cnt
    json.dump({"seed": a.seed, "n": len(cases), "result": result}, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("入力 %d 作品 × %d 型（守りあり=on / 守りなし=off）" % (len(cases), len(scen)))
    print("※ F は『信頼度90〜95での取り違えを仮定した結果』で、その仮定は実測で確かめていない（仮定の数字）")
    print("型\t模式\t正採用\t誤:別巻\t誤:別作品\t黄\t灰")
    for name, c in result.items():
        for mode in ("on", "off"):
            x = c[mode]
            print("%s\t%s\t%d\t%d\t%d\t%d\t%d" % (name, mode, x.get("correct", 0), x.get("wrong_volume", 0), x.get("wrong_work", 0), x.get("yellow", 0), x.get("gray", 0)))


if __name__ == "__main__":
    main()
