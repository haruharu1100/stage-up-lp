#!/usr/bin/env python3
"""S0・S1 切り分け: 棚の写真 → 背表紙ごとの切り抜き。

 S0: 向きを直す → 長辺3000画素未満は拒否 → 4032超は縮小 → 傾き補正（±5度超は補正せず警告）
 S1: 棚板で段に分ける → 段ごとに縦のエッジと色差で背表紙の境界を取る → 後処理
 status が ok でない背表紙（too_wide / too_thin / edge_clipped）は照合も判定もしない（unreadable/ に切り抜きだけ残す）。
 遠近補正（台形補正）はしない。環境変数は読まない。"""
import argparse
import hashlib
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image, ImageOps

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shelf_common import load_config, log  # noqa: E402


class PhotoRejected(Exception):
    """写真が条件に合わない（撮り直し）。"""


def load_photo(path, cfg):
    """EXIFの向きを直し、BGRで返す。長辺3000未満は拒否、4032超は縮小。"""
    with open(path, "rb") as f:
        raw = f.read()
    sha = hashlib.sha1(raw).hexdigest()
    with Image.open(path) as src:
        im = ImageOps.exif_transpose(src).convert("RGB")
    w, h = im.size
    c = cfg["image"]
    if max(w, h) < c["minLongSidePx"]:
        raise PhotoRejected("写真が小さすぎます（%d×%d）。長辺%d画素以上で、棚1段ずつ撮り直してください。" % (w, h, c["minLongSidePx"]))
    arr = cv2.cvtColor(np.array(im), cv2.COLOR_RGB2BGR)
    if max(w, h) > c["maxLongSidePx"]:
        s = c["maxLongSidePx"] / float(max(w, h))
        arr = cv2.resize(arr, (int(round(w * s)), int(round(h * s))), interpolation=cv2.INTER_AREA)
    return arr, sha


def estimate_tilt(img, cfg):
    """水平の長い線の角度の中央値（度）。取れなければ None。"""
    c = cfg["image"]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(cv2.GaussianBlur(gray, (0, 0), 1.5), 40, 120)
    W = img.shape[1]
    angs = []
    # 長さが幅の60%以上の線を探す。見つからなければ40%・25%まで段階的に緩める（疎な棚で確率的Houghが取りこぼすため）
    for ratio in (c["shelfLineMinWidthRatio"], 0.4, 0.25):
        lines = cv2.HoughLinesP(edges, 1, np.pi / 720, threshold=100, minLineLength=int(W * ratio), maxLineGap=int(W * 0.03))
        if lines is not None:
            for x1, y1, x2, y2 in lines.reshape(-1, 4):
                if x2 == x1:
                    continue
                a = np.degrees(np.arctan2(y2 - y1, x2 - x1))
                if abs(a) <= c["tiltLineMaxDeg"]:
                    angs.append(a)
        if angs:
            break
    return float(np.median(angs)) if angs else None


