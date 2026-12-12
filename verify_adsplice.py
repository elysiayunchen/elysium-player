# -*- coding: utf-8 -*-
"""Elysium 拼接/试听检测验证（酷我免费档「试听片段+广告」流，2026-11-19 诊断落地）。

关注点：
  A _frame_scan 纯函数：单一采样率 / 混采样率（拼接铁证）/ 垃圾垫料容错 / ADTS
  B m4a_mvhd_duration：v0/v1 双版本、moov 缺失、截断
  C head_audit_buf 纯分析：拼接、大小截断、整文件帧扫截断、m4a/flac 时长比对、
    want<60 不判定、探测失败不误杀
  D probe_one 端到端（fake urlopen）：spliced/truncated/dur_real 进结果，
    码率按实测时长算（不按编出来的标称时长）
  E resolve_clean_url 换档梯子（fake）：脏档 → 干净档 / 全脏保底 / container 跟随
  L 实测烟囱（--live，可选）：真实酷我脏条目（539121879 mp3）应标拼接、
    干净 m4a（6239986）不标。网络不可达时 SKIP，不算失败。

用法：
    python verify_adsplice.py            # 全部（离线组）
    python verify_adsplice.py --live     # 附带真实上游实测
    python verify_adsplice.py --only=A,C # 只跑指定组
环境：ELYSIUM_HOME 指向临时目录，绝不触碰真实 data.json。
"""
import argparse
import os
import shutil
import struct
import sys
import tempfile
import time
import traceback
import urllib.request

REPO = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, REPO)
RESULTS = []
TMP_ROOT = os.path.join(tempfile.gettempdir(), "elysium_adsplice_verify")

_groups = []
group = lambda name: (lambda f: (_groups.append((name, f)), f)[1])  # noqa: E731


def record(group_name, name, verdict, expect, actual):
    RESULTS.append({"group": group_name, "name": name, "verdict": verdict,
                    "expect": expect, "actual": actual})
    mark = {"PASS": "[PASS] ", "FAIL": "[FAIL] ", "WARN": "[WARN] ", "SKIP": "[SKIP] "}[verdict]
    print("%s%-8s %s | 期望 %s | 实际 %s" % (mark, group_name, name, expect, actual), flush=True)


def ok(g, name, cond, expect, actual):
    record(g, name, "PASS" if cond else "FAIL", expect, actual)
    return bool(cond)


# --------------------------------------------------------------------------
# 合成音频字节
# --------------------------------------------------------------------------
def mp3_frame(sr=44100, br=128, mpeg1=True):
    """一根合法 MP3 帧（MPEG1 Layer3 或 MPEG2 Layer3）。"""
    brs1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
    brs2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
    srs1 = [44100, 48000, 32000]
    srs2 = [22050, 24000, 16000]
    if mpeg1:
        b1, bi, si, spf = 0xFB, brs1.index(br), srs1.index(sr), 1152
        fsz = int(144 * br * 1000 / sr)
    else:
        b1, bi, si, spf = 0xF3, brs2.index(br), srs2.index(sr), 576
        fsz = int(72 * br * 1000 / sr)
    hdr = bytes([0xFF, b1, (bi << 4) | (si << 2), 0x00])
    return hdr + b"\x00" * (fsz - 4), spf


def mp3_stream(n_frames, sr=44100, br=128, mpeg1=True):
    body, spf = mp3_frame(sr, br, mpeg1)
    fsz = len(body)
    return body * n_frames, fsz, spf, sr


def adts_frame(sr=44100):
    idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
           16000, 12000, 11025, 8000, 7350].index(sr)
    fsz = 64
    hdr = bytes([0xFF, 0xF1, (0 << 6) | (idx << 2) | 0x02, 0x80 | (fsz >> 11),
                 (fsz >> 3) & 0xFF, ((fsz & 0x07) << 5) & 0xFF, 0x00])
    return hdr + b"\x00" * (fsz - 7), 1024, sr


