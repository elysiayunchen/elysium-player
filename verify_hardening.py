# -*- coding: utf-8 -*-
"""Elysium 稳健性回归（2026-11-20 加固批次）。

背景：上游 CDN 断流是常态（当天现场：播放到一半卡死、脏流换档），
把「断流」当异常处理而不是当结束处理，才不会再往曲库里塞残文件。

覆盖：
  A 下载截断（Content-Length 声明 1MB 只给 600KB）→ 任务 error、目录干净、
    .part 不残留；完整流仍能正常落盘
  B 缓存预热截断 → 不落 today 缓存（否则每次播都只听一半）；完整流正常缓存
  C 媒体代理断流：带 Content-Length 的 / 不带（分块）的都要立刻关连接，
    客户端不许挂死；完整流逐字节一致
  D POST 请求体 8MB 上限 → 413，且服务存活（对应 verify_edge 的老 WARN）
  E 统计聚合与收听写入并发 → 不再 RuntimeError: dictionary changed size

用法：python verify_hardening.py   （本地 stub 上游，全程离线，CI core job 可收）
环境：ELYSIUM_HOME 指向临时目录，绝不触碰真实 data.json。
"""
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

REPO = os.path.dirname(os.path.abspath(__file__))
HOME = tempfile.mkdtemp(prefix="elysium_hard_")
os.environ["ELYSIUM_HOME"] = HOME
os.environ.pop("ELYSIUM_MEDIA_PROXY", None)      # 默认直连
os.chdir(REPO)
sys.path.insert(0, REPO)

import main  # noqa: E402

OK = []


def check(name, cond, expect, actual):
    OK.append(bool(cond))
    print("%s%-46s | 期望 %s | 实际 %s" % ("[PASS] " if cond else "[FAIL] ",
                                         name, expect, actual), flush=True)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# --------------------------------------------------------------------------
# stub 上游：/ok 完整 1MB；/trunc 声明 1MB 只发 600KB；/chunk 无 Content-Length
# --------------------------------------------------------------------------
BODY = bytes(range(256)) * 4096                  # 1,048,576B，逐字节可比对


class Stub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/trunc"):
            self.send_response(200)
            self.send_header("Content-Length", str(len(BODY)))
            self.end_headers()
            self.wfile.write(BODY[:600000])
            self.wfile.flush()
            self.close_connection = True
            return
        if self.path.startswith("/chunk"):
            self.send_response(200)
            self.end_headers()                   # 不给长度：客户端按「读到关」处理
            self.wfile.write(BODY[:300000])
            self.wfile.flush()
            self.close_connection = True
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(BODY)))
        self.end_headers()
        self.wfile.write(BODY)


stub_port = free_port()
stub = ThreadingHTTPServer(("127.0.0.1", stub_port), Stub)
stub.daemon_threads = True
threading.Thread(target=stub.serve_forever, daemon=True).start()
STUB = "http://127.0.0.1:%d" % stub_port

# 应用侧本地服务（不跑 main() 的追踪线程，只挂 Handler）
app_port = free_port()
app = ThreadingHTTPServer(("127.0.0.1", app_port), main.Handler)
app.daemon_threads = True
app.request_queue_size = 64
threading.Thread(target=app.serve_forever, daemon=True).start()


def http(method, path, body=b"", headers=None, timeout=8):
    hs = {"Host": "127.0.0.1:%d" % app_port, "Connection": "close"}
    hs.update(headers or {})
    if "Content-Length" not in hs and (method == "POST" or body):
        hs["Content-Length"] = str(len(body))
    raw = ("%s %s HTTP/1.1\r\n" % (method, path)).encode()
    raw += "".join("%s: %s\r\n" % (k, v) for k, v in hs.items()).encode("latin-1", "replace")
    raw += b"\r\n" + body
    s = socket.create_connection(("127.0.0.1", app_port), timeout=timeout)
    s.settimeout(timeout)
    s.sendall(raw)
    buf = b""
    try:
        while True:
            c = s.recv(65536)
            if not c:
                break
            buf += c
    except socket.timeout:
        pass
    s.close()
    head, _, payload = buf.partition(b"\r\n\r\n")
    try:
        st = int(head.split()[1])
    except (IndexError, ValueError):
        st = 0
    return st, payload


