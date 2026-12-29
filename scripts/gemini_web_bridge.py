#!/usr/bin/env python3
"""
Zero-dependency local loopback bridge for Mei-Bot -> Gemini Web.
Uses 100% Python 3 standard library (no pip, no Rust/maturin, no curl_cffi),
so it runs natively on BOTH Termux (ARM64 Android) and Arch Linux with ~15 MB RAM.

Performance & reliability:
- Persistent HTTPS keep-alive connection (reuses TLS session across turns)
- Targets Gemini Flash (fast model header) for low-latency WhatsApp replies
- Binds strictly to 127.0.0.1 with constant-time X-Mei-Bridge-Token auth
- Background session refresh thread (RotateCookies + periodic /app token refresh)
- Persists per-chat [cid, rid, rcid] metadata in Mei-Bot's SQLite DB across restarts,
  injecting learned group style/memory and recovering automatically from SQLite history.
"""

from __future__ import annotations

import hmac
import http.client
import json
import os
import random
import re
import signal
import ssl
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


def load_dotenv_fallback(env_path: Path) -> None:
    """Loads KEY=VALUE lines from .env only for variables not already set in os.environ."""
    if not env_path.is_file():
        return
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            if key and key not in os.environ:
                os.environ[key] = val
    except OSError:
        pass


PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv_fallback(PROJECT_ROOT / ".env")

BRIDGE_HOST = "127.0.0.1"
BRIDGE_PORT = int(os.environ.get("MEI_GEMINI_WEB_PORT", "8085"))
BRIDGE_TOKEN = os.environ.get("MEI_GEMINI_WEB_TOKEN", "").strip()
REFRESH_INTERVAL_SEC = 540  # 9 minutes
APP_TIMEOUT_SEC = 20
STREAM_TIMEOUT_SEC = 65
ROTATE_COOKIES_TIMEOUT_SEC = 10

GEMINI_HOST = "gemini.google.com"
GEMINI_GENERATE_PATH = (
    "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate"
)

# Free-account Gemini Web models (verified against gemini-webapi 2.1.1):
# - BASIC_PRO: smartest reasoning & instruction-following available on free Google accounts
# - BASIC_FLASH: fast fallback if free Pro daily quota (ErrorCode 1037) is temporarily reached
# - BASIC_LITE: ultra-light fallback
MODELS: dict[str, tuple[str, int, str]] = {
    "pro": ("9d8ca3786ebdfbea", 3, "Gemini Pro (Gratis)"),
    "flash": ("fbb127bbb056c959", 1, "Gemini Flash (Gratis)"),
    "lite": ("cf41b0e0dd7d53e5", 6, "Gemini Flash Lite (Gratis)"),
}
PREFERRED_MODEL_KEY = os.environ.get("MEI_GEMINI_WEB_MODEL", "flash").strip().lower()
if PREFERRED_MODEL_KEY not in MODELS:
    PREFERRED_MODEL_KEY = "flash"
PRO_QUOTA_COOLDOWN_SEC = 1800  # 30 min fallback to Flash on real quota/empty-text failure
PRO_FALLBACK_COOLDOWN_SEC = 180  # 3 min fallback on unknown non-transient Pro error

_SECRET_SNIPPET_RE = re.compile(
    r'((?:__Secure-[A-Za-z0-9_-]+|SNlM0e|SAPISID|SIDCC)(?:["\']?\s*[:=]\s*["\']?[^\s;"\',}]+)?|Bearer\s+[^\s;"\',}]+)',
    re.IGNORECASE,
)


def _sanitize_error_snippet(raw_bytes: bytes) -> str:
    text = raw_bytes.decode("utf-8", errors="ignore")
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", text)
    text = re.sub(r"\s{2,}", " ", text).strip()
    text = _SECRET_SNIPPET_RE.sub("[REDACTED]", text)
    return text[:120]


def _is_transient_error(exc: Exception) -> bool:
    if isinstance(exc, (TimeoutError, OSError, http.client.HTTPException)):
        return True
    msg = str(exc)
    return "IncompleteRead" in msg or "Respuesta truncada" in msg


def _is_auth_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return any(code in msg for code in ("http_400", "http_401", "http_403", "caducadas", "login"))