def m4a_head(timescale=44100, duration=286 * 44100, version=0):
    """ftyp + moov(mvhd v0/v1)：时长写进 box，moov 在头部窗口内。"""
    ftyp = struct.pack(">I", 24) + b"ftypM4A \x00\x00\x00\x00M4A mp42isom"
    if version == 0:
        payload = b"\x00\x00\x00\x00" + struct.pack(">IIII", 0, 0, timescale, duration)
        payload += b"\x00" * (4 + 2 + 10 + 36 + 24 + 4)          # rate/vol/res/matrix/pre/next
        mvhd = struct.pack(">I", 108) + b"mvhd" + payload
    else:
        payload = b"\x01\x00\x00\x00" + struct.pack(">QQIQ", 0, 0, timescale, duration)
        payload += b"\x00" * (4 + 2 + 10 + 36 + 24 + 4)
        mvhd = struct.pack(">I", 116) + b"mvhd" + payload
    moov = struct.pack(">I", len(mvhd) + 8) + b"moov" + mvhd
    return ftyp + moov


def flac_head(sr=44100, total=273 * 44100, bd=16, ch=2):
    """裸 fLaC 头 + STREAMINFO（total 样本数折算时长）。
    注：带 ID3 前缀的 FLAC 会被 sniff_container 判成 mp3（_MAGIC 既有口径），
    审计函数里另用 STREAMINFO 反查兜住（见 main.head_audit_buf）。"""
    b = bytearray(34)
    b[0:2] = (4096).to_bytes(2, "big")
    b[2:4] = (4096).to_bytes(2, "big")
    v = (sr << 44) | ((ch - 1) << 41) | ((bd - 1) << 36) | total
    b[10:18] = v.to_bytes(8, "big")
    return b"fLaC" + bytes([0, 0, 0, 34]) + bytes(b)


# --------------------------------------------------------------------------
# fake urlopen
# --------------------------------------------------------------------------
class FakeResp(object):
    """按 Range 头切片返回固定字节；200 模式返回全量并带 Content-Length。"""

    def __init__(self, body, range_ok=True):
        self.body = body
        self.range_ok = range_ok
        self.status = 206 if range_ok else 200

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    @property
    def headers(self):
        if self.range_ok:
            return {"Content-Range": "bytes 0-%d/%d" % (len(self.body) - 1, len(self.body))}
        return {"Content-Length": str(len(self.body))}

    def read(self, n=-1):
        return self.body[:n] if self.range_ok else self.body[:n]


def install_fake_urlopen(routes):
    """routes: {url: bytes 或 FakeResp}。未登记的 URL 抛错（测试不该碰真网）。"""
    real = urllib.request.urlopen

    def fake(req, timeout=12):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        hit = routes.get(url)
        if hit is None:
            raise OSError("no route for %s" % url)
        return hit if isinstance(hit, FakeResp) else FakeResp(hit)
    urllib.request.urlopen = fake
    return real


# --------------------------------------------------------------------------
# A：_frame_scan
# --------------------------------------------------------------------------
@group("A")
def group_A():
    import main
    body, _fsz, spf, sr = mp3_stream(120)
    frames, srs, dur, _brs = main._frame_scan(body, mpeg=True)
    ok("A", "纯 44.1k 流帧数", frames == 120, "120", frames)
    ok("A", "纯 44.1k 流采样率集合", srs == {44100}, "{44100}", srs)
    ok("A", "纯流头内秒数", abs(dur - 120 * spf / sr) < 0.05, "≈3.13s", dur)

    body2, _, _, _ = mp3_stream(60, sr=24000, br=80, mpeg1=False)
    frames, srs, _, _b = main._frame_scan(body + body2, mpeg=True)
    ok("A", "拼接流采样率集合", srs == {44100, 24000}, "{44100,24000}", srs)

    garbage = os.urandom(2048)
    frames, srs, _, _b = main._frame_scan(garbage, mpeg=True)
    ok("A", "纯垃圾零帧", frames == 0, "0", frames)

    # 垫料夹着正常流：误码不破坏帧计数太多（sync 逐字节滑动自愈）
    body3, _, _, _ = mp3_stream(80)
    frames, srs, _, _b = main._frame_scan(body3 + garbage + body3, mpeg=True)
    ok("A", "垃圾夹层后仍扫出后段", frames >= 80, "≥80", frames)

    a1, spf, sr = adts_frame(44100)
    a2, _, _ = adts_frame(24000)
    frames, srs, _, _b = main._frame_scan(a1 * 20 + a2 * 20, mpeg=False)
    ok("A", "ADTS 混采样率", srs == {44100, 24000}, "{44100,24000}", srs)
    frames, srs, _, _b = main._frame_scan(a1 * 20, mpeg=False)
    ok("A", "ADTS 单采样率", srs == {44100}, "{44100}", srs)


