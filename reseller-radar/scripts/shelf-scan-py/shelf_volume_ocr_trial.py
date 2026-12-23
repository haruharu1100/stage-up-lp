#!/usr/bin/env python3
"""巻の数字の読み取り試験（本物の経路）: 巻を含む合成背表紙を、実際の shelf_segment → shelf_blocks → shelf_ocr.read_volume に通し、
信頼度ごとの「取り違え率」と、実際に出た取り違えの組（正解の数字→読んだ数字）を数える。
  python3 -I shelf_volume_ocr_trial.py [--out result.json] [--seeds 2]
条件: 背幅 54/67/100画素 × {標準(ぼかし0.6・粒子3%・傾き1.2度), 悪条件(ぼかし1.0・粒子5%・傾き2.0度)}。巻は 1〜30。
合成の文字はきれいなので、実写より読みやすい（実写の取り違え率はこれより高い可能性がある）。
read_volume は信頼度の下限0で呼び、「全候補が一致したもの」を信頼度で区分けする（本番は volumeMinConf で切る）。"""
import argparse
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fixtures", "shelf-scan"))
import make_synthetic_shelf as GEN  # noqa: E402
import shelf_blocks as blk  # noqa: E402
import shelf_ocr as ocrmod  # noqa: E402
import shelf_segment as seg  # noqa: E402
from shelf_common import load_config  # noqa: E402

TITLES = [("ワンピース", "尾田栄一郎", "ジャンプC"), ("生徒会役員共", "氏家ト全", "マガジンC"), ("ナルト", "岸本斉史", "ジャンプC"),
          ("ブリーチ", "久保帯人", "ジャンプC"), ("ハガレン", "荒川弘", "ガンガンC")]
BINS = [(0, 60), (60, 70), (70, 80), (80, 90), (90, 95), (95, 101)]


def books():
    out = []
    for n in range(1, 31):
        t, a, l = TITLES[n % len(TITLES)]
        out.append((t, a, l, str(n)))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.expanduser("~/ShelfScanIndex/volume_ocr_trial.json"))
    ap.add_argument("--seeds", type=int, default=2)
    a = ap.parse_args()
    GEN.BOOKS = books()
    cfg = load_config()
    t0 = time.time()
    n_spines = n_detect = 0
    agree = []   # (正解, 読み, 信頼度)
    disagree = 0
    undetected = 0
    cand_wrong = {}  # 個々の読み（候補）の取り違え 正解→読み: 件数
    cand_total = 0
    for w in (54, 67, 100):
        for cond, kw in (("標準", dict(tilt=1.2, blur=0.6, grain=0.03)), ("悪条件", dict(tilt=2.0, blur=1.0, grain=0.05))):
            for seed in range(1, a.seeds + 1):
                d = tempfile.mkdtemp(prefix="voltrial-")
                truth = GEN.make(os.path.join(d, "in"), seed=100 * seed + w, widths=[w, w], **kw)
                out = os.path.join(d, "out")
                try:
                    _, spines = seg.run(os.path.join(d, "in", "shelf.png"), out)
                except seg.PhotoRejected:
                    continue
                blocks = {b["spineId"]: b for b in blk.run(out)}
                by_id = {s["id"]: s for s in spines}
                for sid, b in blocks.items():
                    s = by_id[sid]
                    cx = s["bbox"][0] + s["bbox"][2] / 2.0
                    tr = min(truth["spines"], key=lambda t: abs((t["x0_img"] + t["x1_img"]) / 2 - cx))
                    if not tr["volume"] or abs((tr["x0_img"] + tr["x1_img"]) / 2 - cx) > tr["w"]:
                        continue
                    n_spines += 1
                    found = False
                    for bl in b["blocks"]:
                        if bl["kind"] != "other" or not (bl.get("short") or bl["length"] <= 3.6):
                            continue
                        r = ocrmod.read_volume(bl, out, 0)
                        if r is None:
                            continue
                        found = True
                        for v in r["variants"]:
                            cand_total += 1
                            if v["text"] != tr["volume"]:
                                k = "%s→%s" % (tr["volume"], v["text"])
                                cand_wrong[k] = cand_wrong.get(k, 0) + 1
                        if r["kind"] == "volume":
                            agree.append((tr["volume"], r["text"], r["meanConf"], "%d/%s" % (w, cond)))
                        else:
                            disagree += 1
                        break
                    if found:
                        n_detect += 1
                    else:
                        undetected += 1
                print("w=%d %s seed=%d 完了 (%.0fs) 累計 背表紙%d 一致読み%d" % (w, cond, seed, time.time() - t0, n_spines, len(agree)), flush=True)
    rows = []
    for lo, hi in BINS:
        sub = [x for x in agree if lo <= x[2] < hi]
        wrong = [x for x in sub if x[0] != x[1]]
        rows.append({"conf": "%d〜%d" % (lo, hi - 1 if hi <= 100 else 100), "n": len(sub), "wrong": len(wrong), "wrongList": [(x[0], x[1], x[2], x[3]) for x in wrong]})
    res = {"spinesWithVolume": n_spines, "blockFound": n_detect, "blockNotFound": undetected, "allVariantsAgreed": len(agree), "variantsDisagreed": disagree,
           "byConf": rows, "variantReads": cand_total, "variantWrongPairs": dict(sorted(cand_wrong.items(), key=lambda kv: -kv[1]))}
    json.dump(res, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(json.dumps(res, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
