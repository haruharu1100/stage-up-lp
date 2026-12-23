#!/usr/bin/env python3
"""S2a 文字サイズ別の領域分離: 背表紙の切り抜き → 題名ブロック／その他ブロック。

 縦書き前提。文字を黒字・白地にそろえ、縦に長いカーネルで閉じて「文字の列」を作り、
 列の幅（＝文字の大きさ）でクラスタ化する。面積合計が最大のクラスタを題名、他を other にする。
 著者かレーベルかの区別はここではしない。
 設計との違い: 縦長が文字2つ分未満の列は題名候補から除くが、巻数（「3」「上」）を拾うため
 other の短いブロックとして残す（short:true）。"""
import argparse
import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shelf_common import load_config, log  # noqa: E402

TARGET_GLYPH_PX = 40
MARGIN_PX = 20
MIN_SCALE = 0.5  # 大きすぎる文字は縮める（設計は縮小しないが、実測で40画素前後が最良）
INK_MIN, INK_MAX = 0.05, 0.60


def ink_mask(gray):
    """大津と適応の両方を試し、インク面積が5〜60%に収まるほうを採る。(mask, ink_is_dark) か None。"""
    cands = []
    _, th = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    cands.append(th)
    bs = max(15, (min(gray.shape) // 3) | 1)
    cands.append(cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, bs, 8))
    for th in cands:
        white = float((th > 0).mean())
        dark = 1.0 - white
        # インクは少ないほう
        if dark <= white:
            frac, mask, dark_ink = dark, (th == 0), True
        else:
            frac, mask, dark_ink = white, (th > 0), False
        if INK_MIN <= frac <= INK_MAX:
            return mask.astype(np.uint8), dark_ink
    return None


def find_columns(mask, cfg):
    """縦に閉じて、同じ列の文字を結合する。戻り値は列のリスト（bbox・インク面積）。"""
    H, W = mask.shape
    m = mask.copy()
    edge = max(5, int(round(W * 0.06)))  # 背表紙どうしの境目の影（細い縦線）を拾わない
    m[:, :edge] = 0
    m[:, W - edge:] = 0
    m[:edge, :] = 0
    m[H - edge:, :] = 0
    k = max(3, int(round(H * 0.06)))
    closed = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (1, k)))
    closed = cv2.dilate(closed, cv2.getStructuringElement(cv2.MORPH_RECT, (3, 1)))  # 字の左右の離れた部品をつなぐ
    n, labels, stats, _ = cv2.connectedComponentsWithStats(closed, connectivity=8)
    cols = []
    min_area = max(30, int(0.0015 * H * W))
    for i in range(1, n):
        x, y, w, h, _ = stats[i]
        ink = int(m[y:y + h, x:x + w][labels[y:y + h, x:x + w] == i].sum())
        if ink < min_area or w < max(6, int(W * 0.12)):
            continue
        if h > 18 * w or ink / float(w * h) > 0.85:  # 細長い線・ベタ塗りは文字の列ではない
            continue
        cols.append({"x": int(x), "y": int(y), "w": int(w), "h": int(h), "ink": ink, "short": bool(h < 2 * w)})
    return cols


def cluster_by_width(cols, ratio=1.25):
    cols = sorted(cols, key=lambda c: c["w"])
    clusters = []
    for c in cols:
        if clusters and c["w"] / float(clusters[-1][-1]["w"]) < ratio:
            clusters[-1].append(c)
        else:
            clusters.append([c])
    return clusters


def bundle(cols):
    """横に隣り合う列（幅±20%以内・間隔が幅の1倍未満・縦に重なる）を束ねる。右の列から左へ。"""
    cols = sorted(cols, key=lambda c: -(c["x"] + c["w"]))
    bundles = []
    for c in cols:
        placed = False
        for b in bundles:
            last = b[-1]
            gap = last["x"] - (c["x"] + c["w"])
            ov = min(last["y"] + last["h"], c["y"] + c["h"]) - max(last["y"], c["y"])
            wr = c["w"] / float(last["w"])
            if 0.8 <= wr <= 1.25 and gap < max(c["w"], last["w"]) and ov > 0.5 * min(c["h"], last["h"]):
                b.append(c)
                placed = True
                break
        if not placed:
            bundles.append([c])
    return bundles


def bbox_of(cols):
    x0 = min(c["x"] for c in cols)
    y0 = min(c["y"] for c in cols)
    x1 = max(c["x"] + c["w"] for c in cols)
    y1 = max(c["y"] + c["h"] for c in cols)
    return [x0, y0, x1 - x0, y1 - y0]


def render_column(gray_norm, c, pad=4):
    H, W = gray_norm.shape
    x0, y0 = max(0, c["x"] - pad), max(0, c["y"] - pad)
    x1, y1 = min(W, c["x"] + c["w"] + pad), min(H, c["y"] + c["h"] + pad)
    crop = gray_norm[y0:y1, x0:x1]
    f = min(4.0, max(MIN_SCALE, TARGET_GLYPH_PX / float(max(1, c["w"]))))
    crop = cv2.resize(crop, None, fx=f, fy=f, interpolation=cv2.INTER_CUBIC)
    bg = int(np.median(np.concatenate([crop[0], crop[-1], crop[:, 0], crop[:, -1]])))
    return cv2.copyMakeBorder(crop, MARGIN_PX, MARGIN_PX, MARGIN_PX, MARGIN_PX, cv2.BORDER_CONSTANT, value=bg)