# --------------------------------------------------------------------------
# B：m4a_mvhd_duration
# --------------------------------------------------------------------------
@group("B")
def group_B():
    import main
    d = main.m4a_mvhd_duration(m4a_head(timescale=44100, duration=286 * 44100))
    ok("B", "mvhd v0 实测时长", d == 286.0, "286.0", d)
    d = main.m4a_mvhd_duration(m4a_head(timescale=1000, duration=273123, version=1))
    ok("B", "mvhd v1 实测时长", d == 273.12, "273.12", d)
    d = main.m4a_mvhd_duration(b"\x00\x00\x00\x10ftypisom" + b"\x00" * 64)
    ok("B", "无 mvhd 返回 None", d is None, "None", d)
    d = main.m4a_mvhd_duration(b"")
    ok("B", "空缓冲不崩", d is None, "None", d)


# --------------------------------------------------------------------------
# C：head_audit_buf
# --------------------------------------------------------------------------
@group("C")
def group_C():
    import main

    # 正常完整 mp3（标称一致）：全绿
    body, _, _, _ = mp3_stream(150)
    res = main.head_audit_buf(body, size=417 * 1500, want_dur=300)
    ok("C", "正常流不标", not res["spliced"] and not res["truncated"], "不标", res["note"] or "clean")

    # 拼接流（前段混 24k 帧）：spliced
    dirty = mp3_stream(100)[0] + mp3_stream(6, sr=24000, br=80, mpeg1=False)[0] + mp3_stream(60)[0]
    res = main.head_audit_buf(dirty, size=417 * 1500, want_dur=300)
    ok("C", "拼接流标 spliced", res["spliced"], "True", res["note"])

    # 大小截断 + 整文件进窗帧扫截断：标称 262s 实际 2.6s（6 秒广告 mp3 的垫料都不垫版）
    ad, _, _, _ = mp3_stream(100)
    res = main.head_audit_buf(ad, size=len(ad), want_dur=262)
    ok("C", "广告 mp3 标 truncated", res["truncated"], "True", res["note"])
    ok("C", "截断带回实测时长", res.get("dur_real") is not None and res["dur_real"] < 10,
       "<10s", res.get("dur_real"))

    # 只触发大小规则的版（文件超出 64KB 窗口）：truncated 但给不出 dur_real
    ad_big, _, _, _ = mp3_stream(229)
    res = main.head_audit_buf(ad_big, size=len(ad_big), want_dur=262)
    ok("C", "超窗广告标 truncated", res["truncated"], "True", res["note"])

    # want<60 不判定：铃声/短音频不误杀
    res = main.head_audit_buf(ad, size=len(ad), want_dur=30)
    ok("C", "短标称不判定", not res["truncated"] and not res["spliced"], "不标", res["note"])

    # m4a：mvhd 时长 vs 标称
    res = main.head_audit_buf(m4a_head(duration=286 * 44100, timescale=44100),
                              size=3491148, want_dur=286)
    ok("C", "m4a 正常", not res["truncated"] and res["dur_real"] == 286.0,
       "286.0 不标", (res["dur_real"], res["note"]))
    res = main.head_audit_buf(m4a_head(duration=60 * 44100, timescale=44100),
                              size=3491148, want_dur=286)
    ok("C", "m4a 截断", res["truncated"], "True", res["note"])

    # flac：STREAMINFO 时长比对
    res = main.head_audit_buf(flac_head(total=273 * 44100), size=49000000, want_dur=273)
    ok("C", "flac 正常", not res["truncated"] and abs(res["dur_real"] - 273) < 1,
       "≈273 不标", (res["dur_real"], res["note"]))
    res = main.head_audit_buf(flac_head(total=90 * 44100), size=49000000, want_dur=273)
    ok("C", "flac 截断", res["truncated"], "True", res["note"])

    # ADTS 拼接
    a1, _, _ = adts_frame(44100)
    a2, _, _ = adts_frame(16000)
    res = main.head_audit_buf(a1 * 30 + a2 * 30, size=999999, want_dur=262)
    ok("C", "ADTS 拼接", res["spliced"], "True", res["note"])

    # M800 型垫料流：头窗恒定 320k 真歌（垫料在头窗之外），大小/标称折算
    # avg≈240k 与头窗码率差 25% → truncated（码率一致性判据）
    m800, _, _, _ = mp3_stream(250, sr=44100, br=320)
    res = main.head_audit_buf(m800, size=8200000, want_dur=273)
    ok("C", "M800 型垫料流标 truncated", res["truncated"], "True", res["note"])

    # 干净 320k CBR：头窗恒定 320k，avg≈320k 一致 → 不标
    c320, _, _, _ = mp3_stream(150, sr=44100, br=320)
    res = main.head_audit_buf(c320, size=10920000, want_dur=273)
    ok("C", "干净 320k 不标", not res["spliced"] and not res["truncated"],
       "不标", res["note"] or "clean")

    # VBR 型（头窗码率散布，主码率占比 <95%）：不进码率判据，不误报
    vbr = mp3_stream(60, sr=44100, br=320)[0] + mp3_stream(60, sr=44100, br=256)[0]
    res = main.head_audit_buf(vbr, size=10920000, want_dur=273)
    ok("C", "VBR 散布不误报", not res["spliced"] and not res["truncated"],
       "不标", res["note"] or "clean")

    # 探测失败不误杀：空头
    res = main.head_audit_buf(b"", size=0, want_dur=262)
    ok("C", "空响应不标", not res["spliced"] and not res["truncated"], "不标", res["note"])

    # 网络失败：head_audit 返回探测失败 note
    real = install_fake_urlopen({})
    try:
        res = main.head_audit("http://fake.invalid/x", 262)
        ok("C", "网络失败不误杀", not res["spliced"] and not res["truncated"]
           and res["note"].startswith("探测失败"), "探测失败", res["note"])
    finally:
        urllib.request.urlopen = real


