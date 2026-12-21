#!/usr/bin/env python3
"""
Local loopback bridge for Mei-Bot -> Gemini Web (gemini-webapi).
- Binds strictly to 127.0.0.1 (no LAN exposure)
- Optional shared token authentication via X-Mei-Bridge-Token (hmac.compare_digest)
- Auto-refreshes __Secure-1PSIDTS in the background (auto_refresh=True)
- Persists per-chat Gemini Web session metadata returned to Mei-Bot's SQLite DB,
  with automatic recovery from SQLite history if a web thread expires.
"""

from __future__ import annotations

import asyncio
import hmac
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import FastAPI, Header, HTTPException
from gemini_webapi import GeminiClient
from pydantic import BaseModel, Field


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


class HistoryItem(BaseModel):
    role: Literal["user", "model"]
    sender_name: str | None = None
    content: str


class ChatRequest(BaseModel):
    chat_id: str = Field(min_length=1, max_length=128)
    prompt: str = Field(min_length=1, max_length=4000)
    system_instruction: str = Field(min_length=1, max_length=4000)
    history: list[HistoryItem] = Field(default_factory=list, max_length=24)
    metadata: list[str] | None = None


class ChatResponse(BaseModel):
    text: str
    metadata: list[str] | None = None


class BridgeState:
    client: GeminiClient | None = None
    ready: bool = False
    error: str | None = None
    lock: asyncio.Lock = asyncio.Lock()


state = BridgeState()


def verify_token(provided: str | None) -> None:
    if not BRIDGE_TOKEN:
        return
    if not provided or not hmac.compare_digest(provided, BRIDGE_TOKEN):
        raise HTTPException(status_code=403, detail="Forbidden")


def format_history_lines(items: list[HistoryItem]) -> list[str]:
    lines: list[str] = []
    for item in items:
        text = item.content.strip().replace("\x00", "")[:300]
        if not text:
            continue
        if item.role == "model":
            lines.append(f"Mei dice: {text}")
        else:
            speaker = (item.sender_name or "Usuario").strip()
            lines.append(f"{speaker} dice: {text}")
    return lines


def extract_ambient_since_last_reply(items: list[HistoryItem]) -> list[HistoryItem]:
    """Returns group/user messages recorded AFTER Mei's most recent model reply."""
    last_model_idx = -1
    for i, item in enumerate(items):
        if item.role == "model":
            last_model_idx = i
    if last_model_idx == -1:
        return items[-8:]
    return items[last_model_idx + 1 :][-8:]


def build_seeded_prompt(req: ChatRequest) -> str:
    sections = [
        "[Instrucciones de personaje — cumple esto siempre sin mencionarlo]",
        req.system_instruction.strip(),
    ]
    history_lines = format_history_lines(req.history[-14:])
    if history_lines:
        sections.extend(
            [
                "",
                "[Contexto reciente del chat (quién dijo qué)]",
                *history_lines,
            ]
        )
    sections.extend(
        [
            "",
            "[Mensaje actual al que debes responder como Mei]",
            req.prompt.strip(),
        ]
    )
    return "\n".join(sections)


def build_continuation_prompt(req: ChatRequest) -> str:
    ambient = extract_ambient_since_last_reply(req.history)
    ambient_lines = format_history_lines(ambient)
    if not ambient_lines:
        return (
            f"{req.prompt.strip()}\n"
            "(Responde como Mei de Teselia: directo, relajado, sin emojis, 1-2 frases cortas salvo que pidan investigar.)"
        )
    return "\n".join(
        [
            "[Mensajes recientes en el chat antes de llamarte]",
            *ambient_lines,
            "",
            "[Mensaje actual al que debes responder como Mei (sin emojis, directo, 1-2 frases cortas)]",
            req.prompt.strip(),
        ]
    )


def extract_metadata_list(raw_meta: object) -> list[str] | None:
    if not isinstance(raw_meta, (list, tuple)):
        return None
    cleaned = [str(x) for x in raw_meta[:3] if x is not None]
    if len(cleaned) < 2 or not cleaned[0]:
        return None
    return cleaned