def process_spine(img, spine_id, out_dir, cfg):
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    warnings = []
    r = ink_mask(gray)
    if r is None:
        return {"spineId": spine_id, "blocks": [], "warnings": ["インク面積が5〜60%に収まりません（文字を分離できません）"]}
    mask, dark_ink = r
    gray_norm = gray if dark_ink else 255 - gray  # 文字を黒に
    cols = find_columns(mask, cfg)
    tall = [c for c in cols if not c["short"]]
    blocks = []
    H, W = gray.shape

    def add(kind, columns, short=False):
        bid = "%s-b%d" % (spine_id, len(blocks))
        bb = bbox_of(columns)
        glyph = int(round(float(np.median([c["w"] for c in columns]))))
        files = []
        for j, c in enumerate(columns):
            fn = "%s_c%d.png" % (bid, j)
            cv2.imwrite(os.path.join(out_dir, "blocks", fn), render_column(gray_norm, c))
            files.append({"bbox": [c["x"], c["y"], c["w"], c["h"]], "file": "blocks/" + fn})
        blk = {"id": bid, "kind": kind, "bbox": bb, "glyphPx": glyph, "columns": files, "length": round(bb[3] / (glyph * 1.04 + 1e-6), 1)}
        if short:
            blk["short"] = True
        blocks.append(blk)

    clusters = cluster_by_width(tall)
    if len(clusters) <= 1:
        # 1クラスタ: 背表紙全体を1ブロックとして読む
        whole = {"x": 0, "y": 0, "w": W, "h": H}
        if tall:
            g = int(round(float(np.median([c["w"] for c in tall]))))
            whole_c = {"x": 0, "y": 0, "w": g, "h": H}  # 倍率計算用の幅
        else:
            whole_c = {"x": 0, "y": 0, "w": W, "h": H}
        bid = "%s-b0" % spine_id
        f = min(4.0, max(MIN_SCALE, TARGET_GLYPH_PX / float(max(1, whole_c["w"]))))
        crop = cv2.resize(gray_norm, None, fx=f, fy=f, interpolation=cv2.INTER_CUBIC)
        bg = int(np.median(np.concatenate([crop[0], crop[-1]])))
        crop = cv2.copyMakeBorder(crop, MARGIN_PX, MARGIN_PX, MARGIN_PX, MARGIN_PX, cv2.BORDER_CONSTANT, value=bg)
        fn = bid + "_c0.png"
        cv2.imwrite(os.path.join(out_dir, "blocks", fn), crop)
        blocks.append({"id": bid, "kind": "title", "bbox": [0, 0, W, H], "glyphPx": whole_c["w"], "length": round(H / (whole_c["w"] * 1.04 + 1e-6), 1),
                       "columns": [{"bbox": [0, 0, W, H], "file": "blocks/" + fn}], "whole": True})
        return {"spineId": spine_id, "blocks": blocks, "warnings": warnings}

    def area(cl):
        # 設計は「面積合計が最大」だが、同じ大きさの小さい列（著者＋レーベル）が複数あると題名に勝ってしまう。
        # そこで「いちばん大きい1列のインク面積」を第一に、合計を第二にする（設計からの変更）
        return (max(c["ink"] for c in cl), sum(c["ink"] for c in cl))

    ordered = sorted(clusters, key=area, reverse=True)
    if len(clusters) >= 4:
        warnings.append("文字の大きさが%d種類あります（4種類以上）。最大のものを題名にしました" % len(clusters))
    title_cluster = ordered[0]
    tb = bundle(title_cluster)
    tb.sort(key=lambda b: -sum(c["ink"] for c in b))
    add("title", tb[0])
    for extra in tb[1:]:
        add("other", extra)
    for cl in ordered[1:]:
        for b in bundle(cl):
            add("other", b)
    for c in cols:
        if c["short"]:
            add("other", [c], short=True)
    return {"spineId": spine_id, "blocks": blocks, "warnings": warnings}


def run(out_dir, cfg=None):
    cfg = cfg or load_config()
    with open(os.path.join(out_dir, "spines.json"), encoding="utf-8") as f:
        spines = json.load(f)
    os.makedirs(os.path.join(out_dir, "blocks"), exist_ok=True)
    res = []
    for sp in spines:
        if sp["status"] != "ok":
            continue  # 読取不可は文字の分離もしない
        img = cv2.imread(os.path.join(out_dir, sp["file"]))
        res.append(process_spine(img, sp["id"], out_dir, cfg))
    with open(os.path.join(out_dir, "blocks.json"), "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=1)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="shelf_segment.py の出力フォルダ")
    ap.add_argument("--config")
    a = ap.parse_args()
    res = run(a.out, load_config(a.config) if a.config else None)
    for r in res:
        for w in r["warnings"]:
            log("警告 %s: %s" % (r["spineId"], w))
    print(json.dumps({"spines": len(res)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