# --------------------------------------------------------------------------
# A 下载截断
# --------------------------------------------------------------------------
DL = os.path.join(HOME, "dl")
os.makedirs(DL, exist_ok=True)
main.STORE.apply("settings", {"download_dir": DL, "dup_policy": "overwrite",
                              "concurrency": 1, "write_tags": False,
                              "save_lyric": False})
main.audit_cached = lambda *a, **k: {}            # 审计不是本组关注点，按干净处理


def wait_dl(tid, deadline=25.0):
    t0 = time.time()
    while time.time() - t0 < deadline:
        for t in main.DM.snapshot():
            if t["id"] == tid and t["state"] not in ("queued", "running"):
                return t
        time.sleep(0.2)
    return {"state": "timeout", "error": ""}


def dl_item(sid, name):
    return {"id": sid, "platform": "kuwo", "name": name, "artist": "加固",
            "album_name": "回归", "duration": 200, "cover": "",
            "minfo": [{"format": "mp3", "bitrate": "320"}], "time": None, "sign": None}


main.upstream = lambda act, params=None: {"url": STUB + "/trunc"}   # 只服务 getUrl
tid = main.DM.add(dl_item("trunc1", "截断测试"), "320", DL)
t = wait_dl(tid)
left = sorted(os.listdir(DL)) if os.path.isdir(DL) else []
check("A1 截断下载 → 任务 error", t["state"] == "error" and "断流" in (t["error"] or ""),
      "error/含断流", "%s / %s" % (t["state"], t["error"]))
check("A2 截断下载不留残件", left == [], "目录为空", left)

main.upstream = lambda act, params=None: {"url": STUB + "/ok"}
tid = main.DM.add(dl_item("ok1", "完整测试"), "320", DL)
t = wait_dl(tid)
check("A3 完整下载 → done", t["state"] == "done", "done", t["state"])
p = t.get("path") or ""
size = os.path.getsize(p) if p and os.path.isfile(p) else -1
check("A4 落盘字节与上游一致", size == len(BODY), len(BODY), size)
if p and os.path.isfile(p):
    with open(p, "rb") as f:
        check("A5 落盘内容逐字节一致", f.read() == BODY, "identical", "compare")

# --------------------------------------------------------------------------
# B 缓存预热截断
# --------------------------------------------------------------------------
KEY_T = "hard_trunc_key"
before_files = set()
main.CACHE.warm(KEY_T, STUB + "/trunc", "mp3", "today")
t0 = time.time()
while KEY_T in main.CACHE.warming and time.time() - t0 < 25:
    time.sleep(0.2)
check("B1 截断预热不落 today 缓存", main.CACHE.find(KEY_T, "today") is None,
      None, main.CACHE.find(KEY_T, "today"))

KEY_OK = "hard_ok_key"
main.CACHE.warm(KEY_OK, STUB + "/ok", "mp3", "today")
t0 = time.time()
while KEY_OK in main.CACHE.warming and time.time() - t0 < 25:
    time.sleep(0.2)
p = main.CACHE.find(KEY_OK, "today")
size = os.path.getsize(p) if p else -1
check("B2 完整预热落缓存且字节一致", bool(p) and size == len(BODY), len(BODY), size)
check("B3 预热占位已释放", KEY_OK not in main.CACHE.warming and KEY_T not in main.CACHE.warming,
      "空", sorted(main.CACHE.warming))