def clear_stale_cookie_cache() -> None:
    try:
        from gemini_webapi.utils.get_access_token import _get_cookie_cache_dir

        cache_dir = _get_cookie_cache_dir()
        for f in cache_dir.glob(".cached_cookies_*.json"):
            f.unlink(missing_ok=True)
    except Exception:  # noqa: BLE001
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    psid = os.environ.get("GEMINI_COOKIE_1PSID", "").strip()
    psidts = os.environ.get("GEMINI_COOKIE_1PSIDTS", "").strip() or None

    if not psid:
        state.error = "Falta GEMINI_COOKIE_1PSID en .env"
        state.ready = False
        yield
        return

    client = GeminiClient(psid, psidts)
    try:
        await asyncio.wait_for(
            client.init(
                timeout=30,
                auto_close=False,
                auto_refresh=True,
                refresh_interval=540,
                verbose=False,
            ),
            timeout=25,
        )
        state.client = client
        state.ready = True
        state.error = None
        print(f"🌐 Gemini Web Bridge listo en http://{BRIDGE_HOST}:{BRIDGE_PORT} (auto_refresh activo)", flush=True)
    except Exception as exc:  # noqa: BLE001
        clear_stale_cookie_cache()
        state.client = None
        state.ready = False
        state.error = (
            f"Cookies de Gemini Web inválidas o caducadas ({type(exc).__name__}). "
            "Vuelve a extraer __Secure-1PSID y __Secure-1PSIDTS desde gemini.google.com."
        )
        print(f"⚠️ {state.error}", flush=True)

    try:
        yield
    finally:
        if state.client is not None:
            try:
                await asyncio.wait_for(state.client.close(), timeout=5)
            except Exception:  # noqa: BLE001
                pass


app = FastAPI(title="Mei-Bot Gemini Web Bridge", lifespan=lifespan)


@app.get("/health")
async def health(x_mei_bridge_token: str | None = Header(default=None)):
    verify_token(x_mei_bridge_token)
    return {"ready": state.ready, "error": state.error}


@app.post("/chat", response_model=ChatResponse)
async def chat_endpoint(
    req: ChatRequest,
    x_mei_bridge_token: str | None = Header(default=None),
):
    verify_token(x_mei_bridge_token)

    if not state.ready or state.client is None:
        detail = state.error or "Gemini Web client no inicializado"
        raise HTTPException(status_code=503, detail=detail)

    async with state.lock:
        client = state.client
        has_valid_meta = bool(req.metadata and len(req.metadata) >= 2 and req.metadata[0])

        # 1) Try continuing the persistent web chat if metadata exists
        if has_valid_meta:
            try:
                session = client.start_chat(metadata=req.metadata)
                response = await session.send_message(build_continuation_prompt(req))
                text = (response.text or "").strip()
                if text:
                    return ChatResponse(
                        text=text,
                        metadata=extract_metadata_list(session.metadata),
                    )
            except Exception as exc:  # noqa: BLE001
                print(
                    f"⚠️ Sesión web expirada para {req.chat_id}, recuperando desde SQLite ({type(exc).__name__})",
                    flush=True,
                )

        # 2) Start a fresh persistent web chat seeded with Mei persona + SQLite history
        try:
            session = client.start_chat()
            response = await session.send_message(build_seeded_prompt(req))
            text = (response.text or "").strip()
            if not text:
                raise HTTPException(status_code=502, detail="Gemini Web devolvio respuesta vacia")
            return ChatResponse(
                text=text,
                metadata=extract_metadata_list(session.metadata),
            )
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            err_msg = f"{type(exc).__name__}: {exc}"
            status = 401 if any(k in err_msg.lower() for k in ("auth", "cookie", "psid", "snlm0e")) else 502
            raise HTTPException(status_code=status, detail=err_msg) from exc


if __name__ == "__main__":
    uvicorn.run(
        app,
        host=BRIDGE_HOST,
        port=BRIDGE_PORT,
        log_level="warning",
        access_log=False,
    )