def _is_quota_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return any(
        marker in msg
        for marker in ("http_429", "1037", "quota", "rate limit", "no devolvió texto")
    )

CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/145.0.0.0 Safari/537.36"
)


class GeminiWebPureClient:
    def __init__(self, secure_1psid: str, secure_1psidts: str | None) -> None:
        psid = secure_1psid.strip()
        if psid.startswith("g.a000") and not psid.endswith("."):
            psid = f"{psid}."
        self.psid = psid
        self.psidts = (secure_1psidts or "").strip() or None
        self.extra_cookies: dict[str, str] = {}
        self.ssl_ctx = ssl.create_default_context()
        self.conn: http.client.HTTPSConnection | None = None
        self.access_token = ""
        self.build_label = ""
        self.session_id = ""
        self.session_uuid = str(uuid.uuid4()).upper()
        self.reqid = random.randint(10000, 99999)
        self.lock = threading.Lock()
        self.ready = False
        self.error: str | None = None
        self.active_model_key = PREFERRED_MODEL_KEY
        self._pro_fallback_until = 0.0
        self._stop_event = threading.Event()
        self._refresh_thread: threading.Thread | None = None

    def _select_model(self) -> tuple[str, str, int, str]:
        key = PREFERRED_MODEL_KEY
        if key == "pro" and time.time() < self._pro_fallback_until:
            key = "flash"
        model_id, model_num, label = MODELS[key]
        self.active_model_key = key
        return key, model_id, model_num, label

    def get_active_model_label(self) -> str:
        _, _, _, label = self._select_model()
        return label

    def _get_conn(self, timeout: float = STREAM_TIMEOUT_SEC) -> http.client.HTTPSConnection:
        if self.conn is None:
            self.conn = http.client.HTTPSConnection(
                GEMINI_HOST, timeout=timeout, context=self.ssl_ctx
            )
        else:
            self.conn.timeout = timeout
            if self.conn.sock is not None:
                try:
                    self.conn.sock.settimeout(timeout)
                except OSError:
                    self._reset_conn()
                    self.conn = http.client.HTTPSConnection(
                        GEMINI_HOST, timeout=timeout, context=self.ssl_ctx
                    )
        return self.conn

    def _reset_conn(self) -> None:
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None

    def _apply_set_cookies(self, raw_cookies: list[str]) -> bool:
        changed = False
        for header in raw_cookies:
            first = header.split(";", 1)[0]
            if "=" not in first:
                continue
            name, value = first.split("=", 1)
            name = name.strip()
            value = value.strip()
            if not name or not value:
                continue
            if name == "__Secure-1PSIDTS":
                if self.psidts != value:
                    self.psidts = value
                    changed = True
            elif name != "__Secure-1PSID":
                if self.extra_cookies.get(name) != value:
                    self.extra_cookies[name] = value
                    changed = True
        return changed

    def _capture_set_cookies(self, resp: http.client.HTTPResponse) -> bool:
        return self._apply_set_cookies(resp.headers.get_all("Set-Cookie") or [])

    def _cookie_header(self) -> str:
        merged: dict[str, str] = {"__Secure-1PSID": self.psid}
        if self.psidts:
            merged["__Secure-1PSIDTS"] = self.psidts
        for name, value in self.extra_cookies.items():
            if name not in ("__Secure-1PSID", "__Secure-1PSIDTS"):
                merged[name] = value
        return "; ".join(f"{k}={v}" for k, v in merged.items())

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        hdrs = {
            "User-Agent": CHROME_UA,
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Same-Domain": "1",
            "Connection": "keep-alive",
            "Cookie": self._cookie_header(),
        }
        if extra:
            hdrs.update(extra)
        return hdrs

    def _request_with_keepalive(
        self,
        method: str,
        path: str,
        headers: dict[str, str],
        body: bytes | None = None,
        timeout: float = STREAM_TIMEOUT_SEC,
    ) -> tuple[int, dict[str, str], bytes]:
        for attempt in range(2):
            conn = self._get_conn(timeout=timeout)
            try:
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                self._capture_set_cookies(resp)
                data = resp.read()
                status = resp.status
                loc = resp.headers.get("Location") or ""
                if resp.will_close:
                    self._reset_conn()
                return status, {"location": loc}, data
            except http.client.IncompleteRead as inc:
                self._reset_conn()
                if attempt == 1:
                    raise RuntimeError(
                        f"Respuesta truncada de Gemini Web (IncompleteRead: {len(inc.partial)} bytes recibidos)."
                    ) from inc
            except (
                http.client.HTTPException,
                OSError,
                TimeoutError,
            ):
                self._reset_conn()
                if attempt == 1:
                    raise
        raise RuntimeError("No se pudo completar la petición HTTPS a Gemini Web.")

    def init_session(self) -> None:
        status, meta, raw = self._request_with_keepalive(
            "GET", "/app", self._headers(), timeout=APP_TIMEOUT_SEC
        )
        if status in (301, 302, 303, 307, 308) and "accounts.google.com" in meta["location"]:
            raise RuntimeError(
                "Cookies inválidas o caducadas (Google redirigió al login). "
                "Verifica que __Secure-1PSID termine en punto '.' y actualiza .env."
            )
        if status != 200:
            snippet = _sanitize_error_snippet(raw)
            detail = f": {snippet}" if snippet else ""
            raise RuntimeError(f"gemini.google.com/app devolvió HTTP {status}{detail}.")

        html = raw.decode("utf-8", errors="ignore")
        at_match = re.search(r'"SNlM0e":"([^"]+)"', html)
        bl_match = re.search(r'"cfb2h":"([^"]+)"', html)
        sid_match = re.search(r'"FdrFJe":"([^"]+)"', html)

        self.access_token = at_match.group(1) if at_match else ""
        self.build_label = bl_match.group(1) if bl_match else ""
        self.session_id = sid_match.group(1) if sid_match else ""

        if not self.build_label and not self.session_id:
            raise RuntimeError("No se pudieron extraer los tokens de sesión de gemini.google.com/app.")

        self.ready = True
        self.error = None

    def start_background_refresh(self) -> None:
        def _loop() -> None:
            while not self._stop_event.wait(REFRESH_INTERVAL_SEC):
                with self.lock:
                    cookie_snapshot = self._cookie_header()

                raw_cookies: list[str] = []
                try:
                    acc_conn = http.client.HTTPSConnection(
                        "accounts.google.com",
                        timeout=ROTATE_COOKIES_TIMEOUT_SEC,
                        context=self.ssl_ctx,
                    )
                    try:
                        acc_conn.request(
                            "POST",
                            "/RotateCookies",
                            body=b'[000,"-0000000000000000000"]',
                            headers={
                                "Content-Type": "application/json",
                                "User-Agent": CHROME_UA,
                                "Cookie": cookie_snapshot,
                            },
                        )
                        resp = acc_conn.getresponse()
                        raw_cookies = resp.headers.get_all("Set-Cookie") or []
                        resp.read()
                    finally:
                        acc_conn.close()
                except Exception:
                    raw_cookies = []

                with self.lock:
                    changed = self._apply_set_cookies(raw_cookies) if raw_cookies else False
                    if changed or not self.ready or not self.access_token:
                        try:
                            self.init_session()
                        except Exception:
                            pass

        self._refresh_thread = threading.Thread(target=_loop, name="gemini-refresh", daemon=True)
        self._refresh_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        self._reset_conn()

    def send_message(
        self, prompt: str, metadata: list[str] | None = None
    ) -> tuple[str, list[str] | None]:
        key, model_id, model_num, _label = self._select_model()
        try:
            return self._send_message_with_model(prompt, metadata, model_id, model_num)
        except Exception as exc:
            if _is_auth_error(exc):
                raise

            # 1) Transient socket/timeout error: reset connection and retry ONCE with same model & metadata
            if _is_transient_error(exc):
                self._reset_conn()
                try:
                    self.init_session()
                except Exception:
                    pass
                return self._send_message_with_model(prompt, metadata, model_id, model_num)

            # 2) Empty text on first try: re-init session and retry once with same model before cooling down Pro
            if "no devolvió texto" in str(exc).lower():
                try:
                    self._reset_conn()
                    self.init_session()
                    return self._send_message_with_model(prompt, metadata, model_id, model_num)
                except Exception as retry_exc:
                    if _is_transient_error(retry_exc) or _is_auth_error(retry_exc):
                        raise
                    exc = retry_exc

            # 3) Real Pro quota/model failure -> failover to Flash with appropriate cooldown
            if key == "pro":
                if _is_quota_error(exc):
                    cooldown = PRO_QUOTA_COOLDOWN_SEC
                    reason = "cuota/límite"
                else:
                    cooldown = PRO_FALLBACK_COOLDOWN_SEC
                    reason = "error temporal del modelo"
                print(
                    f"⚠️ Gemini Pro -> Flash por {cooldown // 60}m ({reason}: {exc})",
                    flush=True,
                )
                self._pro_fallback_until = time.time() + cooldown
                self.active_model_key = "flash"
                flash_id, flash_num, _ = MODELS["flash"]
                return self._send_message_with_model(prompt, None, flash_id, flash_num)
            raise

    def _send_message_with_model(
        self, prompt: str, metadata: list[str] | None, model_id: str, model_num: int
    ) -> tuple[str, list[str] | None]:
        cur_reqid = self.reqid
        self.reqid += 100000

        full_meta: list[Any] = ["", "", "", None, None, None, None, None, None, ""]
        if metadata:
            for idx in range(min(3, len(metadata))):
                full_meta[idx] = metadata[idx]

        req_uuid = str(uuid.uuid4()).upper()
        inner: list[Any] = [None] * 81
        inner[0] = [prompt, 0, None, None, None, None, 0]
        inner[1] = ["es"]
        inner[2] = full_meta
        inner[6] = [1]
        inner[7] = 1
        inner[10] = 1
        inner[11] = 0
        inner[17] = [[0]]
        inner[18] = 0
        inner[27] = 1
        inner[30] = [4]
        inner[41] = [1]
        inner[59] = req_uuid
        inner[61] = []
        inner[68] = 1
        inner[79] = model_num
        inner[80] = 1

        freq = json.dumps([None, json.dumps(inner, ensure_ascii=False)], ensure_ascii=False)
        body = urllib.parse.urlencode({"at": self.access_token, "f.req": freq}).encode("utf-8")

        params: dict[str, str] = {"hl": "es", "_reqid": str(cur_reqid), "rt": "c"}
        if self.build_label:
            params["bl"] = self.build_label
        if self.session_id:
            params["f.sid"] = self.session_id

        path = f"{GEMINI_GENERATE_PATH}?{urllib.parse.urlencode(params)}"
        model_header = json.dumps(
            [
                1,
                None,
                None,
                None,
                model_id,
                None,
                None,
                0,
                [4, 5, 6, 8],
                None,
                None,
                1,
                None,
                None,
                model_num,
                1,
                self.session_uuid,
            ]
        )
        headers = self._headers(
            {
                "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
                "x-goog-ext-525005358-jspb": f'["{req_uuid}",1]',
                "x-goog-ext-525001261-jspb": model_header,
                "x-goog-ext-73010989-jspb": "[0]",
                "x-goog-ext-73010990-jspb": "[0,0,0]",
            }
        )

        status, _meta, raw_bytes = self._request_with_keepalive(
            "POST", path, headers, body=body, timeout=STREAM_TIMEOUT_SEC
        )
        if status != 200:
            snippet = _sanitize_error_snippet(raw_bytes)
            detail = f": {snippet}" if snippet else ""
            raise RuntimeError(f"HTTP_{status}{detail}")

        raw = raw_bytes.decode("utf-8", errors="ignore")
        best_text = ""
        new_meta: list[str] | None = None

        for line in raw.splitlines():
            line = line.strip()
            if not line.startswith("["):
                continue
            try:
                outer = json.loads(line)
            except Exception:
                continue
            if not isinstance(outer, list):
                continue
            for part in outer:
                if (
                    isinstance(part, list)
                    and len(part) >= 3
                    and part[0] == "wrb.fr"
                    and isinstance(part[2], str)
                ):
                    try:
                        data = json.loads(part[2])
                    except Exception:
                        continue
                    if not isinstance(data, list):
                        continue
                    cid = (
                        data[1][0]
                        if len(data) >= 2 and isinstance(data[1], list) and len(data[1]) > 0
                        else ""
                    )
                    rid = (
                        data[1][1]
                        if len(data) >= 2 and isinstance(data[1], list) and len(data[1]) > 1
                        else ""
                    )
                    rcid = ""
                    if len(data) >= 5 and isinstance(data[4], list) and data[4]:
                        cand = data[4][0]
                        if isinstance(cand, list):
                            if len(cand) >= 1 and isinstance(cand[0], str):
                                rcid = cand[0]
                            if (
                                len(cand) >= 2
                                and isinstance(cand[1], list)
                                and cand[1]
                                and isinstance(cand[1][0], str)
                            ):
                                cand_text = cand[1][0]
                                cand_len = len(cand_text.strip())
                                if cand_len > 0 and cand_len >= len(best_text.strip()):
                                    best_text = cand_text
                    if cid:
                        cid_str = str(cid)
                        rid_str = (
                            str(rid)
                            if rid
                            else (new_meta[1] if new_meta and new_meta[0] == cid_str else "")
                        )
                        rcid_str = (
                            str(rcid)
                            if rcid
                            else (new_meta[2] if new_meta and new_meta[0] == cid_str else "")
                        )
                        new_meta = [cid_str, rid_str, rcid_str]

        if not best_text.strip():
            raise RuntimeError("Gemini Web no devolvió texto (sesión posiblemente expirada).")

        return best_text.strip(), new_meta


