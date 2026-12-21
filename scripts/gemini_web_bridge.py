#!/usr/bin/env python3
"""
Zero-dependency local loopback bridge for Mei-Bot -> Gemini Web.
Uses 100% Python 3 standard library (no pip, no Rust/maturin, no curl_cffi),
so it runs natively on BOTH Termux (ARM64 Android) and Arch Linux with ~15 MB RAM.

Security & persistence:
- Binds strictly to 127.0.0.1 (no LAN exposure)
- Constant-time X-Mei-Bridge-Token authentication when MEI_GEMINI_WEB_TOKEN is set
- Background session refresh thread (RotateCookies + periodic /app token refresh)
- Persists per-chat [cid, rid, rcid] metadata in Mei-Bot's SQLite DB across restarts,
  with automatic recovery from SQLite history if a web thread expires.
"""

from __future__ import annotations

import hmac
import http.cookiejar
import json
import os
import random
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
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

GEMINI_APP_URL = "https://gemini.google.com/app"
GEMINI_GENERATE_URL = (
    "https://gemini.google.com/_/BardChatUi/data/"
    "assistant.lamda.BardFrontendService/StreamGenerate"
)
ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies"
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
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.access_token = ""
        self.build_label = ""
        self.session_id = ""
        self.reqid = random.randint(10000, 99999)
        self.lock = threading.Lock()
        self.ready = False
        self.error: str | None = None
        self._stop_event = threading.Event()
        self._refresh_thread: threading.Thread | None = None

    def _cookie_header(self) -> str:
        merged: dict[str, str] = {"__Secure-1PSID": self.psid}
        if self.psidts:
            merged["__Secure-1PSIDTS"] = self.psidts
        for cookie in self.jar:
            if cookie.name == "__Secure-1PSIDTS" and cookie.value:
                self.psidts = cookie.value
                merged["__Secure-1PSIDTS"] = cookie.value
            elif cookie.name not in ("__Secure-1PSID", "__Secure-1PSIDTS") and cookie.value:
                merged[cookie.name] = cookie.value
        return "; ".join(f"{k}={v}" for k, v in merged.items())

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        hdrs = {
            "User-Agent": CHROME_UA,
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Same-Domain": "1",
            "Cookie": self._cookie_header(),
        }
        if extra:
            hdrs.update(extra)
        return hdrs

    def init_session(self) -> None:
        req = urllib.request.Request(GEMINI_APP_URL, headers=self._headers())
        resp = self.opener.open(req, timeout=20)
        final_url = str(resp.geturl())
        html = resp.read().decode("utf-8", errors="ignore")

        if "accounts.google.com" in final_url:
            raise RuntimeError(
                "Cookies inválidas o caducadas (Google redirigió al login). "
                "Verifica que __Secure-1PSID termine en punto '.' y actualiza .env."
            )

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
                    try:
                        rot_req = urllib.request.Request(
                            ROTATE_COOKIES_URL,
                            data=b'[000,"-0000000000000000000"]',
                            headers={
                                "Content-Type": "application/json",
                                "User-Agent": CHROME_UA,
                                "Cookie": self._cookie_header(),
                            },
                            method="POST",
                        )
                        self.opener.open(rot_req, timeout=15).read()
                    except Exception:
                        pass
                    try:
                        self.init_session()
                    except Exception:
                        pass

        self._refresh_thread = threading.Thread(target=_loop, name="gemini-refresh", daemon=True)
        self._refresh_thread.start()

    def stop(self) -> None:
        self._stop_event.set()

    def send_message(self, prompt: str, metadata: list[str] | None = None) -> tuple[str, list[str] | None]:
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
        inner[79] = 1
        inner[80] = 1

        freq = json.dumps([None, json.dumps(inner, ensure_ascii=False)], ensure_ascii=False)
        body = urllib.parse.urlencode({"at": self.access_token, "f.req": freq}).encode("utf-8")

        params: dict[str, str] = {"hl": "es", "_reqid": str(cur_reqid), "rt": "c"}
        if self.build_label:
            params["bl"] = self.build_label
        if self.session_id:
            params["f.sid"] = self.session_id

        url = f"{GEMINI_GENERATE_URL}?{urllib.parse.urlencode(params)}"
        headers = self._headers(
            {
                "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
                "x-goog-ext-525005358-jspb": f'["{req_uuid}",1]',
            }
        )

        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        raw = self.opener.open(req, timeout=45).read().decode("utf-8", errors="ignore")

        text: str | None = None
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
                    if (
                        isinstance(data, list)
                        and len(data) >= 5
                        and isinstance(data[4], list)
                        and data[4]
                    ):
                        cand = data[4][0]
                        if (
                            isinstance(cand, list)
                            and len(cand) >= 2
                            and isinstance(cand[1], list)
                            and cand[1]
                            and isinstance(cand[1][0], str)
                        ):
                            text = cand[1][0]
                            cid = data[1][0] if isinstance(data[1], list) and len(data[1]) > 0 else ""
                            rid = data[1][1] if isinstance(data[1], list) and len(data[1]) > 1 else ""
                            rcid = cand[0] if isinstance(cand[0], str) else ""
                            if cid:
                                new_meta = [str(cid), str(rid), str(rcid)]

        if not text:
            raise RuntimeError("Gemini Web no devolvió texto (sesión posiblemente expirada).")

        return text.strip(), new_meta


