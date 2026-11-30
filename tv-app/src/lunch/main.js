// Free lunches on the website: uclaminyan.com/lunch/
//
// Without a ticket in the link, people sign in with their phone number (Google texts a code)
// and press "Get my free lunch". The page asks for one at /lunchRequests/{their account}; the
// WhatsApp bot's server checks their minyanim, uses up a lunch and answers with a ticket, the
// same as messaging the bot "lunch". The number counts as theirs because Google checked it.
//
// With one (uclaminyan.com/lunch/#<ticket>) it shows the ticket. Staff at OKT check two things:
// it says today, and the clock is ticking (a screenshot doesn't move). It stops being valid 20
// minutes after it was asked for.
import "./lunch.css";
import { get, ref, set, onValue } from "firebase/database";
import { getAuth, onAuthStateChanged, signOut } from "firebase/auth";
import { app, db } from "../shared/firebase.js";
import { sendCode, cleanPhone, friendlyError } from "../app/account.js";
import { buildLog, buildStats, lunchBoard, PER_LUNCH } from "../shared/tally.js";
import { localInfo } from "../shared/schedule.js";

const TZ = "America/Los_Angeles";
const box = document.getElementById("ticket");
const auth = getAuth(app);

const fmt = (ms, opts) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts }).format(new Date(ms));
const dayOf = (ms) => fmt(ms, { year: "numeric", month: "2-digit", day: "2-digit" });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const prettyPhone = (p) => String(p || "").replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");

let clock = null;
function show(kind, html) {
  clearInterval(clock);
  box.className = `ticket ${kind}`;
  box.innerHTML = html;
}
const message = (kind, title, detail = "", extra = "") =>
  show(kind, `<p class="state">${esc(title)}</p>${detail ? `<p class="detail">${esc(detail)}</p>` : ""}${extra}`);

// ── A ticket ──

async function showTicket(token) {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(token)) return message("bad", "This link isn't a lunch ticket.", "", `<a class="btn ghost" href="./">Get a free lunch</a>`);
  let t;
  try {
    t = (await get(ref(db, `meals/${token}`))).val();
  } catch {
    return message("bad", "Couldn't load the ticket.", "Check your connection and reload.");
  }
  if (!t) return message("bad", "Ticket not found.", "", `<a class="btn ghost" href="./">Get a free lunch</a>`);

  show("live", `
    <div class="band" aria-hidden="true"></div>
    <p class="where">OKT · JLIC UCLA</p>
    <h1>Free lunch</h1>
    <p class="name">${esc(t.short || t.name || "Guest")}</p>
    <p class="date">${esc(fmt(t.at, { weekday: "long", month: "long", day: "numeric" }))}</p>
    <div class="clock" aria-label="Current time"><span id="hm"></span><span id="sec"></span><span id="ap"></span></div>
    <p class="until" id="until"></p>
    <p class="foot">${t.left > 0 ? `${t.left} more free ${t.left === 1 ? "lunch" : "lunches"} after this one` : "Thanks for coming to minyan!"}</p>`);

  const tick = () => {
    const now = Date.now();
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
    document.getElementById("hm").textContent = `${p.hour}:${p.minute}`;
    document.getElementById("sec").textContent = `:${p.second}`;
    document.getElementById("ap").textContent = p.dayPeriod;
    const left = t.expires - now;
    const expired = left <= 0 || dayOf(now) !== dayOf(t.at);
    box.classList.toggle("expired", expired);
    document.getElementById("until").textContent = expired
      ? `Expired at ${fmt(t.expires, { hour: "numeric", minute: "2-digit" })}`
      : `Valid for ${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, "0")} more`;
  };
  tick();
  clock = setInterval(tick, 250);
}

// ── Signing in with a phone number ──

function askPhone(error = "") {
  show("form", `
    <p class="where">OKT · JLIC UCLA</p>
    <h1 class="small">Free lunch</h1>
    <p class="detail">Every 3 minyanim earns a free lunch at OKT. Sign in with the phone number you use for WhatsApp.</p>
    <form id="f" class="ask" novalidate>
      <label for="phone">Phone number</label>
      <input id="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(310) 555-0123" required />
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
      <button class="btn" type="submit">Text me a code</button>
    </form>`);
  const input = document.getElementById("phone");
  input.focus();
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const phone = cleanPhone(input.value);
    if (!phone) return askPhone("Enter your 10-digit phone number.");
    e.submitter.disabled = true;
    e.submitter.textContent = "Sending…";
    try {
      askCode(phone, await sendCode(phone));
    } catch (err) {
      askPhone(friendlyError(err));
    }
  };
}

const RESEND_AFTER = 15;

