"""Deterministic appointment tools for NightDesk / BrightSmile Dental.

This module is the single source of truth for availability, bookings and
messages. The LLM never invents slots: every slot it may offer or book must
come out of these functions, and every mutation is validated here.

Design notes:
- Pure Python, no database. State lives in an :class:`AppointmentStore`
  (in-memory dict) with optional JSON-file persistence via ``DATA_FILE``.
- The weekly schedule is fixed and fictional (BrightSmile Dental, Austin).
- "Today" is injectable (``today_provider``) so tests are deterministic.
- All tool functions return JSON-serializable dicts that the LLM (or the
  scripted fallback) reads back to the caller.
"""

from __future__ import annotations

import json
import os
import threading
from datetime import date, datetime, time, timedelta
from typing import Callable, Optional

# ---------------------------------------------------------------------------
# Static clinic data (fictional demo business)
# ---------------------------------------------------------------------------

CLINIC_NAME = "BrightSmile Dental"
CLINIC_CITY = "Austin"
CLINIC_ADDRESS = "1200 South Lamar Boulevard, Austin, Texas"
CLINIC_PHONE_DISPLAY = "the number you just called"

# weekday() -> (open_hour, close_hour) in 24h time, or None when closed.
WEEKLY_HOURS: dict[int, Optional[tuple[int, int]]] = {
    0: (9, 17),   # Monday
    1: (9, 17),   # Tuesday
    2: (9, 17),   # Wednesday
    3: (9, 17),   # Thursday
    4: (9, 17),   # Friday
    5: (9, 13),   # Saturday
    6: None,      # Sunday closed
}

DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
             "Saturday", "Sunday"]

SLOT_MINUTES = 30

SERVICES: dict[str, dict] = {
    "checkup": {"label": "Checkup and cleaning", "price_range": "$80 to $120"},
    "cleaning": {"label": "Checkup and cleaning", "price_range": "$80 to $120"},
    "filling": {"label": "Filling", "price_range": "$120 to $250"},
    "extraction": {"label": "Tooth extraction", "price_range": "$150 to $300"},
    "whitening": {"label": "Teeth whitening", "price_range": "$200 to $350"},
    "emergency": {"label": "Emergency visit", "price_range": "$100 to $200"},
    "consultation": {"label": "Consultation", "price_range": "$50"},
}


def _fmt_time(t: time) -> str:
    """Format a time the way it should be spoken: 'ten thirty AM'."""
    hour = t.hour % 12 or 12
    suffix = "AM" if t.hour < 12 else "PM"
    if t.minute == 0:
        return f"{hour} {suffix}"
    return f"{hour}:{t.minute:02d} {suffix}"


def _fmt_date(d: date) -> str:
    return f"{DAY_NAMES[d.weekday()]}, {d.strftime('%B')} {d.day}, {d.year}"


def day_slots(d: date) -> list[time]:
    """All bookable slot start times for a date (empty when closed)."""
    hours = WEEKLY_HOURS[d.weekday()]
    if hours is None:
        return []
    open_h, close_h = hours
    slots = []
    cursor = datetime.combine(d, time(open_h, 0))
    end = datetime.combine(d, time(close_h, 0))
    while cursor + timedelta(minutes=SLOT_MINUTES) <= end:
        slots.append(cursor.time())
        cursor += timedelta(minutes=SLOT_MINUTES)
    return slots


def hours_sentence(d: Optional[date] = None) -> str:
    """Spoken sentence with the clinic's weekly hours (or one day's hours)."""
    if d is not None:
        hours = WEEKLY_HOURS[d.weekday()]
        if hours is None:
            return f"{CLINIC_NAME} is closed on {_fmt_date(d)}."
        return (f"{CLINIC_NAME} is open on {_fmt_date(d)} from "
                f"{_fmt_time(time(hours[0], 0))} to {_fmt_time(time(hours[1], 0))}.")
    return (
        f"{CLINIC_NAME} is open Monday to Friday from nine AM to five PM, "
        "Saturday from nine AM to one PM, and closed on Sunday."
    )


# ---------------------------------------------------------------------------
# Store
# ---------------------------------------------------------------------------

