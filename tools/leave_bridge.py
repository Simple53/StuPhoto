#!/usr/bin/env python3
"""
StuPhoto 本机请销假自动同步连接器（纯标准库，零额外依赖）

功能：
1. 监听 127.0.0.1:4176，支持 GitHub Pages / 本地网页跨域直连（CORS + PNA）。
2. 一键拉起本机 Edge/Chrome 打开校方 EMAP 请销假入口（无外部 Referer，避免 #E2140100001）。
3. 用户登录后自动通过 CDP 提取 HttpOnly 会话 Cookie，并使用 Windows DPAPI 加密持久化（绝不明文保存，支持一键清除）。
4. 自动分页请求校方 EMAP 三大后端接口（请假审核 / 销假审核 / 查询统计按学号批量精准查询），返回标准化全量记录。
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import ctypes
import concurrent.futures
import ctypes.wintypes
import hashlib
import http.server
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

DEFAULT_PORT = 4176
DEFAULT_ENTRY_URL = (
    "https://ehallapp.nnu.edu.cn/qljfw/sys/lwNjnuStuLeaveManagement/index.do#/review"
)
EMAP_HOST = "ehallapp.nnu.edu.cn"
EMAP_ORIGIN = f"https://{EMAP_HOST}"
EMAP_APP_NAME = "lwNjnuStuLeaveManagement"

SESSION_DIR = Path.home() / ".stuphoto"
SESSION_FILE = SESSION_DIR / "emap_session.dpapi.json"
SESSION_TTL_SECONDS = 7 * 86400

ALLOWED_ORIGIN_PATTERNS = [
    re.compile(r"^https://simple53\.github\.io$"),
    re.compile(r"^http://127\.0\.0\.1(:\d+)?$"),
    re.compile(r"^http://localhost(:\d+)?$"),
    re.compile(r"^http://\[::1\](:\d+)?$"),
]


def is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return True
    if origin == "null":
        return True
    return any(p.match(origin) for p in ALLOWED_ORIGIN_PATTERNS)


# ==========================================================
# Windows DPAPI 加密/解密（绝不明文保存校方 Cookie）
# ==========================================================
class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", ctypes.wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_char)),
    ]


def dpapi_encrypt(raw: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("非 Windows 环境暂不支持 DPAPI 加密落盘，仅保留内存会话")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    buf = ctypes.create_string_buffer(raw, len(raw))
    in_blob = _DATA_BLOB(len(raw), buf)
    out_blob = _DATA_BLOB()
    if not crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "StuPhoto EMAP Session",
        None,
        None,
        None,
        0,
        ctypes.byref(out_blob),
    ):
        raise OSError("Windows DPAPI 加密失败")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        kernel32.LocalFree(out_blob.pbData)


def dpapi_decrypt(cipher: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("非 Windows 环境不支持 DPAPI 解密")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    buf = ctypes.create_string_buffer(cipher, len(cipher))
    in_blob = _DATA_BLOB(len(cipher), buf)
    out_blob = _DATA_BLOB()
    if not crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        None,
        None,
        None,
        0,
        ctypes.byref(out_blob),
    ):
        raise OSError("Windows DPAPI 解密失败")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        kernel32.LocalFree(out_blob.pbData)


# ==========================================================
# 轻量级纯标准库 CDP WebSocket 客户端（用于提取 HttpOnly Cookie）
# ==========================================================
def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("WebSocket 连接已关闭")
        buf.extend(chunk)
    return bytes(buf)


def cdp_call(ws_url: str, method: str, params: dict[str, Any] | None = None, timeout: float = 5.0) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 80
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query

    sock = socket.create_connection((host, port), timeout=timeout)
    try:
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(req.encode("ascii"))

        header = b""
        while b"\r\n\r\n" not in header:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("CDP 握手失败")
            header += chunk
        if b" 101 " not in header.split(b"\r\n", 1)[0]:
            raise ConnectionError("CDP 拒绝 WebSocket 升级")

        payload = json.dumps({"id": 1, "method": method, "params": params or {}}).encode("utf-8")
        mask_key = secrets.token_bytes(4)
        masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        frame = bytearray([0x81])
        plen = len(payload)
        if plen < 126:
            frame.append(0x80 | plen)
        elif plen < 65536:
            frame.append(0x80 | 126)
            frame.extend(struct.pack("!H", plen))
        else:
            frame.append(0x80 | 127)
            frame.extend(struct.pack("!Q", plen))
        frame.extend(mask_key)
        frame.extend(masked)
        sock.sendall(bytes(frame))

        # 读取返回帧直到 id == 1
        while True:
            b1, b2 = _recv_exact(sock, 2)
            opcode = b1 & 0x0F
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", _recv_exact(sock, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", _recv_exact(sock, 8))[0]
            if b2 & 0x80:
                m = _recv_exact(sock, 4)
                data = _recv_exact(sock, length)
                data = bytes(b ^ m[i % 4] for i, b in enumerate(data))
            else:
                data = _recv_exact(sock, length)
            if opcode == 0x08:
                raise ConnectionError("CDP 关闭连接")
            if opcode in (0x01, 0x02):
                msg = json.loads(data.decode("utf-8"))
                if msg.get("id") == 1:
                    return msg
    finally:
        try:
            sock.close()
        except Exception:
            pass


def find_browser_executable() -> str | None:
    candidates = [
        os.environ.get("STUPHOTO_BROWSER", ""),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        shutil.which("msedge") or "",
        shutil.which("chrome") or "",
        shutil.which("chromium") or "",
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return None


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


# ==========================================================
# EMAP 状态标准化与记录解析
# ==========================================================
def normalize_emap_status(
    raw_label: str,
    route: str = "",
    flow_status: str = "",
    leave_status_display: str = "",
) -> str:
    s = str(raw_label or "").strip()
    is_return_route = route == "#/reviewxj"
    if "已销假" in s:
        return "已销假"
    if "待销假" in s:
        return "待销假"
    if any(k in s for k in ("已驳回", "未通过", "已退回", "已撤回", "已追回", "追回", "驳回")):
        return "已驳回"
    if "请假中" in s or "已离校" in s:
        return "请假中"
    if is_return_route and (str(flow_status) == "1" or "审核中" in s or "待办" in s):
        return "待销假"
    if any(k in s for k in ("审核中", "待审批", "待审核", "待办")):
        return "待审批"
    if any(k in s for k in ("已完成", "已结束", "已批准", "已通过", "审核通过")) or s == "通过":
        if str(leave_status_display).strip() == "是":
            return "已销假"
        return "已批准"
    if str(leave_status_display).strip() == "是":
        return "已销假"
    return s or "校方状态未知"


def normalize_emap_row(row: dict[str, Any], route: str = "") -> dict[str, Any] | None:
    raw_label = str(
        row.get("FLOWSTATUSNAME")
        or row.get("FLOWSTATUS_DISPLAY")
        or row.get("TASKSTATUSNAME")
        or ""
    ).strip()
    if raw_label == "草稿":
        return None

    student_num = str(row.get("XSBH") or row.get("USER_ID") or "").strip()
    if not student_num:
        return None

    status = normalize_emap_status(
        raw_label,
        route=route,
        flow_status=str(row.get("FLOWSTATUS") or ""),
        leave_status_display=str(row.get("LEAVE_STATUS_DISPLAY") or ""),
    )
    dest = str(row.get("OUT_PLACE") or row.get("DESTINATION") or "").strip()
    if not dest:
        dest = "".join(
            str(row.get(k) or "").strip()
            for k in (
                "DES_PROVINCE_DISPLAY",
                "DES_CITY_DISPLAY",
                "DES_COUNTY_DISPLAY",
                "DES_DEATIL",
            )
            if str(row.get(k) or "").strip()
        )
    wid = str(row.get("WID") or f"emap_{student_num}_{row.get('LEAVE_TIME', '')}").strip()
    return {
        "id": wid,
        "studentNumber": student_num,
        "studentName": str(row.get("USER_NAME") or "").strip(),
        "status": status,
        "leaveType": str(row.get("LEAVE_TYPE_DISPLAY") or row.get("LEAVE_TYPE") or "事假").strip() or "事假",
        "startAt": str(row.get("LEAVE_TIME") or "").strip(),
        "endAt": str(row.get("RETURN_TIME") or "").strip(),
        "destination": dest,
        "summary": str(row.get("REASON") or "").strip(),
        "source": "emap-api",
    }


# ==========================================================
# 校方会话管理器（登录浏览器 + Cookie 加密存储 + 自动 API 请求）
# ==========================================================
class EmapSessionManager:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cookies: dict[str, str] = {}
        self.entry_url: str = DEFAULT_ENTRY_URL
        self.remember_session: bool = True
        self.cdp_port: int | None = None
        self.browser_proc: subprocess.Popen[Any] | None = None
        self.temp_profile_dir: str | None = None
        self.last_verified_at: float = 0.0
        self._load_encrypted_session()

    def _cookie_header(self) -> str:
        return "; ".join(f"{k}={v}" for k, v in self.cookies.items() if v)

    def has_encrypted_file(self) -> bool:
        return SESSION_FILE.is_file()

    def _save_encrypted_session(self) -> bool:
        if not self.cookies:
            return False
        if os.name != "nt":
            return False
        try:
            SESSION_DIR.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(
                {
                    "cookies": self.cookies,
                    "entryUrl": self.entry_url,
                    "expiresAt": time.time() + SESSION_TTL_SECONDS,
                },
                ensure_ascii=False,
            ).encode("utf-8")
            cipher = dpapi_encrypt(payload)
            envelope = {
                "v": 1,
                "alg": "Windows-DPAPI",
                "savedAt": datetime.now().isoformat(timespec="seconds"),
                "data": base64.b64encode(cipher).decode("ascii"),
            }
            SESSION_FILE.write_text(json.dumps(envelope, indent=2), encoding="utf-8")
            return True
        except Exception as e:
            print(f"[StuPhoto Bridge] 保存加密会话失败: {e}", file=sys.stderr)
            return False

    def _load_encrypted_session(self) -> bool:
        if not SESSION_FILE.is_file() or os.name != "nt":
            return False
        try:
            env = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
            raw = dpapi_decrypt(base64.b64decode(env["data"]))
            obj = json.loads(raw.decode("utf-8"))
            if float(obj.get("expiresAt", 0)) < time.time():
                self._delete_encrypted_file()
                return False
            c = obj.get("cookies")
            if isinstance(c, dict) and c:
                self.cookies = {str(k): str(v) for k, v in c.items() if v}
                if obj.get("entryUrl"):
                    self.entry_url = str(obj["entryUrl"])
                return True
        except Exception:
            pass
        return False

    def _delete_encrypted_file(self) -> None:
        try:
            if SESSION_FILE.is_file():
                SESSION_FILE.unlink()
        except Exception:
            pass

    def _close_browser(self) -> None:
        proc = self.browser_proc
        self.browser_proc = None
        self.cdp_port = None
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if self.temp_profile_dir:
            try:
                shutil.rmtree(self.temp_profile_dir, ignore_errors=True)
            except Exception:
                pass
            self.temp_profile_dir = None

    def clear_session(self) -> None:
        with self.lock:
            self.cookies = {}
            self.last_verified_at = 0.0
            self._delete_encrypted_file()
            self._close_browser()

    def is_browser_running(self) -> bool:
        return bool(self.browser_proc and self.browser_proc.poll() is None and self.cdp_port)

    def harvest_cookies_from_cdp(self) -> bool:
        if not self.cdp_port:
            return False
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{self.cdp_port}/json/list", timeout=2.0
            ) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return False

        target = None
        for t in targets:
            if t.get("type") == "page" and EMAP_HOST in str(t.get("url", "")):
                target = t
                break
        if not target:
            for t in targets:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    target = t
                    break
        if not target or not target.get("webSocketDebuggerUrl"):
            return False

        try:
            res = cdp_call(
                target["webSocketDebuggerUrl"],
                "Network.getAllCookies",
                {},
                timeout=3.0,
            )
            cookies_list = res.get("result", {}).get("cookies", [])
            found: dict[str, str] = {}
            for c in cookies_list:
                domain = str(c.get("domain", "")).lstrip(".")
                if domain == EMAP_HOST or EMAP_HOST.endswith("." + domain):
                    name = str(c.get("name", "")).strip()
                    val = str(c.get("value", "")).strip()
                    if name and val:
                        found[name] = val
            if "_WEU" in found:
                self.cookies = found
                return True
        except Exception:
            return False
        return False

    def post_emap_form(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        if not self.cookies:
            raise PermissionError("LOGIN_REQUIRED")
        url = EMAP_ORIGIN + path
        data = urllib.parse.urlencode(params).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Origin": EMAP_ORIGIN,
                "Referer": f"{EMAP_ORIGIN}/qljfw/sys/{EMAP_APP_NAME}/index.do",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
                "Cookie": self._cookie_header(),
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                final_url = resp.geturl()
                ctype = resp.headers.get("Content-Type", "")
                raw = resp.read().decode("utf-8", errors="replace")
                if "authserver" in final_url or "json" not in ctype.lower():
                    raise PermissionError("LOGIN_REQUIRED")
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 302):
                raise PermissionError("LOGIN_REQUIRED")
            raise RuntimeError(f"校方接口返回 HTTP {e.code}") from e

    def probe_logged_in(self, allow_cdp: bool = True) -> bool:
        if allow_cdp and self.is_browser_running():
            self.harvest_cookies_from_cdp()
        if not self.cookies:
            return False
        try:
            res = self.post_emap_form(
                "/qljfw/sys/emapflow/*default/index/queryUserTasks.do",
                {
                    "taskType": "NOTEND",
                    "appName": EMAP_APP_NAME,
                    "module": "modules",
                    "page": "review",
                    "action": "getReviewData",
                    "*order": "-CREATED_AT",
                    "pageSize": "1",
                    "pageNumber": "1",
                },
            )
            ok = str(res.get("code")) == "0"
            if ok:
                self.last_verified_at = time.time()
                if self.remember_session:
                    self._save_encrypted_session()
            return ok
        except PermissionError:
            return False
        except Exception:
            return False

    def open_login_browser(self, entry_url: str | None = None, remember: bool = True) -> dict[str, Any]:
        with self.lock:
            self.remember_session = bool(remember)
            if entry_url and entry_url.startswith("https://"):
                self.entry_url = entry_url.strip()

            if self.probe_logged_in(allow_cdp=True):
                return {
                    "ok": True,
                    "loggedIn": True,
                    "message": "校方登录态有效，可直接一键同步全部记录",
                }

            if self.is_browser_running():
                return {
                    "ok": True,
                    "loggedIn": False,
                    "browserRunning": True,
                    "message": "校方登录窗口已打开，请在浏览器完成统一身份认证后回到本页点击「一键同步」",
                }

            exe = find_browser_executable()
            if not exe:
                raise RuntimeError("未找到本机 Edge 或 Chrome 浏览器，请设置环境变量 STUPHOTO_BROWSER")

            self.cdp_port = find_free_port()
            self.temp_profile_dir = tempfile.mkdtemp(prefix="stuphoto_emap_")
            cmd = [
                exe,
                f"--remote-debugging-port={self.cdp_port}",
                f"--user-data-dir={self.temp_profile_dir}",
                "--no-first-run",
                "--no-default-browser-check",
                self.entry_url,
            ]
            self.browser_proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

        # 后台静默监测登录完成并自动加密落盘 Cookie
        def _watch_login() -> None:
            deadline = time.time() + 600
            while time.time() < deadline and self.is_browser_running():
                time.sleep(1.5)
                if self.harvest_cookies_from_cdp():
                    if self.probe_logged_in(allow_cdp=False):
                        print("[StuPhoto Bridge] 检测到校方登录成功，会话已自动接管并加密保存。")
                        break

        threading.Thread(target=_watch_login, daemon=True).start()
        return {
            "ok": True,
            "loggedIn": False,
            "browserRunning": True,
            "message": "已自动打开校方登录窗口（无跨域报错），请完成登录后返回本页点击「立即同步全部记录」",
        }

    def set_manual_cookie(self, cookie_str: str, remember: bool = True) -> dict[str, Any]:
        with self.lock:
            self.remember_session = bool(remember)
            parsed: dict[str, str] = {}
            for part in str(cookie_str or "").split(";"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    k, v = k.strip(), v.strip()
                    if k and v:
                        parsed[k] = v
            if not parsed and cookie_str.strip():
                parsed["_WEU"] = cookie_str.strip()
            if not parsed:
                raise ValueError("Cookie 不能为空")
            self.cookies = parsed
            if not self.probe_logged_in(allow_cdp=False):
                self.cookies = {}
                raise PermissionError("Cookie 无效或已过期，请重新登录获取")
            return {"ok": True, "loggedIn": True, "message": "校方 Cookie 验证通过并已加密保存"}

    def _fetch_paginated(
        self,
        path: str,
        base_params: dict[str, Any],
        data_key: str,
        max_pages: int = 10,
        page_size: int = 100,
    ) -> list[dict[str, Any]]:
        all_rows: list[dict[str, Any]] = []
        for page_num in range(1, max_pages + 1):
            params = {**base_params, "pageSize": str(page_size), "pageNumber": str(page_num)}
            res = self.post_emap_form(path, params)
            if str(res.get("code")) != "0":
                break
            block = res.get("datas", {}).get(data_key) or {}
            rows = block.get("rows") or []
            if not isinstance(rows, list) or not rows:
                break
            all_rows.extend(rows)
            total_size = int(block.get("totalSize") or len(all_rows))
            if len(all_rows) >= total_size or len(rows) < page_size:
                break
        return all_rows

    def sync_all_leaves(
        self,
        student_ids: list[str] | None = None,
        days: int = 90,
    ) -> dict[str, Any]:
        if not self.probe_logged_in(allow_cdp=True):
            raise PermissionError("LOGIN_REQUIRED")

        t0 = time.time()
        clean_ids = [str(s).strip() for s in (student_ids or []) if str(s).strip()]
        since = (datetime.now() - timedelta(days=max(7, min(days, 365)))).strftime("%Y-%m-%d")

        def _fetch_review() -> list[dict[str, Any]]:
            return self._fetch_paginated(
                "/qljfw/sys/emapflow/*default/index/queryUserTasks.do",
                {
                    "taskType": "NOTEND",
                    "appName": EMAP_APP_NAME,
                    "module": "modules",
                    "page": "review",
                    "action": "getReviewData",
                    "*order": "-CREATED_AT",
                },
                data_key="queryUserTasks",
                max_pages=5,
            )

        def _fetch_return() -> list[dict[str, Any]]:
            return self._fetch_paginated(
                "/qljfw/sys/emapflow/*default/index/queryUserTasks.do",
                {
                    "taskType": "NOTEND",
                    "nodeId": "usertask1,usertask2,usertask3,usertask4",
                    "appName": EMAP_APP_NAME,
                    "module": "modules",
                    "page": "reviewxj",
                    "action": "getCancelReviewData",
                    "*order": "-CREATED_AT",
                },
                data_key="queryUserTasks",
                max_pages=5,
            )

        def _fetch_query_batch(batch: list[str]) -> list[dict[str, Any]]:
            qs = json.dumps(
                [
                    {
                        "name": "USER_ID",
                        "caption": "学号",
                        "linkOpt": "AND",
                        "builderList": "cbl_m_List",
                        "builder": "m_value_equal",
                        "value": ",".join(batch),
                    },
                    {
                        "name": "RETURN_TIME",
                        "caption": "返校时间",
                        "linkOpt": "AND",
                        "builderList": "cbl_Other",
                        "builder": "moreEqual",
                        "value": since,
                    },
                ],
                ensure_ascii=False,
            )
            return self._fetch_paginated(
                "/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do",
                {
                    "taskType": "ALL_TASK",
                    "nodeId": "",
                    "appName": EMAP_APP_NAME,
                    "page": "query",
                    "action": "getQueryData",
                    "*order": "-CREATED_AT",
                    "querySetting": qs,
                },
                data_key="queryObserveUserTasks",
                max_pages=3,
            )

        def _fetch_query_recent() -> list[dict[str, Any]]:
            qs = json.dumps(
                [
                    {
                        "name": "RETURN_TIME",
                        "caption": "返校时间",
                        "linkOpt": "AND",
                        "builderList": "cbl_Other",
                        "builder": "moreEqual",
                        "value": since,
                    }
                ],
                ensure_ascii=False,
            )
            return self._fetch_paginated(
                "/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do",
                {
                    "taskType": "ALL_TASK",
                    "nodeId": "",
                    "appName": EMAP_APP_NAME,
                    "page": "query",
                    "action": "getQueryData",
                    "*order": "-CREATED_AT",
                    "querySetting": qs,
                },
                data_key="queryObserveUserTasks",
                max_pages=3,
            )

        review_rows: list[dict[str, Any]] = []
        return_rows: list[dict[str, Any]] = []
        query_rows: list[dict[str, Any]] = []

        # 并发请求：请假审核 + 销假审核 + 查询统计各批次同时拉取（大幅缩短耗时，避免超时）
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            f_rev = pool.submit(_fetch_review)
            f_ret = pool.submit(_fetch_return)
            f_queries = []
            if clean_ids:
                batch_size = 50
                for i in range(0, len(clean_ids), batch_size):
                    f_queries.append(pool.submit(_fetch_query_batch, clean_ids[i : i + batch_size]))
            else:
                f_queries.append(pool.submit(_fetch_query_recent))

            review_rows = f_rev.result()
            return_rows = f_ret.result()
            for fq in f_queries:
                query_rows.extend(fq.result())

        # 去重合并：query 打底 -> review 覆盖 -> reviewxj 最高优先覆盖
        merged: dict[str, dict[str, Any]] = {}
        for rows, route in (
            (query_rows, "#/query"),
            (review_rows, "#/review"),
            (return_rows, "#/reviewxj"),
        ):
            for r in rows:
                norm = normalize_emap_row(r, route=route)
                if norm:
                    merged[norm["id"]] = norm

        records = sorted(
            merged.values(),
            key=lambda x: str(x.get("startAt") or ""),
            reverse=True,
        )
        cost = round(time.time() - t0, 2)
        print(
            f"[StuPhoto Bridge] 同步完成 ({cost}s): 审核={len(review_rows)}, 销假={len(return_rows)}, 查询={len(query_rows)}, 合并={len(records)}"
        )
        return {
            "records": records,
            "meta": {
                "reviewCount": len(review_rows),
                "returnCount": len(return_rows),
                "queryCount": len(query_rows),
                "totalMerged": len(records),
                "filteredByRoster": bool(clean_ids),
                "rosterSize": len(clean_ids),
                "elapsedSec": cost,
                "syncedAt": datetime.now().strftime("%H:%M:%S"),
            },
        }


# ==========================================================
# HTTP 服务器
# ==========================================================
def make_handler(manager: EmapSessionManager, bridge_token: str, port: int):
    class BridgeHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            pass

        def _send_cors_headers(self) -> bool:
            origin = self.headers.get("Origin")
            if not is_allowed_origin(origin):
                return False
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Vary", "Origin")
            return True

        def _send_json(self, obj: dict[str, Any], status: int = 200) -> None:
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                pass

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization", "")
            supplied = auth[7:].strip() if auth.startswith("Bearer ") else ""
            return secrets.compare_digest(supplied, bridge_token)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            if length > 2 * 1024 * 1024:
                raise ValueError("请求体过大")
            raw = self.rfile.read(length).decode("utf-8")
            return json.loads(raw) if raw.strip() else {}

        def do_OPTIONS(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(204)
            self._send_cors_headers()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                return self._send_json({"error": "来源不允许"}, 403)
            path = urllib.parse.urlparse(self.path).path

            if path == "/health":
                logged = bool(manager.cookies)
                return self._send_json(
                    {
                        "ok": True,
                        "port": port,
                        "loggedIn": logged,
                        "browserRunning": manager.is_browser_running(),
                        "hasEncryptedSession": manager.has_encrypted_file(),
                        "entryUrl": manager.entry_url,
                    }
                )

            if path == "/bootstrap":
                return self._send_json(
                    {
                        "ok": True,
                        "token": bridge_token,
                        "port": port,
                        "loggedIn": bool(manager.cookies),
                        "hasEncryptedSession": manager.has_encrypted_file(),
                    }
                )

            if not self._check_auth():
                return self._send_json({"error": "连接令牌无效"}, 401)

            if path == "/leaves":
                try:
                    return self._send_json(manager.sync_all_leaves())
                except PermissionError:
                    return self._send_json(
                        {"code": "LOGIN_REQUIRED", "error": "请先点击「打开校方登录」完成认证"},
                        401,
                    )
                except Exception as e:
                    return self._send_json({"error": str(e)}, 502)

            return self._send_json({"error": "接口不存在"}, 404)

        def do_POST(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                return self._send_json({"error": "来源不允许"}, 403)
            if not self._check_auth():
                return self._send_json({"error": "连接令牌无效"}, 401)

            path = urllib.parse.urlparse(self.path).path
            try:
                body = self._read_json_body()
            except Exception as e:
                return self._send_json({"error": f"JSON 解析失败: {e}"}, 400)

            try:
                if path == "/session/open":
                    return self._send_json(
                        manager.open_login_browser(
                            entry_url=body.get("entryUrl"),
                            remember=body.get("remember", True),
                        )
                    )
                if path == "/session/check":
                    logged = manager.probe_logged_in(allow_cdp=True)
                    return self._send_json(
                        {
                            "ok": True,
                            "loggedIn": logged,
                            "browserRunning": manager.is_browser_running(),
                            "hasEncryptedSession": manager.has_encrypted_file(),
                            "message": "校方登录态有效" if logged else "尚未检测到校方登录，请先完成登录",
                        }
                    )
                if path == "/session/cookie":
                    return self._send_json(
                        manager.set_manual_cookie(
                            cookie_str=str(body.get("cookie") or ""),
                            remember=body.get("remember", True),
                        )
                    )
                if path == "/session/clear":
                    manager.clear_session()
                    return self._send_json({"ok": True, "message": "已清除校方会话与本地加密凭证"})
                if path == "/leaves/sync":
                    student_ids = body.get("studentIds")
                    days = int(body.get("days") or 60)
                    return self._send_json(
                        manager.sync_all_leaves(
                            student_ids=student_ids if isinstance(student_ids, list) else None,
                            days=days,
                        )
                    )
                return self._send_json({"error": "接口不存在"}, 404)
            except PermissionError as e:
                return self._send_json(
                    {
                        "code": "LOGIN_REQUIRED",
                        "error": str(e) if str(e) != "LOGIN_REQUIRED" else "请先点击「打开校方登录」完成统一身份认证",
                    },
                    401,
                )
            except Exception as e:
                print(f"[StuPhoto Bridge] 请求 {path} 失败: {type(e).__name__}: {e}", file=sys.stderr)
                return self._send_json({"error": str(e)}, 502)

    return BridgeHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="StuPhoto 本机请销假自动同步连接器")
    parser.add_argument("--port", type=int, default=int(os.environ.get("STUPHOTO_BRIDGE_PORT", DEFAULT_PORT)))
    parser.add_argument("--token", type=str, default=os.environ.get("STUPHOTO_BRIDGE_TOKEN", ""))
    args = parser.parse_args()

    token = args.token.strip() or secrets.token_hex(24)
    manager = EmapSessionManager()
    handler_cls = make_handler(manager, token, args.port)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler_cls)

    print("=" * 56)
    print("  学情考核助手 (StuPhoto) - 请销假自动同步连接器已启动")
    print("=" * 56)
    print(f"  本机地址: http://127.0.0.1:{args.port}")
    print(f"  会话加密: {'Windows DPAPI (本机用户级加密)' if os.name == 'nt' else '仅内存会话'}")
    print(f"  已存凭证: {'有（自动恢复中）' if manager.has_encrypted_file() else '无（点击网页「打开校方登录」即可）'}")
    print("  保持此窗口运行，回到网页点击「自动同步」即可一键拉取全部请销假记录。")
    print("  按 Ctrl+C 可随时退出。")
    print("=" * 56)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭同步连接器...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
