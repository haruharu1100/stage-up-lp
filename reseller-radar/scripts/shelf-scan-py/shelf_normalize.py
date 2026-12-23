"""正規化と巻数の取り出し（索引側・OCR側で同じ関数を使う）。標準ライブラリのみ。"""
import re
import unicodedata

# OCR誤読の対応表（暫定）
_CONFUSE = {}
for _c in "Oo〇○":
    _CONFUSE[_c] = "0"
for _c in "lI|":
    _CONFUSE[_c] = "1"
for _c in "ー一－―-−‐–—":
    _CONFUSE[_c] = "ー"

_KANJI_DIGIT = {"〇": 0, "零": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_KANJI_UNIT = {"十": 10, "百": 100}


def kanji_to_int(s):
    """漢数字（一〜九百九十九）→ int。読めなければ None。"""
    if not s:
        return None
    total, cur, seen = 0, None, False
    for ch in s:
        if ch in _KANJI_DIGIT:
            cur = _KANJI_DIGIT[ch]
            seen = True
        elif ch in _KANJI_UNIT:
            total += (1 if cur is None else cur) * _KANJI_UNIT[ch]
            cur = None
            seen = True
        else:
            return None
    if cur is not None:
        total += cur
    return total if seen else None


def _num(s):
    s = s.strip()
    if re.fullmatch(r"\d{1,3}", s):
        v = int(s)
    else:
        v = kanji_to_int(s)
    if v is None or v < 1 or v > 999:
        return None
    return v


def _to_hiragana(s):
    out = []
    for ch in s:
        o = ord(ch)
        if 0x30A1 <= o <= 0x30F6:  # カタカナ → ひらがな
            out.append(chr(o - 0x60))
        else:
            out.append(ch)
    return "".join(out)


def normalize_text(s):
    """比較用の文字列: NFKC・OCR誤読の統一・かな統一・空白と記号を除く・小文字化。"""
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", s).lower()  # 先に小文字化（ONE PIECE と One piece を同じ核にする。大文字Iの1化はここで外れる）
    s = "".join(_CONFUSE.get(c, c) for c in s)
    s = _to_hiragana(s)
    return "".join(c for c in s if unicodedata.category(c)[0] in ("L", "N"))


def grams(s):
    """文字2-gramの集合。1文字だけならその1文字。"""
    if not s:
        return set()
    if len(s) == 1:
        return {s}
    return {s[i:i + 2] for i in range(len(s) - 1)}


def jaccard(a, b):
    if not a or not b:
        return 0.0
    inter = len(a & b)
    return inter / float(len(a) + len(b) - inter)


# ---- 著者 ----
_YEARS = re.compile(r"\d{3,4}\s*-\s*(\d{3,4})?")
_ROLE_TAIL = re.compile(r"(原作|著|作|画|編|訳|監修|絵)+$")


def normalize_author(raw):
    """`村上,春樹,1949-` → 村上春樹 など。複数著者は連結して1つの文字列。
    かな統一やOCR誤読の対応は掛けない（見た目のまま）。比較用の鍵は author_key()。"""
    if not raw:
        return ""
    s = unicodedata.normalize("NFKC", raw)
    s = _YEARS.sub(" ", s)
    s = re.sub(r"[／/]", " ", s)
    parts = []
    for seg in s.split():
        seg = re.sub(r"[,、，・;；]", "", seg)
        seg = _ROLE_TAIL.sub("", seg)
        if seg:
            parts.append(seg)
    return "".join(parts)


def author_key(raw):
    """著者の比較用の鍵（normalize_author のあと normalize_text を掛ける）。"""
    return normalize_text(normalize_author(raw))


# ---- 巻数 ----
_KANJI_NUM = r"[〇零一二三四五六七八九十百]+"
_NUM = r"(?:\d{1,3}|" + _KANJI_NUM + ")"
_TAIL_PAREN = re.compile(r"\s*[(（\[［][^()（）\[\]［］]*[)）\]］]\s*$")
_KANA_PAREN = re.compile(r"[(（][ぁ-んァ-ヶー・\s]+[)）]")
_UNIT = r"(?:巻|集|冊|話)"
_JOGE = {"上": 1, "中": 2, "下": 3}


def _match_volume(t):
    """末尾から順に最初に合った型を返す。(start, num, kind) か None。"""
    # 1. ピリオド＋上中下
    m = re.search(r"[.．。]\s*([上中下])\s*巻?\s*$", t)
    if m:
        return m.start(), _JOGE[m.group(1)], "joge"
    # 2. 巻＋数（空白か先頭の後ろ）
    m = re.search(r"(?:(?<=\s)|^)巻\s*(" + _NUM + r")\s*$", t)
    if m:
        v = _num(m.group(1))
        if v:
            return m.start(), v, "num"
    # 1b. 空白＋上中下（実データに「海辺のカフカ 上」がある。設計の表に無い追加）
    m = re.search(r"(?<=\s)([上中下])\s*巻?\s*$", t)
    if m and t[:m.start()].strip():
        return m.start(), _JOGE[m.group(1)], "joge"
    # 3. 第N巻 / N巻 / N集 / N冊 / N話
    m = re.search(r"第?\s*(" + _NUM + r")\s*" + _UNIT + r"\s*$", t)
    if m:
        v = _num(m.group(1))
        if v:
            return m.start(), v, "num"
    # 3b. 実データ(175万件)で多かった書き方: vol.N / v.N / 其のN / 〈VOLUME〉N / 】N
    for pat, grp_start in ((r"vol\.?\s*(\d{1,3})\s*$", False), (r"(?<![a-z])v\.\s*(\d{1,3})\s*$", False),
                           (r"其[のノ]\s*(" + _NUM + r")\s*$", False), (r"[〈<]?volume[〉>]?\s*(\d{1,3})\s*$", False),
                           (r"】\s*(\d{1,3})\s*$", True), (r"[(（]\s*(\d{1,3})\s*[)）]\s*$", False)):
        m = re.search(pat, t, re.IGNORECASE)
        if m:
            v = _num(m.group(1))
            if v:
                return (m.start(1) if grp_start else m.start()), v, "num"
    # 4. 空白区切りの末尾の数字（くっついた数字は巻数にしない: 永遠の0, 1Q84）
    m = re.search(r"(?<=\s)(" + _NUM + r")\s*$", t)
    if m:
        s = m.group(1)
        if re.fullmatch(r"\d{1,3}", s):  # 空白区切りは算用数字のみ（「一」など漢字は題名の一部のことが多い）
            v = _num(s)
            if v:
                return m.start(), v, "num"
    return None


def extract_volume(title):
    """題名から巻数を取り出す。
    戻り値: {"core_raw": 巻数を除いた題名, "volume_num": int|None, "volume_kind": "num"|"joge"|None}
    取り出せないときは volume_num=None, volume_kind=None（core_raw は NFKC後の題名）。"""
    t = unicodedata.normalize("NFKC", title or "").strip()
    tail = ""
    body = t
    r = _match_volume(body)
    if r is None:
        m = _TAIL_PAREN.search(body)
        if m:
            tail = body[m.start():]
            body = body[:m.start()]
            r = _match_volume(body)
    if r is None:
        return {"core_raw": t, "volume_num": None, "volume_kind": None}
    start, num, kind = r
    # 巻数のあとの括弧書きは「その巻だけの副題」（One piece 巻9 (涙)）。作品を区別しないので核から除く。
    # 巻数より前の括弧（（完結版）など）は残る
    return {"core_raw": body[:start].rstrip(" 　:：-").strip(), "volume_num": num, "volume_kind": kind}


def title_core(title):
    """巻数の表記と、仮名だけの括弧書きを除いた比較用の題名。(core, volume_num, volume_kind)"""
    v = extract_volume(title)
    raw = _KANA_PAREN.sub("", v["core_raw"])
    return normalize_text(raw), v["volume_num"], v["volume_kind"]