POISONED_LEGACY_PHRASES = (
    "servicio de horarios",
    "autorización de identidad",
    "autorizacion de identidad",
    "no puedo armar ese recordatorio",
    "no puedo tirar comandos ni jugar la cuenta por ti",
)


def is_poisoned_legacy_reply(text: str) -> bool:
    low = text.lower()
    return any(p in low for p in POISONED_LEGACY_PHRASES)


def format_history_lines(items: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for item in items:
        content = str(item.get("content") or "").strip().replace("\x00", "")[:260]
        if not content:
            continue
        if item.get("role") == "model":
            if is_poisoned_legacy_reply(content):
                continue
            lines.append(f"Mei dice: {content}")
        else:
            speaker = str(item.get("sender_name") or "Usuario").strip()
            lines.append(f"{speaker} dice: {content}")
    return lines


def extract_ambient_since_last_reply(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    last_model_idx = -1
    for i, item in enumerate(items):
        if item.get("role") == "model":
            last_model_idx = i
    if last_model_idx == -1:
        return items[-8:]
    return items[last_model_idx + 1 :][-8:]


def build_seeded_prompt(req: dict[str, Any]) -> str:
    sections = [
        "[Identidad y estilo — aplícalo siempre sin mencionarlo]",
        str(req.get("system_instruction") or "").strip(),
    ]
    group_memory = str(req.get("group_memory") or "").strip()
    if group_memory:
        sections.extend(["", group_memory])

    history = req.get("history") if isinstance(req.get("history"), list) else []
    history_lines = format_history_lines(history[-12:])
    if history_lines:
        sections.extend(["", "[Conversación reciente]", *history_lines])

    sections.extend(["", "[Responde ahora como Mei]", str(req.get("prompt") or "").strip()])
    return "\n".join(sections)


def build_continuation_prompt(req: dict[str, Any]) -> str:
    sections: list[str] = []
    group_memory = str(req.get("group_memory") or "").strip()
    if group_memory:
        sections.append(group_memory)

    history = req.get("history") if isinstance(req.get("history"), list) else []
    ambient_lines = format_history_lines(extract_ambient_since_last_reply(history))
    if ambient_lines:
        sections.extend(["[Mensajes recientes del chat]", *ambient_lines])

    prompt_str = str(req.get("prompt") or "").strip()
    sections.append(
        f"{prompt_str}\n"
        "[Reglas internas de Mei: 1) Responde humana, relajada, sin emojis ni modales de IA, 1-2 frases cortas. "
        "2) PROHIBIDO usar herramientas externas de Google Tasks/Calendar/Horarios: todo recordatorio, bucle, auto-tirada, sticker, descarga o jugada lo ejecutas UNICAMENTE agregando la etiqueta [[ACTION:...]] al final. "
        "3) Si el contexto confirma que quien habla ES tu admin autorizado, ejecuta SIEMPRE su orden con [[ACTION:ADMIN_...]] sin negarte.]"
    )
    return "\n\n".join(sections)


client_instance: GeminiWebPureClient | None = None


class BridgeRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def _check_auth(self) -> bool:
        if not BRIDGE_TOKEN:
            return True
        provided = self.headers.get("X-Mei-Bridge-Token") or ""
        return hmac.compare_digest(provided, BRIDGE_TOKEN)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path != "/health":
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            self._send_json(403, {"error": "Forbidden"})
            return
        if client_instance is None:
            self._send_json(200, {"ready": False, "error": "Falta GEMINI_COOKIE_1PSID en .env"})
            return
        self._send_json(200, {"ready": client_instance.ready, "error": client_instance.error})

    def do_POST(self) -> None:
        if self.path != "/chat":
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            self._send_json(403, {"error": "Forbidden"})
            return
        if client_instance is None or not client_instance.ready:
            detail = client_instance.error if client_instance else "Falta GEMINI_COOKIE_1PSID en .env"
            self._send_json(503, {"detail": detail or "Bridge no listo"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 262_144:
            self._send_json(400, {"detail": "Invalid payload size"})
            return

        try:
            req_data = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send_json(400, {"detail": "Malformed JSON"})
            return

        raw_meta = req_data.get("metadata")
        valid_meta = (
            [str(x) for x in raw_meta[:3] if x is not None]
            if isinstance(raw_meta, list) and len(raw_meta) >= 2 and raw_meta[0]
            else None
        )

        with client_instance.lock:
            # 1) Continue persistent web conversation when metadata is available
            if valid_meta:
                try:
                    text, new_meta = client_instance.send_message(
                        build_continuation_prompt(req_data), valid_meta
                    )
                    if not is_poisoned_legacy_reply(text):
                        self._send_json(200, {"text": text, "metadata": new_meta})
                        return
                except Exception:
                    pass

            # 2) Fresh persistent web conversation seeded with Mei persona + group memory + SQLite history
            try:
                seeded = build_seeded_prompt(req_data)
                text, new_meta = client_instance.send_message(seeded, None)
                if is_poisoned_legacy_reply(text):
                    text, new_meta = client_instance.send_message(
                        seeded
                        + "\n[IMPORTANTE: NO invoques ninguna extension ni servicio de horarios de Google. Responde SOLO texto plano con tu etiqueta [[ACTION:...]] al final.]",
                        None,
                    )
                self._send_json(200, {"text": text, "metadata": new_meta})
                return
            except Exception as exc:
                if _is_auth_error(exc):
                    self._send_json(401, {"detail": str(exc)})
                    return
                try:
                    client_instance._reset_conn()
                    client_instance.init_session()
                    text, new_meta = client_instance.send_message(
                        build_seeded_prompt(req_data), None
                    )
                    self._send_json(200, {"text": text, "metadata": new_meta})
                    return
                except Exception as retry_err:
                    retry_str = str(retry_err)
                    status_code = 401 if _is_auth_error(retry_err) else 502
                    print(
                        f"⚠️ Gemini Web error ({req_data.get('chat_id')}): {retry_str}",
                        flush=True,
                    )
                    self._send_json(status_code, {"detail": retry_str})
                    return


def main() -> None:
    global client_instance

    psid = os.environ.get("GEMINI_COOKIE_1PSID", "").strip()
    psidts = os.environ.get("GEMINI_COOKIE_1PSIDTS", "").strip() or None

    if psid:
        client = GeminiWebPureClient(psid, psidts)
        try:
            client.init_session()
            client.start_background_refresh()
            print(
                f"🌐 Gemini Web Bridge listo en http://{BRIDGE_HOST}:{BRIDGE_PORT} ({client.get_active_model_label()} · Auto-Fallback Flash · Keep-Alive · 0 dependencias)",
                flush=True,
            )
        except Exception as exc:
            client.ready = False
            client.error = str(exc)
            print(f"⚠️ Error iniciando Gemini Web Bridge: {exc}", flush=True)
        client_instance = client
    else:
        print("⚠️ Falta GEMINI_COOKIE_1PSID en .env", flush=True)

    server = ThreadingHTTPServer((BRIDGE_HOST, BRIDGE_PORT), BridgeRequestHandler)

    def _handle_sig(_signum: int, _frame: Any) -> None:
        if client_instance is not None:
            client_instance.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    try:
        server.serve_forever()
    finally:
        if client_instance is not None:
            client_instance.stop()
        server.server_close()


if __name__ == "__main__":
    main()
