#!/usr/bin/env python3
"""合成棚の写真と正解JSONを作る（再現可能・乱数種固定）。
 背幅 34/54/67 画素・棚板・傾き1.2度・ぼかし0.6・粒子3%・色付き背景。
 題名（大）＋著者（小）＋レーベル（小）＋巻数 を縦書きで入れる。
  python3 -I make_synthetic_shelf.py --out DIR [--seed 7] [--width 4032] [--only-ocr]
出力: shelf.png / truth.json（境界の位置と各背表紙の文字）"""
import argparse
import glob
import json
import math
import os
import random

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

BOOKS = [
    ("永遠の0", "百田尚樹", "講談社文庫", ""),
    ("海辺のカフカ", "村上春樹", "新潮文庫", "上"),
    ("ワンピース", "尾田栄一郎", "ジャンプC", "3"),
    ("生徒会役員共", "氏家ト全", "マガジンC", "3"),
    ("影法師", "百田尚樹", "講談社文庫", ""),
    ("銀河鉄道の夜", "宮沢賢治", "新潮文庫", ""),
    ("こころ", "夏目漱石", "新潮文庫", ""),
    ("走れメロス", "太宰治", "新潮文庫", ""),
    ("羅生門", "芥川龍之介", "角川文庫", ""),
    ("コンビニ人間", "村田沙耶香", "文春文庫", ""),
    ("火花", "又吉直樹", "文春文庫", ""),
    ("四日間の奇蹟", "浅倉卓弥", "宝島社文庫", ""),
]
PALETTE = [(196, 60, 52), (52, 96, 160), (236, 214, 120), (60, 120, 84), (240, 236, 226), (40, 40, 48),
           (150, 90, 160), (224, 140, 60), (90, 140, 170), (120, 76, 60), (210, 120, 150), (170, 190, 80)]


def font_path():
    for pat in ["/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc", "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc", "/System/Library/Fonts/*ゴシック*.ttc"]:
        g = glob.glob(pat)
        if g:
            return g[0]
    raise SystemExit("日本語フォントが見つかりません")


def draw_column(d, text, cx, y, size, font_file, fill, bottom_align=False):
    """縦書き1列。長音は縦棒で描く。戻り値は列の下端。"""
    f = ImageFont.truetype(font_file, size)
    step = int(size * 1.04)
    if bottom_align:
        y = y - step * len(text)
    for i, ch in enumerate(text):
        cy = y + i * step
        if ch in "ー―":
            d.rectangle([cx - max(1, size // 14), cy + size * 0.1, cx + max(1, size // 14), cy + size * 0.9], fill=fill)
        else:
            d.text((cx, cy + size * 0.5), ch, font=f, fill=fill, anchor="mm")
    return y + step * len(text)


def draw_spine(w, h, book, color, ff, fill_hint=None):
    img = Image.new("RGB", (w, h), color)
    d = ImageDraw.Draw(img)
    lum = 0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]
    fg = (20, 20, 20) if lum > 140 else (245, 245, 245)
    title, author, label, vol = book
    if w < 40:  # 細い背は題名だけ（読めなくてよい）
        draw_column(d, title[:6], w * 0.5, 60, int(w * 0.6), ff, fg)
        return img
    ts = int(w * 0.50)
    asz = int(w * 0.30)
    cols = [title] if len(title) <= 6 else [title[:len(title) // 2 + len(title) % 2], title[len(title) // 2 + len(title) % 2:]]
    if len(cols) == 1:
        draw_column(d, cols[0], w * 0.36, 70, ts, ff, fg)
        ax = w * 0.80
    else:
        ts = int(w * 0.36)
        draw_column(d, cols[0], w * 0.76 - 2, 70, ts, ff, fg)
        draw_column(d, cols[1], w * 0.40 - 2, 70 + int(ts * 0.6), ts, ff, fg)
        ax = None
    if ax is not None:
        draw_column(d, author, ax, 70, asz, ff, fg)
        draw_column(d, label, ax, h - 70, asz, ff, fg, bottom_align=True)
    else:
        draw_column(d, author, w * 0.10 + 2, 70, asz, ff, fg)  # 2列題名では左端に著者
    if vol:
        draw_column(d, vol, w * 0.36, h - 150, int(w * 0.42), ff, fg)
    return img


def make(out_dir, seed=7, width=4032, only_ocr=False, tilt=1.2, blur=0.6, grain=0.03, max_spines=None, widths=None):
    rng = random.Random(seed)
    ff = font_path()
    H = 800
    top, board = 160, 70
    height = top + H + board + 120
    canvas = Image.new("RGB", (width, height), (236, 230, 218))  # 壁
    d = ImageDraw.Draw(canvas)
    d.rectangle([0, top + H, width, top + H + board], fill=(120, 84, 52))
    d.line([0, top + H, width, top + H], fill=(170, 130, 90), width=3)
    d.rectangle([0, top + H + board, width, height], fill=(200, 196, 188))
    widths_cycle = widths or ([67, 54] if only_ocr else [67, 54, 67, 34, 54, 67, 34, 54])
    x = 12
    spines = []
    i = 0
    prev_color = None
    while True:
        w = widths_cycle[i % len(widths_cycle)]
        if x + w > width - 12 or (max_spines and i >= max_spines):
            break
        book = BOOKS[(i * 5 + 3) % len(BOOKS)]
        color = rng.choice([c for c in PALETTE if c != prev_color])
        prev_color = color
        sp = draw_spine(w, H, book, color, ff)
        canvas.paste(sp, (x, top))
        spines.append({"x0": x, "x1": x + w, "w": w, "title": book[0], "author": book[1], "label": book[2], "volume": book[3]})
        x += w + 2  # 隙間2画素（影）
        d.line([x - 2, top, x - 2, top + H], fill=(30, 28, 26), width=1)
        i += 1
    arr = np.array(canvas)
    # 傾き
    M = cv2.getRotationMatrix2D((width / 2, height / 2), tilt, 1.0)
    arr = cv2.warpAffine(arr, M, (width, height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    if blur:
        arr = cv2.GaussianBlur(arr, (0, 0), blur)
    nrng = np.random.RandomState(seed)
    arr = np.clip(arr.astype(np.float32) + nrng.normal(0, 255 * grain, arr.shape), 0, 255).astype(np.uint8)
    ymid = top + H / 2
    for sp in spines:
        for k in ("x0", "x1"):
            px = M @ np.array([sp[k], ymid, 1.0])
            sp[k + "_img"] = float(px[0])
    truth = {"seed": seed, "width": width, "height": height, "tiltDeg": tilt, "blur": blur, "grain": grain,
             "boundaries": sorted({round(sp["x0_img"], 1) for sp in spines}),
             "spines": spines}
    os.makedirs(out_dir, exist_ok=True)
    Image.fromarray(arr).save(os.path.join(out_dir, "shelf.png"))
    with open(os.path.join(out_dir, "truth.json"), "w", encoding="utf-8") as f:
        json.dump(truth, f, ensure_ascii=False, indent=1)
    return truth


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--width", type=int, default=4032)
    ap.add_argument("--only-ocr", action="store_true")
    ap.add_argument("--widths", help="背幅をカンマ区切りで（例 100,80）")
    a = ap.parse_args()
    t = make(a.out, a.seed, a.width, a.only_ocr, widths=[int(x) for x in a.widths.split(',')] if a.widths else None)
    print(len(t["spines"]), "背表紙")