def rotate(img, deg):
    h, w = img.shape[:2]
    M = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), deg, 1.0)
    return cv2.warpAffine(img, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def find_bands(img, cfg):
    """棚板（幅の60%以上に及ぶ水平線）で切って、帯の (y0, y1) を返す。"""
    c = cfg["image"]
    H, W = img.shape[:2]
    gray = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (0, 0), 1.0)
    gy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    thr = max(20.0, float(np.percentile(gy, 90)))
    mask = ((gy > thr) * 255).astype(np.uint8)
    # 棚板は途切れない長い線。文字の上端がたまたま揃った行（短い断片の並び）は除く
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (9, 1)))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (max(15, int(W * 0.06)), 1)))
    strong = (mask > 0).sum(axis=1)
    rows = strong >= W * c["shelfLineMinWidthRatio"]
    lines = []
    y = 0
    while y < H:
        if rows[y]:
            y0 = y
            while y < H and rows[y]:
                y += 1
            lines.append((y0, y - 1))
        else:
            y += 1
    merged = []
    for a, b in lines:
        if merged and a - merged[-1][1] < max(12, int(H * 0.04)):
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))
    margin = c["shelfMarginPx"]
    cuts = [(-1, -1)] + merged + [(H, H)]
    bands = []
    for (a0, a1), (b0, b1) in zip(cuts[:-1], cuts[1:]):
        y0 = 0 if a0 == -1 else a1 + 1 + margin
        y1 = H if b0 == H else b0 - margin
        if y1 - y0 >= H * c["minBandHeightRatio"]:
            bands.append((int(y0), int(y1)))
    # 縦のエッジが乏しい帯（壁・床）は背表紙の段ではない
    if len(bands) > 1:
        g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (0, 0), 1.0)
        gx = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3))
        dens = [float(gx[y0:y1].mean()) for y0, y1 in bands]
        top = max(dens)
        bands = [b for b, d in zip(bands, dens) if d >= top * c["minBandEdgeRatio"]]
    return bands


def boundary_scores(band_img, cfg):
    """帯の高さ中央70%で、列ごとの縦エッジと色差から境界スコア（0〜1）を作る。"""
    c = cfg["image"]
    h = band_img.shape[0]
    y0, y1 = int(h * 0.15), int(h * 0.85)
    mid = band_img[y0:y1]
    gray = cv2.GaussianBlur(cv2.cvtColor(mid, cv2.COLOR_BGR2GRAY), (0, 0), 0.8)
    gx = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)).sum(axis=0)
    lab = cv2.cvtColor(mid, cv2.COLOR_BGR2LAB).astype(np.float32)
    med = np.median(lab, axis=0)
    W = med.shape[0]
    k = 5
    de = np.zeros(W, np.float32)
    cs = np.cumsum(np.vstack([np.zeros((1, 3), np.float32), med]), axis=0)
    for x in range(k, W - k):
        de[x] = np.linalg.norm((cs[x] - cs[x - k]) / k - (cs[x + k] - cs[x]) / k)

    def norm(a):
        lo, hi = float(a.min()), float(np.percentile(a, 99.5))
        return np.clip((a - lo) / (hi - lo + 1e-6), 0, 1)

    s = (norm(gx) + norm(de)) / 2.0
    sm = c["smoothPx"]
    return np.convolve(s, np.ones(sm) / sm, mode="same")


def pick_peaks(score, min_gap, k_std):
    thr = float(score.mean() + k_std * score.std())
    taken = []
    for x in np.argsort(-score):
        if score[x] < thr:
            break
        if all(abs(int(x) - t) >= min_gap for t in taken):
            taken.append(int(x))
    return sorted(taken)


def merge_slivers(edges, min_w):
    """幅 min_w 未満の切れ端は隣へ併合（両端の境界は動かさない）。"""
    edges = list(edges)
    changed = True
    while changed and len(edges) > 2:
        changed = False
        for i in range(len(edges) - 1):
            if edges[i + 1] - edges[i] < min_w:
                if i + 1 < len(edges) - 1:
                    del edges[i + 1]
                elif i > 0:
                    del edges[i]
                else:
                    break
                changed = True
                break
    return edges


def split_band(band_img, cfg):
    """帯 → 境界x座標の並び（両端0とWを含む）。"""
    c = cfg["image"]
    W = band_img.shape[1]
    score = boundary_scores(band_img, cfg)
    peaks = pick_peaks(score, c["minSpineGapPx"], c["boundaryStdK"])
    edges = merge_slivers(sorted(set([0] + peaks + [W])), c["minSpineGapPx"])
    widths = np.diff(edges)
    med = float(np.median(widths)) if len(widths) else 0
    new_edges = [edges[0]]
    for a, b in zip(edges[:-1], edges[1:]):
        if med and (b - a) > med * c["tooWideRatio"]:  # 1回だけ閾値を下げて再分割
            sub = score[a:b]
            new_edges += [a + p for p in pick_peaks(sub, c["minSpineGapPx"], c["boundaryStdK"] - 0.5)]
        new_edges.append(b)
    return merge_slivers(sorted(set(new_edges)), c["minSpineGapPx"])