# --------------------------------------------------------------------------
# D：probe_one 端到端
# --------------------------------------------------------------------------
@group("D")
def group_D():
    import main
    dirty = mp3_stream(100)[0] + mp3_stream(6, sr=24000, br=80, mpeg1=False)[0] + mp3_stream(60)[0]
    # 垫到真实 m4a 量级（~3.4MB）：否则大小规则（16kbps 折算时长上限）会把它误标
    clean_m4a = m4a_head(timescale=44100, duration=286 * 44100) + b"\x00" * 3490000
    real = install_fake_urlopen({
        "http://fake.invalid/dirty.mp3": dirty,
        "http://fake.invalid/clean.m4a": clean_m4a,
    })
    rp_real = main.resolve_play_url
    try:
        main.resolve_play_url = lambda plat, sid, fmt, br, st=None, sg=None, nm=None, **k: (
            "http://fake.invalid/dirty.mp3" if sid == "d1" else "http://fake.invalid/clean.m4a")
        main._PROBE_CACHE.clear()

        out = main.probe_one("kuwo", "d1", "mp3", "128", "1", "1", duration=273, name="x")
        ok("D", "脏流 spliced", out["valid"] and out["spliced"], "True",
           (out["valid"], out.get("reason") or "spliced"))
        # 码率必须与实测口径自洽：有 dur_real 就按它算（不按编出来的标称 273s
        # 伪装 128k），没有 dur_real 才落到标称折算
        expect_kbps = int(round(len(dirty) * 8 / float(out["dur_real"] or 273) / 1000))
        ok("D", "脏流码率与实测口径自洽", out["kbps"] == expect_kbps,
           "≈%dk" % expect_kbps, out["kbps"])

        main._PROBE_CACHE.clear()
        out = main.probe_one("kuwo", "c1", "mp3", "128", "1", "1", duration=286, name="x")
        ok("D", "干净 m4a 不标", out["valid"] and not out["spliced"] and not out["truncated"],
           "不标", (out["spliced"], out["truncated"]))
        ok("D", "m4a 实测时长进 dur_real", out["dur_real"] == 286.0, "286.0", out["dur_real"])
        ok("D", "码率按实测时长算", out["kbps"] == int(round(len(clean_m4a) * 8 / 286.0 / 1000)),
           "≈98k", out["kbps"])
    finally:
        urllib.request.urlopen = real
        main.resolve_play_url = rp_real
        main._PROBE_CACHE.clear()


