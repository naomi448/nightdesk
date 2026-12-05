"""Offline simulation of the four NightDesk call flows.

Runs WITHOUT network and WITHOUT a Gemini key:
- The tool layer is exercised directly (validation rules).
- The real FastAPI app + WebSocket handler are driven through FastAPI's
  TestClient with a scripted FakeLLM standing in for Gemini: each planned
  step optionally calls the same tools Gemini would call, then replies.
- The degraded (no-LLM) scripted path is driven end-to-end as well.

Run directly:   python tests/simulate_flows.py
Or via pytest:  pytest tests/simulate_flows.py
Exit code 0 means every check passed.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient  # noqa: E402

from app import create_app  # noqa: E402
from tools import AppointmentStore, NightDeskTools  # noqa: E402

# Fixed "today": Monday, January 5, 2026. Clinic hours: Mon-Fri 09:00-17:00.
TODAY = date(2026, 1, 5)
TUESDAY = "2026-01-06"
WEDNESDAY = "2026-01-07"
SUNDAY = "2026-01-11"
PHONE = "+1 512 555 0134"

RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, condition: bool, detail: str = "") -> bool:
    RESULTS.append((name, bool(condition), detail))
    print(f"{'PASS' if condition else 'FAIL'}  {name}  {detail}")
    return bool(condition)


# ---------------------------------------------------------------------------
# Fake LLM: a scripted stand-in for Gemini. Each step is a callable taking
# (tools, memory) and returning the spoken reply. Steps run when the WS
# handler forwards a caller prompt — exactly where Gemini would act.
# ---------------------------------------------------------------------------

class FakeLLM:
    def __init__(self, tools: NightDeskTools, steps: list):
        self._tools = tools
        self._steps = list(steps)
        self.memory: dict = {}
        self.degraded = False

    def send(self, text: str) -> str:
        if not self._steps:
            return "Thank you for calling BrightSmile Dental. Goodbye."
        step = self._steps.pop(0)
        return step(self._tools, self.memory, text)


def make_client(steps_by_call: list, tmpdir: str):
    """Build a TestClient whose chat factory hands out one FakeLLM per call."""
    store = AppointmentStore(data_file=os.path.join(tmpdir, "data.json"))
    queue = list(steps_by_call)

    def factory(tools):
        steps = queue.pop(0) if queue else []
        return FakeLLM(tools, steps)

    app = create_app(
        store=store,
        chat_factory=factory,
        today_provider=lambda: TODAY,
        summaries_file=os.path.join(tmpdir, "summaries.jsonl"),
    )
    return TestClient(app), store


def run_call(client: TestClient, call_sid: str, prompts: list[str]) -> list[str]:
    replies = []
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "setup", "callSid": call_sid,
                      "from": PHONE, "to": "+15642425445"})
        for prompt in prompts:
            ws.send_json({"type": "prompt", "voicePrompt": prompt, "last": True})
            replies.append(json.loads(ws.receive_text())["token"])
        ws.send_json({"type": "end"})
    return replies


def read_summaries(tmpdir: str) -> list[dict]:
    path = os.path.join(tmpdir, "summaries.jsonl")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


# ---------------------------------------------------------------------------
# Tool-layer unit checks
# ---------------------------------------------------------------------------

def test_tool_validation():
    store = AppointmentStore()
    tools = NightDeskTools(store, today_provider=lambda: TODAY)

    r = tools.check_availability(SUNDAY)
    check("tools: Sunday closed", r["ok"] and not r["available"]
          and r["free_slots"] == [], r.get("message", ""))

    r = tools.check_availability("2026-01-04")  # yesterday
    check("tools: past date rejected", not r["ok"], r.get("error", ""))

    r = tools.check_availability(TUESDAY)
    check("tools: Tuesday has slots", r["ok"] and r["available"]
          and "09:00" in r["free_slots"] and "16:30" in r["free_slots"],
          f"{len(r.get('free_slots', []))} slots")

    r = tools.book_appointment("Jane Doe", PHONE, TUESDAY, "10:30", "cleaning")
    check("tools: booking succeeds", r.get("booked") is True, r.get("message", ""))
    code = r.get("confirmation_code", "")

    r2 = tools.book_appointment("John Roe", "+1 512 555 9999", TUESDAY, "10:30", "filling")
    check("tools: double-booking rejected", not r2["ok"], r2.get("error", ""))

    r3 = tools.book_appointment("Jane Doe", PHONE, SUNDAY, "10:00", "cleaning")
    check("tools: Sunday booking rejected", not r3["ok"], r3.get("error", ""))

    r4 = tools.book_appointment("Jane Doe", PHONE, TUESDAY, "18:00", "cleaning")
    check("tools: after-hours booking rejected", not r4["ok"], r4.get("error", ""))

    r5 = tools.reschedule_appointment(code, WEDNESDAY, "14:00")
    check("tools: reschedule succeeds", r5.get("rescheduled") is True, r5.get("message", ""))
    freed = tools.check_availability(TUESDAY)
    check("tools: old slot freed after reschedule", "10:30" in freed["free_slots"])

    r6 = tools.cancel_appointment(code)
    check("tools: cancel succeeds", r6.get("cancelled") is True, r6.get("message", ""))
    r7 = tools.cancel_appointment(code)
    check("tools: double cancel rejected", not r7["ok"], r7.get("error", ""))

    m = tools.take_message("Jane Doe", PHONE, "Please call me about my bill.")
    check("tools: message saved", m.get("saved") is True and len(store.messages) == 1)

    info = tools.get_clinic_info("hours")
    check("tools: hours info", "nine AM to five PM" in info["answer"], info["answer"])


# ---------------------------------------------------------------------------
# The four call flows, through the real WebSocket handler
# ---------------------------------------------------------------------------

def test_flows():
    tmpdir = tempfile.mkdtemp(prefix="nightdesk-test-")

    # Flow (a): book an appointment.
    def a_step1(tools, mem, text):
        r = tools.check_availability(TUESDAY)
        mem["slots"] = r["free_slots"]
        offered = ", ".join(r["free_slots_spoken"][:3])
        return f"On Tuesday I have {offered}. Which works for you?"

    def a_step2(tools, mem, text):
        r = tools.book_appointment("Jane Doe", PHONE, TUESDAY, "10:30", "cleaning")
        mem["code"] = r["confirmation_code"]
        return ("You are booked for a checkup and cleaning on Tuesday at "
                f"ten thirty AM. Your confirmation code is {r['confirmation_code']}.")

    # Flow (b): reschedule it (new call, same store).
    def b_step1(tools, mem, text):
        r = tools.lookup_appointment(PHONE)
        mem["code"] = r["appointments"][0]["confirmation_code"]
        return f"I found your appointment: {r['appointments'][0]['spoken']}."

    def b_step2(tools, mem, text):
        r = tools.reschedule_appointment(mem["code"], WEDNESDAY, "14:00")
        return "Done. " + r["message"]

    # Flow (c): cancel it.
    def c_step1(tools, mem, text):
        r = tools.lookup_appointment(PHONE)
        mem["code"] = r["appointments"][0]["confirmation_code"]
        return f"I found: {r['appointments'][0]['spoken']}. Shall I cancel it?"

    def c_step2(tools, mem, text):
        r = tools.cancel_appointment(mem["code"])
        return r["message"]

    # Flow (d): opening hours + take a message.
    def d_step1(tools, mem, text):
        return tools.get_clinic_info("hours")["answer"]

    def d_step2(tools, mem, text):
        r = tools.take_message("Jane Doe", PHONE,
                               "Please call me about rescheduling my son's visit.")
        return r["message"]

    client, store = make_client(
        [[a_step1, a_step2], [b_step1, b_step2], [c_step1, c_step2],
         [d_step1, d_step2]],
        tmpdir,
    )

    # Health + TwiML endpoints.
    resp = client.get("/")
    check("http: GET / health", resp.status_code == 200
          and resp.json() == {"status": "ok", "service": "NightDesk"},
          resp.text[:80])
    resp = client.post("/twiml")
    check("http: POST /twiml ConversationRelay",
          resp.status_code == 200 and "<ConversationRelay" in resp.text
          and "/ws" in resp.text and "BrightSmile Dental" in resp.text,
          resp.text[:120])

    replies = run_call(client, "CA-book", [
        "Hi, I would like to book a cleaning on Tuesday.",
        "Ten thirty works. I am Jane Doe.",
    ])
    check("flow a: availability offered", "Tuesday" in replies[0], replies[0])
    check("flow a: booking confirmed with code", "ND-" in replies[1], replies[1])
    appt = next(iter(store.appointments.values()), None)
    check("flow a: appointment stored",
          appt is not None and appt["date"] == TUESDAY and appt["time"] == "10:30"
          and appt["status"] == "booked", json.dumps(appt))

    replies = run_call(client, "CA-resched", [
        "I need to move my appointment.",
        "Wednesday at two PM, please.",
    ])
    check("flow b: rescheduled", "Moved to Wednesday" in replies[1], replies[1])
    check("flow b: store updated", appt["date"] == WEDNESDAY and appt["time"] == "14:00",
          json.dumps(appt))

    replies = run_call(client, "CA-cancel", [
        "I need to cancel my appointment.",
        "Yes, please cancel it.",
    ])
    check("flow c: cancelled", "Cancelled" in replies[1], replies[1])
    check("flow c: store marked cancelled", appt["status"] == "cancelled")

    replies = run_call(client, "CA-message", [
        "What time do you open?",
        "Just leave a message for the team, please.",
    ])
    check("flow d: hours answered", "nine AM to five PM" in replies[0], replies[0])
    check("flow d: message saved via WS", len(store.messages) == 1
          and "call you back" in replies[1], replies[1])

    summaries = read_summaries(tmpdir)
    check("summaries: 4 calls logged", len(summaries) == 4, f"{len(summaries)} lines")
    by_sid = {s["call_sid"]: s for s in summaries}
    check("summaries: book intent + appointment",
          by_sid["CA-book"]["intent"] == "book_appointment"
          and by_sid["CA-book"]["appointment"]["confirmation_code"].startswith("ND-"),
          json.dumps(by_sid.get("CA-book", {}))[:160])
    check("summaries: message intent",
          by_sid["CA-message"]["intent"] == "take_message"
          and by_sid["CA-message"]["message"]["name"] == "Jane Doe")


def test_degraded_mode():
    """No key, no factory: the scripted path must still take a message."""
    tmpdir = tempfile.mkdtemp(prefix="nightdesk-degraded-")
    store = AppointmentStore()
    app = create_app(store=store, today_provider=lambda: TODAY,
                     summaries_file=os.path.join(tmpdir, "summaries.jsonl"))
    client = TestClient(app)
    replies = run_call(client, "CA-degraded", [
        "Hello, I need some help.",    # -> scripted intro (apology + ask name)
        "Jane Doe",                    # -> asks phone
        "+1 512 555 0134",             # -> asks message
        "My tooth hurts, please call me.",  # -> saved + goodbye
    ])
    check("degraded: intro apologizes and offers message",
          "take a message" in replies[0], replies[0])
    check("degraded: flow completes", "saved" in replies[-1].lower()
          or "call you back" in replies[-1], replies[-1])
    check("degraded: message stored", len(store.messages) == 1
          and store.messages[0]["message"].startswith("My tooth hurts"),
          json.dumps(store.messages))
    summaries = read_summaries(tmpdir)
    check("degraded: summary flags degraded mode",
          len(summaries) == 1 and summaries[0]["degraded_mode"] is True
          and summaries[0]["intent"] == "take_message",
          json.dumps(summaries)[:160])


def main() -> int:
    test_tool_validation()
    test_flows()
    test_degraded_mode()
    failed = [r for r in RESULTS if not r[1]]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed")
    if failed:
        print("FAILED:", ", ".join(name for name, _, _ in failed))
        return 1
    print("ALL GREEN")
    return 0


if __name__ == "__main__":
    sys.exit(main())
