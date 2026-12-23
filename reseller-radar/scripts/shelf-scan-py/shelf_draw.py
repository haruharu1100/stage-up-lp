#!/usr/bin/env python3
"""S5 描画と一覧: 写真に色枠を描き、summary.csv を作る。環境変数は読まない・出力しない。
 赤が最も太い枠。橙・黄はそれより細い。灰は点線。赤・橙には枠の上に短いラベル（ASIN末尾・価格）。
 日本語はPillowでヒラギノを焼き込む。右上に集計欄（件数・仮定仕入れ値・注記）。
 一覧では「読めなかった」と「読めたが決められなかった」を区別する。"""
import argparse
import csv
import glob
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

COLORS = {"red": (220, 20, 20), "orange": (240, 140, 0), "yellow": (235, 200, 0), "gray": (130, 130, 130)}
COLOR_JA = {"red": "赤", "orange": "橙", "yellow": "黄", "gray": "灰"}
CATEGORY_JA = {
    "accepted": "採用", "undecided": "読めたが決められなかった", "unreadable": "読めなかった（切り分け不可）",
    "ocr_failed": "読めなかった（文字）", "not_in_index": "索引に該当なし", "judge_gray": "判定の結果、買わない／不明",
    "limit": "上限により未判定", "error": "判定に失敗", "match_error": "照合でエラー（システムの不具合）",
}


def font(size):
    for pat in ["/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc", "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc", "/System/Library/Fonts/*ゴシック*.ttc"]:
        g = glob.glob(pat)
        if g:
            return ImageFont.truetype(g[0], size)
    raise SystemExit("日本語フォントが見つかりません")


def dashed_rect(d, box, color, width, dash=14, gap=10):
    x0, y0, x1, y1 = box
    for (ax, ay, bx, by) in [(x0, y0, x1, y0), (x1, y0, x1, y1), (x1, y1, x0, y1), (x0, y1, x0, y0)]:
        length = max(abs(bx - ax), abs(by - ay))
        if length == 0:
            continue
        dx, dy = (bx - ax) / length, (by - ay) / length
        t = 0
        while t < length:
            e = min(t + dash, length)
            d.line([(ax + dx * t, ay + dy * t), (ax + dx * e, ay + dy * e)], fill=color, width=width)
            t += dash + gap


def build_rows(spines, verdicts, ocr, matches):
    vmap = {v["spineId"]: v for v in verdicts}
    omap = {o["spineId"]: o for o in (ocr or [])}
    mmap = {m["spineId"]: m for m in (matches or [])}
    rows = []
    for sp in spines:
        v = vmap.get(sp["id"], {"color": "gray", "category": "unreadable", "reason": "判定されていません", "candidates": []})
        o = omap.get(sp["id"])
        titles = [b["text"] for b in (o or {}).get("blocks", []) if b["kind"] == "title" and b["text"]]
        cands = v.get("candidates") or (mmap.get(sp["id"]) or {}).get("candidates") or []
        sc = cands[0]["scores"] if cands and cands[0].get("scores") else {}
        rows.append({
            "背表紙ID": sp["id"], "色": COLOR_JA[v["color"]], "区分": CATEGORY_JA.get(v["category"], v["category"]),
            "読み取り題名": titles[0] if titles else "",
            "候補題名1": cands[0]["title"] if len(cands) > 0 else "", "候補題名2": cands[1]["title"] if len(cands) > 1 else "",
            "スコア": ("T=%.2f A=%.2f L=%.2f S=%.2f" % (sc["T"], sc["A"], sc["L"], sc["combined"])) if sc else "",
            "ASIN": v.get("asin") or "", "ISBN13": v.get("isbn13") or "",
            "巻数の確認": "巻数は目で確認" if v["color"] in ("red", "orange") else "", "判定理由": v.get("reason") or "", "offersNote": v.get("offersNote") or "",
            "状態メモ": " / ".join(sp.get("notes") or []) + ("" if sp["status"] == "ok" else " [状態:%s]" % sp["status"]),
        })
    return rows


