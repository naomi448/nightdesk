# Build Report — NightDesk server

Built 5 Dec 2026 in `~/workspace/twilio-build/nightdesk/`, following
`~/workspace/twilio-prep/concept-and-architecture.md` (locked concept) and
the official Twilio Gemini Conversation Relay starter in
`~/workspace/twilio-build/starter-gemini/` (not modified).

## What was built

- **FastAPI app** (`app.py`, entrypoint `main.py`):
  - `GET /` and `GET /health` → `{"status": "ok", "service": "NightDesk"}`
    (cheap health endpoint for Render + keep-alive pinger; `PORT` from env).
  - `POST /twiml` (GET too, plus `/incoming-call` alias) → ConversationRelay
    TwiML; the `wss://` URL is derived from the request Host header, and the
    welcome greeting introduces BrightSmile Dental's after-hours assistant.
  - `WS /ws` (plus `/relay` alias) → Conversation Relay protocol:
    setup / prompt / interrupt / dtmf / end, per-call session state,
    Gemini chat with function calling, and a structured JSONL call
    summary appended on call end (`SUMMARIES_FILE`).
- **Deterministic tools** (`tools.py`): fixed BrightSmile Dental schedule
  (Mon–Fri 09:00–17:00, Sat 09:00–13:00, Sun closed, 30-min slots),
  in-memory `AppointmentStore` with optional JSON persistence (`DATA_FILE`),
  injectable "today" for tests. Tools: `check_availability`,
  `book_appointment`, `lookup_appointment`, `reschedule_appointment`,
  `cancel_appointment`, `take_message`, `get_clinic_info`. All mutations
  validated deterministically: no past dates, no closed days, no
  out-of-hours slots, no double-booking; reschedule frees the old slot.
- **LLM layer** (`llm.py`): lazy `google-genai` import — the app imports
  and serves with no key and no SDK. Primary model from `GEMINI_MODEL`
  (default `gemini-3.5-flash-lite`), one capped retry on
  `GEMINI_FALLBACK_MODEL` (default `gemini-3.5-flash`), key from
  `GOOGLE_API_KEY` or `GEMINI_API_KEY`. Key never logged or stored.
- **Scripted degradation** (`llm.ScriptedSession`): if the LLM is missing
  or fails mid-call, the WS handler switches the call to a fixed script
  that apologizes and takes a message (name → phone → reason) via the same
  `take_message` tool; it can also answer the opening-hours question
  deterministically without losing its place.
- **Prompts** (`prompts.py`): NightDesk system prompt — short spoken
  sentences, read-back confirmation of name/phone/date/time before
  booking, never invent availability (tools only), at most 3 slots
  offered, message-taking offered when booking fails, closing summary.
- **Support files**: `requirements.txt`, `.env.example` (names only),
  `.gitignore` (excludes `.env`, data files, summary logs), `README.md`
  (setup, env vars, Twilio number wiring, Render deploy notes).

## Tests — how run, exact results

Environment: venv at `~/workspace/twilio-build/venv` (Python 3.12.3) with
fastapi 0.165.1, google-genai 3.7.0, pytest 9.2.0, httpx 0.29.0. All tests
run **offline with no Gemini key** (`GOOGLE_API_KEY`/`GEMINI_API_KEY`
unset); the LLM is a scripted fake, and "today" is pinned to Monday
2026-01-05.

1. `python tests/simulate_flows.py` → **31/31 checks passed, exit 0**
   ("ALL GREEN"). Covers: tool validation (Sunday closed, past date,
   double-booking, after-hours, reschedule frees slot, double-cancel,
   message, hours info — 13 checks); HTTP health + TwiML (2); the four
   flows end-to-end over the real WebSocket handler — (a) book, (b)
   reschedule, (c) cancel, (d) hours + message (9); JSONL summaries
   content (3); degraded no-LLM flow incl. summary flag (4).
2. `pytest tests/simulate_flows.py -q` → **3 passed**.
3. Live boot smoke test: `python main.py` with no key on PORT 8123 →
   `GET /`, `GET /health`, and `POST /twiml` all returned correct
   responses (health JSON; TwiML with `wss://…/ws` and the BrightSmile
   greeting), proving clean startup in degraded mode.

No live Twilio or Gemini calls were made; nothing account-side was touched.

## Deviations from the concept doc (with reasons)

1. **Endpoint names**: the concept diagram names `POST /incoming-call` and
   `WS /relay`; the build brief specifies `POST /twiml` and `WS /ws`.
   Both are served — `/twiml` + `/ws` are primary, `/incoming-call` and
   `/relay` are aliases — so either wiring works.
2. **`GET /` returns JSON, not an HTML page** showing recent call
   summaries (concept §2 item 7 / §3 diagram). The brief requires a plain
   health response for the keep-alive pinger; summaries are written to
   the JSONL log instead. An HTML summary page can be added later without
   touching the call path.
3. **Tool signatures**: the concept lists `check_availability(service,
   date_hint)` and `book_appointment(name, service, slot)`. The built
   tools take explicit ISO `date` + `time` fields (and `phone`, which the
   concept's own confirmation rule requires for read-back and lookup).
   Explicit fields validate more reliably than free-text hints. A
   `lookup_appointment(phone)` helper was added so reschedule/cancel work
   when the caller does not remember their confirmation code.
4. **No TTS provider/voice pinned in TwiML**: the starter hardcodes an
   ElevenLabs voice ID from its author's account. NightDesk omits
   `ttsProvider`/`voice` so Conversation Relay uses its default voice —
   one less external dependency and no borrowed voice ID.
5. **Availability is computed from the fixed weekly schedule + live
   bookings**, not "generated from the date" alone (concept §2 wording):
   same determinism for a fresh store, but real bookings made during
   earlier calls correctly block their slots in later calls.