# --------------------------------------------------------------------------
# E：resolve_clean_url 换档梯子
# --------------------------------------------------------------------------
@group("E")
def group_E():
    import main
    dirty = mp3_stream(100)[0] + mp3_stream(6, sr=24000, br=80, mpeg1=False)[0] + mp3_stream(60)[0]
    clean = m4a_head(timescale=44100, duration=273 * 44100) + b"\x00" * 3490000
    real = install_fake_urlopen({
        "http://fake.invalid/dirty128": dirty,
        "http://fake.invalid/dirty320": dirty,
        "http://fake.invalid/cleanflac": clean,
    })
    rp_real = main.resolve_play_url
    main._AUDIT_CACHE.clear()
    try:
        def fake_rp(plat, sid, fmt, br, st=None, sg=None, nm=None, **k):
            if (fmt, str(br)) == ("mp3", "128"):
                return "http://fake.invalid/dirty128"
            if (fmt, str(br)) == ("mp3", "320"):
                return "http://fake.invalid/dirty320"
            return "http://fake.invalid/cleanflac"
        main.resolve_play_url = fake_rp
        url, res = main.resolve_clean_url("kuwo", "s1", "mp3", "128", "1", "1", "n", 273)
        ok("E", "脏 128 换到干净 flac", url == "http://fake.invalid/cleanflac", "cleanflac", url)
        ok("E", "返回审计结果", "container" in res, "有 container", res.get("container"))
        ok("E", "container 跟随实际容器", res.get("container") == "m4a", "m4a", res.get("container"))

        # 全脏：保留原档（fake 对所有档都回 dirty320，所以「原档」也是它）
        main.resolve_play_url = lambda *a, **k: "http://fake.invalid/dirty320"
        main._AUDIT_CACHE.clear()
        url, res = main.resolve_clean_url("kuwo", "s2", "mp3", "128", "1", "1", "n", 273)
        ok("E", "全脏保底原档", url == "http://fake.invalid/dirty320", "dirty320", url)

        # 请求档本身干净：不换档
        main.resolve_play_url = lambda *a, **k: "http://fake.invalid/cleanflac"
        main._AUDIT_CACHE.clear()
        url, res = main.resolve_clean_url("kuwo", "s3", "flac", "2000", "1", "1", "n", 273)
        ok("E", "干净档不动", url == "http://fake.invalid/cleanflac", "cleanflac", url)
    finally:
        urllib.request.urlopen = real
        main.resolve_play_url = rp_real
        main._AUDIT_CACHE.clear()