class AppointmentStore:
    """In-memory appointment + message store with optional JSON persistence."""

    def __init__(self, data_file: Optional[str] = None):
        self._lock = threading.Lock()
        self._data_file = data_file
        self.appointments: dict[str, dict] = {}
        self.messages: list[dict] = []
        self._counter = 1000  # confirmation codes: ND-1001, ND-1002, ...
        if data_file and os.path.exists(data_file):
            self._load()

    # -- persistence --------------------------------------------------------
    def _load(self) -> None:
        try:
            with open(self._data_file, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            self.appointments = data.get("appointments", {})
            self.messages = data.get("messages", [])
            self._counter = data.get("counter", 1000)
        except (OSError, ValueError):
            # A corrupt data file must never take the phone line down.
            self.appointments, self.messages, self._counter = {}, [], 1000

    def _save(self) -> None:
        if not self._data_file:
            return
        try:
            payload = {
                "appointments": self.appointments,
                "messages": self.messages,
                "counter": self._counter,
            }
            with open(self._data_file, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2)
        except OSError:
            pass  # persistence is best-effort; the call must go on

    # -- helpers ------------------------------------------------------------
    def next_code(self) -> str:
        self._counter += 1
        return f"ND-{self._counter}"

    def booked_times(self, d: date) -> set[str]:
        day = d.isoformat()
        return {
            appt["time"]
            for appt in self.appointments.values()
            if appt["date"] == day and appt["status"] == "booked"
        }

    def add_appointment(self, appt: dict) -> None:
        with self._lock:
            self.appointments[appt["confirmation_code"]] = appt
            self._save()

    def get(self, code: str) -> Optional[dict]:
        return self.appointments.get((code or "").strip().upper())

    def find_by_phone(self, phone: str) -> list[dict]:
        digits = "".join(ch for ch in (phone or "") if ch.isdigit())
        matches = []
        for appt in self.appointments.values():
            appt_digits = "".join(ch for ch in appt["phone"] if ch.isdigit())
            if digits and (digits == appt_digits or digits[-10:] == appt_digits[-10:]):
                if appt["status"] == "booked":
                    matches.append(appt)
        return sorted(matches, key=lambda a: (a["date"], a["time"]))

    def update(self, appt: dict) -> None:
        with self._lock:
            self.appointments[appt["confirmation_code"]] = appt
            self._save()

    def add_message(self, msg: dict) -> None:
        with self._lock:
            self.messages.append(msg)
            self._save()


# ---------------------------------------------------------------------------
# Tool layer (bound per call so actions can be recorded for the summary)
# ---------------------------------------------------------------------------

class NightDeskTools:
    """The exact tool set exposed to the LLM and used by the fallback flow.

    ``record`` is a callback receiving one dict per action taken; the WS
    handler uses it to build the structured per-call summary.
    """

    def __init__(
        self,
        store: AppointmentStore,
        record: Optional[Callable[[dict], None]] = None,
        today_provider: Callable[[], date] = date.today,
    ):
        self.store = store
        self._record = record or (lambda action: None)
        self._today = today_provider

    # -- internal validation -------------------------------------------------
    def _parse_date(self, value: str) -> tuple[Optional[date], Optional[str]]:
        try:
            parsed = datetime.strptime((value or "").strip(), "%Y-%m-%d").date()
        except (ValueError, AttributeError):
            return None, (
                f"I could not understand the date '{value}'. "
                "Please use an ISO date like 2026-01-06."
            )
        if parsed < self._today():
            return None, (
                f"{_fmt_date(parsed)} is in the past, so I cannot book then. "
                f"Today is {_fmt_date(self._today())}."
            )
        return parsed, None

    def _parse_time(self, value: str) -> tuple[Optional[time], Optional[str]]:
        text = (value or "").strip().upper().replace(" ", "")
        for fmt in ("%H:%M", "%I:%M%p", "%I%p"):
            try:
                return datetime.strptime(text, fmt).time(), None
            except ValueError:
                continue
        return None, f"I could not understand the time '{value}'. Please use a time like 10:30."

    def _validate_slot(self, d: date, t: time) -> Optional[str]:
        """Return an error string, or None when the slot is bookable."""
        if t not in day_slots(d):
            hours = WEEKLY_HOURS[d.weekday()]
            if hours is None:
                return f"{CLINIC_NAME} is closed on {_fmt_date(d)}."
            return (
                f"{_fmt_time(t)} is not an available appointment time on "
                f"{_fmt_date(d)}. We take appointments every thirty minutes "
                f"from {_fmt_time(time(hours[0], 0))} to {_fmt_time(time(hours[1], 0))}."
            )
        if t.strftime("%H:%M") in self.store.booked_times(d):
            return f"{_fmt_time(t)} on {_fmt_date(d)} is already booked."
        return None

    def _normalize_service(self, service: str) -> tuple[str, str]:
        key = (service or "").strip().lower()
        for known in SERVICES:
            if known in key or key in known:
                return known, SERVICES[known]["label"]
        return key or "checkup", SERVICES["checkup"]["label"]

    # -- tools ----------------------------------------------------------------
    def check_availability(self, date: str) -> dict:
        """Check which appointment slots are free on a date.

        Args:
            date: ISO date to check, format YYYY-MM-DD.

        Returns:
            Dict with ``available`` flag and the list of free slot times.
        """
        parsed, error = self._parse_date(date)
        if error:
            return {"ok": False, "error": error}
        slots = day_slots(parsed)
        if not slots:
            return {
                "ok": True,
                "available": False,
                "date": parsed.isoformat(),
                "message": f"{CLINIC_NAME} is closed on {_fmt_date(parsed)}.",
                "free_slots": [],
            }
        taken = self.store.booked_times(parsed)
        free = [s.strftime("%H:%M") for s in slots if s.strftime("%H:%M") not in taken]
        return {
            "ok": True,
            "available": bool(free),
            "date": parsed.isoformat(),
            "date_spoken": _fmt_date(parsed),
            "free_slots": free,
            "free_slots_spoken": [_fmt_time(time(int(s[:2]), int(s[3:]))) for s in free],
            "message": (
                f"On {_fmt_date(parsed)} we have {len(free)} open slot(s)."
                if free else
                f"Sorry, {_fmt_date(parsed)} is fully booked."
            ),
        }

    def book_appointment(
        self, name: str, phone: str, date: str, time: str, service: str
    ) -> dict:
        """Book an appointment after the caller confirms the details.

        Args:
            name: Caller's full name.
            phone: Caller's phone number.
            date: ISO date, format YYYY-MM-DD.
            time: Start time, 24h format HH:MM.
            service: Service requested, e.g. cleaning, filling, whitening.

        Returns:
            Dict with ``booked`` flag and a confirmation code when successful.
        """
        if not name or not phone:
            return {"ok": False, "error": "I need the caller's name and phone number to book."}
        parsed_date, error = self._parse_date(date)
        if error:
            return {"ok": False, "error": error}
        parsed_time, error = self._parse_time(time)
        if error:
            return {"ok": False, "error": error}
        error = self._validate_slot(parsed_date, parsed_time)
        if error:
            return {"ok": False, "error": error}
        service_key, service_label = self._normalize_service(service)
        code = self.store.next_code()
        appt = {
            "confirmation_code": code,
            "name": name.strip(),
            "phone": phone.strip(),
            "date": parsed_date.isoformat(),
            "time": parsed_time.strftime("%H:%M"),
            "service": service_key,
            "service_label": service_label,
            "status": "booked",
        }
        self.store.add_appointment(appt)
        self._record({"action": "book_appointment", "appointment": dict(appt)})
        return {
            "ok": True,
            "booked": True,
            "confirmation_code": code,
            "message": (
                f"Booked {service_label} for {name.strip()} on "
                f"{_fmt_date(parsed_date)} at {_fmt_time(parsed_time)}. "
                f"Confirmation code {code}."
            ),
            "appointment": dict(appt),
        }

    def lookup_appointment(self, phone: str) -> dict:
        """Find existing booked appointments for a caller's phone number.

        Args:
            phone: The phone number the caller booked with.

        Returns:
            Dict listing matching appointments with confirmation codes.
        """
        matches = self.store.find_by_phone(phone)
        if not matches:
            return {
                "ok": True,
                "found": False,
                "message": "I could not find a booked appointment for that phone number.",
                "appointments": [],
            }
        described = []
        for appt in matches:
            d = datetime.strptime(appt["date"], "%Y-%m-%d").date()
            t = datetime.strptime(appt["time"], "%H:%M").time()
            described.append({
                **appt,
                "spoken": (
                    f"{appt['service_label']} on {_fmt_date(d)} at {_fmt_time(t)}, "
                    f"confirmation code {appt['confirmation_code']}"
                ),
            })
        return {"ok": True, "found": True, "appointments": described}

    def reschedule_appointment(
        self, confirmation_code: str, new_date: str, new_time: str
    ) -> dict:
        """Move an existing appointment to a new date and time.

        Args:
            confirmation_code: Code from the original booking, e.g. ND-1001.
            new_date: ISO date, format YYYY-MM-DD.
            new_time: Start time, 24h format HH:MM.

        Returns:
            Dict with ``rescheduled`` flag and the updated appointment.
        """
        appt = self.store.get(confirmation_code)
        if appt is None or appt["status"] != "booked":
            return {"ok": False, "error": "I could not find a booked appointment with that confirmation code."}
        parsed_date, error = self._parse_date(new_date)
        if error:
            return {"ok": False, "error": error}
        parsed_time, error = self._parse_time(new_time)
        if error:
            return {"ok": False, "error": error}
        # Free the old slot before validating so moving within the same day works.
        old = (appt["date"], appt["time"])
        appt["status"] = "held"
        self.store.update(appt)
        error = self._validate_slot(parsed_date, parsed_time)
        if error:
            appt["status"] = "booked"
            self.store.update(appt)
            return {"ok": False, "error": error}
        appt["date"], appt["time"] = parsed_date.isoformat(), parsed_time.strftime("%H:%M")
        appt["status"] = "booked"
        self.store.update(appt)
        self._record({
            "action": "reschedule_appointment",
            "from": {"date": old[0], "time": old[1]},
            "appointment": dict(appt),
        })
        return {
            "ok": True,
            "rescheduled": True,
            "confirmation_code": appt["confirmation_code"],
            "message": (
                f"Moved to {_fmt_date(parsed_date)} at {_fmt_time(parsed_time)}. "
                f"Confirmation code {appt['confirmation_code']} stays the same."
            ),
            "appointment": dict(appt),
        }

    def cancel_appointment(self, confirmation_code: str) -> dict:
        """Cancel an existing appointment.

        Args:
            confirmation_code: Code from the original booking, e.g. ND-1001.

        Returns:
            Dict with ``cancelled`` flag.
        """
        appt = self.store.get(confirmation_code)
        if appt is None or appt["status"] != "booked":
            return {"ok": False, "error": "I could not find a booked appointment with that confirmation code."}
        appt["status"] = "cancelled"
        self.store.update(appt)
        self._record({"action": "cancel_appointment", "appointment": dict(appt)})
        d = datetime.strptime(appt["date"], "%Y-%m-%d").date()
        t = datetime.strptime(appt["time"], "%H:%M").time()
        return {
            "ok": True,
            "cancelled": True,
            "confirmation_code": appt["confirmation_code"],
            "message": (
                f"Cancelled the {appt['service_label']} appointment on "
                f"{_fmt_date(d)} at {_fmt_time(t)}."
            ),
        }

    def take_message(self, name: str, phone: str, message: str) -> dict:
        """Leave a message for the clinic owner.

        Args:
            name: Caller's full name.
            phone: Number the clinic should call back.
            message: What the caller wants the clinic to know.

        Returns:
            Dict with ``saved`` flag and a message reference.
        """
        if not name or not phone or not message:
            return {"ok": False, "error": "I need a name, a callback number, and the message itself."}
        ref = f"MSG-{len(self.store.messages) + 1:03d}"
        entry = {
            "ref": ref,
            "name": name.strip(),
            "phone": phone.strip(),
            "message": message.strip(),
        }
        self.store.add_message(entry)
        self._record({"action": "take_message", "message": dict(entry)})
        return {
            "ok": True,
            "saved": True,
            "ref": ref,
            "message": (
                f"Message saved for the {CLINIC_NAME} team. "
                "They will call you back during opening hours."
            ),
        }

    def get_clinic_info(self, topic: str = "hours") -> dict:
        """Answer basic questions about the clinic.

        Args:
            topic: One of: hours, address, services, prices.

        Returns:
            Dict with a spoken ``answer`` sentence.
        """
        topic = (topic or "hours").strip().lower()
        if topic in ("hours", "open", "opening", "when"):
            answer = hours_sentence()
        elif topic in ("address", "location", "where"):
            answer = f"{CLINIC_NAME} is at {CLINIC_ADDRESS}."
        elif topic in ("services", "prices", "price", "cost"):
            parts = [f"{v['label']} costs {v['price_range']}"
                     for v in {s['label']: s for s in SERVICES.values()}.values()]
            answer = "Our services: " + "; ".join(parts) + "."
        else:
            answer = hours_sentence()
        self._record({"action": "clinic_info", "topic": topic})
        return {"ok": True, "answer": answer}

    # -- function-calling surface ---------------------------------------------
    def gemini_tools(self) -> list:
        """Bound callables to hand to the Gemini SDK for function calling."""
        return [
            self.check_availability,
            self.book_appointment,
            self.lookup_appointment,
            self.reschedule_appointment,
            self.cancel_appointment,
            self.take_message,
            self.get_clinic_info,
        ]
