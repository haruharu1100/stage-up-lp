#!/usr/bin/env python3
"""S2b OCR: ブロックの画像 → 文字。 tesseract -l jpn --psm 6（psm 5 は使わない: 実測で失敗する）。
 前処理は3種（グレー+CLAHE / 大津の二値化 / 反転）。meanConf 最大を採るが、全種類の結果を variants に残す。
 題名が複数列なら右の列から左へ。巻ブロックは別に読み、低信頼なら「読めない」。
 tesseract には秘密の環境変数を渡さない（PATH だけ）。"""
import argparse
import csv
import io
import json
import os
import re
import subprocess
import sys
import unicodedata

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shelf_common import load_config, log  # noqa: E402

TESS = "tesseract"
_KANJI_NUM = "〇零一二三四五六七八九十百"


def _env():
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin:/opt/homebrew/bin")}


def tesseract_tsv(img, lang="jpn", psm=6, whitelist=None):
    """画像(ndarray) → (text, meanConf)。行は上から下へ、1文字ごとの改行は連結。"""
    ok, buf = cv2.imencode(".png", img)
    cmd = [TESS, "stdin", "stdout", "-l", lang, "--psm", str(psm)]
    if whitelist:
        cmd += ["-c", "tessedit_char_whitelist=" + whitelist]
    cmd += ["tsv"]
    p = subprocess.run(cmd, input=buf.tobytes(), capture_output=True, env=_env(), timeout=60)
    rows = list(csv.reader(io.StringIO(p.stdout.decode("utf-8", "replace")), delimiter="\t", quoting=csv.QUOTE_NONE))
    if not rows:
        return "", 0.0
    head = rows[0]
    idx = {k: i for i, k in enumerate(head)}
    lines = {}
    confs = []
    for r in rows[1:]:
        if len(r) < len(head) or r[idx["level"]] != "5":
            continue
        txt = r[idx["text"]].strip()
        if not txt:
            continue
        key = (r[idx["block_num"]], r[idx["par_num"]], r[idx["line_num"]])
        lines.setdefault(key, []).append((int(r[idx["left"]]), txt))
        try:
            c = float(r[idx["conf"]])
        except ValueError:
            continue
        if c >= 0:
            confs.append(c)
    text = "".join("".join(t for _, t in sorted(ws)) for _, ws in sorted(lines.items(), key=lambda kv: tuple(int(x) for x in kv[0])))
    return text, (sum(confs) / len(confs) if confs else 0.0)


def variants_of(gray):
    """前処理3種。"""
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(gray)
    _, otsu = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return [("clahe", clahe), ("otsu", otsu), ("invert", 255 - gray)]


def read_column(path):
    gray = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
    out = []
    for name, im in variants_of(gray):
        t, c = tesseract_tsv(im)
        out.append({"prep": name, "text": t, "meanConf": round(c, 1)})
    return out


def read_block(block, out_dir):
    """列ごとに読む（複数列は右→左の順）。variants は前処理ごとに全列を連結した結果。"""
    per_col = [read_column(os.path.join(out_dir, c["file"])) for c in block["columns"]]
    names = [v["prep"] for v in per_col[0]]
    variants = []
    for i, n in enumerate(names):
        text = "".join(col[i]["text"] for col in per_col)
        conf = sum(col[i]["meanConf"] for col in per_col) / len(per_col)
        variants.append({"prep": n, "text": text, "meanConf": round(conf, 1)})
    best = max(variants, key=lambda v: (v["meanConf"], len(v["text"])))
    r = {"id": block["id"], "kind": block["kind"], "text": best["text"], "meanConf": best["meanConf"], "variants": variants}
    if block.get("whole"):
        r["whole"] = True  # 背表紙全体を1ブロックで読んだ（文字の大きさを分けられなかった）
    return r


_VOL_RE = re.compile(r"^(?:\d{1,3}|[上中下]|[%s]{1,3})$" % _KANJI_NUM)


def read_volume(block, out_dir, min_conf):
    """短い other ブロックが 数字／上中下／漢数字 だけなら巻ブロックとして別に読む。読めなければ None。"""
    path = os.path.join(out_dir, block["columns"][0]["file"])
    gray = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
    cands = []
    for name, im in variants_of(gray):
        for lang, wl in (("eng", "0123456789"), ("jpn", None)):
            t, c = tesseract_tsv(im, lang=lang, psm=7, whitelist=wl)
            t = unicodedata.normalize("NFKC", t).strip().replace(" ", "")
            if t and _VOL_RE.match(t):
                cands.append({"prep": name + "/" + lang, "text": t, "meanConf": round(c, 1)})
    if not cands:
        return None
    best = max(cands, key=lambda v: v["meanConf"])
    # 全候補が一致しない・低信頼なら読めないとして扱う（精度は未測定）
    texts = {c["text"] for c in cands}
    if best["meanConf"] < min_conf or len(texts) > 1:
        return {"id": block["id"], "kind": "other", "text": "", "meanConf": best["meanConf"], "variants": cands, "volumeRejected": True}
    return {"id": block["id"], "kind": "volume", "text": best["text"], "meanConf": best["meanConf"], "variants": cands}


def run(out_dir, cfg=None):
    cfg = cfg or load_config()
    with open(os.path.join(out_dir, "blocks.json"), encoding="utf-8") as f:
        spines = json.load(f)
    res = []
    for sp in spines:
        blocks = []
        for b in sp["blocks"]:
            short = b.get("short") or (b["kind"] == "other" and b["length"] <= 3.6)
            if b["kind"] == "other" and short:
                v = read_volume(b, out_dir, cfg["match"]["volumeMinConf"])
                if v is not None and v["kind"] == "volume":
                    blocks.append(v)
                    continue
                if b.get("short"):
                    continue  # 短くて巻数でもない断片は捨てる（雑音）
            blocks.append(read_block(b, out_dir))
        full = " ".join(x["text"] for x in blocks if x["text"])
        res.append({"spineId": sp["spineId"], "blocks": blocks, "fullSpineText": full})
    with open(os.path.join(out_dir, "ocr.json"), "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=1)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--config")
    a = ap.parse_args()
    res = run(a.out, load_config(a.config) if a.config else None)
    print(json.dumps({"spines": len(res)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