def format_history_lines(items: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for item in items:
        content = str(item.get("content") or "").strip().replace("\x00", "")[:300]
        if not content:
            continue
        if item.get("role") == "model":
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
        "[Instrucciones de personaje — cumple esto siempre sin mencionarlo]",
        str(req.get("system_instruction") or "").strip(),
    ]
    history = req.get("history") if isinstance(req.get("history"), list) else []
    history_lines = format_history_lines(history[-14:])
    if history_lines:
        sections.extend(["", "[Contexto reciente del chat (quién dijo qué)]", *history_lines])
    sections.extend(["", "[Mensaje actual al que debes responder como Mei]", str(req.get("prompt") or "").strip()])
    return "\n".join(sections)


def build_continuation_prompt(req: dict[str, Any]) -> str:
    history = req.get("history") if isinstance(req.get("history"), list) else []
    ambient_lines = format_history_lines(extract_ambient_since_last_reply(history))
    prompt_str = str(req.get("prompt") or "").strip()
    if not ambient_lines:
        return (
            f"{prompt_str}\n"
            "(Responde como Mei de Teselia: directo, relajado, sin emojis, 1-2 frases cortas salvo que pidan investigar.)"
        )
    return "\n".join(
        [
            "[Mensajes recientes en el chat antes de llamarte]",
            *ambient_lines,
            "",
            "[Mensaje actual al que debes responder como Mei (sin emojis, directo, 1-2 frases cortas)]",
            prompt_str,
        ]
    )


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
                    self._send_json(200, {"text": text, "metadata": new_meta})
                    return
                except Exception as exc:
                    print(
                        f"⚠️ Sesión web reiniciada para {req_data.get('chat_id')}: {type(exc).__name__}",
                        flush=True,
                    )

            # 2) Fresh persistent web conversation seeded with Mei persona + SQLite history
            try:
                text, new_meta = client_instance.send_message(build_seeded_prompt(req_data), None)
                self._send_json(200, {"text": text, "metadata": new_meta})
                return
            except urllib.error.HTTPError as http_err:
                # Re-init session once in case tokens rotated
                if http_err.code in (400, 401, 403):
                    try:
                        client_instance.init_session()
                        text, new_meta = client_instance.send_message(build_seeded_prompt(req_data), None)
                        self._send_json(200, {"text": text, "metadata": new_meta})
                        return
                    except Exception as retry_err:
                        self._send_json(401, {"detail": f"Cookies caducadas o rechazadas: {retry_err}"})
                        return
                self._send_json(502, {"detail": f"HTTP {http_err.code}: {http_err.reason}"})
            except Exception as exc:
                self._send_json(502, {"detail": f"{type(exc).__name__}: {exc}"})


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
                f"🌐 Gemini Web Bridge listo en http://{BRIDGE_HOST}:{BRIDGE_PORT} (Python stdlib · 0 dependencias)",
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
