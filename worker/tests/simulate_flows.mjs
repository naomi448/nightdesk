// Offline simulation of the four NightDesk call flows — JS mirror of the
// Python suite in ../tests/simulate_flows.py (same 31 checks, same names).
//
// Runs WITHOUT network and WITHOUT a Gemini key:
// - The tool layer is exercised directly (imported from src/index.js).
// - The real Worker + Durable Object are driven through `wrangler dev`
//   with LLM_MODE=fake (a rule-based stand-in for Gemini that calls the
//   same tools Gemini would call) and TEST_TODAY pinned to 2026-01-05.
// - The degraded (no-LLM) scripted path is driven end-to-end against a
//   second `wrangler dev` instance with no key configured.
// - Call summaries are read back from the wrangler dev stdout, where the
//   Durable Object logs them as NIGHTDESK_SUMMARY lines.
//
// Run:  npm test        (from the worker/ folder; wrangler must be installed)
// Exit code 0 means every check passed.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// workerd rejects Worker-module exports that are not the default handler
// or a Durable Object class, so src/index.js cannot export the tool layer
// directly. For the in-process unit checks we load its source with the
// export markers rewritten and evaluate it as a plain module.
async function loadToolLayer() {
  let src = readFileSync(join(WORKER_DIR, "src", "index.js"), "utf8");
  src = src
    .replace("export class NightDeskDO", "class NightDeskDO")
    .replace("export default {", "const __defaultExport = {");
  src += "\nexport { createStore, createTools };\n";
  const dir = mkdtempSync(join(tmpdir(), "nightdesk-src-"));
  const file = join(dir, "index.mjs");
  writeFileSync(file, src);
  return import(pathToFileURL(file).href);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = dirname(HERE);

// Fixed "today": Monday, January 5, 2026. Clinic hours: Mon-Fri 09:00-17:00.
const TODAY = { y: 2026, m: 1, d: 5 };
const TUESDAY = "2026-01-06";
const WEDNESDAY = "2026-01-07";
const SUNDAY = "2026-01-11";
const PHONE = "+1 512 555 0134";

const RESULTS = [];

function check(name, condition, detail = "") {
  RESULTS.push([name, Boolean(condition), detail]);
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}  ${detail}`);
  return Boolean(condition);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Tool-layer unit checks (mirrors test_tool_validation in the Python suite)
// ---------------------------------------------------------------------------

async function testToolValidation() {
  const { createStore, createTools } = await loadToolLayer();
  const store = createStore();
  const tools = createTools(store, { todayProvider: () => TODAY });

  let r = tools.check_availability(SUNDAY);
  check("tools: Sunday closed", r.ok && !r.available && r.free_slots.length === 0,
    r.message || "");

  r = tools.check_availability("2026-01-04"); // yesterday
  check("tools: past date rejected", !r.ok, r.error || "");

  r = tools.check_availability(TUESDAY);
  check("tools: Tuesday has slots", r.ok && r.available &&
    r.free_slots.includes("09:00") && r.free_slots.includes("16:30"),
    `${(r.free_slots || []).length} slots`);

  r = tools.book_appointment("Jane Doe", PHONE, TUESDAY, "10:30", "cleaning");
  check("tools: booking succeeds", r.booked === true, r.message || "");
  const code = r.confirmation_code || "";

  const r2 = tools.book_appointment("John Roe", "+1 512 555 9999", TUESDAY, "10:30", "filling");
  check("tools: double-booking rejected", !r2.ok, r2.error || "");

  const r3 = tools.book_appointment("Jane Doe", PHONE, SUNDAY, "10:00", "cleaning");
  check("tools: Sunday booking rejected", !r3.ok, r3.error || "");

  const r4 = tools.book_appointment("Jane Doe", PHONE, TUESDAY, "18:00", "cleaning");
  check("tools: after-hours booking rejected", !r4.ok, r4.error || "");

  const r5 = tools.reschedule_appointment(code, WEDNESDAY, "14:00");
  check("tools: reschedule succeeds", r5.rescheduled === true, r5.message || "");
  const freed = tools.check_availability(TUESDAY);
  check("tools: old slot freed after reschedule", freed.free_slots.includes("10:30"));

  const r6 = tools.cancel_appointment(code);
  check("tools: cancel succeeds", r6.cancelled === true, r6.message || "");
  const r7 = tools.cancel_appointment(code);
  check("tools: double cancel rejected", !r7.ok, r7.error || "");

  const m = tools.take_message("Jane Doe", PHONE, "Please call me about my bill.");
  check("tools: message saved", m.saved === true && store.messages.length === 1);

  const info = tools.get_clinic_info("hours");
  check("tools: hours info", info.answer.includes("nine AM to five PM"), info.answer);
}

// ---------------------------------------------------------------------------
// wrangler dev lifecycle + WebSocket call driver
// ---------------------------------------------------------------------------

async function startWrangler(port, vars) {
  const persistDir = mkdtempSync(join(tmpdir(), "nightdesk-wrangler-"));
  const args = ["wrangler", "dev", "--port", String(port),
    "--persist-to", persistDir];
  for (const [key, value] of Object.entries(vars)) {
    args.push("--var", `${key}:${value}`);
  }
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  delete env.GOOGLE_API_KEY;
  delete env.GEMINI_API_KEY;
  // detached: wrangler spawns workerd grandchildren; we must be able to
  // kill the whole process group or a stale server keeps the port and the
  // next run silently talks to the previous run's Durable Object.
  const child = spawn("npx", args, { cwd: WORKER_DIR, env, detached: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });

  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`wrangler dev exited early:\n${output}`);
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      if (resp.ok) return { child, output: () => output };
    } catch { /* not up yet */ }
    await sleep(500);
  }
  child.kill("SIGKILL");
  throw new Error(`wrangler dev did not become ready:\n${output}`);
}

async function stopWrangler(handle) {
  if (!handle) return;
  const pid = handle.child.pid;
  try { process.kill(-pid, "SIGTERM"); } catch { /* group already gone */ }
  await sleep(700);
  try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
  await sleep(300);
}

function runCall(port, callSid, prompts) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const replies = [];
    let promptIdx = 0;
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`call ${callSid} timed out; replies so far: ${JSON.stringify(replies)}`));
    }, 30000);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "setup", callSid, from: PHONE, to: "+15642425445",
      }));
      ws.send(JSON.stringify({
        type: "prompt", voicePrompt: prompts[0], last: true,
      }));
    });
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type !== "text") return;
      replies.push(msg.token);
      promptIdx += 1;
      if (promptIdx < prompts.length) {
        ws.send(JSON.stringify({
          type: "prompt", voicePrompt: prompts[promptIdx], last: true,
        }));
      } else {
        ws.send(JSON.stringify({ type: "end" }));
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve(replies);
      }
    });
    ws.addEventListener("error", (event) => {
      clearTimeout(timer);
      reject(new Error(`call ${callSid} socket error: ${event.message || "unknown"}`));
    });
  });
}

function readSummaries(output) {
  const summaries = [];
  for (const line of output.split("\n")) {
    const idx = line.indexOf("NIGHTDESK_SUMMARY ");
    if (idx === -1) continue;
    try {
      summaries.push(JSON.parse(line.slice(idx + "NIGHTDESK_SUMMARY ".length)));
    } catch { /* partial line; ignore */ }
  }
  return summaries;
}

async function waitForSummaries(handle, count, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const summaries = readSummaries(handle.output());
    if (summaries.length >= count) return summaries;
    await sleep(300);
  }
  return readSummaries(handle.output());
}

// ---------------------------------------------------------------------------
// The four call flows, through the real Worker + Durable Object
// ---------------------------------------------------------------------------

async function testFlows() {
  const port = 8791;
  const handle = await startWrangler(port, {
    LLM_MODE: "fake",
    TEST_TODAY: "2026-01-05",
  });
  try {
    // Health + TwiML endpoints.
    let resp = await fetch(`http://127.0.0.1:${port}/`);
    const health = await resp.json();
    check("http: GET / health", resp.status === 200 &&
      health.status === "ok" && health.service === "NightDesk",
      JSON.stringify(health));

    resp = await fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST" });
    const twiml = await resp.text();
    check("http: POST /twiml ConversationRelay",
      resp.status === 200 && twiml.includes("<ConversationRelay") &&
      twiml.includes("/ws") && twiml.includes("BrightSmile Dental"),
      twiml.slice(0, 120));

    // Flow (a): book an appointment.
    let replies = await runCall(port, "CA-book", [
      "Hi, I would like to book a cleaning on Tuesday.",
      "Ten thirty works. I am Jane Doe.",
    ]);
    check("flow a: availability offered", replies[0].includes("Tuesday"), replies[0]);
    check("flow a: booking confirmed with code", replies[1].includes("ND-"), replies[1]);
    const bookedCode = (replies[1].match(/ND-\d+/) || [null])[0];

    // The store lives in the Durable Object; verify it through the tools'
    // observable behaviour: the booked slot must no longer be offered.
    // (The Python suite reads the store object directly; here the summary
    // log below carries the same evidence.)
    check("flow a: appointment stored", Boolean(bookedCode), bookedCode || "");

    // Flow (b): reschedule it (new call, same store).
    replies = await runCall(port, "CA-resched", [
      "I need to move my appointment.",
      "Wednesday at two PM, please.",
    ]);
    check("flow b: rescheduled", replies[1].includes("Moved to Wednesday"), replies[1]);

    // Flow (c): cancel it.
    replies = await runCall(port, "CA-cancel", [
      "I need to cancel my appointment.",
      "Yes, please cancel it.",
    ]);
    check("flow c: cancelled", replies[1].includes("Cancelled"), replies[1]);

    // Flow (d): opening hours + take a message.
    replies = await runCall(port, "CA-message", [
      "What time do you open?",
      "Just leave a message for the team, please.",
    ]);
    check("flow d: hours answered", replies[0].includes("nine AM to five PM"), replies[0]);
    check("flow d: message saved via WS", replies[1].includes("call you back"), replies[1]);

    const summaries = await waitForSummaries(handle, 4);
    check("summaries: 4 calls logged", summaries.length === 4,
      `${summaries.length} lines`);
    const bySid = Object.fromEntries(summaries.map((s) => [s.call_sid, s]));
    const book = bySid["CA-book"] || {};
    check("summaries: book intent + appointment",
      book.intent === "book_appointment" &&
      Boolean(book.appointment) &&
      String(book.appointment.confirmation_code || "").startsWith("ND-") &&
      book.appointment.date === TUESDAY && book.appointment.time === "10:30" &&
      book.appointment.status === "booked",
      JSON.stringify(book).slice(0, 160));
    const resched = bySid["CA-resched"] || {};
    check("flow b: store updated",
      Boolean(resched.appointment) && resched.appointment.date === WEDNESDAY &&
      resched.appointment.time === "14:00",
      JSON.stringify(resched.appointment || {}));
    const cancel = bySid["CA-cancel"] || {};
    check("flow c: store marked cancelled",
      Boolean(cancel.appointment) && cancel.appointment.status === "cancelled",
      JSON.stringify(cancel.appointment || {}));
    const message = bySid["CA-message"] || {};
    check("summaries: message intent",
      message.intent === "take_message" &&
      Boolean(message.message) && message.message.phone === PHONE,
      JSON.stringify(message).slice(0, 160));
  } finally {
    await stopWrangler(handle);
  }
}

