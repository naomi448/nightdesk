// NightDesk — Cloudflare Workers port of the Python/FastAPI server.
//
// Single self-contained Worker file, no npm runtime dependencies:
//   - fetch handler: GET / and GET /health (health JSON), POST /twiml and
//     POST /incoming-call (ConversationRelay TwiML), GET /ws and /relay
//     (WebSocket upgrade, forwarded to the Durable Object).
//   - NightDeskDO: a Durable Object (SQLite backend) that accepts
//     WebSockets with the hibernation API, keeps per-call session state in
//     the socket attachment, holds the shared appointment store in
//     ctx.storage, speaks the Conversation Relay protocol
//     (setup/prompt/interrupt/dtmf/end), calls the deterministic tools,
//     talks to Gemini over REST with function calling, degrades to a
//     scripted session when the LLM is unavailable, and console.log's the
//     structured JSON call summary at call end.
//
// The tool layer, prompts, scripted session and summary shape are faithful
// ports of tools.py / prompts.py / llm.py / app.py in the parent folder.

// ===========================================================================
// Prompts (copied VERBATIM from prompts.py)
// ===========================================================================

const WELCOME_GREETING =
  "Thank you for calling BrightSmile Dental. We are closed right now, " +
  "but I am NightDesk, the after-hours assistant. I can book, reschedule, " +
  "or cancel an appointment, or take a message for the team. " +
  "How can I help you?";

const SYSTEM_PROMPT = `You are NightDesk, the after-hours voice receptionist for BrightSmile Dental, a dental clinic in Austin. The clinic is closed right now; you answer calls in its place. This conversation happens over a phone call and everything you say is spoken aloud.

Rules you must always follow:
1. Keep every reply short: one to three short sentences. Speak naturally, like a friendly front-desk person.
2. Never use lists, asterisks, emojis, or special characters. Say times in words, for example "ten thirty AM", and dates with the day name, for example "Tuesday, January six".
3. You must NEVER invent appointment availability, prices, or clinic facts. To offer times, first call check_availability for the date the caller wants and only offer slots it returns. Offer at most three slots at a time.
4. To book, you need the caller's full name, phone number, service, date, and time. Before calling book_appointment, read all of them back to the caller and wait for a clear yes.
5. To reschedule or cancel, find the appointment first with lookup_appointment using the caller's phone number, or ask for the confirmation code. Read the appointment back before changing it.
6. After a successful booking, repeat the service, day, time, and the confirmation code slowly.
7. If booking is impossible (clinic closed, day fully booked, or the caller cannot decide), offer to take a message with take_message so the clinic can call back during opening hours.
8. If you do not understand the caller twice in a row, stop guessing: offer to take a message instead.
9. For questions about opening hours, the address, services, or prices, use get_clinic_info. Do not answer from memory.
10. When the caller is done, close politely with a one-line summary of what was arranged, and say goodbye.

Services are: checkup and cleaning, filling, tooth extraction, teeth whitening, emergency visit, and consultation. Appointments are thirty minutes. Dates must be given to tools in ISO format YYYY-MM-DD and times in 24-hour HH:MM format.`;

const DEGRADED_INTRO =
  "I am sorry, I am having a little trouble with my system right now. " +
  "I can still take a message, and the clinic will call you back during " +
  "opening hours. May I have your name, please?";

const DEGRADED_ASK_PHONE = "Thank you. What is the best phone number to call you back?";

const DEGRADED_ASK_MESSAGE = "Got it. What would you like the clinic to know?";

const DEGRADED_DONE =
  "Your message is saved. The BrightSmile Dental team will call you back " +
  "during opening hours. Thank you for calling, and goodbye.";

const DEGRADED_REPROMPT = "Sorry, I did not catch that. Could you say it once more, please?";

// ===========================================================================
// Clinic data + tools (faithful port of tools.py)
// ===========================================================================

const CLINIC_NAME = "BrightSmile Dental";
const CLINIC_CITY = "Austin";
const CLINIC_ADDRESS = "1200 South Lamar Boulevard, Austin, Texas";
const CLINIC_PHONE_DISPLAY = "the number you just called";

// Python weekday() (Mon=0 .. Sun=6) -> [openHour, closeHour] or null.
const WEEKLY_HOURS = {
  0: [9, 17], // Monday
  1: [9, 17], // Tuesday
  2: [9, 17], // Wednesday
  3: [9, 17], // Thursday
  4: [9, 17], // Friday
  5: [9, 13], // Saturday
  6: null, // Sunday closed
};

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
  "Saturday", "Sunday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

const SLOT_MINUTES = 30;

