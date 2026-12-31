"""
StuPhoto 私人同步主机（纯标准库，零额外依赖）
- 10 分钟心跳保活校方 EMAP 会话，实时监控会话有效期
- 6 小时后台定时全量同步，DPAPI 加密缓存，手机端 <10ms 秒回
- 内置托管 web/ 静态页面，支持 Tailscale / 局域网安全直连（强 Bearer Token 鉴权）
- 启动自动清扫过期临时浏览器目录与超时缓存
"""
from __future__ import annotations
import argparse
import base64
import concurrent.futures
import ctypes
import ctypes.wintypes
import gzip
import hashlib
import hmac
import http.server
import io
import json
import mimetypes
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
import zipfile
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
DEFAULT_PORT = 4176
DEFAULT_HEARTBEAT_MIN = 10
DEFAULT_SYNC_HOURS = 6
DEFAULT_ENTRY_URL = "https://ehallapp.nnu.edu.cn/qljfw/sys/lwNjnuStuLeaveManagement/index.do#/review"
EMAP_HOST = "ehallapp.nnu.edu.cn"
EMAP_ORIGIN = f"https://{EMAP_HOST}"
EMAP_APP = "lwNjnuStuLeaveManagement"
ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT_DIR / "web"
DATA_DIR = Path.home() / ".stuphoto"
PROFILE_DIR = DATA_DIR / "browser_profile"
SESSION_FILE = DATA_DIR / "emap_session.dpapi.json"
CACHE_FILE = DATA_DIR / "leaves_cache.dpapi.json"
TOKEN_FILE = DATA_DIR / "host_token.dpapi.json"
GIST_CONFIG_FILE = DATA_DIR / "gist_config.dpapi.json"
SYNC_CONFIG_FILE = DATA_DIR / "sync_config.dpapi.json"
GIST_FILENAME = "stuphoto_leaves.enc.json"
GIST_ATT_FILENAME = "stuphoto_attachments.enc.json"  # 旧版合并附件包（仅用于清理）
GIST_REQ_FILENAME = "stuphoto_req.enc.json"  # 手机端附件请求队列
GIST_ATT_PREFIX = "stuphoto_a_"  # 单生附件包：文件名为 HMAC 摘要，不含学号
GIST_ATT_TTL_SEC = 72 * 3600  # 单生附件包 72 小时后随下次推送自动清除
GIST_ATT_BUDGET = 450 * 1024  # 单生附件原始字节上限，保证密文 < 1MB 不被 API 截断
GIST_KDF_ITER = 310000
def _log(msg: str) -> None:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[SyncHost] [{ts}] {msg}", flush=True)
SESSION_TTL = 7 * 86400
CACHE_TTL = 7 * 86400
ALLOWED_ORIGINS = [
    re.compile(r"^https://simple53\.github\.io$"),
    re.compile(r"^http://(127\.0\.0\.1|localhost|\[::1\]|100\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$"),
]
def is_allowed_origin(origin: str | None) -> bool:
    return (not origin) or origin == "null" or any(p.match(origin) for p in ALLOWED_ORIGINS)
def is_loopback_client(addr: str) -> bool:
    return addr in ("127.0.0.1", "::1", "localhost")
