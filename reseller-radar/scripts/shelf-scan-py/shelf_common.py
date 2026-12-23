"""棚写真スキャン 共通部品（設定の読み込み・索引の場所・ログ）。
秘密情報は一切扱わない。環境変数は読まない・出力しない。"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "shelf_scan_config.json")
INDEX_DIR = os.path.join(os.path.expanduser("~"), "ShelfScanIndex")


def load_config(path=None, overrides=None):
    """設定を {セクション: {名前: 値}} の平らな辞書で返す。overrides は {"match.acceptMinS1": 0.4}。"""
    with open(path or CONFIG_PATH, encoding="utf-8") as f:
        raw = json.load(f)
    cfg = {}
    for sec, items in raw.items():
        if sec.startswith("_"):
            continue
        cfg[sec] = {k: v["value"] for k, v in items.items()}
    for key, val in (overrides or {}).items():
        sec, _, name = key.partition(".")
        if sec not in cfg or name not in cfg[sec]:
            raise KeyError("未知の設定項目: " + key)
        cfg[sec][name] = val
    return cfg


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def index_age_days(path, now=None):
    return ((now or time.time()) - os.path.getmtime(path)) / 86400.0


def current_index_path(index_dir=None):
    d = index_dir or INDEX_DIR
    p = os.path.join(d, "current.json")
    if not os.path.exists(p):
        return None
    with open(p, encoding="utf-8") as f:
        return json.load(f).get("path")