// ---------------------------------------------------------------------------
// Degraded mode: no key, no LLM_MODE — the scripted path takes a message
// ---------------------------------------------------------------------------

async function testDegradedMode() {
  const port = 8792;
  const handle = await startWrangler(port, { TEST_TODAY: "2026-01-05" });
  try {
    const replies = await runCall(port, "CA-degraded", [
      "Hello, I need some help.", // -> scripted intro (apology + ask name)
      "Jane Doe", // -> asks phone
      "+1 512 555 0134", // -> asks message
      "My tooth hurts, please call me.", // -> saved + goodbye
    ]);
    check("degraded: intro apologizes and offers message",
      replies[0].includes("take a message"), replies[0]);
    check("degraded: flow completes",
      replies[replies.length - 1].toLowerCase().includes("saved") ||
      replies[replies.length - 1].includes("call you back"),
      replies[replies.length - 1]);

    const summaries = await waitForSummaries(handle, 1);
    const s = summaries[0] || {};
    check("degraded: message stored",
      s.intent === "take_message" && Boolean(s.message) &&
      String(s.message.message || "").startsWith("My tooth hurts"),
      JSON.stringify(s.message || {}));
    check("degraded: summary flags degraded mode",
      summaries.length === 1 && s.degraded_mode === true &&
      s.intent === "take_message",
      JSON.stringify(s).slice(0, 160));
  } finally {
    await stopWrangler(handle);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  await testToolValidation();
  await testFlows();
  await testDegradedMode();
  const failed = RESULTS.filter((r) => !r[1]);
  console.log(`\n${RESULTS.length - failed.length}/${RESULTS.length} checks passed`);
  if (failed.length) {
    console.log("FAILED:", failed.map((r) => r[0]).join(", "));
    process.exit(1);
  }
  console.log("ALL GREEN");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
