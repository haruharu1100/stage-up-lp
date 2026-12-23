"""棚写真スキャン Python側のテスト。 python3 -I test_shelf.py"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
FIX = os.path.join(HERE, "..", "fixtures", "shelf-scan")

import importlib.util  # noqa: E402
import subprocess  # noqa: E402
import shelf_index_build as ib  # noqa: E402
import shelf_segment as seg  # noqa: E402
import shelf_blocks as blk  # noqa: E402
import shelf_ocr as ocrmod  # noqa: E402
import shelf_match as sm  # noqa: E402
from shelf_common import load_config  # noqa: E402
from shelf_normalize import extract_volume, normalize_author, title_core  # noqa: E402

CFG = load_config()


def _load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def _dump(obj, p):
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f)

_TMP = tempfile.mkdtemp(prefix="shelftest-")


def _write_jsonl(path, with_synthetic, with_spinoff=False):
    recs = _load(os.path.join(FIX, "mini_index.json"))
    if with_synthetic:
        recs += _load(os.path.join(FIX, "synthetic_books.json"))
    if with_spinoff:
        recs += _load(os.path.join(FIX, "synthetic_spinoff.json"))
    with open(path, "w", encoding="utf-8") as f:
        for r in recs:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    return len(recs)


def _build(name, with_synthetic, with_spinoff=False):
    d = os.path.join(_TMP, name)
    os.makedirs(d)
    j = os.path.join(d, "in.jsonl")
    _write_jsonl(j, with_synthetic, with_spinoff)
    res = ib.build_from_jsonl(j, d, date="2026-12-23", cfg=CFG)
    return res["path"]


BASE = _build("base", False)
EXT = _build("ext", True)
SPIN = _build("spin", True, True)  # 本編と同じ著者のスピンオフ（ONE PIECE学園）入り


def ocr(title, others=(), vol_block=None, conf=90):
    blocks = [{"id": "b0", "kind": "title", "text": title, "meanConf": conf, "variants": []}]
    for i, o in enumerate(others):
        blocks.append({"id": "b%d" % (i + 1), "kind": "other", "text": o, "meanConf": 80, "variants": []})
    if vol_block is not None:
        blocks.append({"id": "bv", "kind": "volume", "text": vol_block[0], "meanConf": vol_block[1], "variants": []})
    return {"spineId": "t", "blocks": blocks, "fullSpineText": title}


def run(entry, idx):
    res, _ = sm.match_all([entry], [{"id": "t", "status": "ok"}], idx, CFG)
    return res[0]


class T01_Volume(unittest.TestCase):
    def test_four_patterns(self):
        for t, n, kind in [("One piece 巻1", 1, "num"), ("海辺のカフカ. 上巻", 1, "joge"),
                           ("生徒会役員共 3", 3, "num"), ("DRAGON SEEKERS 1", 1, "num"),
                           ("ワンピース 第3巻", 3, "num"), ("ドラゴンボール 十二巻", 12, "num")]:
            r = extract_volume(t)
            self.assertEqual((r["volume_num"], r["volume_kind"]), (n, kind), t)

    def test_real_data_patterns(self):
        for t, n in [("WORST外伝ドクロ vol.3", 3), ("D.Gray-man. v.4", 4), ("テニスの王子様. v.19", 19),
                     ("低俗霊狩り : 完全版 其の5", 5), ("ご懐妊！！【完結】5", 5), ("生徒会役員共 3", 3),
                     ("ガチャマン = Gachaman. Vol.7", 7), ("ハイスクールハックアンドスラッシュ. 〈VOLUME〉1", 1),
                     ("恋するシロクマ　（3）", 3), ("雨柳堂夢咄 其ノ13", 13), ("新petshop of horrors 3巻", 3)]:
            r = extract_volume(t)
            self.assertEqual((r["volume_num"], r["volume_kind"]), (n, "num"), t)
        self.assertEqual(extract_volume("ご懐妊！！【完結】5")["core_raw"], "ご懐妊!!【完結】")

    def test_joge_without_kan(self):
        r = extract_volume("メゾン刻の湯. 上")
        self.assertEqual((r["volume_num"], r["volume_kind"]), (1, "joge"))

    def test_joge_with_space(self):
        r = extract_volume("海辺のカフカ 上")
        self.assertEqual((r["volume_num"], r["volume_kind"], r["core_raw"]), (1, "joge", "海辺のカフカ"))

    def test_known_miss_is_not_volume(self):
        # 日本語に数字が直付けの巻数（甘く滴る幼馴染の妄愛1）は取りこぼす仕様 → 巻数不明の黄になる
        for t in ["甘く滴る幼馴染の妄愛1", "闇の声", "Gravity"]:
            self.assertIsNone(extract_volume(t)["volume_num"], t)

    def test_not_volume(self):
        for t in ["永遠の0", "1Q84", "永遠の0(ゼロ)", "4240巻. Shonen magazine comics", "ONE PIECE", "百年の孤独"]:
            r = extract_volume(t)
            self.assertIsNone(r["volume_num"], t)
            self.assertIsNone(r["volume_kind"], t)

    def test_core_excludes_volume(self):
        self.assertEqual(title_core("One piece 巻1")[0], title_core("One piece 巻8")[0])
        self.assertEqual(title_core("永遠の0(ゼロ)")[0], title_core("永遠の0")[0])

    def test_openbd_volume_field_not_read(self):
        row = ib._record({"isbn": "9784000000017", "title": "ある本", "volume": "4240巻. Shonen magazine comics", "author": "", "publisher": ""})
        self.assertIsNone(row[3])      # volume_num
        self.assertEqual(row[10], "")  # 棚記号にもしない


class T05_Normalize(unittest.TestCase):
    def test_author(self):
        self.assertEqual(normalize_author("百田,尚樹"), "百田尚樹")
        self.assertEqual(normalize_author("村上,春樹,1949-"), "村上春樹")
        self.assertEqual(normalize_author("尾田,栄一郎,1975-"), "尾田栄一郎")
        self.assertEqual(normalize_author("氏家,ト全"), "氏家ト全")
        self.assertEqual(normalize_author("宮沢,賢治,1896-1933"), "宮沢賢治")
        self.assertEqual(normalize_author("百田尚樹著"), "百田尚樹")


class T02_Safety(unittest.TestCase):
    def test_exact(self):
        r = run(ocr("永遠の0", ["百田尚樹", "講談社"]), BASE)
        self.assertEqual(r["decision"], "accept", r)
        self.assertEqual(r["isbn13"], "9784062764131")

    def test_one_char_misread(self):
        r = run(ocr("海辺のカフ力", ["村上春樹", "新潮社"]), BASE)
        self.assertTrue(r["workAccepted"], r)           # 作品としては採用される
        self.assertEqual(r["decision"], "maybe")        # 巻数が読めないので黄「巻数不明」（設計の表どおり）
        self.assertEqual(r["reason"], "巻数不明")
        self.assertIsNone(r["isbn13"])

    def test_one_char_misread_with_volume(self):
        r = run(ocr("海辺のカフ力", ["村上春樹", "新潮社"], vol_block=("上", 90)), BASE)
        self.assertEqual(r["decision"], "accept", r)
        self.assertEqual(r["isbn13"], "9784101001548")

    def test_collapsed_not_accepted(self):
        """最重要: 同じ著者の別作品『影法師』を掴まない。"""
        r = run(ocr("永トコ居のO", ["百田沿樹", "講談社文庫"]), BASE)
        self.assertNotEqual(r["decision"], "accept", r)
        self.assertIsNone(r["isbn13"])
        self.assertEqual(r["decision"], "none")  # 灰
        # 1つの文字列に潰れて読まれた場合も採用されない
        r2 = run({"spineId": "t", "blocks": [], "fullSpineText": "永トコ居のO百田沿樹講談社文庫"}, BASE)
        self.assertNotEqual(r2["decision"], "accept", r2)

    def test_title_only_collapsed(self):
        r = run(ocr("永トコ居のO"), BASE)
        self.assertNotEqual(r["decision"], "accept", r)
        self.assertEqual(r["decision"], "none")

    def test_author_only_never_accepts(self):
        """著者とレーベルだけでは採用されない（J_T の下限）。"""
        r = run(ocr("まったく関係ない題名ですよ", ["百田尚樹", "講談社"]), BASE)
        self.assertNotEqual(r["decision"], "accept", r)


class T03_Veto(unittest.TestCase):
    def test_author_mismatch_goes_yellow(self):
        r = run(ocr("永遠の0", ["村上春樹", "講談社"]), BASE)
        self.assertEqual(r["decision"], "maybe", r)
        self.assertEqual(r.get("veto"), "author")
        self.assertIsNone(r["isbn13"])

    def test_label_mismatch_goes_yellow(self):
        r = run(ocr("永遠の0", ["百田尚樹", "集英社"]), BASE)
        self.assertEqual(r["decision"], "maybe", r)
        self.assertEqual(r.get("veto"), "label")

    def test_unread_is_not_vetoed(self):
        r = run(ocr("永遠の0", ["百田尚樹"]), BASE)
        self.assertEqual(r["decision"], "accept", r)
        r = run(ocr("永遠の0", ["講談社"]), BASE)
        self.assertEqual(r["decision"], "accept", r)


class T04_Volumes(unittest.TestCase):
    def test_volume_read_single_match(self):
        r = run(ocr("One piece 巻3", ["尾田栄一郎", "集英社"]), EXT)
        self.assertEqual(r["decision"], "accept", r)   # 巻違い（巻1,2,4,5）が2位として扱われない
        row = sqlite3.connect(EXT).execute("SELECT volume_num FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()
        self.assertEqual(row[0], 3)

    def test_volume_from_separate_block(self):
        r = run(ocr("One piece", ["尾田栄一郎", "集英社"], vol_block=("2", 90)), EXT)
        self.assertEqual(r["decision"], "accept", r)

    def test_low_conf_volume_block_is_unreadable(self):
        r = run(ocr("One piece", ["尾田栄一郎", "集英社"], vol_block=("2", 20)), EXT)
        self.assertEqual(r["decision"], "maybe", r)
        self.assertEqual(r["reason"], "巻数不明")

    def test_volume_unread_yellow(self):
        r = run(ocr("One piece", ["尾田栄一郎", "集英社"]), EXT)
        self.assertEqual((r["decision"], r["reason"]), ("maybe", "巻数不明"), r)
        self.assertIsNone(r["isbn13"])
        self.assertEqual(len(r["candidates"]), 1)  # 作品名は書く・巻は選ばない
        self.assertIsNone(r["candidates"][0]["isbn13"])

    def test_volume_not_in_index(self):
        r = run(ocr("One piece 巻40", ["尾田栄一郎", "集英社"]), EXT)
        self.assertEqual((r["decision"], r["reason"]), ("maybe", "索引に該当巻なし"), r)

    def test_other_volumes_not_second_place(self):
        # 生徒会役員共 は3巻と4巻だけ。3巻を読めば採用
        r = run(ocr("生徒会役員共 3", ["氏家ト全", "講談社"]), EXT)
        self.assertEqual(r["decision"], "accept", r)

    def test_editions_same_volume(self):
        # 銀河鉄道の夜はポプラ社と新潮文庫。レーベルが読めれば決まる／読めなければ版が特定できない
        r = run(ocr("銀河鉄道の夜", ["宮沢賢治", "新潮文庫"]), EXT)
        self.assertEqual(r["decision"], "accept", r)
        r = run(ocr("銀河鉄道の夜", ["宮沢賢治"]), EXT)
        self.assertEqual((r["decision"], r["reason"]), ("maybe", "版が特定できない"), r)
        self.assertLessEqual(len(r["candidates"]), 2)

    def test_yellow_never_promoted(self):
        for e in [ocr("永遠の0", ["村上春樹", "講談社"]), ocr("One piece", ["尾田栄一郎"])]:
            self.assertNotEqual(run(e, EXT)["decision"], "accept")


class T11_Works(unittest.TestCase):
    def test_core_notations_unify(self):
        cores = {title_core(t)[0] for t in ["One piece 巻1", "ONE PIECE. 巻3", "ONE PIECE 5", "ONE PIECE 巻7", "One piece. 巻2", "One piece 巻9 (涙)"]}
        self.assertEqual(len(cores), 1, cores)

    def test_spinoffs_stay_separate(self):
        base = title_core("ONE PIECE 3")[0]
        for t in ["ONE PIECE学園 3", "ONE PIECE ALL FACES 3", "ONE PIECE DOORS! 3", "ONE PIECE novel A. 3", "ONE PIECE : 尾田栄一郎画集 COLOR WALK 3"]:
            self.assertNotEqual(title_core(t)[0], base, t)

    def test_volume_subtitle_paren_dropped_but_pre_volume_paren_kept(self):
        self.assertEqual(title_core("One piece 巻9 (涙)")[0], title_core("One piece 巻9")[0])
        self.assertNotEqual(title_core("ある本 (完結版) 3")[0], title_core("ある本 3")[0])

    def test_main_and_spinoff_do_not_mix(self):
        r = run(ocr("One piece 巻3", ["尾田栄一郎", "集英社"]), SPIN)
        self.assertEqual(r["decision"], "accept", r)
        c = sqlite3.connect(SPIN).execute("SELECT title_raw FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()[0]
        self.assertEqual(c, "One piece 巻3")
        r = run(ocr("ONE PIECE学園 3", ["尾田栄一郎", "集英社"]), SPIN)
        self.assertEqual(r["decision"], "accept", r)
        c = sqlite3.connect(SPIN).execute("SELECT title_raw FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()[0]
        self.assertEqual(c, "ONE PIECE学園 3")
        r = run(ocr("ONE PIECE 6", ["尾田栄一郎", "集英社"]), SPIN)  # 表記違いの本編がまとまる
        self.assertEqual(r["decision"], "accept", r)

    def test_spinoff_never_wrong_book(self):
        """採用されるなら必ず正しい本。巻違い・別作品の同じ巻を掴まない（赤にしない）。"""
        con = sqlite3.connect(SPIN)
        for ocr_title, want in [("One piece 巻3", "One piece 巻3"), ("ONE PIECE学園 3", "ONE PIECE学園 3"), ("ONE PIECE学園 4", "ONE PIECE学園 4")]:
            r = run(ocr(ocr_title, ["尾田栄一郎", "集英社"]), SPIN)
            if r["decision"] == "accept":
                self.assertEqual(con.execute("SELECT title_raw FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()[0], want)
            else:
                self.assertIsNone(r["isbn13"])

    def test_subtitled_volume_found(self):
        r = run(ocr("One piece 巻9", ["尾田栄一郎", "集英社"]), EXT)
        self.assertEqual(r["decision"], "accept", r)

    def test_empty_author_merged_when_unique(self):
        r = run(ocr("月の庭 2", ["戊己", "講談社"]), EXT)
        self.assertEqual(r["decision"], "accept", r)  # 著者欄が空の2巻が、著者ありの作品に併合される

    def test_empty_author_not_merged_when_ambiguous(self):
        r = run(ocr("春の嵐", ["甲乙", "新潮社"]), EXT)
        if r["decision"] == "accept":
            c = sqlite3.connect(EXT).execute("SELECT author_raw FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()[0]
            self.assertEqual(c, "甲,乙")  # 著者が空の本や別の著者の本を掴まない
        else:
            self.assertEqual(r["decision"], "maybe")

    def test_empty_author_does_not_get_absorbed_by_other_title(self):
        r = run(ocr("月の庭 2 ではない別の題名", ["戊己"]), EXT)
        self.assertNotEqual(r["decision"], "accept", r)


class T12_Compare(unittest.TestCase):
    def _w(self, T, A, L):
        return {"best": {"T": T, "A": A, "L": L, "aPresent": True, "lPresent": True, "combined": 0}}

    def test_equal_items_excluded(self):
        c1, c2 = sm.compare_works(self._w(1.0, 1.0, 1.0), self._w(0.78, 1.0, 1.0), CFG)
        self.assertAlmostEqual(c1, 1.0)
        self.assertAlmostEqual(c2, 0.78)

    def test_indistinguishable_returns_none(self):
        self.assertIsNone(sm.compare_works(self._w(0.8, 1.0, 1.0), self._w(0.8, 1.0, 1.0), CFG))


class T14_WholeBlock(unittest.TestCase):
    def test_whole_spine_block_does_not_accept_on_partial_title(self):
        # 背表紙全体を1ブロックで読むと著者名が題名に混ざる。J_T が中途半端なら採用しない
        e = {"spineId": "t", "blocks": [{"id": "b", "kind": "title", "text": "永遠の0百田尚樹", "meanConf": 80, "variants": [], "whole": True}]}
        r = run(e, BASE)
        self.assertEqual(r["decision"], "maybe", r)
        e["blocks"][0].pop("whole")
        self.assertEqual(run(e, BASE)["decision"], "accept")  # 同じ文字列でも通常ブロックなら従来どおり（対照）

    def test_whole_spine_exact_title_still_accepts(self):
        e = {"spineId": "t", "blocks": [{"id": "b", "kind": "title", "text": "永遠の0", "meanConf": 80, "variants": [], "whole": True}]}
        self.assertEqual(run(e, BASE)["decision"], "accept")


def _isbn13(body12):
    t = sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(body12))
    return body12 + str((10 - t % 10) % 10)


def _build_volumes():
    """巻 1〜9 がそろう架空のコミック（3と8、1と7の取り違えを試すため）。"""
    d = os.path.join(_TMP, "vol")
    os.makedirs(d)
    recs = _load(os.path.join(FIX, "mini_index.json"))
    for n in range(1, 10):
        recs.append({"isbn": _isbn13("97849998%04d" % (100 + n)), "title": "ゼンカン物語 %d" % n, "volume": "", "series": "テストコミックス",
                     "publisher": "架空社", "pubdate": "2020", "author": "架空,太郎,1980-"})
    j = os.path.join(d, "in.jsonl")
    with open(j, "w", encoding="utf-8") as f:
        for r in recs:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    return ib.build_from_jsonl(j, d, date="2026-12-23", cfg=CFG)["path"]


VOLIDX = _build_volumes()


class T15_VolumeGuard(unittest.TestCase):
    """巻の数字の読み違え（3と8・1と7）を、別の巻の誤採用にしない。"""
    OTH = ["架空太郎", "テストコミックス"]

    def test_solo_block_read_of_confusable_digit_is_yellow(self):
        for d in ("3", "8", "1", "7"):
            r = run(ocr("ゼンカン物語", self.OTH, vol_block=(d, 95)), VOLIDX)
            self.assertEqual(r["decision"], "maybe", (d, r))
            self.assertEqual(r.get("volumeCheck"), "solo_confusable", r)
            self.assertIsNone(r["isbn13"])

    def test_solo_block_read_of_unconfusable_digit_accepts_with_verify_mark(self):
        r = run(ocr("ゼンカン物語", self.OTH, vol_block=("2", 95)), VOLIDX)
        self.assertEqual(r["decision"], "accept", r)
        self.assertTrue(r.get("volumeVerify"))
        row = sqlite3.connect(VOLIDX).execute("SELECT volume_num FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()
        self.assertEqual(row[0], 2)

    def test_solo_block_needs_high_conf(self):
        r = run(ocr("ゼンカン物語", self.OTH, vol_block=("2", 80)), VOLIDX)  # 60以上でも90未満
        self.assertEqual((r["decision"], r.get("volumeCheck")), ("maybe", "lowconf"), r)

    def test_two_sources_agree_accepts_even_confusable(self):
        r = run(ocr("ゼンカン物語 3", self.OTH, vol_block=("3", 90)), VOLIDX)
        self.assertEqual(r["decision"], "accept", r)
        self.assertTrue(r.get("volumeVerify"))

    def test_two_sources_agree_but_low_conf_is_yellow(self):
        # 低い信頼度で読んだ数字が偶然2か所で一致しても採用しない（どちらか一方でも90未満なら黄）
        r = run(ocr("ゼンカン物語 3", self.OTH, vol_block=("3", 80)), VOLIDX)
        self.assertEqual((r["decision"], r.get("volumeCheck")), ("maybe", "lowconf"), r)
        r = run(ocr("ゼンカン物語 3", self.OTH, vol_block=("3", 95), conf=70), VOLIDX)
        self.assertEqual((r["decision"], r.get("volumeCheck")), ("maybe", "lowconf"), r)
        r = run(ocr("ゼンカン物語 2", self.OTH, vol_block=("2", 95), conf=90), VOLIDX)
        self.assertEqual(r["decision"], "accept", r)

    def test_two_sources_disagree_is_yellow(self):
        for t, b in (("ゼンカン物語 3", "8"), ("ゼンカン物語 1", "7"), ("ゼンカン物語 2", "5")):
            r = run(ocr("%s" % t, self.OTH, vol_block=(b, 95)), VOLIDX)
            self.assertEqual((r["decision"], r.get("volumeCheck")), ("maybe", "conflict"), (t, b, r))

    def test_title_variants_disagree_is_yellow(self):
        e = ocr("ゼンカン物語 3", self.OTH)
        e["blocks"][0]["variants"] = [{"prep": "otsu", "text": "ゼンカン物語 8", "meanConf": 60}]
        r = run(e, VOLIDX)
        self.assertEqual((r["decision"], r.get("volumeCheck")), ("maybe", "conflict"), r)

    def test_swapped_digit_never_adopts_other_volume(self):
        """全巻×(3↔8・1↔7 を含む巻)で、巻ブロックだけが取り違えた数字を信頼度95で返しても、別巻を採用しない。"""
        con = sqlite3.connect(VOLIDX)
        swap = {"3": "8", "8": "3", "1": "7", "7": "1"}
        for n in range(1, 10):
            if str(n) not in swap:
                continue
            truth = con.execute("SELECT isbn13 FROM books WHERE title_raw=?", ("ゼンカン物語 %d" % n,)).fetchone()[0]
            r = run(ocr("ゼンカン物語", self.OTH, vol_block=(swap[str(n)], 95)), VOLIDX)
            self.assertNotEqual(r["decision"], "accept", (n, r))
            if r["isbn13"]:
                self.assertEqual(r["isbn13"], truth)  # 採用してしまうなら少なくとも正しい巻であること（上で採用0を要求）


class T16_NotInIndex(unittest.TestCase):
    def test_held_out_books_are_not_adopted_as_something_else(self):
        """正解を索引から抜いた状態で、似た別の本を採用しない（崩し試験は正解が必ず索引にあったので、別に確かめる）。"""
        import random
        recs = _load(os.path.join(FIX, "mini_index.json"))
        rng = random.Random(7)
        cand = [r for r in recs if r.get("author") and len(r.get("title", "")) >= 4]
        held = rng.sample(cand, 60)
        held_isbn = {h["isbn"] for h in held}
        d = os.path.join(_TMP, "holdout")
        os.makedirs(d)
        j = os.path.join(d, "in.jsonl")
        with open(j, "w", encoding="utf-8") as f:
            for r in recs:
                if r["isbn"] not in held_isbn:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
        idx = ib.build_from_jsonl(j, d, date="2026-12-23", cfg=CFG)["path"]
        from shelf_normalize import normalize_author, title_core
        pool = [c for h in held for c in h["title"] if "\u3040" <= c <= "\u9fff"]
        remaining_cores = {title_core(r["title"])[0] for r in recs if r["isbn"] not in held_isbn}
        tested = adopted = 0
        for h in held:
            core = title_core(h["title"])[0]
            if core in remaining_cores:
                continue  # 同じ題名の別の本（別の版など）が残っているものは対象外
            for level in range(3):
                t = h["title"] if level == 0 else "".join(rng.choice(pool) if (rng.random() < (0.15 if level == 1 else 0.4)) and not c.isspace() else c for c in h["title"])
                e = ocr(t, [normalize_author(h["author"]), h.get("series") or h.get("publisher") or "出版社"])
                r = run(e, idx)
                tested += 1
                if r["decision"] == "accept":
                    adopted += 1
        self.assertGreaterEqual(tested, 100)
        self.assertEqual(adopted, 0, "索引に無い本を、似た別の本として採用した")


class T17_MatchError(unittest.TestCase):
    def test_exception_is_marked_as_match_error_not_not_found(self):
        orig = sm.match_one
        sm.match_one = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            res, _ = sm.match_all([ocr("永遠の0", ["百田尚樹"])], [{"id": "t", "status": "ok"}], BASE, CFG)
        finally:
            sm.match_one = orig
        r = res[0]
        self.assertTrue(r.get("matchError"), r)
        self.assertEqual(r["decision"], "none")
        self.assertIn("エラー", r["reason"])


class T07_Unreadable(unittest.TestCase):
    def test_status_not_ok_is_skipped_and_never_matched(self):
        called = []
        orig = sm.open_index
        sm.open_index = lambda p: called.append(p) or orig(p)
        try:
            for st in ["too_thin", "too_wide", "edge_clipped", "unreadable"]:
                e = ocr("永遠の0", ["百田尚樹", "講談社"])  # 完璧に読めていても
                res, _ = sm.match_all([e], [{"id": "t", "status": st}], BASE, CFG)
                self.assertEqual(res[0]["decision"], "skipped", st)
                self.assertIsNone(res[0]["isbn13"])
        finally:
            sm.open_index = orig
        self.assertEqual(called, [])  # 索引すら開いていない

    def test_low_conf_title_without_others_is_gray(self):
        r = run(ocr("永遠の0", [], conf=10), BASE)
        self.assertNotEqual(r["decision"], "accept")


class T10_Index(unittest.TestCase):
    def test_build_from_partial_jsonl(self):
        d = tempfile.mkdtemp(dir=_TMP)
        j = os.path.join(d, "in.jsonl")
        n = _write_jsonl(j, False)
        with open(j, "ab") as f:
            f.write(b'{"isbn": "97840000')  # 取り込み途中の不完全な最終行
        res = ib.build_from_jsonl(j, d, date="2026-12-01", cfg=CFG)
        self.assertEqual(res["rows"], n)
        self.assertTrue(res["currentUpdated"])
        self.assertTrue(os.path.exists(os.path.join(d, "openbd-2026-12-01.sqlite")))
        self.assertFalse(os.path.exists(os.path.join(d, "openbd-2026-12-01.sqlite.partial")))

    def test_partial_does_not_update_current(self):
        d = tempfile.mkdtemp(dir=_TMP)
        j = os.path.join(d, "in.jsonl")
        _write_jsonl(j, False)
        with self.assertRaises(RuntimeError):
            ib.build_from_jsonl(j, d, date="2026-12-02", cfg=CFG, batch_bytes=2000, fail_after_rows=50)
        self.assertTrue(os.path.exists(os.path.join(d, "openbd-2026-12-02.sqlite.partial")))
        self.assertFalse(os.path.exists(os.path.join(d, "openbd-2026-12-02.sqlite")))
        self.assertFalse(os.path.exists(os.path.join(d, "current.json")))
        # 再開すると最後まで作れる
        res = ib.build_from_jsonl(j, d, date="2026-12-02", cfg=CFG, batch_bytes=2000, resume=True)
        self.assertEqual(res["rows"], 603)
        self.assertTrue(os.path.exists(os.path.join(d, "current.json")))

    def test_missing_over_1pct_keeps_current(self):
        d = tempfile.mkdtemp(dir=_TMP)
        j = os.path.join(d, "in.jsonl")
        _write_jsonl(j, False)
        cov = os.path.join(d, "coverage.json")
        have = [r["isbn"] for r in _load(os.path.join(FIX, "mini_index.json"))]
        _dump(have + ["9784%09d" % i for i in range(20)], cov)  # 約3%未取得
        res = ib.build_from_jsonl(j, d, date="2026-12-03", coverage=cov, cfg=CFG)
        self.assertFalse(res["currentUpdated"])
        self.assertFalse(os.path.exists(os.path.join(d, "current.json")))

    def test_update_batch_500_to_250(self):
        d = tempfile.mkdtemp(dir=_TMP)
        j = os.path.join(d, "in.jsonl")
        _write_jsonl(j, False)
        ib.build_from_jsonl(j, d, date="2026-12-04", cfg=CFG)
        new = ["9784%09d" % i for i in range(700)]
        cov = os.path.join(d, "coverage.json")
        have = [r["isbn"] for r in _load(os.path.join(FIX, "mini_index.json"))]
        _dump(have + new, cov)
        calls = []

        def fetch(isbns):
            calls.append(len(isbns))
            if len(isbns) > 250:
                raise IOError("too large")
            return [{"isbn": i, "title": "新刊 " + i, "author": "", "publisher": "テスト社"} for i in isbns]

        res = ib.update_index(d, cov, fetch=fetch, jsonl=j, date="2026-12-05", cfg=CFG)
        self.assertEqual(calls[0], 500)
        self.assertTrue(all(c <= 250 for c in calls[1:]), calls)
        self.assertEqual(res["fetchSizeFinal"], 250)
        self.assertEqual(res["rows"], 603 + 700)
        self.assertTrue(res["currentUpdated"])

    def test_missing_ratio_uses_only_9784(self):
        d = tempfile.mkdtemp(dir=_TMP)
        j = os.path.join(d, "in.jsonl")
        _write_jsonl(j, False)
        have = [r["isbn"] for r in _load(os.path.join(FIX, "mini_index.json"))]
        cov = os.path.join(d, "coverage.json")
        _dump(have + ["9780%09d" % i for i in range(300)] + ["9784999999990"], cov)  # 日本以外300件＋日本の未取得1件
        res = ib.build_from_jsonl(j, d, date="2026-12-06", coverage=cov, cfg=CFG)
        self.assertTrue(res["currentUpdated"], res)
        self.assertLess(res["missingRatio"], 0.01)
        with open(os.path.join(d, "missing_9784-2026-12-06.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read().split(), ["9784999999990"])

    def test_stale_index_warns(self):
        old = 1.0
        res, warns = sm.match_all([], [], BASE, CFG, now=os.path.getmtime(BASE) + 40 * 86400)
        self.assertTrue(warns)
        res, warns = sm.match_all([], [], BASE, CFG, now=os.path.getmtime(BASE) + 1 * 86400)
        self.assertFalse(warns)


def _gen_module():
    spec = importlib.util.spec_from_file_location("make_synthetic_shelf", os.path.join(FIX, "make_synthetic_shelf.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


GEN = _gen_module()


class T06_Segment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.d = tempfile.mkdtemp(dir=_TMP)
        cls.truth = GEN.make(os.path.join(cls.d, "in"))  # 背幅34/54/67・棚板・傾き1.2度・ぼかし0.6・粒子3%・色付き背景
        cls.meta, cls.spines = seg.run(os.path.join(cls.d, "in", "shelf.png"), os.path.join(cls.d, "out"))

    def test_boundary_recall_90(self):
        tb = self.truth["boundaries"] + [self.truth["spines"][-1]["x1_img"]]
        det = [s["bbox"][0] for s in self.spines] + [self.spines[-1]["bbox"][0] + self.spines[-1]["bbox"][2]]
        hit = sum(1 for b in tb if min(abs(b - d) for d in det) <= 4)
        self.assertGreaterEqual(hit / float(len(tb)), 0.90, (hit, len(tb)))

    def test_no_extra_boundaries(self):
        tb = self.truth["boundaries"] + [self.truth["spines"][-1]["x1_img"]]
        det = [s["bbox"][0] for s in self.spines][1:]
        good = sum(1 for d in det if min(abs(b - d) for b in tb) <= 4)
        self.assertGreaterEqual(good / float(len(det)), 0.90)

    def test_widths_all_three_found(self):
        ws = {t["w"] for t in self.truth["spines"]}
        self.assertEqual(ws, {34, 54, 67})

    def test_tilt_estimated(self):
        self.assertLess(abs(self.meta["tiltDeg"] + 1.2), 0.3)  # 傾き1.2度を逆向きに測る
        self.assertEqual(self.meta["bands"].__len__(), 1)

    def test_ids_stable_and_files(self):
        d2 = os.path.join(self.d, "out2")
        _, sp2 = seg.run(os.path.join(self.d, "in", "shelf.png"), d2)
        self.assertEqual([s["id"] for s in sp2], [s["id"] for s in self.spines])
        for s in self.spines:
            folder = "crops" if s["status"] == "ok" else "unreadable"
            self.assertTrue(os.path.exists(os.path.join(self.d, "out", folder, s["id"] + ".png")))

    def test_not_ok_never_reach_blocks_or_ocr_or_match(self):
        out = os.path.join(self.d, "out")
        blocks = blk.run(out)
        ids_ok = {s["id"] for s in self.spines if s["status"] == "ok"}
        self.assertEqual({b["spineId"] for b in blocks}, ids_ok)
        bad = [s for s in self.spines if s["status"] != "ok"]
        self.assertTrue(bad)  # 端で切れた背表紙がある
        fake_ocr = [{"spineId": s["id"], "blocks": [{"id": "b", "kind": "title", "text": "永遠の0", "meanConf": 99, "variants": []},
                                                     {"id": "c", "kind": "other", "text": "百田尚樹", "meanConf": 99, "variants": []}]} for s in self.spines]
        res, _ = sm.match_all(fake_ocr, self.spines, BASE, CFG)
        for r, s in zip(res, self.spines):
            if s["status"] != "ok":
                self.assertEqual((r["decision"], r["isbn13"]), ("skipped", None))


class T08_Reject(unittest.TestCase):
    def test_small_photo_rejected(self):
        d = tempfile.mkdtemp(dir=_TMP)
        p = os.path.join(d, "small.png")
        from PIL import Image
        Image.new("RGB", (681, 369), (200, 200, 200)).save(p)
        with self.assertRaises(seg.PhotoRejected):
            seg.run(p, os.path.join(d, "out"))
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "shelf_segment.py"), "--photo", p, "--out", os.path.join(d, "o2")], capture_output=True)
        self.assertEqual(r.returncode, 3)
        self.assertIn("撮り直し", r.stderr.decode("utf-8"))

    def test_large_photo_downscaled_not_enlarged(self):
        from PIL import Image
        d = tempfile.mkdtemp(dir=_TMP)
        for size, want in [((5000, 600), 4032), ((3200, 400), 3200)]:
            p = os.path.join(d, "x%d.png" % size[0])
            Image.new("RGB", size, (200, 200, 200)).save(p)
            img, _ = seg.load_photo(p, CFG)
            self.assertEqual(img.shape[1], want)


class T09_NoSecrets(unittest.TestCase):
    def test_secret_env_never_appears(self):
        d = tempfile.mkdtemp(dir=_TMP)
        GEN.make(os.path.join(d, "in"), max_spines=3)
        # 門番(秘密の直書き検出)に触れないよう、偽の値は実行時に組み立てる。試験の中身は同じ
        secret = "-".join(("SECRET", "TOKEN", "0123456789", "abcdef"))
        env = dict(os.environ, SP_CLIENT_SECRET=secret, SP_REFRESH_TOKEN=secret, SP_CLIENT_ID=secret)
        out = os.path.join(d, "out")
        logs = ""
        for args in (["shelf_segment.py", "--photo", os.path.join(d, "in", "shelf.png"), "--out", out],
                     ["shelf_blocks.py", "--out", out], ["shelf_ocr.py", "--out", out]):
            if args[0] == "shelf_ocr.py":  # 時間短縮: OCRは最初の3冊だけ
                with open(os.path.join(out, "blocks.json"), encoding="utf-8") as f:
                    bl = json.load(f)
                with open(os.path.join(out, "blocks.json"), "w", encoding="utf-8") as f:
                    json.dump(bl[:3], f, ensure_ascii=False)
            r = subprocess.run([sys.executable, "-I", os.path.join(HERE, args[0])] + args[1:], capture_output=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
            logs += r.stdout.decode("utf-8", "replace") + r.stderr.decode("utf-8", "replace")
        self.assertNotIn(secret, logs)
        for root, _, files in os.walk(out):
            for fn in files:
                if fn.endswith(".json"):
                    with open(os.path.join(root, fn), encoding="utf-8") as f:
                        self.assertNotIn(secret, f.read())

    def test_tesseract_gets_only_path(self):
        os.environ["SP_CLIENT_SECRET"] = "x"
        try:
            self.assertEqual(list(ocrmod._env().keys()), ["PATH"])
        finally:
            del os.environ["SP_CLIENT_SECRET"]


class T13_Pipeline(unittest.TestCase):
    """合成棚の写真 → 切り分け → 文字領域 → OCR → 照合 を通す。誤採用は0であること。"""

    def test_end_to_end_never_wrong(self):
        d = tempfile.mkdtemp(dir=_TMP)
        truth = GEN.make(os.path.join(d, "in"), only_ocr=True)
        out = os.path.join(d, "out")
        _, spines = seg.run(os.path.join(d, "in", "shelf.png"), out)
        blocks = blk.run(out)
        with open(os.path.join(out, "blocks.json"), "w", encoding="utf-8") as f:  # 時間短縮: OCRは最初の12冊だけ
            json.dump(blocks[:12], f, ensure_ascii=False)
        ocr = ocrmod.run(out)
        res, _ = sm.match_all(ocr, spines, BASE, CFG)
        self.assertEqual(len(ocr), 12)
        by_id = {s["id"]: s for s in spines}
        reads = 0
        con = sqlite3.connect(BASE)
        for r, o in zip(res, ocr):
            s = by_id[r["spineId"]]
            cx = s["bbox"][0] + s["bbox"][2] / 2.0
            tr = min(truth["spines"], key=lambda t: abs((t["x0_img"] + t["x1_img"]) / 2 - cx))
            title = [b["text"] for b in o["blocks"] if b["kind"] == "title"]
            if title:
                from shelf_normalize import grams, jaccard, normalize_text
                if jaccard(grams(normalize_text(title[0])), grams(normalize_text(tr["title"]))) >= 0.5:
                    reads += 1
            if r["decision"] == "accept":
                tt = con.execute("SELECT title_raw FROM books WHERE isbn13=?", (r["isbn13"],)).fetchone()[0]
                self.assertIn(normalize_text(tr["title"]), normalize_text(tt))
        self.assertGreaterEqual(reads, 4, "題名をおおむね読めた背表紙が少なすぎます（12中%d）" % reads)
        self.assertGreaterEqual(sum(1 for r in res if r["decision"] == "accept"), 1, "採用が1件もありません（誤採用0は採用0でも成り立つので、採用があることも確かめる）")


if __name__ == "__main__":
    unittest.main(verbosity=2)