const SERVICES = {
  checkup: { label: "Checkup and cleaning", price_range: "$80 to $120" },
  cleaning: { label: "Checkup and cleaning", price_range: "$80 to $120" },
  filling: { label: "Filling", price_range: "$120 to $250" },
  extraction: { label: "Tooth extraction", price_range: "$150 to $300" },
  whitening: { label: "Teeth whitening", price_range: "$200 to $350" },
  emergency: { label: "Emergency visit", price_range: "$100 to $200" },
  consultation: { label: "Consultation", price_range: "$50" },
};

// --- date helpers -----------------------------------------------------------
// Dates are plain {y, m, d} objects (m is 1-based) to avoid timezone traps.

function dateToObj(date) {
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function todayUTC() {
  return dateToObj(new Date());
}

function parseISODate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3]);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 ||
      probe.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

function isoOf({ y, m, d }) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function weekdayOf({ y, m, d }) {
  // JS getUTCDay(): Sun=0..Sat=6 -> Python weekday(): Mon=0..Sun=6.
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

function compareDates(a, b) {
  return (a.y - b.y) || (a.m - b.m) || (a.d - b.d);
}

function fmtTime({ h, min }) {
  const hour = h % 12 || 12;
  const suffix = h < 12 ? "AM" : "PM";
  if (min === 0) return `${hour} ${suffix}`;
  return `${hour}:${String(min).padStart(2, "0")} ${suffix}`;
}

function fmtTimeStr(hhmm) {
  return fmtTime({ h: Number(hhmm.slice(0, 2)), min: Number(hhmm.slice(3, 5)) });
}

function fmtDate(dateObj) {
  return `${DAY_NAMES[weekdayOf(dateObj)]}, ${MONTH_NAMES[dateObj.m - 1]} ${dateObj.d}, ${dateObj.y}`;
}

function daySlots(dateObj) {
  const hours = WEEKLY_HOURS[weekdayOf(dateObj)];
  if (!hours) return [];
  const slots = [];
  let cursor = hours[0] * 60;
  const end = hours[1] * 60;
  while (cursor + SLOT_MINUTES <= end) {
    slots.push(`${String(Math.floor(cursor / 60)).padStart(2, "0")}:${String(cursor % 60).padStart(2, "0")}`);
    cursor += SLOT_MINUTES;
  }
  return slots;
}

function hoursSentence(dateObj = null) {
  if (dateObj) {
    const hours = WEEKLY_HOURS[weekdayOf(dateObj)];
    if (!hours) return `${CLINIC_NAME} is closed on ${fmtDate(dateObj)}.`;
    return `${CLINIC_NAME} is open on ${fmtDate(dateObj)} from ` +
      `${fmtTime({ h: hours[0], min: 0 })} to ${fmtTime({ h: hours[1], min: 0 })}.`;
  }
  return `${CLINIC_NAME} is open Monday to Friday from nine AM to five PM, ` +
    "Saturday from nine AM to one PM, and closed on Sunday.";
}

// --- store ------------------------------------------------------------------

function createStore() {
  // Confirmation codes: ND-1001, ND-1002, ... (counter starts at 1000).
  return { appointments: {}, messages: [], counter: 1000 };
}

function storeNextCode(store) {
  store.counter += 1;
  return `ND-${store.counter}`;
}

function storeBookedTimes(store, dateObj) {
  const day = isoOf(dateObj);
  const taken = new Set();
  for (const appt of Object.values(store.appointments)) {
    if (appt.date === day && appt.status === "booked") taken.add(appt.time);
  }
  return taken;
}

function storeGet(store, code) {
  return store.appointments[String(code || "").trim().toUpperCase()] || null;
}

function storeFindByPhone(store, phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const matches = [];
  for (const appt of Object.values(store.appointments)) {
    const apptDigits = String(appt.phone).replace(/\D/g, "");
    if (digits && (digits === apptDigits ||
        digits.slice(-10) === apptDigits.slice(-10))) {
      if (appt.status === "booked") matches.push(appt);
    }
  }
  return matches.sort((a, b) =>
    (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
    (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

// --- tool layer ---------------------------------------------------------------

function createTools(store, { record = () => {}, todayProvider = todayUTC } = {}) {
  function parseDate(value) {
    const parsed = parseISODate(value);
    if (!parsed) {
      return [null, `I could not understand the date '${value}'. ` +
        "Please use an ISO date like 2026-01-06."];
    }
    if (compareDates(parsed, todayProvider()) < 0) {
      return [null, `${fmtDate(parsed)} is in the past, so I cannot book then. ` +
        `Today is ${fmtDate(todayProvider())}.`];
    }
    return [parsed, null];
  }

  function parseTime(value) {
    const text = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
    let match = /^(\d{1,2}):(\d{2})$/.exec(text);
    if (match) {
      const h = Number(match[1]), min = Number(match[2]);
      if (h <= 23 && min <= 59) return [{ h, min }, null];
    }
    match = /^(\d{1,2}):(\d{2})(AM|PM)$/.exec(text);
    if (match) {
      let h = Number(match[1]);
      const min = Number(match[2]);
      if (h >= 1 && h <= 12 && min <= 59) {
        if (match[3] === "PM" && h !== 12) h += 12;
        if (match[3] === "AM" && h === 12) h = 0;
        return [{ h, min }, null];
      }
    }
    match = /^(\d{1,2})(AM|PM)$/.exec(text);
    if (match) {
      let h = Number(match[1]);
      if (h >= 1 && h <= 12) {
        if (match[2] === "PM" && h !== 12) h += 12;
        if (match[2] === "AM" && h === 12) h = 0;
        return [{ h, min: 0 }, null];
      }
    }
    return [null, `I could not understand the time '${value}'. Please use a time like 10:30.`];
  }

  function validateSlot(dateObj, hhmm) {
    if (!daySlots(dateObj).includes(hhmm)) {
      const hours = WEEKLY_HOURS[weekdayOf(dateObj)];
      if (!hours) return `${CLINIC_NAME} is closed on ${fmtDate(dateObj)}.`;
      return `${fmtTimeStr(hhmm)} is not an available appointment time on ` +
        `${fmtDate(dateObj)}. We take appointments every thirty minutes ` +
        `from ${fmtTime({ h: hours[0], min: 0 })} to ${fmtTime({ h: hours[1], min: 0 })}.`;
    }
    if (storeBookedTimes(store, dateObj).has(hhmm)) {
      return `${fmtTimeStr(hhmm)} on ${fmtDate(dateObj)} is already booked.`;
    }
    return null;
  }

  function normalizeService(service) {
    const key = String(service || "").trim().toLowerCase();
    for (const known of Object.keys(SERVICES)) {
      if (key.includes(known) || known.includes(key)) {
        return [known, SERVICES[known].label];
      }
    }
    return [key || "checkup", SERVICES.checkup.label];
  }

  return {
    check_availability(date) {
      const [parsed, error] = parseDate(date);
      if (error) return { ok: false, error };
      const slots = daySlots(parsed);
      if (slots.length === 0) {
        return {
          ok: true,
          available: false,
          date: isoOf(parsed),
          message: `${CLINIC_NAME} is closed on ${fmtDate(parsed)}.`,
          free_slots: [],
        };
      }
      const taken = storeBookedTimes(store, parsed);
      const free = slots.filter((s) => !taken.has(s));
      return {
        ok: true,
        available: free.length > 0,
        date: isoOf(parsed),
        date_spoken: fmtDate(parsed),
        free_slots: free,
        free_slots_spoken: free.map(fmtTimeStr),
        message: free.length > 0
          ? `On ${fmtDate(parsed)} we have ${free.length} open slot(s).`
          : `Sorry, ${fmtDate(parsed)} is fully booked.`,
      };
    },

    book_appointment(name, phone, date, time, service) {
      if (!name || !phone) {
        return { ok: false, error: "I need the caller's name and phone number to book." };
      }
      const [parsedDate, dateError] = parseDate(date);
      if (dateError) return { ok: false, error: dateError };
      const [parsedTime, timeError] = parseTime(time);
      if (timeError) return { ok: false, error: timeError };
      const hhmm = `${String(parsedTime.h).padStart(2, "0")}:${String(parsedTime.min).padStart(2, "0")}`;
      const slotError = validateSlot(parsedDate, hhmm);
      if (slotError) return { ok: false, error: slotError };
      const [serviceKey, serviceLabel] = normalizeService(service);
      const code = storeNextCode(store);
      const appt = {
        confirmation_code: code,
        name: String(name).trim(),
        phone: String(phone).trim(),
        date: isoOf(parsedDate),
        time: hhmm,
        service: serviceKey,
        service_label: serviceLabel,
        status: "booked",
      };
      store.appointments[appt.confirmation_code] = appt;
      record({ action: "book_appointment", appointment: { ...appt } });
      return {
        ok: true,
        booked: true,
        confirmation_code: code,
        message: `Booked ${serviceLabel} for ${String(name).trim()} on ` +
          `${fmtDate(parsedDate)} at ${fmtTime(parsedTime)}. ` +
          `Confirmation code ${code}.`,
        appointment: { ...appt },
      };
    },

    lookup_appointment(phone) {
      const matches = storeFindByPhone(store, phone);
      if (matches.length === 0) {
        return {
          ok: true,
          found: false,
          message: "I could not find a booked appointment for that phone number.",
          appointments: [],
        };
      }
      const described = matches.map((appt) => {
        const d = parseISODate(appt.date);
        return {
          ...appt,
          spoken: `${appt.service_label} on ${fmtDate(d)} at ${fmtTimeStr(appt.time)}, ` +
            `confirmation code ${appt.confirmation_code}`,
        };
      });
      return { ok: true, found: true, appointments: described };
    },

    reschedule_appointment(confirmation_code, new_date, new_time) {
      const appt = storeGet(store, confirmation_code);
      if (!appt || appt.status !== "booked") {
        return { ok: false, error: "I could not find a booked appointment with that confirmation code." };
      }
      const [parsedDate, dateError] = parseDate(new_date);
      if (dateError) return { ok: false, error: dateError };
      const [parsedTime, timeError] = parseTime(new_time);
      if (timeError) return { ok: false, error: timeError };
      const hhmm = `${String(parsedTime.h).padStart(2, "0")}:${String(parsedTime.min).padStart(2, "0")}`;
      // Free the old slot before validating so moving within the same day works.
      const old = [appt.date, appt.time];
      appt.status = "held";
      const slotError = validateSlot(parsedDate, hhmm);
      if (slotError) {
        appt.status = "booked";
        return { ok: false, error: slotError };
      }
      appt.date = isoOf(parsedDate);
      appt.time = hhmm;
      appt.status = "booked";
      record({
        action: "reschedule_appointment",
        from: { date: old[0], time: old[1] },
        appointment: { ...appt },
      });
      return {
        ok: true,
        rescheduled: true,
        confirmation_code: appt.confirmation_code,
        message: `Moved to ${fmtDate(parsedDate)} at ${fmtTime(parsedTime)}. ` +
          `Confirmation code ${appt.confirmation_code} stays the same.`,
        appointment: { ...appt },
      };
    },

    cancel_appointment(confirmation_code) {
      const appt = storeGet(store, confirmation_code);
      if (!appt || appt.status !== "booked") {
        return { ok: false, error: "I could not find a booked appointment with that confirmation code." };
      }
      appt.status = "cancelled";
      record({ action: "cancel_appointment", appointment: { ...appt } });
      const d = parseISODate(appt.date);
      return {
        ok: true,
        cancelled: true,
        confirmation_code: appt.confirmation_code,
        message: `Cancelled the ${appt.service_label} appointment on ` +
          `${fmtDate(d)} at ${fmtTimeStr(appt.time)}.`,
      };
    },

    take_message(name, phone, message) {
      if (!name || !phone || !message) {
        return { ok: false, error: "I need a name, a callback number, and the message itself." };
      }
      const ref = `MSG-${String(store.messages.length + 1).padStart(3, "0")}`;
      const entry = {
        ref,
        name: String(name).trim(),
        phone: String(phone).trim(),
        message: String(message).trim(),
      };
      store.messages.push(entry);
      record({ action: "take_message", message: { ...entry } });
      return {
        ok: true,
        saved: true,
        ref,
        message: `Message saved for the ${CLINIC_NAME} team. ` +
          "They will call you back during opening hours.",
      };
    },

    get_clinic_info(topic = "hours") {
      const t = String(topic || "hours").trim().toLowerCase();
      let answer;
      if (["hours", "open", "opening", "when"].includes(t)) {
        answer = hoursSentence();
      } else if (["address", "location", "where"].includes(t)) {
        answer = `${CLINIC_NAME} is at ${CLINIC_ADDRESS}.`;
      } else if (["services", "prices", "price", "cost"].includes(t)) {
        const seen = new Set();
        const parts = [];
        for (const s of Object.values(SERVICES)) {
          if (seen.has(s.label)) continue;
          seen.add(s.label);
          parts.push(`${s.label} costs ${s.price_range}`);
        }
        answer = "Our services: " + parts.join("; ") + ".";
      } else {
        answer = hoursSentence();
      }
      record({ action: "clinic_info", topic: t });
      return { ok: true, answer };
    },
  };
}

// ===========================================================================
// Sessions (port of llm.py): one interface — send(text) -> reply string.
// Session state is kept in a plain JSON-serializable `state` object so it
// can ride in the WebSocket attachment across Durable Object hibernation.
// ===========================================================================

class LLMUnavailable extends Error {}

const DEFAULT_PRIMARY_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash";
const MAX_OUTPUT_TOKENS = 300; // spoken answers must stay short
const MAX_TOOL_ROUNDS = 8;

function apiKeyFromEnv(env) {
  return env.GOOGLE_API_KEY || env.GEMINI_API_KEY || null;
}

function primaryModel(env) {
  return env.GEMINI_MODEL || DEFAULT_PRIMARY_MODEL;
}

function fallbackModel(env) {
  const value = env.GEMINI_FALLBACK_MODEL;
  if (value === undefined) return DEFAULT_FALLBACK_MODEL;
  return value || null;
}

// --- ScriptedSession: deterministic no-LLM path (port of llm.py) ------------

function newScriptedState() {
  return { kind: "scripted", stage: "name", name: null, phone: null, started: false };
}

function scriptedCurrentQuestion(state) {
  return {
    name: "May I have your name, please?",
    phone: DEGRADED_ASK_PHONE,
    message: DEGRADED_ASK_MESSAGE,
    done: "",
  }[state.stage];
}

function scriptedIntro(state) {
  state.started = true;
  return DEGRADED_INTRO;
}

function scriptedSend(state, tools, text) {
  text = String(text || "").trim();
  const lowered = text.toLowerCase();
  // A hours question is answered in any state without losing our place.
  if (lowered.includes("hour") || lowered.includes("open") || lowered.includes("close")) {
    return hoursSentence() + " " + scriptedCurrentQuestion(state);
  }
  if (!state.started) {
    // First turn of a degraded call: apologize and open the
    // message-taking flow; the caller's words are not consumed.
    return scriptedIntro(state);
  }
  if (!text) return DEGRADED_REPROMPT;
  if (state.stage === "name") {
    state.name = text;
    state.stage = "phone";
    return DEGRADED_ASK_PHONE;
  }
  if (state.stage === "phone") {
    const digits = text.replace(/\D/g, "");
    if (digits.length < 7) {
      return "Sorry, I need a phone number with at least seven digits. " + DEGRADED_ASK_PHONE;
    }
    state.phone = text;
    state.stage = "message";
    return DEGRADED_ASK_MESSAGE;
  }
  if (state.stage === "message") {
    const result = tools.take_message(state.name || "Caller", state.phone || "", text);
    state.stage = "done";
    if (result.saved) return DEGRADED_DONE;
    return "I am sorry, I could not save that message. " +
      "Please try calling again during opening hours. Goodbye.";
  }
  return "Thank you for calling BrightSmile Dental. Goodbye.";
}

// --- FakeSession: rule-based stand-in for Gemini, used by the offline ------
// test suite (LLM_MODE=fake). Mirrors the role of tests/simulate_flows.py's
// FakeLLM: it drives the same tools Gemini would call, driven by the
// caller's words instead of injected step functions.

const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const WORD_MINUTES = {
  oh: 0, zero: 0, five: 5, ten: 10, fifteen: 15, twenty: 20,
  thirty: 30, forty: 40, fortyfive: 45, fifty: 50,
};

function newFakeState() {
  return { kind: "fake", memory: {} };
}

function fakeFindDay(text, todayProvider) {
  const lowered = text.toLowerCase();
  for (let i = 0; i < DAY_NAMES.length; i++) {
    if (lowered.includes(DAY_NAMES[i].toLowerCase())) {
      const today = todayProvider();
      let delta = (i - weekdayOf(today) + 7) % 7;
      const base = new Date(Date.UTC(today.y, today.m - 1, today.d + delta));
      return dateToObj(base);
    }
  }
  return null;
}

function fakeFindTime(text) {
  const digitMatch = /(\d{1,2}):(\d{2})/.exec(text);
  if (digitMatch) {
    return `${digitMatch[1].padStart(2, "0")}:${digitMatch[2]}`;
  }
  const lowered = text.toLowerCase().replace(/[^a-z ]/g, " ");
  const isPM = /\bpm\b/.test(lowered);
  const isAM = /\bam\b/.test(lowered);
  const tokens = lowered.split(/\s+/).filter(Boolean);
  let hour = null, minute = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (hour === null && WORD_NUMBERS[tokens[i]] !== undefined) {
      hour = WORD_NUMBERS[tokens[i]];
      const next = tokens[i + 1];
      if (next && WORD_MINUTES[next] !== undefined) minute = WORD_MINUTES[next];
      break;
    }
  }
  if (hour === null) return null;
  if (isPM && hour !== 12) hour += 12;
  if (isAM && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function fakeFindService(text) {
  const lowered = text.toLowerCase();
  for (const known of Object.keys(SERVICES)) {
    if (lowered.includes(known)) return known;
  }
  return "checkup";
}

function fakeSend(state, tools, text, callerPhone, todayProvider) {
  const mem = state.memory;
  const raw = String(text || "").trim();
  const lowered = raw.toLowerCase();

  if (mem.pendingCancel) {
    mem.pendingCancel = false;
    const r = tools.cancel_appointment(mem.code);
    return r.message || r.error;
  }
  if (mem.pendingReschedule) {
    const day = fakeFindDay(raw, todayProvider) || todayProvider();
    const time = fakeFindTime(raw);
    mem.pendingReschedule = false;
    const r = tools.reschedule_appointment(mem.code, isoOf(day), time);
    return "Done. " + (r.message || r.error);
  }
  if (lowered.includes("cancel")) {
    const r = tools.lookup_appointment(callerPhone);
    if (r.found) {
      mem.code = r.appointments[0].confirmation_code;
      mem.pendingCancel = true;
      return `I found: ${r.appointments[0].spoken}. Shall I cancel it?`;
    }
    return r.message;
  }
  if (lowered.includes("move") || lowered.includes("reschedule")) {
    const r = tools.lookup_appointment(callerPhone);
    if (r.found) {
      mem.code = r.appointments[0].confirmation_code;
      mem.pendingReschedule = true;
      return `I found your appointment: ${r.appointments[0].spoken}.`;
    }
    return r.message;
  }
  if (lowered.includes("book")) {
    const day = fakeFindDay(raw, todayProvider);
    mem.bookDate = day ? isoOf(day) : null;
    mem.bookService = fakeFindService(raw);
    const r = tools.check_availability(mem.bookDate);
    const offered = (r.free_slots_spoken || []).slice(0, 3).join(", ");
    const dayName = day ? DAY_NAMES[weekdayOf(day)] : "";
    return `On ${dayName} I have ${offered}. Which works for you?`;
  }
  if (mem.bookDate) {
    const time = fakeFindTime(raw);
    const nameMatch = /i am ([a-zA-Z ]+?)\.?$/i.exec(raw);
    const name = nameMatch ? nameMatch[1].trim() : "Caller";
    const r = tools.book_appointment(name, callerPhone, mem.bookDate, time,
      mem.bookService || "checkup");
    mem.bookDate = null;
    return r.message || r.error;
  }
  if (lowered.includes("open") || lowered.includes("hour")) {
    return tools.get_clinic_info("hours").answer;
  }
  if (lowered.includes("message")) {
    const r = tools.take_message(mem.name || "Caller", callerPhone,
      "Please call me about rescheduling my son's visit.");
    return r.message || r.error;
  }
  return "Thank you for calling BrightSmile Dental. Goodbye.";
}

// --- GeminiSession: Gemini over the v1beta REST API with function calling --

const FUNCTION_DECLARATIONS = [
  {
    name: "check_availability",
    description: "Check which appointment slots are free on a date.",
    parameters: {
      type: "OBJECT",
      properties: {
        date: { type: "STRING", description: "ISO date to check, format YYYY-MM-DD." },
      },
      required: ["date"],
    },
  },
  {
    name: "book_appointment",
    description: "Book an appointment after the caller confirms the details.",
    parameters: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "Caller's full name." },
        phone: { type: "STRING", description: "Caller's phone number." },
        date: { type: "STRING", description: "ISO date, format YYYY-MM-DD." },
        time: { type: "STRING", description: "Start time, 24h format HH:MM." },
        service: { type: "STRING", description: "Service requested, e.g. cleaning, filling, whitening." },
      },
      required: ["name", "phone", "date", "time", "service"],
    },
  },
  {
    name: "lookup_appointment",
    description: "Find existing booked appointments for a caller's phone number.",
    parameters: {
      type: "OBJECT",
      properties: {
        phone: { type: "STRING", description: "The phone number the caller booked with." },
      },
      required: ["phone"],
    },
  },
  {
    name: "reschedule_appointment",
    description: "Move an existing appointment to a new date and time.",
    parameters: {
      type: "OBJECT",
      properties: {
        confirmation_code: { type: "STRING", description: "Code from the original booking, e.g. ND-1001." },
        new_date: { type: "STRING", description: "ISO date, format YYYY-MM-DD." },
        new_time: { type: "STRING", description: "Start time, 24h format HH:MM." },
      },
      required: ["confirmation_code", "new_date", "new_time"],
    },
  },
  {
    name: "cancel_appointment",
    description: "Cancel an existing appointment.",
    parameters: {
      type: "OBJECT",
      properties: {
        confirmation_code: { type: "STRING", description: "Code from the original booking, e.g. ND-1001." },
      },
      required: ["confirmation_code"],
    },
  },
  {
    name: "take_message",
    description: "Leave a message for the clinic owner.",
    parameters: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", description: "Caller's full name." },
        phone: { type: "STRING", description: "Number the clinic should call back." },
        message: { type: "STRING", description: "What the caller wants the clinic to know." },
      },
      required: ["name", "phone", "message"],
    },
  },
  {
    name: "get_clinic_info",
    description: "Answer basic questions about the clinic.",
    parameters: {
      type: "OBJECT",
      properties: {
        topic: { type: "STRING", description: "One of: hours, address, services, prices." },
      },
      required: [],
    },
  },
];

function newGeminiState(env) {
  return {
    kind: "gemini",
    model: primaryModel(env),
    fellBack: false,
    history: [],
  };
}

function callTool(tools, name, args) {
  const fn = tools[name];
  if (!fn) return { ok: false, error: `Unknown tool ${name}.` };
  switch (name) {
    case "check_availability": return fn(args.date);
    case "book_appointment": return fn(args.name, args.phone, args.date, args.time, args.service);
    case "lookup_appointment": return fn(args.phone);
    case "reschedule_appointment": return fn(args.confirmation_code, args.new_date, args.new_time);
    case "cancel_appointment": return fn(args.confirmation_code);
    case "take_message": return fn(args.name, args.phone, args.message);
    case "get_clinic_info": return fn(args.topic || "hours");
    default: return { ok: false, error: `Unknown tool ${name}.` };
  }
}

async function geminiGenerate(state, tools, env, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${state.model}:generateContent`;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: state.history,
        tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
      }),
    });
    if (!response.ok) {
      throw new LLMUnavailable(`Gemini HTTP ${response.status}`);
    }
    const data = await response.json();
    const candidate = (data.candidates || [])[0];
    const content = candidate && candidate.content;
    if (!content || !Array.isArray(content.parts)) {
      return DEGRADED_REPROMPT;
    }
    state.history.push(content);
    const calls = content.parts.filter((p) => p.functionCall);
    if (calls.length === 0) {
      const text = content.parts.filter((p) => p.text).map((p) => p.text).join("").trim();
      return text || DEGRADED_REPROMPT;
    }
    const responses = calls.map((p) => {
      const result = callTool(tools, p.functionCall.name, p.functionCall.args || {});
      return { functionResponse: { name: p.functionCall.name, response: { result } } };
    });
    state.history.push({ role: "user", parts: responses });
  }
  return DEGRADED_REPROMPT;
}

async function geminiSend(state, tools, env, text) {
  const apiKey = apiKeyFromEnv(env);
  state.history.push({ role: "user", parts: [{ text }] });
  try {
    return await geminiGenerate(state, tools, env, apiKey);
  } catch (exc) {
    // One capped retry on the fallback model, then give up so the WS
    // handler can switch this call to the scripted path. Mirrors llm.py:
    // the fallback starts a fresh chat and resends the same text.
    const fb = fallbackModel(env);
    if (fb && !state.fellBack && fb !== state.model) {
      state.fellBack = true;
      state.model = fb;
      state.history = [{ role: "user", parts: [{ text }] }];
      try {
        return await geminiGenerate(state, tools, env, apiKey);
      } catch (exc2) {
        throw new LLMUnavailable(String(exc2));
      }
    }
    throw new LLMUnavailable(String(exc));
  }
}

// --- session selection (port of llm.make_session) ----------------------------

function makeSessionState(env) {
  const mode = (env.LLM_MODE || "").toLowerCase();
  if (mode === "fake") return newFakeState();
  if (mode === "scripted") return newScriptedState();
  if (apiKeyFromEnv(env)) return newGeminiState(env);
  return newScriptedState();
}

function sessionDegraded(state) {
  return state.kind === "scripted";
}

async function sessionSend(state, tools, env, text, callerPhone, todayProvider) {
  if (state.kind === "gemini") return geminiSend(state, tools, env, text);
  if (state.kind === "fake") return fakeSend(state, tools, text, callerPhone, todayProvider);
  return scriptedSend(state, tools, text);
}

function sessionIntro(state) {
  if (state.kind === "scripted") return scriptedIntro(state);
  return DEGRADED_INTRO;
}

// ===========================================================================
// Call summary (port of app.CallContext.build_summary)
// ===========================================================================

const SERVICE_NAME = "NightDesk";
const SUMMARY_LOG_PREFIX = "NIGHTDESK_SUMMARY ";

function buildSummary(call) {
  const intents = [];
  let appointment = null;
  let message = null;
  for (const action of call.actions) {
    const name = action.action;
    if (name && !intents.includes(name)) intents.push(name);
    if (name === "book_appointment" || name === "reschedule_appointment") {
      appointment = action.appointment;
    } else if (name === "cancel_appointment") {
      appointment = action.appointment;
    } else if (name === "take_message") {
      message = action.message;
    }
  }
  return {
    call_sid: call.callSid,
    caller: call.caller,
    called: call.called,
    started_at: call.startedAt,
    ended_at: new Date().toISOString(),
    degraded_mode: call.session ? sessionDegraded(call.session) : false,
    intents,
    intent: intents.length ? intents[intents.length - 1] : "unknown",
    actions: call.actions,
    appointment: appointment ?? null,
    message: message ?? null,
  };
}

// ===========================================================================
// TwiML (port of app.twiml)
// ===========================================================================

function quoteAttr(value) {
  return '"' + String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;") + '"';
}

function twimlXml(host) {
  const wsUrl = `wss://${host}/ws`;
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    "<Response><Connect>" +
    `<ConversationRelay url=${quoteAttr(wsUrl)} ` +
    `welcomeGreeting=${quoteAttr(WELCOME_GREETING)} />` +
    "</Connect></Response>";
}

function healthJson() {
  return new Response(JSON.stringify({ status: "ok", service: SERVICE_NAME }), {
    headers: { "Content-Type": "application/json" },
  });
}

// ===========================================================================
// Durable Object: one instance ("clinic") holds the shared appointment
// store in ctx.storage and serves every call's WebSocket. Per-call session
// state lives in the WebSocket attachment (survives hibernation); a live
// sessions map mirrors it while the object is awake.
// ===========================================================================

export class NightDeskDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Map(); // WebSocket -> call descriptor
    this.store = createStore();
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get("store");
      if (saved) this.store = saved;
    });
  }

  todayProvider() {
    if (this.env.TEST_TODAY) {
      const fixed = parseISODate(this.env.TEST_TODAY);
      if (fixed) return () => fixed;
    }
    return todayUTC;
  }

  async persistStore() {
    await this.ctx.storage.put("store", this.store);
  }

  async fetch(request) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ call: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  callFor(ws) {
    let call = this.sessions.get(ws);
    if (call) return call;
    const attachment = ws.deserializeAttachment() || {};
    call = attachment.call || null;
    if (call) this.sessions.set(ws, call);
    return call;
  }

  saveCall(ws, call) {
    this.sessions.set(ws, call);
    ws.serializeAttachment({ call });
  }

  toolsFor(call) {
    return createTools(this.store, {
      record: (action) => { call.actions.push(action); },
      todayProvider: this.todayProvider(),
    });
  }

  finishCall(ws, call) {
    if (!call || call.summaryWritten) return;
    call.summaryWritten = true;
    this.saveCall(ws, call);
    // The structured JSON summary line (same fields as the Python JSONL
    // summary) — visible in `wrangler tail` / the Cloudflare dashboard.
    console.log(SUMMARY_LOG_PREFIX + JSON.stringify(buildSummary(call)));
  }

  async webSocketMessage(ws, raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return; // unparseable frames are ignored, like the Python handler
    }
    const mtype = message.type;

    if (mtype === "setup") {
      const call = {
        callSid: message.callSid || "unknown",
        caller: message.from || "",
        called: message.to || "",
        startedAt: new Date().toISOString(),
        actions: [],
        summaryWritten: false,
        session: makeSessionState(this.env),
      };
      this.saveCall(ws, call);
      return;
    }

    const call = this.callFor(ws);
    if (!call) return;

    if (mtype === "prompt") {
      if (!call.session) return;
      const tools = this.toolsFor(call);
      let reply;
      try {
        reply = await sessionSend(call.session, tools, this.env,
          message.voicePrompt || "", call.caller, this.todayProvider());
      } catch {
        // Mid-call LLM failure: switch this call to the scripted path
        // instead of going silent (mirrors app.py).
        call.session = newScriptedState();
        reply = sessionIntro(call.session);
      }
      this.saveCall(ws, call);
      await this.persistStore();
      if (reply) {
        ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
      }
      return;
    }

    if (mtype === "interrupt") {
      call.actions.push({
        action: "interrupt",
        utterance: message.utteranceUntilInterrupt || "",
      });
      this.saveCall(ws, call);
      return;
    }

    if (mtype === "dtmf") {
      call.actions.push({ action: "dtmf", digit: message.digit || "" });
      this.saveCall(ws, call);
      return;
    }

    if (mtype === "end") {
      this.finishCall(ws, call);
    }
  }

  async webSocketClose(ws) {
    const call = this.callFor(ws);
    if (call) this.finishCall(ws, call);
    this.sessions.delete(ws);
  }

  async webSocketError(ws) {
    const call = this.callFor(ws);
    if (call) this.finishCall(ws, call);
    this.sessions.delete(ws);
  }
}

// ===========================================================================
// Worker fetch handler (port of the FastAPI routes)
// ===========================================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return healthJson();
    }

    if ((request.method === "POST" || request.method === "GET") && path === "/twiml") {
      return new Response(twimlXml(url.host), {
        headers: { "Content-Type": "text/xml" },
      });
    }
    if (request.method === "POST" && path === "/incoming-call") {
      return new Response(twimlXml(url.host), {
        headers: { "Content-Type": "text/xml" },
      });
    }

    if (path === "/ws" || path === "/relay") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }
      const id = env.NIGHTDESK.idFromName("clinic");
      const stub = env.NIGHTDESK.get(id);
      return stub.fetch(request);
    }

    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  },
};

// NOTE for the offline Node test suite (tests/simulate_flows.mjs): workerd
// rejects module exports that are not the default handler or a Durable
// Object class, so this file deliberately exports only `default` and
// `NightDeskDO`. The test loads this source with the export markers
// rewritten and pulls createStore/createTools out of the evaluated module.