def segment(img, cfg):
    c = cfg["image"]
    H, W = img.shape[:2]
    bands = find_bands(img, cfg)
    out = []
    for bi, (y0, y1) in enumerate(bands):
        edges = split_band(img[y0:y1], cfg)
        widths = np.diff(edges)
        med = float(np.median(widths)) if len(widths) else 0
        for a, b in zip(edges[:-1], edges[1:]):
            w = b - a
            status, notes = "ok", []
            if w < c["minSpineWidthPx"]:
                status = "too_thin"
                notes.append("幅%d画素（%d未満）" % (w, c["minSpineWidthPx"]))
            if med and w > med * c["tooWideRatio"]:
                status = "too_wide"
                notes.append("中央幅の%d倍超（分割できず）" % c["tooWideRatio"])
            if status == "ok" and (a <= 1 or b >= W - 1):
                status = "edge_clipped"
                notes.append("画像の端に接しています")
            out.append({"band": bi, "bbox": [int(a), int(y0), int(w), int(y1 - y0)], "status": status, "notes": notes})
    return out, bands


def run(photo, out_dir, cfg=None):
    cfg = cfg or load_config()
    c = cfg["image"]
    img, sha = load_photo(photo, cfg)
    warnings = []
    tilt = estimate_tilt(img, cfg)
    applied = 0.0
    if tilt is None:
        warnings.append("傾きを測れませんでした（棚板の線が見つかりません）。補正せず続行します")
    elif abs(tilt) > c["tiltCorrectMaxDeg"]:
        warnings.append("傾きが%.1f度あります（±%d度超）。補正せず続行します。撮り直しを推奨" % (tilt, c["tiltCorrectMaxDeg"]))
    else:
        img = rotate(img, tilt)
        applied = tilt
    H, W = img.shape[:2]
    spines, bands = segment(img, cfg)
    counters = {}
    for sp in spines:
        b = sp["band"]
        counters[b] = counters.get(b, 0) + 1
        sp["id"] = "%s-%d-%02d" % (sha[:8], b, counters[b])
    os.makedirs(os.path.join(out_dir, "crops"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "unreadable"), exist_ok=True)
    for sp in spines:
        x, y, w, h = sp["bbox"]
        folder = "crops" if sp["status"] == "ok" else "unreadable"
        cv2.imwrite(os.path.join(out_dir, folder, sp["id"] + ".png"), img[y:y + h, x:x + w])
        sp["file"] = "%s/%s.png" % (folder, sp["id"])
    cv2.imwrite(os.path.join(out_dir, "aligned.png"), img)
    meta = {"widthPx": W, "heightPx": H, "sha1": sha, "tiltDeg": None if tilt is None else round(tilt, 3),
            "tiltAppliedDeg": round(applied, 3), "pxPerMmEstimate": round(W / 900.0, 3), "bands": [list(b) for b in bands], "warnings": warnings}
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    with open(os.path.join(out_dir, "spines.json"), "w", encoding="utf-8") as f:
        json.dump([{k: sp[k] for k in ("id", "band", "bbox", "status", "notes", "file")} for sp in spines], f, ensure_ascii=False, indent=1)
    return meta, spines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--photo", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--config")
    a = ap.parse_args()
    try:
        meta, spines = run(a.photo, a.out, load_config(a.config) if a.config else None)
    except PhotoRejected as e:
        log("拒否: " + str(e))
        sys.exit(3)
    for w in meta["warnings"]:
        log("警告: " + w)
    print(json.dumps({"spines": len(spines), "ok": sum(1 for s in spines if s["status"] == "ok")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
