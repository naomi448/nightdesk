"""NightDesk FastAPI app: health, TwiML, and the Conversation Relay socket.

Endpoints:
- ``GET  /`` and ``GET /health`` — plain-JSON health check for Render and
  the keep-alive pinger. Never touches the LLM or Twilio.
- ``POST /twiml`` (alias ``/incoming-call``) — returns ConversationRelay
  TwiML pointing at this server's ``/ws`` endpoint.
- ``WS   /ws`` (alias ``/relay``) — Conversation Relay message protocol:
  ``setup`` / ``prompt`` / ``interrupt`` / ``dtmf`` / ``end``.

The app factory accepts injected dependencies (store, chat factory, today
provider) so tests can run the whole thing offline with a fake LLM.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import date, datetime, timezone
from typing import Callable, Optional
from xml.sax.saxutils import quoteattr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response

import llm as llm_module
from prompts import SYSTEM_PROMPT, WELCOME_GREETING
from tools import AppointmentStore, NightDeskTools

SERVICE_NAME = "NightDesk"


class CallContext:
    """Per-call state: tool set, chat session, recorded actions, summary."""

    def __init__(self, call_sid: str, caller: str, called: str,
                 tools: NightDeskTools):
        self.call_sid = call_sid
        self.caller = caller
        self.called = called
        self.tools = tools
        self.session = None
        self.actions: list[dict] = []
        self.started_at = datetime.now(timezone.utc)
        self.summary_written = False

    def record(self, action: dict) -> None:
        self.actions.append(action)

    def build_summary(self) -> dict:
        intents: list[str] = []
        appointment = None
        message = None
        for action in self.actions:
            name = action.get("action")
            if name and name not in intents:
                intents.append(name)
            if name in ("book_appointment", "reschedule_appointment"):
                appointment = action.get("appointment")
            elif name == "cancel_appointment":
                appointment = action.get("appointment")
            elif name == "take_message":
                message = action.get("message")
        return {
            "call_sid": self.call_sid,
            "caller": self.caller,
            "called": self.called,
            "started_at": self.started_at.isoformat(),
            "ended_at": datetime.now(timezone.utc).isoformat(),
            "degraded_mode": bool(getattr(self.session, "degraded", False)),
            "intents": intents,
            "intent": intents[-1] if intents else "unknown",
            "actions": self.actions,
            "appointment": appointment,
            "message": message,
        }


def _summaries_path() -> str:
    return os.getenv("SUMMARIES_FILE", "call_summaries.jsonl")


def append_summary(summary: dict, path: Optional[str] = None) -> None:
    target = path or _summaries_path()
    try:
        with open(target, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(summary) + "\n")
    except OSError:
        pass  # a failed log write must never break a live call


def _ws_url(request: Request) -> str:
    host = request.headers.get("host", "localhost")
    return f"wss://{host}/ws"


def create_app(
    store: Optional[AppointmentStore] = None,
    chat_factory: Optional[Callable] = None,
    today_provider: Callable[[], date] = date.today,
    summaries_file: Optional[str] = None,
) -> FastAPI:
    """Build the app. ``chat_factory(tools) -> session`` overrides the LLM."""
    if store is None:
        store = AppointmentStore(data_file=os.getenv("DATA_FILE") or None)

    app = FastAPI(title=SERVICE_NAME)
    app.state.store = store

    def new_tools(record: Callable[[dict], None]) -> NightDeskTools:
        return NightDeskTools(store, record=record, today_provider=today_provider)

    def new_session(tools: NightDeskTools):
        if chat_factory is not None:
            return chat_factory(tools)
        return llm_module.make_session(tools, SYSTEM_PROMPT)

    # -- health ---------------------------------------------------------------
    @app.get("/")
    async def root():
        return {"status": "ok", "service": SERVICE_NAME}

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": SERVICE_NAME}

    # -- TwiML ------------------------------------------------------------------
    async def twiml(request: Request):
        ws_url = _ws_url(request)
        xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Response><Connect>"
            f"<ConversationRelay url={quoteattr(ws_url)} "
            f"welcomeGreeting={quoteattr(WELCOME_GREETING)} />"
            "</Connect></Response>"
        )
        return Response(content=xml, media_type="text/xml")

    app.post("/twiml")(twiml)
    app.get("/twiml")(twiml)
    app.post("/incoming-call")(twiml)

    # -- Conversation Relay WebSocket --------------------------------------------
    async def relay(websocket: WebSocket):
        await websocket.accept()
        ctx: Optional[CallContext] = None

        async def send_text(token: str):
            await websocket.send_text(json.dumps(
                {"type": "text", "token": token, "last": True}))

        def finish():
            if ctx is not None and not ctx.summary_written:
                ctx.summary_written = True
                append_summary(ctx.build_summary(), summaries_file)

        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                mtype = message.get("type")

                if mtype == "setup":
                    ctx = CallContext(
                        call_sid=message.get("callSid", "unknown"),
                        caller=message.get("from", ""),
                        called=message.get("to", ""),
                        tools=None,  # replaced below; needs ctx.record first
                    )
                    ctx.tools = new_tools(ctx.record)
                    ctx.session = new_session(ctx.tools)

                elif mtype == "prompt":
                    if ctx is None or ctx.session is None:
                        continue
                    user_text = message.get("voicePrompt", "")
                    try:
                        reply = ctx.session.send(user_text)
                    except llm_module.LLMUnavailable:
                        # Mid-call LLM failure: switch this call to the
                        # scripted path instead of going silent.
                        ctx.session = llm_module.ScriptedSession(ctx.tools)
                        ctx.session.degraded = True
                        reply = ctx.session.intro()
                    except Exception:
                        ctx.session = llm_module.ScriptedSession(ctx.tools)
                        ctx.session.degraded = True
                        reply = ctx.session.intro()
                    if reply:
                        await send_text(reply)

                elif mtype == "interrupt":
                    # Conversation Relay stops playback itself; we just note
                    # the barge-in (the next prompt carries the correction).
                    if ctx is not None:
                        ctx.record({"action": "interrupt",
                                    "utterance": message.get("utteranceUntilInterrupt", "")})

                elif mtype == "dtmf":
                    if ctx is not None:
                        ctx.record({"action": "dtmf",
                                    "digit": message.get("digit", "")})

                elif mtype == "end":
                    finish()
                    break

        except WebSocketDisconnect:
            pass
        finally:
            finish()

    app.websocket("/ws")(relay)
    app.websocket("/relay")(relay)

    return app


app = create_app()

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8080")))