def draw(image_path, spines, verdicts, out_png, buy, notes_extra=None):  # noqa
    im = Image.open(image_path).convert("RGB")
    W, H = im.size
    d = ImageDraw.Draw(im)
    unit = max(1.0, W / 4032.0)
    fnt = font(int(22 * unit) + 6)
    small = font(int(18 * unit) + 4)
    vmap = {v["spineId"]: v for v in verdicts}
    order = {"gray": 0, "yellow": 1, "orange": 2, "red": 3}
    items = sorted(spines, key=lambda s: order[vmap.get(s["id"], {"color": "gray"})["color"]])  # 赤を最後（最前面）に
    for sp in items:
        v = vmap.get(sp["id"], {"color": "gray", "category": "unreadable"})
        x, y, w, h = sp["bbox"]
        box = (x, y, x + w, y + h)
        c = COLORS[v["color"]]
        if v["color"] == "red":
            d.rectangle(box, outline=c, width=int(9 * unit) + 2)
        elif v["color"] == "orange":
            d.rectangle(box, outline=c, width=int(5 * unit) + 1)
        elif v["color"] == "yellow":
            d.rectangle(box, outline=c, width=int(3 * unit) + 1)
        else:
            dashed_rect(d, box, c, max(2, int(2 * unit)))
        if v["color"] in ("red", "orange") and v.get("label"):
            tw = d.textlength(v["label"], font=small)
            ty = max(0, y - int(26 * unit) - 6)
            d.rectangle([x, ty, x + tw + 8, ty + int(26 * unit) + 4], fill=(255, 255, 255))
            d.text((x + 4, ty + 1), v["label"], font=small, fill=c)
        if sp["status"] != "ok":
            d.text((x + 3, y + 3), "読取不可", font=small, fill=(255, 255, 255), stroke_width=2, stroke_fill=(60, 60, 60))
    # 集計欄（右上）
    cnt = {k: 0 for k in COLORS}
    cat = {}
    for sp in spines:
        v = vmap.get(sp["id"], {"color": "gray", "category": "unreadable"})
        cnt[v["color"]] += 1
        if v["color"] == "gray":
            cat[v["category"]] = cat.get(v["category"], 0) + 1
    lines = [("集計", None),
             ("赤 %d 件（買い）" % cnt["red"], "red"), ("橙 %d 件（価格・利益は合格／売れ行き未判定）" % cnt["orange"], "orange"),
             ("黄 %d 件（読めたが決められなかった）" % cnt["yellow"], "yellow"), ("灰 %d 件" % cnt["gray"], "gray")]
    for k in ("unreadable", "ocr_failed", "not_in_index", "judge_gray", "limit", "error", "match_error"):
        if cat.get(k):
            lines.append(("　うち %s %d" % (CATEGORY_JA[k], cat[k]), None))
    if cnt["red"] + cnt["orange"]:
        lines.append(("赤・橙は、巻数を必ず目で確認してください", None))
    lines += [("仮定仕入れ値 %d円（値札は読んでいません）" % buy, None), ("売れ行きは未判定（基準未設定）", None), ("暫定の閾値による", None)]
    for n in notes_extra or []:
        lines.append((n, None))
    pad = int(14 * unit) + 4
    lh = int(30 * unit) + 6
    box_w = int(max(d.textlength(t, font=fnt) for t, _ in lines)) + pad * 2 + 30
    bx0 = W - box_w - 10
    d.rectangle([bx0, 10, W - 10, 10 + lh * len(lines) + pad * 2], fill=(255, 255, 255), outline=(40, 40, 40), width=2)
    for i, (t, col) in enumerate(lines):
        yy = 10 + pad + i * lh
        if col:
            d.rectangle([bx0 + pad, yy + 4, bx0 + pad + 18, yy + 22], fill=COLORS[col])
        d.text((bx0 + pad + (28 if col else 0), yy), t, font=fnt, fill=(20, 20, 20))
    im.save(out_png)
    return cnt


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True, help="spines.json / aligned.png などがあるフォルダ")
    ap.add_argument("--verdicts", required=True)
    ap.add_argument("--buy", type=int, required=True)
    ap.add_argument("--image")
    ap.add_argument("--out", required=True)
    ap.add_argument("--warning", action="append", default=[])
    a = ap.parse_args()

    def load(n, default=None):
        p = os.path.join(a.dir, n)
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                return json.load(f)
        return default

    spines = load("spines.json", [])
    with open(a.verdicts, encoding="utf-8") as f:
        verdicts = json.load(f)
    meta = load("meta.json", {})
    extra = ["警告: " + w for w in (a.warning + (meta.get("warnings") or []))][:4]
    os.makedirs(a.out, exist_ok=True)
    cnt = draw(a.image or os.path.join(a.dir, "aligned.png"), spines, verdicts, os.path.join(a.out, "shelf_marked.png"), a.buy, extra)
    rows = build_rows(spines, verdicts, load("ocr.json", []), load("matches.json", []))
    with open(os.path.join(a.out, "summary.csv"), "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["背表紙ID", "色", "区分", "読み取り題名", "候補題名1", "候補題名2", "スコア", "ASIN", "ISBN13", "仮定仕入れ値", "巻数の確認", "判定理由", "offersNote", "状態メモ"])
        w.writeheader()
        for r in rows:
            r["仮定仕入れ値"] = "%d円（仮定）" % a.buy
            w.writerow(r)
    print(json.dumps({k: v for k, v in cnt.items()}, ensure_ascii=False))


if __name__ == "__main__":
    main()
