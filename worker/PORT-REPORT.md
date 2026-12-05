# Port Report — NightDesk on Cloudflare Workers

Built 5 Dec 2026 in `~/workspace/twilio-build/nightdesk/worker/`, porting the
Python/FastAPI server in the parent folder to a single Cloudflare Workers
JavaScript implementation. Reason for the move: Render (card on file
required), Hugging Face Spaces (Docker Spaces paywalled behind PRO), and
Leapcell (signup/login pages broken server-side) all failed as hosts on
5 Dec 2026; Yan approved Cloudflare Workers ("gas").

Nothing was deployed and nothing was published. No Cloudflare account was
created. All work and tests are local and fully offline (no Gemini key, no
live Twilio/Gemini calls).

## What was built

- **`src/index.js`** — one self-contained Worker file, no npm runtime
  dependencies:
  - *Prompts*: `WELCOME_GREETING`, `SYSTEM_PROMPT`, and all five degraded
    lines copied **verbatim** from `prompts.py`.
  - *Tools*: faithful port of `tools.py` — same fictional BrightSmile
    Dental data, Mon–Fri 09:00–17:00 / Sat 09:00–13:00 / Sun closed,
    30-minute slots, confirmation codes from `ND-1001`, message refs
    `MSG-001`…, identical validation (no past dates, closed days,
    out-of-hours slots, double-booking; reschedule frees the old slot
    first via the same "held" trick), identical spoken formats and error
    strings. The store is a plain object (`{appointments, messages,
    counter}`) instead of the Python class; "today" is injectable
    (`TEST_TODAY` env var in the Worker, a `todayProvider` argument in
    tests), mirroring the Python design.
  - *Fetch handler*: `GET /` and `GET /health` → `{"status":"ok",
    "service":"NightDesk"}`; `POST /twiml`, `GET /twiml`, and
    `POST /incoming-call` → the same ConversationRelay TwiML (wss URL
    derived from the request host, same greeting, no pinned TTS voice);
    `GET /ws` and `GET /relay` with `Upgrade: websocket` → forwarded to
    the Durable Object.
  - *`NightDeskDO`* (exported Durable Object class): accepts WebSockets
    via the hibernation API (`ctx.acceptWebSocket`), keeps per-call
    session state in the socket's `serializeAttachment` (call SID, caller,
    actions, and the full session state — scripted/fake state or Gemini
    history — are all JSON-serializable, so a call can be resumed after
    the object hibernates or is evicted). The shared appointment store
    lives in `ctx.storage` (SQLite backend) and is re-persisted after
    every prompt turn, so bookings survive hibernation and are shared
    across calls exactly like the Python process-wide store. Implements
    the Relay protocol exactly as `app.py`: setup / prompt / interrupt /
    dtmf / end, replies as `{"type":"text","token":…,"last":true}`, and
    on call end it `console.log`s one `NIGHTDESK_SUMMARY {json}` line
    whose JSON has exactly the Python summary's fields (`call_sid`,
    `caller`, `called`, `started_at`, `ended_at`, `degraded_mode`,
    `intents`, `intent`, `actions`, `appointment`, `message`) — visible
    in `wrangler tail` and the Cloudflare dashboard logs instead of a
    JSONL file.
  - *LLM*: Gemini via `fetch` to the v1beta REST endpoint
    (`POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`,
    key sent as the `x-goog-api-key` header, never in code, files, or
    logs). Function declarations mirror the seven Python tools;
    the tool-call loop executes tools and feeds `functionResponse` parts
    back (max 8 rounds), `maxOutputTokens: 300` like the Python config.
    Model policy copied from `llm.py`: primary `GEMINI_MODEL` (default
    `gemini-3.5-flash-lite`), one capped retry on `GEMINI_FALLBACK_MODEL`
    (default `gemini-3.5-flash`) with a fresh history, then
    `LLMUnavailable` → the call switches to the scripted path, exactly
    like `app.py`. Key read from `GOOGLE_API_KEY`, falling back to
    `GEMINI_API_KEY`.
  - *Degraded mode*: a line-for-line port of `ScriptedSession` (state
    machine name → phone → message → done, hours questions answered
    mid-flow, same `take_message` tool). Used when no key is configured,
    when Gemini fails, or when `LLM_MODE=scripted` forces it.
    `LLM_MODE=fake` selects the rule-based test double described below.
- **`wrangler.toml`** — `name = "nightdesk"`, `main = "src/index.js"`,
  `compatibility_date = "2026-12-01"`, Durable Object binding `NIGHTDESK`
  → `NightDeskDO`, and migration `v1` with `new_sqlite_classes`
  (required: free-plan Durable Objects must use the SQLite backend).
  No secrets in the file.
- **`package.json`** — private; `wrangler` ^4 as devDependency (installed
  locally: wrangler 4.171.0); scripts `dev`, `deploy`, `test`.