function askCode(phone, confirmation, error = "", note = "", sentAt = Date.now()) {
  show("form", `
    <p class="where">OKT · JLIC UCLA</p>
    <h1 class="small">Check your texts</h1>
    <p class="detail">We sent a 6-digit code to ${esc(prettyPhone(phone))}. It can take a few seconds.</p>
    ${note ? `<p class="note">${esc(note)}</p>` : ""}
    <form id="f" class="ask" novalidate>
      <label for="code">Code</label>
      <input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" required />
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
      <button class="btn" type="submit">Sign in</button>
      <button class="btn ghost" type="button" id="resend" disabled></button>
      <button class="btn ghost" type="button" id="back">Use a different number</button>
    </form>`);
  const input = document.getElementById("code");
  input.focus();
  document.getElementById("back").onclick = () => askPhone();

  // "Resend code" unlocks 15 seconds after the last code was sent.
  const resend = document.getElementById("resend");
  const countdown = () => {
    const wait = RESEND_AFTER - Math.floor((Date.now() - sentAt) / 1000);
    resend.disabled = wait > 0;
    resend.textContent = wait > 0 ? `Resend code in ${wait}s` : "Resend code";
  };
  countdown();
  clock = setInterval(countdown, 250);
  resend.onclick = async () => {
    clearInterval(clock);
    resend.disabled = true;
    resend.textContent = "Sending…";
    try {
      askCode(phone, await sendCode(phone), "", "We sent a new code. Use the newest one.");
    } catch (err) {
      askCode(phone, confirmation, friendlyError(err), "", Date.now());
    }
  };
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    e.submitter.disabled = true;
    e.submitter.textContent = "Checking…";
    try {
      await confirmation.confirm(input.value.replace(/\D/g, ""));
      // onAuthStateChanged takes it from here.
    } catch (err) {
      askCode(phone, confirmation, friendlyError(err));
    }
  };
}

// ── Asking for a lunch ──

// This person's lunches, counted the same way as the TV and the bot. Their minyanim can be
// under their WhatsApp number (how the bot records votes) and their site account.
async function myLunches(user) {
  const digits = String(user.phoneNumber || "").replace(/\D/g, "");
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(digits))), (b) => b.toString(16).padStart(2, "0")).join("");
  const keys = new Set([`wa_${hash.slice(0, 16)}`, user.uid]);
  const [minyanim, signups, attendance, lunches] = await Promise.all(
    ["tv/minyanim", "signups", "attendance", "lunches"].map(async (p) => (await get(ref(db, p))).val()),
  );
  const today = localInfo(Date.now(), TZ).dateKey;
  const list = Array.isArray(minyanim) ? minyanim.filter(Boolean) : Object.values(minyanim || {});
  const log = buildLog({ minyanim: list }, signups || {}, attendance || {}, today);
  const rows = lunchBoard(buildStats(log, today).board, lunches || {}).filter((r) => keys.has(r.key));
  const count = rows.reduce((n, r) => n + r.count, 0);
  const free = rows.reduce((n, r) => n + r.free, 0);
  const counted = rows.filter((r) => r.count > 0);
  const toNext = counted.length ? Math.min(...counted.map((r) => r.toNext)) : PER_LUNCH;
  return { count, free, toNext };
}

function ready(user, note = "") {
  show("form", `
    <p class="where">OKT · JLIC UCLA</p>
    <h1 class="small">Free lunch</h1>
    <p class="detail">Signed in as ${esc(prettyPhone(user.phoneNumber))}.</p>
    <div class="mine" id="mine" aria-live="polite"><p class="mine-wait">Counting your minyanim…</p></div>
    ${note ? `<p class="note">${esc(note)}</p>` : ""}
    <button class="btn" id="go">Get my free lunch</button>
    <button class="btn ghost" id="out">Sign out</button>`);
  document.getElementById("out").onclick = () => signOut(auth);
  document.getElementById("go").onclick = () => claim(user);

  myLunches(user)
    .then(({ count, free, toNext }) => {
      const el = document.getElementById("mine");
      if (!el) return; // moved on to another screen
      el.innerHTML = `
        <div class="mine-num"><span class="big">${free}</span><span>free ${free === 1 ? "lunch" : "lunches"}</span></div>
        <div class="mine-num"><span class="big">${toNext}</span><span>more ${toNext === 1 ? "minyan" : "minyanim"} to your next lunch</span></div>
        <p class="mine-foot">You've been to ${count} ${count === 1 ? "minyan" : "minyanim"}.</p>`;
    })
    .catch(() => {
      const el = document.getElementById("mine");
      if (el) el.innerHTML = "";
    });
}

function claim(user) {
  message("loading", "Getting your lunch…", "This takes a few seconds.");
  const at = Date.now();
  const req = ref(db, `lunchRequests/${user.uid}`);
  let stop = () => {};
  const giveUp = setTimeout(() => { stop(); ready(user, "The lunch service isn't answering right now. Try again in a minute."); }, 30_000);
  set(req, { at })
    .then(() => {
      stop = onValue(ref(db, `lunchRequests/${user.uid}/result`), (snap) => {
        const r = snap.val();
        if (!r || r.for !== at) return;
        clearTimeout(giveUp);
        stop();
        if (r.ticket) location.hash = r.ticket;
        else ready(user, r.message || "No free lunch right now.");
      });
    })
    .catch(() => { clearTimeout(giveUp); ready(user, "Couldn't ask for a lunch. Check your connection and try again."); });
}

// ── Which screen ──

function route() {
  const token = location.hash.replace(/^#/, "").trim();
  if (token) return showTicket(token);
  const user = auth.currentUser;
  if (user?.phoneNumber) return ready(user);
  if (user) return message("bad", "This account doesn't have a phone number.", "Sign out and sign in with your phone number.", `<button class="btn ghost" id="out">Sign out</button>`), (document.getElementById("out").onclick = () => signOut(auth));
  askPhone();
}

let started = false;
onAuthStateChanged(auth, () => { started = true; route(); });
window.addEventListener("hashchange", () => started && route());
