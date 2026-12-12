# -*- coding: utf-8 -*-
"""Elysium 缓存淘汰回归：enforce 删长期文件时同步索引，不留悬空条目。

覆盖：
  A 超限按 mtime 淘汰：最旧的长期文件先删，对应索引条目一并移除
  B 幸存文件的索引条目原样保留（file 路径与 last_at 不动）
  C today 层被淘汰不碰索引（today 不在索引里，条目数不增不减）
  D 清完不残留悬空条目：索引里每条 file 都真实存在

用法：
    python verify_cache_evict.py
环境：ELYSIUM_HOME 指向临时目录，进程内导入 main，绝不触碰真实数据目录。
"""
import os
import shutil
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp(prefix="verify_cache_evict_")
os.environ["ELYSIUM_HOME"] = os.path.join(TMP, "home")
os.makedirs(os.environ["ELYSIUM_HOME"], exist_ok=True)
sys.path.insert(0, REPO)
import main                                                    # noqa: E402

MB = 1024 * 1024
RESULTS = []


def record(name, cond, expect, actual):
    RESULTS.append(bool(cond))
    mark = "[PASS] " if cond else "[FAIL] "
    print("%s%-46s | 期望 %s | 实际 %s" % (mark, name, expect, actual), flush=True)


def mk_long(cache, key, mb, age_days):
    p = cache.path_long(key, "mp3")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.truncate(mb * MB)
    old = time.time() - age_days * 86400
    os.utime(p, (old, old))
    cache._remember_long(key, p, {})
    return p


def mk_today(cache, key, mb, age_days):
    p = cache.path_today(key, "mp3")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.truncate(mb * MB)
    old = time.time() - age_days * 86400
    os.utime(p, (old, old))
    return p


def scenario(root):
    """A(40MB, 9天) / T(40MB, 5天) / B(40MB, 2天)：限 64MB 应淘汰 A+T，留 B。"""
    cache = main.MediaCache(root)
    a = mk_long(cache, "trackAAA", 40, 9)
    b = mk_long(cache, "trackBBB", 40, 2)
    t = mk_today(cache, "trackTTT", 40, 5)
    idx_before = cache.load_index()
    cache.enforce(64)                     # limit_mb=64 → max(64, 64) = 64MB
    idx_after = cache.load_index()
    return cache, a, b, t, idx_before, idx_after


def main_test():
    # A + D：A 的索引条目应随文件一起被移除
    cache, a, b, t, before, after = scenario(os.path.join(TMP, "s1"))
    record("A 索引条目随淘汰文件移除", "trackAAA" not in after and "trackAAA" in before,
           "trackAAA 条目被删", "在" if "trackAAA" in after else "已删")
    record("B 幸存者条目保留且路径不变",
           after.get("trackBBB", {}).get("file") == b,
           b, after.get("trackBBB", {}).get("file"))
    record("B last_at 不被 enforce 动",
           after.get("trackBBB", {}).get("last_at") == before["trackBBB"]["last_at"],
           "原值", after.get("trackBBB", {}).get("last_at"))
    record("D 索引无悬空条目",
           all(os.path.isfile(v.get("file") or "") for v in after.values()),
           "每条 file 都存在",
           "%d 条全在" % len(after) if all(os.path.isfile(v.get("file") or "")
                                          for v in after.values()) else "有悬空")
    record("淘汰后体积 ≤ 上限（64MB）", cache.stat()["size"] <= 64 * MB,
           "<=64MB", "%dMB" % (cache.stat()["size"] // MB))
    record("被删文件确实不在盘上",
           not os.path.isfile(a) and os.path.isfile(b),
           "A 删 / B 在", "A %s / B %s" % (
               "删" if not os.path.isfile(a) else "在",
               "在" if os.path.isfile(b) else "删"))

    # C：today 被淘汰不影响索引条目数（T 本就不该进索引）
    record("C 索引只含长期条目", set(after) == {"trackBBB"},
           "仅 trackBBB", sorted(after))


if __name__ == "__main__":
    main_test()
    shutil.rmtree(TMP, ignore_errors=True)
    print("=" * 60)
    print("结果: %d/%d 通过" % (sum(RESULTS), len(RESULTS)))
    sys.exit(0 if all(RESULTS) else 1)