- **`tests/simulate_flows.mjs`** — the JS mirror of the Python suite:
  same 31 checks with the same names and the same pinned "today"
  (Monday 2026-01-05) and phone numbers. Structure: 13 tool-validation
  checks in-process, 2 HTTP checks, 9 flow checks across the four calls
  (book, reschedule, cancel, hours+message), 3 summary checks read back
  from the `wrangler dev` stdout summary lines, and 4 degraded-mode
  checks against a second `wrangler dev` instance with no key. Each
  `wrangler dev` runs against a fresh temporary `--persist-to` directory
  (the Python suite's fresh tmpdir), and is spawned detached so the test
  can kill the whole process group (wrangler's workerd grandchildren
  otherwise survive and keep the port — see "Deviations").

## Tests — how run, exact results

Environment: Node v24.22.1 (built-in WebSocket client used; no `ws`
dependency), wrangler 4.171.0, workerd local. No API keys in the
environment; no network calls (Gemini is never reached: instance 1 runs
`LLM_MODE=fake`, instance 2 has no key and degrades).

```bash
cd ~/workspace/twilio-build/nightdesk/worker
npm install   # once; installs wrangler locally
npm test      # = node tests/simulate_flows.mjs
```

Result: **31/31 checks passed, "ALL GREEN", exit 0 — three consecutive
runs.** (An earlier second run exposed a real harness bug — stale
wrangler processes from the first run still holding the test ports; the
harness now kills the full process group, and three clean runs followed.)

## Design decisions

- **One Durable Object instance** (`idFromName("clinic")`) serves all
  calls and owns the store — the direct analogue of the Python server's
  single process-wide `AppointmentStore`. Per-call state is per-socket
  (attachment + in-memory map), so concurrent calls cannot mix actions.
- **Hibernation-first state**: everything needed to resume a call is
  JSON in the socket attachment; the in-memory session map is only a
  cache. The store is the only other state and lives in DO storage.
- **Summaries via `console.log`**: Workers has no writable filesystem, so
  the JSONL file becomes one structured log line per call (same fields),
  readable via `wrangler tail` or the dashboard — this is also what the
  test asserts against.
- **Gemini over raw REST** instead of an SDK: keeps the single-file,
  zero-dependency constraint; the function-calling loop is small.

## Deviations from the Python version (and why)

1. **The test fake is rule-based, not step-injected.** The Python suite
   injects per-call step functions into the app factory; functions cannot
   cross a WebSocket into a Worker, so `LLM_MODE=fake` selects a small
   deterministic rule-based session that performs the same tool calls in
   response to the same caller sentences. Two visible consequences: in
   flow (d) the fake leaves the message under the name "Caller" (the
   Python fake hardcodes "Jane Doe"), so the JS summary check asserts the
   message intent and the caller's phone instead of the name; and the
   "appointment stored" evidence comes from the logged call summaries
   (date/time/status) rather than reading a store object in-process.
2. **Summaries are log lines, not a JSONL file** (no filesystem on
   Workers). Same fields, plus a `NIGHTDESK_SUMMARY ` prefix so the line
   is greppable in mixed log output.
3. **No `DATA_FILE` / `SUMMARIES_FILE` env vars**: persistence is the
   Durable Object's SQLite storage, which is strictly more durable than
   the Python free-tier arrangement.
4. **Timestamps**: `started_at`/`ended_at` are UTC ISO strings from
   `Date.toISOString()` (the Python version uses timezone-aware
   `datetime.isoformat()`; same instant semantics, `Z` suffix instead of
   `+00:00`).
5. **Test-only exports**: workerd rejects Worker-module exports that are
   not the default handler or a Durable Object class, so `src/index.js`
   exports only those two; the test's in-process checks load the source
   with export markers rewritten. The deployed file is untouched by this.
6. **`GET /incoming-call` is not served** (Python registers POST only for
   the alias; `GET /twiml` is served, as in Python).

## Deploy steps for the owner (Yan) — not done here, for the main chat

1. Create the Worker from this GitHub repo in the Cloudflare dashboard
   (Workers & Pages → Create → Import from GitHub, repo
   `naomi448/nightdesk`, root directory `worker/`), or from a local
   checkout: `cd worker && npx wrangler deploy`. The first deploy
   applies the `v1` SQLite Durable Object migration automatically.
2. Set the Gemini key as a **secret** — owner personally, never in chat
   or in `wrangler.toml`: dashboard → the `nightdesk` Worker → Settings →
   Variables and Secrets → Add → type **Secret**, name `GOOGLE_API_KEY`,
   value = the AI Studio key. (CLI equivalent: `npx wrangler secret put
   GOOGLE_API_KEY`.) Optional plain variables: `GEMINI_MODEL`,
   `GEMINI_FALLBACK_MODEL`.
3. Note the public URL: `https://nightdesk.<account-subdomain>.workers.dev`.
4. Point the Twilio number **+1 564-242-5445** at it: Twilio Console →
   the number → Voice configuration → "A call comes in" webhook =
   `POST https://nightdesk.<account-subdomain>.workers.dev/twiml`.
   That endpoint returns the ConversationRelay TwiML pointing at
   `wss://…/ws` on the same host.
5. First live test call by Yan; watch summaries live with
   `npx wrangler tail` (or dashboard → Logs) — one `NIGHTDESK_SUMMARY`
   line per finished call, and check Twilio-side cost against the $25
   balance as before.

Free-plan notes: Workers free includes Durable Objects with the SQLite
backend (hence the migration above); no card is required for the free
plan; the `workers.dev` subdomain is free and provides both the HTTPS
webhook and WSS endpoints Twilio needs.