class _BLOB(ctypes.Structure):
    _fields_ = [("cbData", ctypes.wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]
def dpapi_protect(raw: bytes) -> bytes:
    if os.name != "nt":
        return raw
    c32, k32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    ib = _BLOB(len(raw), ctypes.create_string_buffer(raw, len(raw)))
    ob = _BLOB()
    if not c32.CryptProtectData(ctypes.byref(ib), "StuPhoto", None, None, None, 0, ctypes.byref(ob)):
        raise OSError("DPAPI encrypt failed")
    try:
        return ctypes.string_at(ob.pbData, ob.cbData)
    finally:
        k32.LocalFree(ob.pbData)
def dpapi_unprotect(cipher: bytes) -> bytes:
    if os.name != "nt":
        return cipher
    c32, k32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    ib = _BLOB(len(cipher), ctypes.create_string_buffer(cipher, len(cipher)))
    ob = _BLOB()
    if not c32.CryptUnprotectData(ctypes.byref(ib), None, None, None, None, 0, ctypes.byref(ob)):
        raise OSError("DPAPI decrypt failed")
    try:
        return ctypes.string_at(ob.pbData, ob.cbData)
    finally:
        k32.LocalFree(ob.pbData)
def save_encrypted_json(path: Path, obj: dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    env = {"v": 2, "alg": "DPAPI" if os.name == "nt" else "RAW", "savedAt": datetime.now().isoformat(timespec="seconds"), "data": base64.b64encode(dpapi_protect(raw)).decode("ascii")}
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(env), encoding="utf-8")
    tmp.replace(path)
def load_encrypted_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        env = json.loads(path.read_text(encoding="utf-8"))
        return json.loads(dpapi_unprotect(base64.b64decode(env["data"])).decode("utf-8"))
    except Exception:
        return None
def purge_stale_temp_profiles() -> int:
    removed = 0
    tmp_root = Path(tempfile.gettempdir())
    cutoff = time.time() - 3600
    for p in tmp_root.glob("stuphoto_emap_*"):
        try:
            if p.is_dir() and p.stat().st_mtime < cutoff:
                shutil.rmtree(p, ignore_errors=True)
                removed += 1
        except Exception:
            pass
    return removed
def parse_gist_id(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    m = re.search(r"gist\.github\.com/(?:[^/]+/)?([a-fA-F0-9]{16,40})", s)
    if m:
        return m.group(1)
    m2 = re.fullmatch(r"[a-fA-F0-9]{16,40}", s)
    return m2.group(0) if m2 else s
def encrypt_gist_envelope(payload_obj: dict[str, Any], passphrase: str) -> dict[str, Any]:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
    pw = str(passphrase or "").encode("utf-8")
    if len(pw) < 4:
        raise ValueError("加密口令至少需要 4 个字符")
    salt = secrets.token_bytes(16)
    iv = secrets.token_bytes(12)
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=GIST_KDF_ITER)
    key = kdf.derive(pw)
    plain = json.dumps(payload_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    compressed = gzip.compress(plain, compresslevel=6)
    ct = AESGCM(key).encrypt(iv, compressed, None)
    return {
        "v": 2,
        "enc": "gzip",
        "alg": "AES-256-GCM",
        "kdf": "PBKDF2-SHA256",
        "iter": GIST_KDF_ITER,
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "ct": base64.b64encode(ct).decode("ascii"),
        "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
def decrypt_gist_envelope(env: dict[str, Any], passphrase: str) -> dict[str, Any]:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=base64.b64decode(env["salt"]), iterations=int(env.get("iter") or 100000))
    plain = AESGCM(kdf.derive(str(passphrase).encode("utf-8"))).decrypt(base64.b64decode(env["iv"]), base64.b64decode(env["ct"]), None)
    if env.get("enc") == "gzip":
        plain = gzip.decompress(plain)
    return json.loads(plain.decode("utf-8"))
def gist_att_file_name(passphrase: str, sid: str) -> str:
    digest = hmac.new(str(passphrase).encode("utf-8"), f"att:{sid}".encode("utf-8"), hashlib.sha256).hexdigest()[:20]
    return f"{GIST_ATT_PREFIX}{digest}.enc.json"
def compress_image_bytes(raw: bytes, mime: str, side: int = 900, quality: int = 65) -> tuple[bytes, str]:
    if len(raw) <= 45 * 1024:
        return raw, mime
    try:
        from PIL import Image, ImageOps  # type: ignore
        im = ImageOps.exif_transpose(Image.open(io.BytesIO(raw)))
        if im.mode not in ("RGB", "L"):
            im = im.convert("RGB")
        im.thumbnail((side, side))
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=quality, optimize=True)
        return buf.getvalue(), "image/jpeg"
    except Exception:
        return raw, mime
def load_or_create_host_token(cli_token: str) -> str:
    if cli_token:
        return cli_token
    saved = load_encrypted_json(TOKEN_FILE)
    if saved and isinstance(saved.get("token"), str) and len(saved["token"]) >= 12:
        return saved["token"]
    tok = secrets.token_hex(16)
    try:
        save_encrypted_json(TOKEN_FILE, {"token": tok})
    except Exception:
        pass
    return tok
def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        c = sock.recv(n - len(buf))
        if not c:
            raise ConnectionError("WS closed")
        buf.extend(c)
    return bytes(buf)
def cdp_call(ws_url: str, method: str, params: dict[str, Any] | None = None, timeout: float = 4.0) -> dict[str, Any]:
    u = urllib.parse.urlparse(ws_url)
    sock = socket.create_connection((u.hostname or "127.0.0.1", u.port or 80), timeout=timeout)
    try:
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        sock.sendall(f"GET {path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode("ascii"))
        hdr = b""
        while b"\r\n\r\n" not in hdr:
            hdr += sock.recv(4096)
        if b" 101 " not in hdr.split(b"\r\n", 1)[0]:
            raise ConnectionError("CDP handshake failed")
        payload = json.dumps({"id": 1, "method": method, "params": params or {}}).encode("utf-8")
        mk = secrets.token_bytes(4)
        frame = bytearray([0x81])
        pl = len(payload)
        if pl < 126:
            frame.append(0x80 | pl)
        elif pl < 65536:
            frame.extend([0x80 | 126, *struct.pack("!H", pl)])
        else:
            frame.extend([0x80 | 127, *struct.pack("!Q", pl)])
        frame.extend(mk)
        frame.extend(bytes(b ^ mk[i % 4] for i, b in enumerate(payload)))
        sock.sendall(bytes(frame))
        frag_buf = bytearray()
        frag_op = 0
        while True:
            b1, b2 = _recv_exact(sock, 2)
            fin = b1 & 0x80
            op = b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack("!H", _recv_exact(sock, 2))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", _recv_exact(sock, 8))[0]
            m = _recv_exact(sock, 4) if (b2 & 0x80) else None
            data = _recv_exact(sock, ln)
            if m:
                data = bytes(b ^ m[i % 4] for i, b in enumerate(data))
            if op == 0x08:
                raise ConnectionError("CDP closed")
            if op in (1, 2):
                frag_op = op
                frag_buf = bytearray(data)
            elif op == 0x00 and frag_op:
                frag_buf.extend(data)
            if fin and frag_op:
                msg = json.loads(bytes(frag_buf).decode("utf-8"))
                frag_buf.clear()
                frag_op = 0
                if msg.get("id") == 1:
                    return msg
    finally:
        sock.close()
def find_browser() -> str | None:
    for c in (
        os.environ.get("STUPHOTO_BROWSER", ""),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        shutil.which("msedge") or "",
        shutil.which("chrome") or "",
    ):
        if c and os.path.isfile(c):
            return c
    return None
def get_lan_ips() -> list[str]:
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except Exception:
        pass
    return sorted(ips, key=lambda x: (0 if x.startswith("100.") else 1, x))
def normalize_status(raw: str, route: str = "", flow_status: str = "", leave_disp: str = "") -> str:
    s = str(raw or "").strip()
    if "已销假" in s:
        return "已销假"
    if "待销假" in s:
        return "待销假"
    if any(k in s for k in ("已驳回", "未通过", "已退回", "已撤回", "已追回", "追回", "驳回")):
        return "已驳回"
    if "请假中" in s or "已离校" in s:
        return "请假中"
    if route == "#/reviewxj" and (str(flow_status) == "1" or "审核中" in s or "待办" in s):
        return "待销假"
    if any(k in s for k in ("审核中", "待审批", "待审核", "待办")):
        return "待审批"
    if any(k in s for k in ("已完成", "已结束", "已批准", "已通过", "审核通过")) or s == "通过":
        return "已销假" if str(leave_disp).strip() == "是" else "已批准"
    return "已销假" if str(leave_disp).strip() == "是" else (s or "校方状态未知")
def normalize_row(r: dict[str, Any], route: str = "") -> dict[str, Any] | None:
    raw_lbl = str(r.get("FLOWSTATUSNAME") or r.get("FLOWSTATUS_DISPLAY") or r.get("TASKSTATUSNAME") or "").strip()
    if raw_lbl == "草稿":
        return None
    snum = str(r.get("XSBH") or r.get("USER_ID") or "").strip()
    if not snum:
        return None
    dest = str(r.get("OUT_PLACE") or r.get("DESTINATION") or "").strip() or "".join(
        str(r.get(k) or "").strip()
        for k in ("DES_PROVINCE_DISPLAY", "DES_CITY_DISPLAY", "DES_COUNTY_DISPLAY", "DES_DEATIL")
        if str(r.get(k) or "").strip()
    )
    return {
        "id": str(r.get("WID") or f"emap_{snum}_{r.get('LEAVE_TIME', '')}").strip(),
        "studentNumber": snum,
        "studentName": str(r.get("USER_NAME") or "").strip(),
        "status": normalize_status(raw_lbl, route, str(r.get("FLOWSTATUS") or ""), str(r.get("LEAVE_STATUS_DISPLAY") or "")),
        "flowLabel": raw_lbl,
        "leaveType": str(r.get("LEAVE_TYPE_DISPLAY") or r.get("LEAVE_TYPE") or "事假").strip() or "事假",
        "startAt": str(r.get("LEAVE_TIME") or "").strip(),
        "endAt": str(r.get("RETURN_TIME") or "").strip(),
        "leaveLen": str(r.get("LEAVE_LEN") or "").strip(),
        "createdAt": str(r.get("CREATED_AT") or "").strip(),
        "dormitory": str(r.get("DORMITORY") or "").strip(),
        "phone": str(r.get("PHONE_NUMBER") or "").strip(),
        "proveAttr": str(r.get("PROVE_ATTR") or "").strip(),
        "opAttr": str(r.get("OP_ATTR") or "").strip(),
        "taskId": str(r.get("TASKID") or "").strip(),
        "nodeId": str(r.get("NODEID") or "").strip(),
        "defKey": str(r.get("DEFKEY") or "lwNjnuStuLeaveManagement.MainFlow").strip(),
        "flowStatus": str(r.get("FLOWSTATUS") if r.get("FLOWSTATUS") is not None else "").strip(),
        "leaveLenJudge": str(r.get("LEAVE_LEN_JUDGE") if r.get("LEAVE_LEN_JUDGE") is not None else "").strip(),
        "isPush": str(r.get("IS_PUSH") if r.get("IS_PUSH") is not None else "").strip(),
        "zbwid": str(r.get("ZBWID") or "").strip(),
        "recordKind": "return" if route == "#/reviewxj" else "leave",
        "taskBucket": "",
        "destination": dest,
        "summary": str(r.get("REASON") or "").strip(),
        "source": "sync-host",
    }
class SyncHostEngine:
    def __init__(self, heartbeat_min: int = DEFAULT_HEARTBEAT_MIN, sync_hours: float = DEFAULT_SYNC_HOURS) -> None:
        self.lock = threading.Lock()
        self.sync_lock = threading.Lock()
        self.cdp_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.heartbeat_min = max(1, heartbeat_min)
        self.sync_hours = max(0.0, sync_hours)
        self.sync_minutes = self.sync_hours * 60.0
        self.sync_cfg_event = threading.Event()
        self.entry_url = DEFAULT_ENTRY_URL
        self.cookies: dict[str, str] = {}
        self.remember = True
        self.cdp_port: int | None = None
        self.browser_proc: subprocess.Popen[Any] | None = None
        self.browser_headless: bool = False
        self.temp_dir: str | None = None
        self.logged_in = False
        self.session_expired = False
        self.alive_since: float = 0.0
        self.last_heartbeat_at: str = ""
        self.last_heartbeat_ok: bool | None = None
        self.heartbeat_count: int = 0
        self.last_error: str = ""
        self.cached_records: list[dict[str, Any]] = []
        self.cached_meta: dict[str, Any] = {}
        self.last_sync_ts: float = 0.0
        self.saved_student_ids: list[str] = []
        self.gist_config: dict[str, Any] = {}
        self.gist_last_pushed_at: str = ""
        self.gist_last_push_error: str = ""
        self.gist_last_push_count: int = 0
        self._gist_etag: str = ""
        self._load_persisted()
    def _load_persisted(self) -> None:
        s = load_encrypted_json(SESSION_FILE)
        if s and float(s.get("expiresAt", 0)) > time.time() and isinstance(s.get("cookies"), dict):
            self.cookies = {str(k): str(v) for k, v in s["cookies"].items() if v}
            self.entry_url = str(s.get("entryUrl") or DEFAULT_ENTRY_URL)
        elif SESSION_FILE.is_file():
            SESSION_FILE.unlink(missing_ok=True)
        c = load_encrypted_json(CACHE_FILE)
        if c and float(c.get("savedTs", 0)) + CACHE_TTL > time.time():
            self.cached_records = c.get("records") if isinstance(c.get("records"), list) else []
            self.cached_meta = c.get("meta") if isinstance(c.get("meta"), dict) else {}
            self.last_sync_ts = float(c.get("savedTs", 0))
            if isinstance(c.get("studentIds"), list):
                self.saved_student_ids = [str(x) for x in c["studentIds"] if x]
        elif CACHE_FILE.is_file():
            CACHE_FILE.unlink(missing_ok=True)
        g = load_encrypted_json(GIST_CONFIG_FILE)
        if isinstance(g, dict) and g.get("gistId"):
            self.gist_config = g
            self.gist_last_pushed_at = str(g.get("lastPushedAt") or "")
            self.gist_last_push_count = int(g.get("lastPushCount") or 0)
        sc = load_encrypted_json(SYNC_CONFIG_FILE)
        if isinstance(sc, dict) and sc.get("syncMinutes") is not None:
            try:
                m = max(0.0, float(sc["syncMinutes"]))
                self.sync_minutes = m
                self.sync_hours = round(m / 60.0, 4)
            except Exception:
                pass
    def set_sync_minutes(self, minutes: float) -> dict[str, Any]:
        m = max(0.0, float(minutes))
        if 0 < m < 1:
            m = 1.0
        self.sync_minutes = m
        self.sync_hours = round(m / 60.0, 4)
        try:
            save_encrypted_json(SYNC_CONFIG_FILE, {"syncMinutes": self.sync_minutes})
        except Exception:
            pass
        self.sync_cfg_event.set()
        _log(f"已更新自动同步间隔：{'已关闭' if m <= 0 else f'每 {m:g} 分钟'}")
        return {"ok": True, "autoSyncMinutes": self.sync_minutes, "autoSyncHours": self.sync_hours}
    def save_gist_config(self, gist_id: str, token: str, passphrase: str, auto_push: bool = True) -> dict[str, Any]:
        gid = parse_gist_id(gist_id)
        if not gid:
            raise ValueError("Gist ID 或链接无效")
        tok = str(token or self.gist_config.get("token") or "").strip()
        pw = str(passphrase or self.gist_config.get("passphrase") or "").strip()
        if not tok:
            raise ValueError("请填写具有 gist 权限的 GitHub Token")
        if len(pw) < 4:
            raise ValueError("加密口令至少需要 4 个字符")
        self.gist_config = {
            "gistId": gid,
            "token": tok,
            "passphrase": pw,
            "autoPush": bool(auto_push),
            "lastPushedAt": self.gist_last_pushed_at,
            "lastPushCount": self.gist_last_push_count,
        }
        save_encrypted_json(GIST_CONFIG_FILE, self.gist_config)
        return self.gist_status()
    def clear_gist_config(self) -> dict[str, Any]:
        self.gist_config = {}
        self.gist_last_pushed_at = ""
        self.gist_last_push_error = ""
        self.gist_last_push_count = 0
        GIST_CONFIG_FILE.unlink(missing_ok=True)
        return self.gist_status()
    def gist_status(self) -> dict[str, Any]:
        return {
            "configured": bool(self.gist_config.get("gistId") and self.gist_config.get("token") and self.gist_config.get("passphrase")),
            "gistId": str(self.gist_config.get("gistId") or ""),
            "autoPush": bool(self.gist_config.get("autoPush", True)),
            "lastPushedAt": self.gist_last_pushed_at,
            "lastPushError": self.gist_last_push_error,
            "lastPushCount": self.gist_last_push_count,
        }
    # ---------------- 私有 Gist：记录主文件 + 按需单生附件 + 手机端请求队列 ----------------
    def _gist_creds(self, need_pw: bool = True) -> tuple[str, str, str]:
        gid = str(self.gist_config.get("gistId") or "").strip()
        tok = str(self.gist_config.get("token") or "").strip()
        pw = str(self.gist_config.get("passphrase") or "").strip()
        if not (gid and tok and (pw or not need_pw)):
            raise ValueError("尚未配置完整的私有 GitHub Gist（Gist ID / Token / 加密口令）")
        return gid, tok, pw
    def _gist_api(self, method: str, files: dict[str, Any] | None = None, timeout: float = 30.0, etag: str = "") -> tuple[int, dict[str, Any], str]:
        gid, tok, _ = self._gist_creds(need_pw=False)
        headers = {"Accept": "application/vnd.github+json", "Authorization": f"Bearer {tok}", "User-Agent": "StuPhoto-SyncHost", "X-GitHub-Api-Version": "2022-11-28"}
        data = None
        if files is not None:
            data = json.dumps({"files": files}, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if etag:
            headers["If-None-Match"] = etag
        req = urllib.request.Request(f"https://api.github.com/gists/{gid}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw.decode("utf-8")) if raw else {}), resp.headers.get("ETag") or ""
        except urllib.error.HTTPError as e:
            if e.code == 304:
                return 304, {}, etag
            detail = ""
            try:
                detail = str(json.loads(e.read().decode("utf-8")).get("message") or "")
            except Exception:
                pass
            raise RuntimeError(f"GitHub API HTTP {e.code}{('：' + detail) if detail else ''}") from e
    def _gist_existing(self) -> set[str]:
        _, data, _ = self._gist_api("GET", timeout=20.0)
        return set((data.get("files") or {}).keys())
    def _gist_patch(self, files: dict[str, Any], existing: set[str]) -> None:
        # 关键修复：删除 Gist 中不存在的文件会返回 HTTP 422，只删除真实存在的文件
        clean = {k: v for k, v in files.items() if v is not None or k in existing}
        if clean:
            self._gist_api("PATCH", clean)
    def _save_gist_config_silent(self) -> None:
        try:
            save_encrypted_json(GIST_CONFIG_FILE, self.gist_config)
        except Exception:
            pass
    def push_to_gist(self) -> dict[str, Any]:
        gid, _, pw = self._gist_creds()
        t0 = time.time()
        now_txt = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        count = len(self.cached_records)
        content = json.dumps(encrypt_gist_envelope({"records": self.cached_records, "meta": self.cached_meta, "pushedAt": now_txt}, pw), ensure_ascii=False)
        size_kb = round(len(content.encode("utf-8")) / 1024.0, 1)
        _log(f"开始推送私有 Gist ({gid[:8]}...): {count} 条记录, 密文 {size_kb} KB")
        try:
            existing = self._gist_existing()
            att_files = dict(self.gist_config.get("attFiles") or {})
            patch: dict[str, Any] = {GIST_FILENAME: {"content": content}}
            removed: list[str] = []
            for name in existing:
                if name == GIST_ATT_FILENAME or name.startswith("stuphoto_stu_"):
                    patch[name] = None
                    removed.append(name)
                elif name.startswith(GIST_ATT_PREFIX):
                    born = float(att_files.get(name) or 0)
                    if not born:
                        att_files[name] = time.time()  # 浏览器端上传的附件包，从现在开始计时
                    elif time.time() - born > GIST_ATT_TTL_SEC:
                        patch[name] = None
                        removed.append(name)
                        att_files.pop(name, None)
            self._gist_patch(patch, existing)
        except Exception as e:
            self.gist_last_push_error = str(e)
            _log(f"Gist 推送失败: {e}")
            raise
        cost = round(time.time() - t0, 2)
        self.gist_last_pushed_at, self.gist_last_push_count, self.gist_last_push_error = now_txt, count, ""
        self.gist_config.update({"lastPushedAt": now_txt, "lastPushCount": count, "lastPushSizeKB": size_kb, "attFiles": att_files})
        self._save_gist_config_silent()
        self._gist_etag = ""
        _log(f"Gist 推送成功 ({cost}s): {count} 条记录, 密文 {size_kb} KB{f', 清理过期附件包 {len(removed)} 个' if removed else ''}")
        return {"ok": True, "sizeKB": size_kb, "elapsedSec": cost, "removed": removed, **self.gist_status()}
    def build_student_attachment_pack(self, sid: str) -> dict[str, list[dict[str, Any]]]:
        if not self.cookies:
            raise PermissionError("LOGIN_REQUIRED")
        tokens: list[str] = []
        for r in self.cached_records:
            if str(r.get("studentNumber") or "").strip() != sid:
                continue
            for tk in (r.get("proveAttr"), r.get("opAttr")):
                t = str(tk or "").strip()
                if t and t not in tokens:
                    tokens.append(t)
        if not tokens:
            return {}
        by_token: dict[str, list[dict[str, Any]]] = {}
        listed, used = 0, 0
        for tk in tokens[:12]:
            items = self.list_attachments([tk])
            listed += len(items)
            packed: list[dict[str, Any]] = []
            for it in items:
                try:
                    raw, mime = self.download_attachment(it["fileId"])
                except PermissionError:
                    raise
                except Exception:
                    continue
                if it.get("isImage"):
                    raw, mime = compress_image_bytes(raw, mime)
                if used + len(raw) > GIST_ATT_BUDGET:
                    continue
                used += len(raw)
                clean_mime = str(mime or "application/octet-stream").split(";", 1)[0].strip()
                packed.append({
                    "fileId": it["fileId"],
                    "name": it["name"],
                    "isImage": bool(it.get("isImage") or clean_mime.startswith("image/")),
                    "dataUrl": f"data:{clean_mime};base64,{base64.b64encode(raw).decode('ascii')}",
                })
            if packed:
                by_token[tk] = packed
        if not listed:
            raise RuntimeError("未从校方获取到附件列表（工作电脑校方会话可能已过期，请在主浏览器打开校方请销假页面刷新登录）")
        return by_token
    def push_student_to_gist(self, student_id: str, existing: set[str] | None = None) -> dict[str, Any]:
        sid = re.sub(r"[^A-Za-z0-9_\-]", "", str(student_id or "").strip())
        if not sid:
            raise ValueError("学号无效")
        _, _, pw = self._gist_creds()
        now_txt = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        payload: dict[str, Any] = {"studentId": sid, "pushedAt": now_txt}
        try:
            payload["byToken"] = self.build_student_attachment_pack(sid)
        except PermissionError:
            payload["error"] = "工作电脑同步主机的校方会话已过期，请在工作电脑主浏览器打开校方请销假页面刷新登录（油猴脚本会自动续期）"
        except Exception as e:
            payload["error"] = str(e)
        fname = gist_att_file_name(pw, sid)
        content = json.dumps(encrypt_gist_envelope(payload, pw), ensure_ascii=False)
        size_kb = round(len(content.encode("utf-8")) / 1024.0, 1)
        self._gist_api("PATCH", {fname: {"content": content}})
        att_files = dict(self.gist_config.get("attFiles") or {})
        att_files[fname] = time.time()
        self.gist_config["attFiles"] = att_files
        self._save_gist_config_silent()
        self._gist_etag = ""
        att_cnt = sum(len(v) for v in (payload.get("byToken") or {}).values())
        if payload.get("error"):
            _log(f"单生附件推送失败（已回写错误供手机端显示）: {payload['error']}")
        else:
            _log(f"单生附件推送成功: {att_cnt} 个附件, {size_kb} KB")
        return {"ok": not payload.get("error"), "error": payload.get("error", ""), "attachmentsCount": att_cnt, "sizeKB": size_kb}
    def poll_gist_requests(self) -> None:
        if not self.gist_status()["configured"]:
            return
        status, data, etag = self._gist_api("GET", timeout=20.0, etag=self._gist_etag)
        if status == 304:
            return
        self._gist_etag = etag
        files = data.get("files") or {}
        req = files.get(GIST_REQ_FILENAME)
        if not req:
            return
        _, _, pw = self._gist_creds()
        ids: list[str] = []
        want_sync = False
        try:
            plain = decrypt_gist_envelope(json.loads(req.get("content") or "{}"), pw)
            want_sync = bool(plain.get("sync"))
            for x in plain.get("ids") or []:
                sid = re.sub(r"[^A-Za-z0-9_\-]", "", str(x or ""))
                if sid and sid not in ids:
                    ids.append(sid)
        except Exception as e:
            _log(f"手机端请求队列解密失败（口令不一致？）: {e}")
        # 优先处理远程刷新指令：重新拉取校方最新数据并推送到 Gist
        if want_sync:
            _log("收到手机端远程同步指令，开始刷新校方数据并推送 Gist...")
            if self.is_browser_running() or self.cookies:
                try:
                    self.sync_leaves(force=True)
                except Exception as e:
                    _log(f"远程刷新校方数据失败（改为推送当前缓存）: {e}")
                    try:
                        self.push_to_gist()
                    except Exception:
                        pass
            else:
                _log("提示：托管登录窗口未打开且无有效会话，先推送现有缓存到 Gist")
                try:
                    self.push_to_gist()
                except Exception:
                    pass
        if ids:
            _log(f"收到手机端附件请求: {len(ids)} 名学生，开始拉取")
        for sid in ids[:5]:
            try:
                self.push_student_to_gist(sid)
            except Exception as e:
                _log(f"处理附件请求失败: {e}")
        # 重新读取现有文件后删除请求队列，避免刚推送完覆盖状态
        try:
            self._gist_patch({GIST_REQ_FILENAME: None}, self._gist_existing())
        except Exception:
            pass
        self._gist_etag = ""
    def cleanup_gist_attachments(self) -> dict[str, Any]:
        existing = self._gist_existing()
        names = [n for n in existing if n in (GIST_ATT_FILENAME, GIST_REQ_FILENAME) or n.startswith(("stuphoto_stu_", GIST_ATT_PREFIX))]
        self._gist_patch({n: None for n in names}, existing)
        self.gist_config["attFiles"] = {}
        self._save_gist_config_silent()
        _log(f"Gist 附件清理完成：移除 {len(names)} 个文件")
        return {"ok": True, "removed": names}
    def _maybe_auto_push_gist(self) -> None:
        if self.gist_config.get("autoPush", True) and self.gist_status()["configured"]:
            try:
                self.push_to_gist()
            except Exception:
                pass  # push_to_gist 已打印带时间戳的失败原因
    def _save_session(self) -> None:
        if self.cookies and self.remember:
            try:
                save_encrypted_json(SESSION_FILE, {"cookies": self.cookies, "entryUrl": self.entry_url, "expiresAt": time.time() + SESSION_TTL})
            except Exception:
                pass
    def _save_cache(self) -> None:
        try:
            save_encrypted_json(CACHE_FILE, {"savedTs": self.last_sync_ts, "records": self.cached_records, "meta": self.cached_meta, "studentIds": self.saved_student_ids})
        except Exception:
            pass
    def is_browser_running(self) -> bool:
        return bool(self.browser_proc and self.browser_proc.poll() is None and self.cdp_port)
    def _close_browser(self) -> None:
        proc, self.browser_proc, self.cdp_port, self.browser_headless = self.browser_proc, None, None, False
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        if self.temp_dir:
            shutil.rmtree(self.temp_dir, ignore_errors=True)
            self.temp_dir = None
    def _launch_browser(self, headless: bool = False) -> bool:
        exe = find_browser()
        if not exe:
            raise RuntimeError("未找到本机 Edge / Chrome")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = int(s.getsockname()[1])
        PROFILE_DIR.mkdir(parents=True, exist_ok=True)
        args = [
            exe,
            f"--remote-debugging-port={port}",
            f"--user-data-dir={PROFILE_DIR}",
            "--disable-extensions",
            "--disable-sync",
            "--disable-default-apps",
            "--disable-component-extensions-with-background-pages",
            "--no-first-run",
            "--no-default-browser-check",
            "--no-pings",
        ]
        if headless:
            args.extend(["--headless=new", "--disable-gpu"])
        args.append(self.entry_url)
        cflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if headless else 0
        self.cdp_port = port
        self.browser_headless = headless
        self.temp_dir = None
        self.browser_proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=cflags,
        )
        for _ in range(32):
            time.sleep(0.25)
            if self.browser_proc.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1.5) as r:
                    if json.loads(r.read().decode("utf-8")):
                        return True
            except Exception:
                pass
        return self.is_browser_running()
    def switch_to_headless_background(self) -> bool:
        with self.lock:
            self._close_browser()
            time.sleep(0.8)
            ok = self._launch_browser(headless=True)
        if not ok:
            return False
        for _ in range(20):
            time.sleep(0.5)
            if self._find_emap_cdp_ws():
                break
        _log("已自动关闭可见窗口并切入后台无窗口托管模式（无任务栏图标，不会被误关）")
        return True
    def harvest_cdp_cookies(self) -> bool:
        if not self.cdp_port:
            return False
        ws_candidates: list[str] = []
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.cdp_port}/json/version", timeout=2.0) as r:
                ver = json.loads(r.read().decode("utf-8"))
                if ver.get("webSocketDebuggerUrl"):
                    ws_candidates.append(ver["webSocketDebuggerUrl"])
        except Exception:
            pass
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.cdp_port}/json/list", timeout=2.0) as r:
                targets = json.loads(r.read().decode("utf-8"))
            for t in targets:
                if t.get("type") == "page" and EMAP_HOST in str(t.get("url", "")) and t.get("webSocketDebuggerUrl"):
                    ws_candidates.append(t["webSocketDebuggerUrl"])
            for t in targets:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl") and t["webSocketDebuggerUrl"] not in ws_candidates:
                    ws_candidates.append(t["webSocketDebuggerUrl"])
        except Exception:
            pass
        for ws in ws_candidates:
            for method in ("Storage.getCookies", "Network.getAllCookies"):
                try:
                    res = cdp_call(ws, method, {}, timeout=3.0)
                    cookies_list = res.get("result", {}).get("cookies", [])
                    found = {}
                    for c in cookies_list:
                        dom = str(c.get("domain", "")).lstrip(".")
                        if dom == EMAP_HOST or EMAP_HOST.endswith("." + dom):
                            name, val = str(c.get("name", "")).strip(), str(c.get("value", "")).strip()
                            if name and val:
                                found[name] = val
                    if found and ("_WEU" in found or "MOD_AUTH_CAS" in found or "JSESSIONID" in found):
                        self.cookies = found
                        return True
                except Exception:
                    continue
        return False
    def _find_emap_cdp_ws(self) -> str:
        if not self.is_browser_running():
            return ""
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.cdp_port}/json/list", timeout=2.0) as r:
                targets = json.loads(r.read().decode("utf-8"))
            for t in targets:
                if t.get("type") == "page" and EMAP_HOST in str(t.get("url", "")) and t.get("webSocketDebuggerUrl"):
                    return str(t["webSocketDebuggerUrl"])
        except Exception:
            pass
        return ""
    def _cdp_fetch_emap(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        ws = self._find_emap_cdp_ws()
        if not ws:
            raise PermissionError("LOGIN_REQUIRED")
        body_str = urllib.parse.urlencode(params)
        expr = (
            "(async () => {"
            f"const r = await fetch({json.dumps(EMAP_ORIGIN + path)}, {{"
            "method: 'POST', credentials: 'include',"
            "headers: {'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest','Accept':'application/json, text/javascript, */*; q=0.01'},"
            f"body: {json.dumps(body_str)}"
            "});"
            "const ct = r.headers.get('content-type') || '';"
            "const txt = await r.text();"
            "return {status: r.status, url: r.url || '', ct, txt};"
            "})()"
        )
        with self.cdp_lock:
            res = cdp_call(ws, "Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout=30.0)
        val = (res.get("result") or {}).get("result", {}).get("value")
        if not isinstance(val, dict):
            raise RuntimeError("托管浏览器执行请求无响应")
        status = int(val.get("status") or 0)
        url = str(val.get("url") or "")
        ct = str(val.get("ct") or "").lower()
        txt = str(val.get("txt") or "")
        if status in (302, 401, 403) or "authserver" in url or "json" not in ct:
            raise PermissionError("LOGIN_REQUIRED")
        if status >= 400:
            raise RuntimeError(f"EMAP HTTP {status}")
        return json.loads(txt)
    def _cdp_download_attachment(self, file_id: str) -> tuple[bytes, str]:
        ws = self._find_emap_cdp_ws()
        if not ws:
            raise PermissionError("LOGIN_REQUIRED")
        fid = re.sub(r"[^A-Za-z0-9_\-]", "", str(file_id or ""))
        if not fid:
            raise ValueError("附件 ID 无效")
        url = f"{EMAP_ORIGIN}/qljfw/sys/emapcomponent/file/getAttachmentFile/{fid}.do?callerApp={EMAP_APP}"
        expr = (
            "(async () => {"
            f"const r = await fetch({json.dumps(url)}, {{method:'GET', credentials:'include'}});"
            "if (!r.ok || (r.url || '').includes('authserver')) return {err: 'LOGIN_REQUIRED', status: r.status};"
            "const ct = r.headers.get('content-type') || 'application/octet-stream';"
            "const buf = new Uint8Array(await r.arrayBuffer());"
            "let bin = ''; const ch = 0x8000;"
            "for (let i = 0; i < buf.length; i += ch) bin += String.fromCharCode.apply(null, buf.subarray(i, i + ch));"
            "return {ct, b64: btoa(bin)};"
            "})()"
        )
        with self.cdp_lock:
            res = cdp_call(ws, "Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout=30.0)
        val = (res.get("result") or {}).get("result", {}).get("value")
        if not isinstance(val, dict) or val.get("err"):
            raise PermissionError("LOGIN_REQUIRED")
        return base64.b64decode(val.get("b64") or ""), str(val.get("ct") or "application/octet-stream")
    def post_emap(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        # 优先通过独立托管 Edge 浏览器原生 fetch 执行（天然通过校方 WAF，彻底杜绝 HTTP 412）
        if self.is_browser_running() and self._find_emap_cdp_ws():
            return self._cdp_fetch_emap(path, params)
        if not self.cookies:
            raise PermissionError("LOGIN_REQUIRED")
        req = urllib.request.Request(
            EMAP_ORIGIN + path,
            data=urllib.parse.urlencode(params).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Origin": EMAP_ORIGIN,
                "Referer": f"{EMAP_ORIGIN}/qljfw/sys/{EMAP_APP}/index.do",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
                "Cookie": "; ".join(f"{k}={v}" for k, v in self.cookies.items()),
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                ctype = resp.headers.get("Content-Type", "")
                raw = resp.read().decode("utf-8", errors="replace")
                if "authserver" in resp.geturl() or "json" not in ctype.lower():
                    raise PermissionError("LOGIN_REQUIRED")
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            if e.code == 412:
                raise PermissionError("校方安全校验要求托管浏览器在线（HTTP 412），请点「打开托管登录窗口」并最小化保持运行") from e
            if e.code in (302, 401, 403):
                raise PermissionError("LOGIN_REQUIRED")
            raise RuntimeError(f"EMAP HTTP {e.code}") from e
    def probe_session(self, allow_cdp: bool = True, is_heartbeat: bool = False) -> bool:
        if allow_cdp and self.is_browser_running():
            self.harvest_cdp_cookies()
        ok = False
        if self.is_browser_running() or self.cookies:
            try:
                res = self.post_emap(
                    "/qljfw/sys/emapflow/*default/index/queryUserTasks.do",
                    {"taskType": "NOTEND", "appName": EMAP_APP, "module": "modules", "page": "review", "action": "getReviewData", "*order": "-CREATED_AT", "pageSize": "1", "pageNumber": "1"},
                )
                ok = str(res.get("code")) == "0"
            except PermissionError:
                ok = False
            except Exception as e:
                self.last_error = str(e)
                ok = False
        now_str = datetime.now().strftime("%H:%M:%S")
        if is_heartbeat:
            self.heartbeat_count += 1
            self.last_heartbeat_at = now_str
            self.last_heartbeat_ok = ok
        if ok:
            if not self.logged_in:
                self.alive_since = time.time()
            self.logged_in = True
            self.session_expired = False
            self.last_error = ""
            self._save_session()
        else:
            if self.logged_in or self.cookies:
                self.session_expired = True
            self.logged_in = False
        return ok
    def open_login(self, entry_url: str | None = None, remember: bool = True, reset_profile: bool = False) -> dict[str, Any]:
        with self.lock:
            self.remember = bool(remember)
            if entry_url and entry_url.startswith("https://"):
                self.entry_url = entry_url.strip()
            if reset_profile:
                self._close_browser()
                self.cookies, self.logged_in, self.session_expired = {}, False, False
                SESSION_FILE.unlink(missing_ok=True)
                shutil.rmtree(PROFILE_DIR, ignore_errors=True)
                _log("已清空独立托管浏览器缓存，准备打开全新登录窗口")
            if self.is_browser_running() and self.probe_session(allow_cdp=True):
                return {"ok": True, "loggedIn": True, "browserRunning": True, "browserHeadless": self.browser_headless, "message": "后台静默托管浏览器在线且登录有效"}
            if self.is_browser_running() and not self.browser_headless:
                return {"ok": True, "loggedIn": False, "browserRunning": True, "message": "校方登录窗口已打开，请完成登录后它会自动隐藏到后台"}
            if self.is_browser_running() and self.browser_headless:
                self._close_browser()
                time.sleep(0.6)
            _log("正在打开独立托管登录窗口（登录成功后将自动隐藏至后台无窗口运行）...")
            self._launch_browser(headless=False)
        def _watch() -> None:
            end = time.time() + 600
            while time.time() < end and self.is_browser_running() and not self.browser_headless and not self.stop_event.is_set():
                time.sleep(1.5)
                if self.harvest_cdp_cookies() and self.probe_session(allow_cdp=False):
                    _log(f"校方登录成功，已捕获 {len(self.cookies)} 个 Cookie 并加密持久化")
                    try:
                        self.sync_leaves(force=True)
                    except Exception:
                        pass
                    try:
                        self.switch_to_headless_background()
                    except Exception as e:
                        _log(f"切换后台无窗口模式失败（保留当前窗口运行）: {e}")
                    break
        threading.Thread(target=_watch, daemon=True).start()
        return {"ok": True, "loggedIn": False, "browserRunning": True, "message": "已打开校方登录窗口，登录成功后将自动关闭窗口并转入后台无窗口运行"}
    def set_cookie(self, cookie_str: str, remember: bool = True) -> dict[str, Any]:
        with self.lock:
            self.remember = bool(remember)
            parsed = {p.split("=", 1)[0].strip(): p.split("=", 1)[1].strip() for p in str(cookie_str or "").split(";") if "=" in p}
            if not parsed and cookie_str.strip():
                parsed = {"_WEU": cookie_str.strip()}
            if not parsed:
                raise ValueError("Cookie 不能为空")
            prev_cookies = dict(self.cookies)
            prev_logged_in = self.logged_in
            prev_expired = self.session_expired
            self.cookies = parsed
            if not self.probe_session(allow_cdp=False):
                # 关键修复：新 Cookie 验证失败时恢复原有有效会话，绝不清空已保存的 DPAPI Cookie
                self.cookies = prev_cookies
                self.logged_in = prev_logged_in
                self.session_expired = prev_expired
                raise PermissionError("Cookie 无效或已过期")
            return {"ok": True, "loggedIn": True, "message": "Cookie 验证通过并已加密保存"}
    def clear_session(self) -> None:
        with self.lock:
            self.cookies, self.logged_in, self.session_expired, self.alive_since = {}, False, False, 0.0
            SESSION_FILE.unlink(missing_ok=True)
            self._close_browser()
    def accept_pushed_cache(self, records: list[dict[str, Any]], meta: dict[str, Any] | None = None, cookie_str: str = "") -> dict[str, Any]:
        with self.sync_lock:
            self.cached_records = records
            self.last_sync_ts = time.time()
            self.cached_meta = {
                **(meta or {}),
                "totalMerged": len(records),
                "syncedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "cached": False,
                "source": "userscript-push",
            }
            self._save_cache()
        if cookie_str and not self.logged_in:
            try:
                self.set_cookie(cookie_str, remember=True)
            except Exception:
                pass
        _log(f"已接收主浏览器油猴插件推送：{len(records)} 条记录")
        self._maybe_auto_push_gist()
        return {"ok": True, "count": len(records), "loggedIn": self.logged_in, "gist": self.gist_status()}

    def purge_cache(self) -> dict[str, Any]:
        with self.sync_lock:
            self.cached_records, self.cached_meta, self.last_sync_ts = [], {}, 0.0
            CACHE_FILE.unlink(missing_ok=True)
            cleaned_dirs = purge_stale_temp_profiles()
        return {"ok": True, "cleanedTempDirs": cleaned_dirs, "message": "已清除同步缓存与过期临时目录"}
    def _fetch_pages(self, path: str, params: dict[str, Any], key: str, max_pages: int = 25, page_size: int = 2000) -> list[dict[str, Any]]:
        for ps in (page_size, 500, 100):
            if ps > page_size:
                continue
            out: list[dict[str, Any]] = []
            try:
                res = self.post_emap(path, {**params, "pageSize": str(ps), "pageNumber": "1"})
            except PermissionError:
                raise
            except Exception:
                continue
            if str(res.get("code")) != "0":
                continue
            blk = res.get("datas", {}).get(key) or {}
            rows = blk.get("rows") or []
            total = int(blk.get("totalSize") or len(rows))
            if not rows and total > 0:
                continue
            out.extend(rows)
            if len(out) >= total or len(rows) < ps:
                return out
            eff_ps = len(rows) or ps
            total_pages = min(max_pages, max(1, (total + eff_ps - 1) // eff_ps))
            if total_pages > 1:
                def _one(pg: int) -> list[dict[str, Any]]:
                    r = self.post_emap(path, {**params, "pageSize": str(ps), "pageNumber": str(pg)})
                    return (r.get("datas", {}).get(key) or {}).get("rows") or [] if str(r.get("code")) == "0" else []
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
                    for rows_p in ex.map(_one, range(2, total_pages + 1)):
                        out.extend(rows_p)
            return out
        return []
    def sync_leaves(self, student_ids: list[str] | None = None, days: int = 90, force: bool = False) -> dict[str, Any]:
        clean_ids = sorted({str(s).strip() for s in (student_ids or []) if str(s).strip()})
        if clean_ids:
            self.saved_student_ids = clean_ids
        elif self.saved_student_ids:
            clean_ids = self.saved_student_ids
        if not force and self.cached_records and self.sync_minutes > 0 and (time.time() - self.last_sync_ts < self.sync_minutes * 60):
            return {"records": self.cached_records, "meta": {**self.cached_meta, "cached": True}}
        with self.sync_lock:
            if not self.probe_session(allow_cdp=True):
                if self.cached_records and not force:
                    return {"records": self.cached_records, "meta": {**self.cached_meta, "cached": True, "sessionExpired": True}}
                raise PermissionError("LOGIN_REQUIRED")
            t0 = time.time()
            _log("开始拉取校方请销假记录（4分类并发）...")
            # 明确并发拉取 4 个独立分类：请假待办 / 请假已办 / 销假待办 / 销假已办
            def _fetch_bucket(page: str, action: str, task_type: str, node_id: str = "") -> list[dict[str, Any]]:
                params = {"taskType": task_type, "appName": EMAP_APP, "module": "modules", "page": page, "action": action, "*order": "-CREATED_AT"}
                if node_id:
                    params["nodeId"] = node_id
                return self._fetch_pages("/qljfw/sys/emapflow/*default/index/queryUserTasks.do", params, "queryUserTasks", 25, 2000)
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                f_lt = pool.submit(_fetch_bucket, "review", "getReviewData", "NOTEND")
                f_ld = pool.submit(_fetch_bucket, "review", "getReviewData", "ENDED")
                f_rt = pool.submit(_fetch_bucket, "reviewxj", "getCancelReviewData", "NOTEND", "usertask1,usertask2,usertask3,usertask4")
                f_rd = pool.submit(_fetch_bucket, "reviewxj", "getCancelReviewData", "ENDED", "usertask1,usertask2,usertask3,usertask4")
                lt_rows = f_lt.result()
                ld_rows = f_ld.result()
                rt_rows = f_rt.result()
                rd_rows = f_rd.result()
            merged: dict[str, dict[str, Any]] = {}
            # 先放已办，再放待办（确保同一记录若在待办中优先归类为待办）
            for rows, route, bucket in (
                (ld_rows, "#/review", "请假已办"),
                (rd_rows, "#/reviewxj", "销假已办"),
                (lt_rows, "#/review", "请假待办"),
                (rt_rows, "#/reviewxj", "销假待办"),
            ):
                for r in rows:
                    n = normalize_row(r, route)
                    if not n:
                        continue
                    key = f"{n['id']}_{n['recordKind']}"
                    merged[key] = {**n, "id": key, "rawWid": n["id"], "taskBucket": bucket}
            records = sorted(
                merged.values(),
                key=lambda x: (0 if "待办" in str(x.get("taskBucket") or "") else 1, str(x.get("createdAt") or x.get("startAt") or "")),
            )
            # 待办放最前，同一组内按创建时间/离校时间倒序
            records = sorted(
                merged.values(),
                key=lambda x: (1 if "待办" in str(x.get("taskBucket") or "") else 0, str(x.get("createdAt") or x.get("startAt") or "")),
                reverse=True,
            )
            cost = round(time.time() - t0, 2)
            self.last_sync_ts = time.time()
            self.cached_records = records
            self.cached_meta = {
                "leaveTodoCount": len(lt_rows),
                "leaveDoneCount": len(ld_rows),
                "returnTodoCount": len(rt_rows),
                "returnDoneCount": len(rd_rows),
                "reviewCount": len(lt_rows) + len(ld_rows),
                "returnCount": len(rt_rows) + len(rd_rows),
                "totalMerged": len(records),
                "elapsedSec": cost,
                "syncedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "cached": False,
            }
            self._save_cache()
            _log(f"拉取完成 ({cost}s): 请假待办={len(lt_rows)} 请假已办={len(ld_rows)} 销假待办={len(rt_rows)} 销假已办={len(rd_rows)} 合并={len(records)}")
            self._maybe_auto_push_gist()
            return {"records": records, "meta": self.cached_meta}

    def list_attachments(self, tokens: list[str]) -> list[dict[str, Any]]:
        if not (self.is_browser_running() or self.cookies):
            raise PermissionError("LOGIN_REQUIRED")
        items_out: list[dict[str, Any]] = []
        seen: set[str] = set()
        for tk in tokens:
            t = str(tk or "").strip()
            if not t:
                continue
            try:
                res = self.post_emap("/qljfw/sys/emapcomponent/file/getUploadedAttachment.do", {"fileToken": t})
                arr = res.get("items") or res.get("datas") or res.get("data") or []
                if isinstance(arr, dict):
                    arr = arr.get("rows") or arr.get("items") or []
                for it in (arr if isinstance(arr, list) else []):
                    fid = str(it.get("fileId") or it.get("wid") or it.get("id") or "").strip()
                    if not fid:
                        u = str(it.get("fileUrl") or it.get("url") or "")
                        m = re.search(r"getAttachmentFile/([^/.?]+)\.do", u)
                        if m:
                            fid = m.group(1)
                    if not fid or fid in seen:
                        continue
                    seen.add(fid)
                    name = str(it.get("name") or it.get("fileName") or f"{fid}.jpg").strip()
                    is_img = bool(re.search(r"\.(png|jpe?g|gif|webp|bmp)$", name, re.I))
                    items_out.append({"fileId": fid, "name": name, "token": t, "isImage": is_img})
            except PermissionError:
                raise
            except Exception:
                continue
        return items_out

    def approve_leave(self, record_id: str, comment: str = "同意") -> dict[str, Any]:
        if not (self.is_browser_running() or self.cookies):
            raise PermissionError("LOGIN_REQUIRED")
        target = next((r for r in self.cached_records if r.get("id") == record_id or r.get("rawWid") == record_id), None)
        if not target:
            # 缓存未命中时强制刷新一次待办
            self.sync_leaves(force=True)
            target = next((r for r in self.cached_records if r.get("id") == record_id or r.get("rawWid") == record_id), None)
        if not target:
            raise ValueError("未找到对应的请销假记录，请先同步最新数据")
        task_id = str(target.get("taskId") or "").strip()
        node_id = str(target.get("nodeId") or "").strip()
        flow_status = str(target.get("flowStatus") or "").strip()
        if not task_id or not node_id:
            raise ValueError("该记录缺少审批任务信息（TASKID/NODEID），请重新同步最新数据")
        if flow_status and flow_status != "1":
            raise ValueError("该记录已审核过，无法重复提交")
        is_return = target.get("recordKind") == "return"
        wid = str(target.get("rawWid") or target.get("id") or "").replace("_leave", "").replace("_return", "").strip()
        form_data: dict[str, Any] = {
            "WID": wid,
            "USER_ID": target.get("studentNumber") or "",
            "USER_NAME": target.get("studentName") or "",
            "LEAVE_TIME": target.get("startAt") or "",
            "RETURN_TIME": target.get("endAt") or "",
            "CREATED_AT": target.get("createdAt") or "",
            "ZBWID": target.get("zbwid") or "",
            "LEAVE_LEN": target.get("leaveLen") or "",
            "LEAVE_LEN_JUDGE": target.get("leaveLenJudge") or "",
        }
        if is_return:
            form_data["REASON"] = target.get("summary") or ""
            action = "model:T_STU_RETURN_INFO.SAVE"
        else:
            form_data["IS_PUSH"] = target.get("isPush") or ""
            action = "model:T_STU_LEAVE_INFO.SAVE"
        datas = [{
            "taskId": task_id,
            "nodeId": node_id,
            "USER_ID": target.get("studentNumber") or "",
            "formData": form_data,
        }]
        payload = {
            "commandType": "submit",
            "action": action,
            "execute": "do_submit",
            "defKey": str(target.get("defKey") or f"{EMAP_APP}.MainFlow"),
            "flowComment": str(comment or "同意").strip() or "同意",
            "datas": json.dumps(datas, ensure_ascii=False),
        }
        _log(f"提交审批同意: 学号={target.get('studentNumber')} 类型={'销假' if is_return else '请假'} taskId={task_id[:12]}...")
        res = self.post_emap("/qljfw/sys/emapflow/tasks/batchExecute.do", payload)
        if not res.get("succeed"):
            err_msg = str(res.get("msg") or res.get("message") or res)
            _log(f"审批失败: {err_msg}")
            raise RuntimeError(f"校方审批失败：{err_msg}")
        _log(f"审批成功: 学号={target.get('studentNumber')} 类型={'销假' if is_return else '请假'}")
        # 审批成功后立刻刷新缓存（并按配置自动推送 Gist）
        try:
            self.sync_leaves(force=True)
        except Exception as e:
            _log(f"审批后刷新记录失败: {e}")
        return {"ok": True, "message": "审核通过", "recordId": target.get("id")}

    def download_attachment(self, file_id: str) -> tuple[bytes, str]:
        if self.is_browser_running() and self._find_emap_cdp_ws():
            return self._cdp_download_attachment(file_id)
        if not self.cookies:
            raise PermissionError("LOGIN_REQUIRED")
        fid = re.sub(r"[^A-Za-z0-9_\-]", "", str(file_id or ""))
        if not fid:
            raise ValueError("附件 ID 无效")
        url = f"{EMAP_ORIGIN}/qljfw/sys/emapcomponent/file/getAttachmentFile/{fid}.do?callerApp={EMAP_APP}"
        req = urllib.request.Request(
            url,
            method="GET",
            headers={
                "Referer": f"{EMAP_ORIGIN}/qljfw/sys/{EMAP_APP}/index.do",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
                "Cookie": "; ".join(f"{k}={v}" for k, v in self.cookies.items()),
            },
        )
        with urllib.request.urlopen(req, timeout=25.0) as resp:
            if "authserver" in resp.geturl():
                raise PermissionError("LOGIN_REQUIRED")
            return resp.read(), (resp.headers.get("Content-Type") or "application/octet-stream")

    def build_student_export_zip(self, student: dict[str, Any], records: list[dict[str, Any]]) -> tuple[bytes, str]:
        import openpyxl
        from openpyxl.styles import Font, PatternFill
        wb = openpyxl.Workbook()
        hdr_font = Font(bold=True, color="1E293B")
        hdr_fill = PatternFill(start_color="F1F5F9", end_color="F1F5F9", fill_type="solid")

        def _style_sheet(ws, headers: list[str], rows: list[list[Any]]) -> None:
            ws.append(headers)
            for c in ws[1]:
                c.font = hdr_font
                c.fill = hdr_fill
            for row in rows:
                ws.append(row)
            for col in ws.columns:
                mx = max(len(str(cell.value or "")) for cell in col)
                ws.column_dimensions[col[0].column_letter].width = min(max(mx + 4, 12), 42)

        sid = str(student.get("studentId") or student.get("studentNumber") or "unknown").strip()
        sname = str(student.get("name") or student.get("studentName") or "学生").strip()
        ws1 = wb.active
        ws1.title = "基本信息"
        info_rows = [
            ["学号", sid],
            ["姓名", sname],
            ["性别", student.get("gender", "")],
            ["专业", student.get("major", "")],
            ["宿舍", student.get("dormitory") or next((r.get("dormitory") for r in records if r.get("dormitory")), "")],
            ["联系方式", student.get("phone") or next((r.get("phone") for r in records if r.get("phone")), "")],
            ["籍贯", student.get("nativePlace", "")],
            ["户口", student.get("hukou", "")],
            ["是否重点关注", student.get("isKeyConcern", "")],
            ["是否困难生", student.get("isFinanciallyNeedy", "")],
            ["导出时间", datetime.now().strftime("%Y-%m-%d %H:%M:%S")],
        ]
        _style_sheet(ws1, ["字段", "内容"], info_rows)

        leave_rows = [r for r in records if r.get("recordKind") != "return"]
        return_rows = [r for r in records if r.get("recordKind") == "return"]
        rec_headers = ["记录ID", "类型", "状态", "离校时间", "返校时间", "时长", "目的地", "事由", "宿舍", "创建时间"]
        to_row = lambda r: [r.get("rawWid") or r.get("id"), r.get("leaveType", ""), r.get("status", ""), r.get("startAt", ""), r.get("endAt", ""), r.get("leaveLen", ""), r.get("destination", ""), r.get("summary", ""), r.get("dormitory", ""), r.get("createdAt", "")]
        _style_sheet(wb.create_sheet("请假记录"), rec_headers, [to_row(r) for r in leave_rows])
        _style_sheet(wb.create_sheet("销假记录"), rec_headers, [to_row(r) for r in return_rows])

        xlsx_buf = io.BytesIO()
        wb.save(xlsx_buf)

        zip_buf = io.BytesIO()
        safe_prefix = re.sub(r'[\\/:*?"<>|]+', "_", f"{sid}_{sname}")
        with zipfile.ZipFile(zip_buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(f"{safe_prefix}_请销假记录.xlsx", xlsx_buf.getvalue())
            tokens = []
            for r in records:
                for tk in (r.get("proveAttr"), r.get("opAttr")):
                    if tk:
                        tokens.append(str(tk))
            if tokens and self.cookies:
                try:
                    atts = self.list_attachments(tokens)
                    for idx, att in enumerate(atts, 1):
                        try:
                            data, _ = self.download_attachment(att["fileId"])
                            fname = re.sub(r'[\\/:*?"<>|]+', "_", att["name"] or f"file_{idx}")
                            zf.writestr(f"attachments/{idx:02d}_{fname}", data)
                        except Exception:
                            continue
                except Exception:
                    pass
        return zip_buf.getvalue(), f"{safe_prefix}_请销假档案.zip"
    def status_dict(self, port: int) -> dict[str, Any]:
        alive_min = int((time.time() - self.alive_since) / 60) if self.logged_in and self.alive_since else 0
        next_sync_min = 0
        if self.sync_minutes > 0 and self.last_sync_ts > 0:
            next_sync_min = max(0, int((self.last_sync_ts + self.sync_minutes * 60 - time.time()) / 60))
        return {
            "ok": True,
            "port": port,
            "loggedIn": self.logged_in,
            "sessionExpired": self.session_expired,
            "browserRunning": self.is_browser_running(),
            "browserHeadless": self.browser_headless,
            "hasEncryptedSession": SESSION_FILE.is_file(),
            "heartbeatMin": self.heartbeat_min,
            "heartbeatCount": self.heartbeat_count,
            "lastHeartbeatAt": self.last_heartbeat_at,
            "lastHeartbeatOk": self.last_heartbeat_ok,
            "aliveMinutes": alive_min,
            "autoSyncMinutes": self.sync_minutes,
            "autoSyncHours": self.sync_hours,
            "cachedCount": len(self.cached_records),
            "lastSyncedAt": self.cached_meta.get("syncedAt", ""),
            "nextSyncInMin": next_sync_min,
            "entryUrl": self.entry_url,
            "gist": self.gist_status(),
        }
    def start_background_daemons(self) -> None:
        def _hb_loop() -> None:
            # 启动时若本地已有托管登录档案，自动以无窗口后台模式拉起真实浏览器保活
            if PROFILE_DIR.is_dir() and not self.is_browser_running():
                try:
                    _log("检测到已保存的托管浏览器档案，正在启动后台无窗口托管浏览器...")
                    if self._launch_browser(headless=True):
                        for _ in range(16):
                            time.sleep(0.5)
                            if self._find_emap_cdp_ws():
                                break
                except Exception as e:
                    _log(f"启动后台无窗口托管浏览器失败: {e}")
            if self.is_browser_running() or self.cookies:
                ok = self.probe_session(allow_cdp=True, is_heartbeat=True)
                _log(f"启动自检心跳: {'后台无窗口托管在线 · 已登录' if ok else '需要重新登录一次'}")
            while not self.stop_event.wait(self.heartbeat_min * 60):
                if self.cookies or self.is_browser_running():
                    ok = self.probe_session(allow_cdp=True, is_heartbeat=True)
                    _log(f"心跳 #{self.heartbeat_count}: {'存活' if ok else '已过期/未登录'}")
        def _sync_loop() -> None:
            while not self.stop_event.is_set():
                self.sync_cfg_event.wait(timeout=15)
                self.sync_cfg_event.clear()
                if self.stop_event.is_set():
                    break
                if self.sync_minutes <= 0 or not self.logged_in:
                    continue
                if time.time() - self.last_sync_ts >= self.sync_minutes * 60:
                    try:
                        self.sync_leaves(force=True)
                    except Exception as e:
                        _log(f"定时同步异常: {e}")
        def _gist_watch_loop() -> None:
            last_err = ""
            while not self.stop_event.wait(20):
                try:
                    self.poll_gist_requests()
                    last_err = ""
                except Exception as e:
                    if str(e) != last_err:
                        last_err = str(e)
                        _log(f"监听手机端请求失败: {e}")
        threading.Thread(target=_hb_loop, daemon=True, name="HeartbeatThread").start()
        threading.Thread(target=_gist_watch_loop, daemon=True, name="GistWatchThread").start()
        threading.Thread(target=_sync_loop, daemon=True, name="AutoSyncThread").start()
def make_handler(engine: SyncHostEngine, host_token: str, port: int):
    class Handler(http.server.BaseHTTPRequestHandler):
        def handle(self) -> None:
            try:
                super().handle()
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError):
                pass
        def log_message(self, fmt: str, *args: Any) -> None:
            pass
        def _cors(self) -> bool:
            origin = self.headers.get("Origin")
            if not is_allowed_origin(origin):
                return False
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Vary", "Origin")
            return True
        def _json(self, obj: dict[str, Any], status: int = 200) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                self._cors()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                pass
        def _auth_ok(self) -> bool:
            auth = self.headers.get("Authorization", "")
            tok = auth[7:].strip() if auth.startswith("Bearer ") else ""
            return secrets.compare_digest(tok, host_token)
        def _read_body(self) -> dict[str, Any]:
            ln = int(self.headers.get("Content-Length") or 0)
            if ln <= 0:
                return {}
            if ln > 2 * 1024 * 1024:
                raise ValueError("请求体过大")
            txt = self.rfile.read(ln).decode("utf-8")
            return json.loads(txt) if txt.strip() else {}
        def _serve_static(self, req_path: str) -> None:
            rel = "index.html" if req_path in ("/", "") else req_path.lstrip("/")
            target = (WEB_DIR / rel).resolve()
            if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
                return self._json({"error": "Not Found"}, 404)
            ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
            if ctype.startswith(("text/", "application/javascript", "application/json")):
                ctype += "; charset=utf-8"
            raw = target.read_bytes()
            try:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                pass
        def do_OPTIONS(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(204)
            self._cors()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()
        def do_GET(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                return self._json({"error": "来源不允许"}, 403)
            path = urllib.parse.urlparse(self.path).path
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if path == "/health":
                return self._json(engine.status_dict(port))
            if path == "/api/gist/status":
                if not self._auth_ok():
                    return self._json({"error": "访问口令无效"}, 401)
                return self._json(engine.gist_status())
            if path == "/bootstrap":
                if not is_loopback_client(self.client_address[0]):
                    return self._json({"error": "跨设备访问请输入专属访问口令", "requireToken": True}, 403)
                return self._json({**engine.status_dict(port), "token": host_token})
            if path in ("/leaves", "/api/leaves"):
                if not self._auth_ok():
                    return self._json({"error": "访问口令无效"}, 401)
                try:
                    force = qs.get("force", ["0"])[0] in ("1", "true", "yes")
                    return self._json(engine.sync_leaves(force=force))
                except PermissionError:
                    return self._json({"code": "LOGIN_REQUIRED", "error": "工作电脑校方登录已过期，请在电脑端重新登录一次"}, 401)
                except Exception as e:
                    return self._json({"error": str(e)}, 502)
            if path == "/api/attachments/list":
                if not self._auth_ok():
                    return self._json({"error": "访问口令无效"}, 401)
                try:
                    raw_tks = qs.get("tokens", [""])[0]
                    tks = [t.strip() for t in raw_tks.split(",") if t.strip()]
                    return self._json({"items": engine.list_attachments(tks)})
                except PermissionError:
                    return self._json({"code": "LOGIN_REQUIRED", "error": "校方登录已过期"}, 401)
                except Exception as e:
                    return self._json({"error": str(e)}, 502)
            if path == "/api/attachments/file":
                if not self._auth_ok() and qs.get("token", [""])[0] != host_token:
                    return self._json({"error": "访问口令无效"}, 401)
                try:
                    fid = qs.get("fileId", [""])[0]
                    fname = qs.get("name", ["attachment"])[0]
                    data, ctype = engine.download_attachment(fid)
                    self.send_response(200)
                    self._cors()
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Disposition", f"inline; filename*=UTF-8''{urllib.parse.quote(fname)}")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                except PermissionError:
                    return self._json({"code": "LOGIN_REQUIRED", "error": "校方登录已过期"}, 401)
                except Exception as e:
                    return self._json({"error": str(e)}, 502)
            self._serve_static(path)
        def do_POST(self) -> None:
            if not is_allowed_origin(self.headers.get("Origin")):
                return self._json({"error": "来源不允许"}, 403)
            if not self._auth_ok():
                return self._json({"error": "访问口令无效"}, 401)
            path = urllib.parse.urlparse(self.path).path
            try:
                body = self._read_body()
                if path == "/session/open":
                    return self._json(engine.open_login(body.get("entryUrl"), body.get("remember", True), bool(body.get("resetProfile", False))))
                if path == "/session/check":
                    engine.probe_session(allow_cdp=True, is_heartbeat=bool(body.get("heartbeat")))
                    return self._json(engine.status_dict(port))
                if path == "/session/cookie":
                    return self._json(engine.set_cookie(str(body.get("cookie") or ""), body.get("remember", True)))
                if path == "/session/clear":
                    engine.clear_session()
                    return self._json({"ok": True, "message": "已清除校方会话"})
                if path == "/cache/purge":
                    return self._json(engine.purge_cache())
                if path == "/api/sync/config":
                    return self._json(engine.set_sync_minutes(float(body.get("syncMinutes") or 0)))
                if path == "/api/gist/config":
                    return self._json(engine.save_gist_config(str(body.get("gistId") or ""), str(body.get("token") or ""), str(body.get("passphrase") or ""), bool(body.get("autoPush", True))))
                if path == "/api/gist/push":
                    refreshed = False
                    if body.get("forceSync", True) and (engine.is_browser_running() or engine.cookies):
                        try:
                            engine.sync_leaves(force=True)
                            refreshed = True
                        except Exception as e:
                            _log(f"推送前刷新校方数据失败，继续推送缓存: {e}")
                    if refreshed and engine.gist_config.get("autoPush", True):
                        st = engine.gist_status()  # sync_leaves 已自动推送，避免重复推送
                        if st.get("lastPushError"):
                            return self._json({"ok": False, "error": st["lastPushError"], "refreshed": True, **st}, 502)
                        return self._json({"ok": True, "refreshed": True, "sizeKB": engine.gist_config.get("lastPushSizeKB"), **st})
                    res = engine.push_to_gist()
                    return self._json({**res, "refreshed": refreshed})
                if path == "/api/gist/push-student":
                    return self._json(engine.push_student_to_gist(str(body.get("studentId") or "")))
                if path == "/api/gist/cleanup-att":
                    return self._json(engine.cleanup_gist_attachments())
                if path == "/api/gist/clear":
                    return self._json(engine.clear_gist_config())
                if path in ("/leaves/sync", "/api/leaves/sync"):
                    sids = body.get("studentIds") if isinstance(body.get("studentIds"), list) else None
                    return self._json(engine.sync_leaves(student_ids=sids, days=int(body.get("days") or 90), force=bool(body.get("force", True))))
                if path == "/api/leaves/approve":
                    rec_id = str(body.get("recordId") or "").strip()
                    comment = str(body.get("comment") or "同意").strip()
                    return self._json(engine.approve_leave(rec_id, comment))
                if path == "/api/leaves/push-cache":
                    recs = body.get("records") if isinstance(body.get("records"), list) else []
                    meta = body.get("meta") if isinstance(body.get("meta"), dict) else {}
                    ck = str(body.get("cookie") or "")
                    return self._json(engine.accept_pushed_cache(recs, meta, ck))
                if path == "/api/export/student-zip":
                    student = body.get("student") if isinstance(body.get("student"), dict) else {}
                    recs = body.get("records") if isinstance(body.get("records"), list) else []
                    zbytes, zname = engine.build_student_export_zip(student, recs)
                    self.send_response(200)
                    self._cors()
                    self.send_header("Content-Type", "application/zip")
                    self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{urllib.parse.quote(zname)}")
                    self.send_header("Content-Length", str(len(zbytes)))
                    self.end_headers()
                    self.wfile.write(zbytes)
                    return
                return self._json({"error": "接口不存在"}, 404)
            except PermissionError as e:
                return self._json({"code": "LOGIN_REQUIRED", "error": str(e) if str(e) != "LOGIN_REQUIRED" else "校方登录已过期，请先完成统一身份认证"}, 401)
            except Exception as e:
                _log(f"POST {path} error: {type(e).__name__}: {e}")
                return self._json({"error": str(e)}, 502)
    return Handler
def main() -> None:
    p = argparse.ArgumentParser(description="StuPhoto 私人同步主机（10min 心跳 + 6h 定时同步 + 手机端访问）")
    p.add_argument("--host", default=os.environ.get("STUPHOTO_HOST", "0.0.0.0"))
    p.add_argument("--port", type=int, default=int(os.environ.get("STUPHOTO_BRIDGE_PORT", DEFAULT_PORT)))
    p.add_argument("--token", default=os.environ.get("STUPHOTO_BRIDGE_TOKEN", ""))
    p.add_argument("--heartbeat-min", type=int, default=int(os.environ.get("STUPHOTO_HEARTBEAT_MIN", DEFAULT_HEARTBEAT_MIN)))
    p.add_argument("--auto-sync-hours", type=float, default=float(os.environ.get("STUPHOTO_SYNC_HOURS", DEFAULT_SYNC_HOURS)))
    args = p.parse_args()
    cleaned = purge_stale_temp_profiles()
    token = load_or_create_host_token(args.token.strip())
    engine = SyncHostEngine(heartbeat_min=args.heartbeat_min, sync_hours=args.auto_sync_hours)
    engine.start_background_daemons()
    server = http.server.ThreadingHTTPServer((args.host, args.port), make_handler(engine, token, args.port))
    print("=" * 62)
    print("  学情考核助手 (StuPhoto) - 私人同步主机已启动")
    print("=" * 62)
    print(f"  本机访问 : http://127.0.0.1:{args.port}/")
    for ip in get_lan_ips():
        tag = "Tailscale 私网" if ip.startswith("100.") else "局域网"
        print(f"  手机一键 : http://{ip}:{args.port}/?host_token={token}  ({tag}，点一次自动记住口令)")
    print(f"  专属口令 : {token}")
    print(f"  定时策略 : 每 {args.heartbeat_min} 分钟心跳保活 · 每 {args.auto_sync_hours:g} 小时自动同步")
    print(f"  缓存状态 : 已加载 {len(engine.cached_records)} 条本地加密缓存 · 清理过期临时目录 {cleaned} 个")
    print("=" * 62)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭同步主机...")
    finally:
        engine.stop_event.set()
        server.server_close()
if __name__ == "__main__":
    main()