# --------------------------------------------------------------------------
# L：实测烟囱（--live）。上游轮换：同一首歌 mp3:128 每次可能给 M500 拼接流 /
# 干净 aac / 短试听 mp3，所以不预判 clean 或 dirty，而是拿全文件帧扫做
# 独立裁判，断言「头窗判定与全文件事实一致」——这才是审计器的可信度口径。
# --------------------------------------------------------------------------
def _full_scan(buf, mpeg=True):
    """无帧数上限的全文件帧扫（verify 自带版，与 main._frame_scan 同规则）。"""
    i, n = 0, len(buf)
    srs, samples = set(), 0
    BR = [[0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
          [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]]
    SR = [[44100, 48000, 32000], [22050, 24000, 16000]]
    while i + 8 <= n:
        if buf[i] == 0xFF and (buf[i + 1] & 0xE0) == 0xE0:
            ver, layer = (buf[i + 1] >> 3) & 3, (buf[i + 1] >> 1) & 3
            bi, si = (buf[i + 2] >> 4) & 0xF, (buf[i + 2] >> 2) & 3
            pad = (buf[i + 2] >> 1) & 1
            if layer == 1 and ver in (2, 3) and bi not in (0, 0xF) and si != 3:
                br = BR[0 if ver == 3 else 1][bi]
                sr = SR[0 if ver == 3 else 1][si]
                fsz = int(144 * br * 1000 / sr) + pad if ver == 3 \
                    else int(72 * br * 1000 / sr) + pad
                if 24 <= fsz and i + fsz <= n:
                    srs.add(sr)
                    samples += 1152 if ver == 3 else 576
                    i += fsz
                    continue
        i += 1
    dur = round(samples / next(iter(srs)), 1) if srs else 0.0
    return srs, dur


@group("L")
def group_L():
    import main
    for sid, dur, desc in (("539121879", 273, "已知脏条目"), ("6239986", 286, "上游轮换条目")):
        try:
            url = main.resolve_play_url("kuwo", sid, "mp3", "128", "1", "1", "晴天")
        except Exception as e:  # noqa: BLE001
            record("L", "id=%s" % sid, "SKIP", desc, "上游不可达: %s" % str(e)[:80])
            continue
        res = main.head_audit(url, dur)
        import urllib.request as _uq
        req = _uq.Request(url, headers={"User-Agent": main.UA})
        with _uq.urlopen(req, timeout=60) as r:
            full = r.read()
        fmt2, _ = main.sniff_container(full[:16])
        if fmt2 == "mp3":
            srs, fdur = _full_scan(full)
            want_spliced = len(srs) > 1
            want_trunc = fdur > 0 and dur >= 60 and fdur < dur * 0.6
            # truncated 检测对「结构完整但内容短」的流（m4a/flac/整文件进窗 mp3）
            # 才有独立意义；mp3 拼接流头窗测不到全文件时长，spliced 已隐含警示，
            # 所以 want_trunc 时 truncated 或 spliced 至少其一为真即可
            ok("L", "id=%s 头窗与全文件一致" % sid,
               res["spliced"] == want_spliced
               and (res["truncated"] or res["spliced"] or not want_trunc),
               "spliced=%s trunc∈{spliced,trunc}(全文件=%.0fs/%ds)" % (want_spliced, fdur, dur),
               "spliced=%s trunc=%s(%s)" % (res["spliced"], res["truncated"],
                                            res["note"] or "clean"))
        else:
            # 非 mp3（aac/m4a）：头窗给不出拼接判定，只验不误报 spliced
            ok("L", "id=%s 非 mp3 不标拼接" % sid, not res["spliced"],
               "spliced=False", res["note"] or "clean")


def report(elapsed):
    n_pass = sum(1 for r in RESULTS if r["verdict"] == "PASS")
    n_fail = sum(1 for r in RESULTS if r["verdict"] == "FAIL")
    n_warn = sum(1 for r in RESULTS if r["verdict"] == "WARN")
    n_skip = sum(1 for r in RESULTS if r["verdict"] == "SKIP")
    lines = ["# Elysium 拼接/试听检测验证报告", "",
             "- 结果: PASS %d / FAIL %d / WARN %d / SKIP %d（%.1fs）" % (
                 n_pass, n_fail, n_warn, n_skip, elapsed), ""]
    cur = None
    for r in RESULTS:
        if r["group"] != cur:
            cur = r["group"]
            lines.append("## 组 %s" % cur)
        lines.append("- [%s] %s | 期望 %s | 实际 %s" % (
            r["verdict"], r["name"], r["expect"], r["actual"]))
    return "\n".join(lines)


def main():
    global TMP_ROOT
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--live", action="store_true", help="附带真实上游实测（组 L）")
    args = ap.parse_args()
    want = lambda g: not args.only or g in args.only.split(",")  # noqa: E731
    os.environ["ELYSIUM_HOME"] = os.path.join(TMP_ROOT, "home")
    os.makedirs(os.environ["ELYSIUM_HOME"], exist_ok=True)
    t0 = time.time()
    try:
        if want("A"):
            group_A()
        if want("B"):
            group_B()
        if want("C"):
            group_C()
        if want("D"):
            group_D()
        if want("E"):
            group_E()
        if want("L") and args.live:
            group_L()
    except Exception:                                       # noqa: BLE001
        record("X", "脚本异常", "FAIL", "无异常", traceback.format_exc()[-800:])
    rep = report(time.time() - t0)
    out = os.path.join(REPO, "adsplice_report.md")
    with open(out, "w", encoding="utf-8") as f:
        f.write(rep)
    print("\n" + rep)
    print("[report] " + out)
    shutil.rmtree(TMP_ROOT, ignore_errors=True)
    fails = sum(1 for r in RESULTS if r["verdict"] == "FAIL")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
