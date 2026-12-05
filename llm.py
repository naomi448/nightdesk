"""LLM layer for NightDesk.

Three session kinds share one tiny interface — ``send(text) -> str``:

- :class:`GeminiChatSession` — real Gemini chat with function calling.
  The ``google-genai`` import is lazy so the app (and the tests) run fine
  on machines where the SDK is not installed or no API key is configured.
- :class:`ScriptedSession` — the scripted degradation path. When Gemini is
  missing, errors out, or runs out of quota, the call does not die: the
  session walks the caller through leaving a message (name, phone, reason)
  using the same deterministic ``take_message`` tool.
- Tests inject their own fake session through the app factory.

Model policy (from the locked concept): Gemini Flash-Lite is primary;
full Flash is a capped fallback used only when the primary errors.
"""

from __future__ import annotations

import os
from typing import Optional

from prompts import (
    DEGRADED_ASK_MESSAGE,
    DEGRADED_ASK_PHONE,
    DEGRADED_DONE,
    DEGRADED_INTRO,
    DEGRADED_REPROMPT,
)
from tools import NightDeskTools, hours_sentence

DEFAULT_PRIMARY_MODEL = "gemini-3.5-flash-lite"
DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash"
MAX_OUTPUT_TOKENS = 300  # spoken answers must stay short


class LLMUnavailable(Exception):
    """Raised when no LLM reply can be produced for this turn."""


def api_key_from_env() -> Optional[str]:
    return os.getenv("GOOGLE_API_KEY") or os.getenv("GEMINI_API_KEY")


def primary_model() -> str:
    return os.getenv("GEMINI_MODEL", DEFAULT_PRIMARY_MODEL)


def fallback_model() -> Optional[str]:
    value = os.getenv("GEMINI_FALLBACK_MODEL", DEFAULT_FALLBACK_MODEL)
    return value or None


class GeminiChatSession:
    """A Gemini chat bound to one call's tool set."""

    def __init__(self, tools: NightDeskTools, system_prompt: str, api_key: str):
        try:
            from google import genai
            from google.genai import types
        except ImportError as exc:  # pragma: no cover - depends on environment
            raise LLMUnavailable("google-genai SDK is not installed") from exc
        self._types = types
        self._client = genai.Client(api_key=api_key)
        self._tools = tools
        self._system_prompt = system_prompt
        self._model = primary_model()
        self._fell_back = False
        self._chat = self._new_chat(self._model)

    def _new_chat(self, model: str):
        return self._client.chats.create(
            model=model,
            config=self._types.GenerateContentConfig(
                system_instruction=self._system_prompt,
                tools=self._tools.gemini_tools(),
                max_output_tokens=MAX_OUTPUT_TOKENS,
            ),
        )

    def send(self, text: str) -> str:
        try:
            response = self._chat.send_message(text)
            return (response.text or "").strip() or DEGRADED_REPROMPT
        except Exception as exc:
            # One capped retry on the fallback model, then give up so the
            # WS handler can switch this call to the scripted path.
            fb = fallback_model()
            if fb and not self._fell_back and fb != self._model:
                self._fell_back = True
                self._model = fb
                try:
                    self._chat = self._new_chat(fb)
                    response = self._chat.send_message(text)
                    return (response.text or "").strip() or DEGRADED_REPROMPT
                except Exception as exc2:
                    raise LLMUnavailable(str(exc2)) from exc2
            raise LLMUnavailable(str(exc)) from exc


class ScriptedSession:
    """Deterministic no-LLM session: takes a message, answers hours.

    State machine: intro -> name -> phone -> message -> done. It exists so
    a judge's call never ends in silence when the LLM path is down.
    """

    def __init__(self, tools: NightDeskTools):
        self._tools = tools
        self._state = "name"
        self._name: Optional[str] = None
        self._phone: Optional[str] = None
        self.started = False

    def intro(self) -> str:
        self.started = True
        return DEGRADED_INTRO

    def send(self, text: str) -> str:
        text = (text or "").strip()
        lowered = text.lower()
        # A hours question is answered in any state without losing our place.
        if "hour" in lowered or "open" in lowered or "close" in lowered:
            return hours_sentence() + " " + self._current_question()
        if not self.started:
            # First turn of a degraded call: apologize and open the
            # message-taking flow; the caller's words are not consumed.
            return self.intro()
        if not text:
            return DEGRADED_REPROMPT
        if self._state == "name":
            self._name = text
            self._state = "phone"
            return DEGRADED_ASK_PHONE
        if self._state == "phone":
            digits = "".join(ch for ch in text if ch.isdigit())
            if len(digits) < 7:
                return "Sorry, I need a phone number with at least seven digits. " + DEGRADED_ASK_PHONE
            self._phone = text
            self._state = "message"
            return DEGRADED_ASK_MESSAGE
        if self._state == "message":
            result = self._tools.take_message(self._name or "Caller",
                                              self._phone or "", text)
            self._state = "done"
            if result.get("saved"):
                return DEGRADED_DONE
            return ("I am sorry, I could not save that message. "
                    "Please try calling again during opening hours. Goodbye.")
        return "Thank you for calling BrightSmile Dental. Goodbye."

    def _current_question(self) -> str:
        return {
            "name": "May I have your name, please?",
            "phone": DEGRADED_ASK_PHONE,
            "message": DEGRADED_ASK_MESSAGE,
            "done": "",
        }[self._state]


def make_session(
    tools: NightDeskTools,
    system_prompt: str,
    api_key: Optional[str] = None,
):
    """Return a Gemini session when possible, else a ScriptedSession.

    ``degraded`` attribute on the returned object tells the caller which
    path is live (used for the call summary).
    """
    key = api_key if api_key is not None else api_key_from_env()
    if key:
        try:
            session = GeminiChatSession(tools, system_prompt, key)
            session.degraded = False
            return session
        except LLMUnavailable:
            pass
    session = ScriptedSession(tools)
    session.degraded = True
    return session
