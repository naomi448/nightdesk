---
title: NightDesk
sdk: docker
app_port: 7860
license: mit
---

# NightDesk — After-Hours AI Voice Receptionist

NightDesk answers the phone for small service businesses when nobody is at
the front desk. It books, reschedules, and cancels appointments by voice,
answers basic questions (hours, address, services, prices), takes messages,
and leaves a structured summary of every call for the owner.

Built for the **Twilio Voice AI Hackathon (Devpost), Track 1 — Voice AI
Agent**. The demo business is a fictional clinic, **BrightSmile Dental**
(Austin), with a fixed weekly schedule and deterministic 30-minute slots —
no database, same behavior on every call.

## How it works

```
Caller ──phone──> Twilio US number
                     │  voice webhook (HTTPS POST)
                     ▼
              NightDesk server (this repo, FastAPI)
                ├─ GET  /            health check (Render / keep-alive)
                ├─ POST /twiml       TwiML <ConversationRelay> → wss://…/ws
                └─ WS   /ws          Conversation Relay session:
                       setup → prompt (caller speech as text)
                            → Gemini (function calling)
                            → deterministic local tools
                               (availability / book / reschedule /
                                cancel / message / clinic info)
                            → spoken reply streamed back by Relay
                       end → structured JSON summary appended to log
```

Twilio Conversation Relay handles speech-to-text, text-to-speech, turn
detection, and interruptions. This server only exchanges **text** over the
WebSocket. Availability is never invented by the model: slots exist only if
the deterministic tool layer returns them, and every booking is validated
(date not in the past, clinic open, slot free, no double-booking).

## LLM policy

- **Primary:** Gemini Flash-Lite (`GEMINI_MODEL`, default
  `gemini-3.5-flash-lite`) via a Google AI Studio API key — free tier.
- **Fallback:** Gemini Flash (`GEMINI_FALLBACK_MODEL`, default
  `gemini-3.5-flash`), used once per call only if the primary errors
  (its free quota is much smaller).
- **Degradation:** if the LLM is unavailable (no key, SDK missing, quota
  exhausted, mid-call error), the call switches to a scripted flow that
  apologizes and still takes a message (name → callback number → message)
  through the same `take_message` tool. A call never ends in silence.
- With **no API key configured the server still starts and serves calls**
  in degraded mode — this is also how the offline tests run.

## Setup (local)

```bash
python3 -m venv venv && source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill in GOOGLE_API_KEY (held by the owner only)
python main.py         # serves on PORT (default 8080)
```

For a local phone test, expose the server with a tunnel (e.g. ngrok) and
point the Twilio number's voice webhook at `https://<host>/twiml`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | no (default 8080) | Listen port. Render sets this automatically. |
| `GOOGLE_API_KEY` or `GEMINI_API_KEY` | for LLM mode | Google AI Studio key. Never commit it. |
| `GEMINI_MODEL` | no | Primary model (default `gemini-3.5-flash-lite`). |
| `GEMINI_FALLBACK_MODEL` | no | Fallback model (default `gemini-3.5-flash`). |
| `DATA_FILE` | no | JSON file for appointment/message persistence across restarts. Unset = in-memory only. |
| `SUMMARIES_FILE` | no | JSONL call-summary log (default `call_summaries.jsonl`). |

## Wiring the Twilio number

1. Deploy this server (see below) and note its public HTTPS base URL.
2. In the Twilio Console, open the project's phone number
   (**+1 564-242-5445**) → Voice configuration.
3. Set the incoming-call webhook ("A call comes in") to
   `POST https://<your-host>/twiml`.
4. That endpoint returns `<ConversationRelay url="wss://<your-host>/ws">`,
   which opens the WebSocket session this server handles.

## Deploy on Render (free tier)

- New **Web Service** from this repo; runtime Python.
- Build command: `pip install -r requirements.txt`
- Start command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
- Set env vars in the Render dashboard (`GOOGLE_API_KEY` is entered there
  by the owner personally — it is never in the repo).
- Render free services spin down after ~15 idle minutes; keep the service
  awake with an external pinger hitting `GET /` every ~10 minutes. The
  health endpoint is deliberately cheap: it never calls the LLM or Twilio.
- Set `DATA_FILE` only if a persistent disk is attached; otherwise state is
  in-memory per deploy, which is acceptable for the demo (call summaries
  are also in the service logs' JSONL file when `SUMMARIES_FILE` is set).

## Call summaries

When a call ends, one JSON line is appended to `SUMMARIES_FILE`:

```json
{"call_sid": "CA…", "caller": "+1…", "intent": "book_appointment",
 "actions": [...], "appointment": {"confirmation_code": "ND-1001", ...},
 "message": null, "degraded_mode": false, "started_at": "...", "ended_at": "..."}
```

## Tests (offline, no key, no network)

```bash
python tests/simulate_flows.py     # 31 checks, exits non-zero on failure
pytest tests/simulate_flows.py     # same suite under pytest (3 tests)
```

The suite drives the real WebSocket handler with a scripted fake LLM and
covers: (a) booking, (b) rescheduling, (c) cancelling, (d) opening-hours
question + taking a message, plus tool validation rules (closed Sunday,
past dates, double-booking) and the degraded no-LLM message flow.

## Project layout

- `main.py` — entrypoint (`uvicorn main:app`).
- `app.py` — FastAPI app factory, `/`, `/health`, `/twiml`, `/ws` handlers,
  per-call summary builder.
- `tools.py` — deterministic clinic data, schedule, appointment store,
  and the tool functions given to the LLM.
- `llm.py` — Gemini session (lazy SDK import), fallback-model retry,
  scripted degraded session.
- `prompts.py` — welcome greeting, system prompt, degraded-mode lines.
- `tests/simulate_flows.py` — offline simulation suite.

## Cloudflare Workers (active deployment)

The active deployment target is the Cloudflare Workers port in
[`worker/`](worker/) — a single-file Worker (`worker/src/index.js`) with a
SQLite-backed Durable Object holding the appointment store, Gemini called
over REST, and the same tools, prompts, and degraded mode as the Python
server above. It was chosen after Render (card on file required),
Hugging Face Spaces (Docker paywalled), and Leapcell (broken signup) all
failed; Workers' free plan needs no card and natively supports the
long-lived WebSocket Conversation Relay needs. Local tests:
`cd worker && npm test` (31 checks, offline, scripted/fake LLM). Deploy
steps and design notes: `worker/PORT-REPORT.md`. The Python server in
this folder remains the reference implementation.
