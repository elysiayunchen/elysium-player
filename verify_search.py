# -*- coding: utf-8 -*-
"""搜索聚合回归：has_more 翻页语义 + 跨源折叠口径。

背景（2026-11-20 搜索修复批次）：
  S1 主站现在经常一页给不满 size 条（实测 kuwo 搜「夜曲」一页 11 条但
     total=3188），旧 has_more 用「满页才有更多」把翻页掐死在第 1~2 页 →
     改为优先信上游 total，本页一条没给即翻尽，无 total 才退回满页启发式。
  S2 酷我曲名带「-原曲：…」尾巴时与网易云同名行折不拢 → 「原曲」入副标题词表。
  S3 上游脏字符（零宽 \u200b 等 / 全角｜ 制表 │）会让两行打印一模一样却
     折不拢 → _PUNCT_RE / foldText 洗掉（前后端同口径）。

断言：
  H1 欠条数但有 total → 还有下一页（旧逻辑 False）
  H2 空页即翻尽；单源空页不硬算 total
  H3 无 total 退回满页启发式；total=page*size 即无下一页
  H4 字符串 total 归一
  F1-F4 折叠用例：原曲尾巴 / 零宽字符 / │|｜ / 副标题剥离，且时长差 >4s 仍不折
  A1 _as_total 归一（int / 数字串 / None / 乱串 / bool 防穿透）

用法：python verify_search.py   （stub search_any，全程离线，CI core job 可收）
"""
import io
import os
import sys
import tempfile

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

REPO = os.path.dirname(os.path.abspath(__file__))
home = tempfile.mkdtemp(prefix="elysium_reg_")
os.environ["ELYSIUM_HOME"] = home
os.chdir(REPO)
sys.path.insert(0, REPO)

import main  # noqa: E402

OK = []


def check(name, got, want):
    ok = got == want
    OK.append(ok)
    print(("[PASS] " if ok else "[FAIL] ") + name + ("" if ok else "  -> got %r want %r" % (got, want)))


def item(p, name, artist, dur=200):
    return {"id": name + p, "name": name, "artist": artist, "duration": dur,
            "platform": p, "album_name": "", "album_id": "", "cover": "",
            "minfo": [], "time": None, "sign": None}


STUB = {"kuwo": (0, None), "wyy": (0, None)}   # (本页条数, total)


def stub_search_any(platform, keyword, page=1, size=20, keepalive=False):
    n, total = STUB.get(platform, (0, None))
    return {"list": [item(platform, "歌%d" % i, "人") for i in range(n)],
            "total": total}


main.search_any = stub_search_any


def scenario(kuwo, wyy):
    STUB["kuwo"], STUB["wyy"] = kuwo, wyy


# --- has_more 语义 ---
# kuwo 欠条数(11) 但 total=3188 → 还有下一页（旧逻辑会 False）
scenario((11, 3188), (11, 333))
d = main.search_all("夜曲", 1, 20)
check("欠页+total -> has_more", d["has_more"], True)
# 两源都空 → 翻尽
scenario((0, None), (0, None))
d = main.search_all("夜曲", 1, 20)
check("空页 -> has_more False", d["has_more"], False)
check("空页 -> empty 两源", sorted(d["empty"]), ["kuwo", "wyy"])
# 欠条数且无 total（gd 口径）→ 退回满页启发式
scenario((5, None), (5, None))
d = main.search_all("夜曲", 1, 20)
check("欠页无total -> False", d["has_more"], False)
scenario((20, None), (20, None))
d = main.search_all("夜曲", 1, 20)
check("满页无total -> True", d["has_more"], True)
# total 恰好等于 page*size → 没有下一页
scenario((20, 20), (20, 20))
d = main.search_all("夜曲", 1, 20)
check("total=page*size -> False", d["has_more"], False)
# total 是字符串数字也能归一
scenario((11, "3188"), (11, None))
d = main.search_all("夜曲", 1, 20)
check("str total 归一 -> True", d["has_more"], True)
# 一源空页一源有货：空源不算 more，有货源算
scenario((0, None), (11, 3188))
d = main.search_all("夜曲", 2, 20)
check("单源空页时按另一源", d["has_more"], True)
check("空源进 empty", d["empty"], ["kuwo"])
# 第 3 页 total 说明没货了（60 = 3*20）→ 无下一页
scenario((3, 60), (3, 60))
d = main.search_all("夜曲", 3, 20)
check("page3 total=60 -> False", d["has_more"], False)
# 第 3 页 total=63 → 还剩 3 条，有下一页
scenario((3, 63), (3, 63))
d = main.search_all("夜曲", 3, 20)
check("page3 total=63 -> True", d["has_more"], True)

# --- 折叠口径 ---
ku = item("kuwo", "月半小夜曲-原曲：ハーフムーン·セレナーデ", "李克勤", 290)
wy = item("wyy", "月半小夜曲", "李克勤", 290)
d = main.search_all("n0", 1, 20)  # 占位，直接测 fold_items
f = main.fold_items([ku, wy])
check("原曲尾巴折上", len(f), 1)
check("原曲尾巴 rep 优先酷我", f[0]["platform"], "kuwo")

z1 = item("kuwo", "月半小夜曲", "李克勤", 290)
z2 = item("wyy", "月半小夜曲\u200b", "李克勤", 290)
f = main.fold_items([z1, z2])
check("零宽字符折上", len(f), 1)

b1 = item("kuwo", "月半小夜曲 (live │ 典藏)", "BENI", 200)
b2 = item("wyy", "月半小夜曲 (live | 典藏)", "BENI", 200)
b3 = item("kuwo", "月半小夜曲 (live ｜ 典藏)", "BENI", 200)
f = main.fold_items([b1, b2, b3])
check("│/|/｜ 折上", len(f), 1)

# 防误伤：不同歌不受清洗影响（时长都在 ±4s 内，只考察副标题剥离）
x1 = item("kuwo", "江南", "林俊杰", 260)
x2 = item("wyy", "江南", "林俊杰", 262)
x3 = item("wyy", "江南-《你很》电影片头曲", "林俊杰", 260)
f = main.fold_items([x1, x2, x3])
check("江南三变体折成一行", len(f), 1)

# 时长差异 >4s 且都有时长 → 不折（防误伤口径不变）
y1 = item("kuwo", "夜曲", "周杰伦", 226)
y2 = item("wyy", "夜曲", "周杰伦", 300)
f = main.fold_items([y1, y2])
check("时长差>4 不折", len(f), 2)

# _as_total 归一
check("_as_total int", main._as_total(3188), 3188)
check("_as_total str", main._as_total("3188"), 3188)
check("_as_total None", main._as_total(None), None)
check("_as_total 乱串", main._as_total("abc"), None)
check("_as_total bool 防穿透", main._as_total(True), None)

print("=== %d/%d passed" % (sum(OK), len(OK)))
sys.exit(0 if all(OK) else 1)