# --------------------------------------------------------------------------
# C 媒体代理断流：必须立刻关连接（keep-alive 下不许挂死）
# --------------------------------------------------------------------------
def stream(url_path, timeout=8):
    """不带 Connection: close 的请求：只有服务端主动关连接才会结束。"""
    hs = {"Host": "127.0.0.1:%d" % app_port}
    raw = ("GET %s HTTP/1.1\r\n" % url_path).encode()
    raw += "".join("%s: %s\r\n" % (k, v) for k, v in hs.items()).encode()
    raw += b"\r\n"
    s = socket.create_connection(("127.0.0.1", app_port), timeout=timeout)
    s.settimeout(timeout)
    s.sendall(raw)
    buf, t0 = b"", time.time()
    eof = False
    try:
        while True:
            c = s.recv(65536)
            if not c:
                eof = True
                break
            buf += c
            if time.time() - t0 > timeout:
                break
    except socket.timeout:
        pass
    s.close()
    return buf.partition(b"\r\n\r\n")[2], eof, time.time() - t0


payload, eof, dt = stream("/api/media?key=hard_c1&ext=mp3&url=" +
                          main.urllib.parse.quote(STUB + "/trunc", safe=""))
check("C1 声明长度的截断流：连接被关（不挂死）", eof and dt < 6,
      "EOF < 6s", "eof=%s %.1fs" % (eof, dt))
check("C2 截断流已发出的字节 = 上游给的字节", len(payload) == 600000,
      600000, len(payload))

payload, eof, dt = stream("/api/media?key=hard_c2&ext=mp3&url=" +
                          main.urllib.parse.quote(STUB + "/chunk", safe=""))
check("C3 无长度的分块断流同样关连接", eof and dt < 6, "EOF < 6s",
      "eof=%s %.1fs" % (eof, dt))
check("C4 分块断流字节数正确", len(payload) == 300000, 300000, len(payload))

payload, eof, dt = stream("/api/media?key=hard_c3&ext=mp3&url=" +
                          main.urllib.parse.quote(STUB + "/ok", safe=""))
check("C5 完整流逐字节一致", payload == BODY, "identical",
      "len=%d eof=%s" % (len(payload), eof))

# --------------------------------------------------------------------------
# D POST 请求体上限
# --------------------------------------------------------------------------
big = 8 * 1024 * 1024 + 1
st, body = http("POST", "/api/rpc", b'{"fn":"search"}',
                {"Content-Length": str(big), "Content-Type": "application/json"},
                timeout=6)
check("D1 超 8MB body → 413", st == 413, 413, st)
st, _ = http("GET", "/api/store")
check("D2 413 之后服务存活", st == 200, 200, st)

# --------------------------------------------------------------------------
# E 统计聚合 vs 收听写入并发
# --------------------------------------------------------------------------
plays = main.STORE.data.setdefault("plays", {})
for i in range(400):
    plays["seed%d" % i] = {"days": {time.strftime("%Y-%m-%d"): 1},
                           "meta": {"name": "n%d" % i, "artist": "a", "platform": "kuwo"}}
stop = {"v": False}
errs = []


def writer():
    i = 0
    while not stop["v"]:
        with main.STORE.lock:
            plays["live%d" % i] = {"days": {time.strftime("%Y-%m-%d"): 2},
                                   "meta": {"name": "live", "artist": "b"}}
        i += 1
        time.sleep(0.0005)


th = threading.Thread(target=writer, daemon=True)
th.start()
try:
    for _ in range(300):
        main.stats_summary()
        main.taste_profile()
except Exception as e:                                     # noqa: BLE001
    errs.append(repr(e))
stop["v"] = True
th.join(timeout=2)
check("E1 并发聚合不抛 RuntimeError", not errs, "无异常", errs[:3] or "无")
snap = main.store_view(["plays"]).get("plays") or {}
check("E2 store_view 拿到写入前的完整副本", isinstance(snap, dict) and "seed0" in snap,
      "含 seed0", "keys=%d" % len(snap))
with main.STORE.lock:
    main.STORE.data["plays"]["probe_after"] = {"days": {}, "meta": {}}
check("E3 拷贝不随原字典变化", "probe_after" not in snap, "不含 probe_after",
      "probe_after" in snap)

print("\n结果：%d/%d PASS" % (sum(OK), len(OK)))
sys.exit(0 if all(OK) else 1)
