// Free lunches on the website: uclaminyan.com/lunch/
//
// Without a ticket in the link, people type the phone number they use for WhatsApp and press
// "Get my free lunch". The page asks at /lunchRequests/{random id} = { at, phone }; the WhatsApp
// bot's server checks that number's minyanim, uses up a lunch and answers with a ticket, the
// same as messaging the bot "lunch". There's no text-message code: we trust people to type
// their own number. The number is remembered on the phone, so next time it's one tap.
//
// With one (uclaminyan.com/lunch/#<ticket>) it shows the ticket. Staff at OKT check two things:
// it says today, and the clock is ticking (a screenshot doesn't move). It stops being valid 20
// minutes after it was asked for.
import "./lunch.css";
import { get, ref, set, onValue } from "firebase/database";
import { db } from "../shared/firebase.js";

const TZ = "America/Los_Angeles";
const box = document.getElementById("ticket");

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

// ── Asking for a lunch ──

const SAVED = "jlic-lunch-phone";
const savedPhone = () => { try { return localStorage.getItem(SAVED) || ""; } catch { return ""; } };
const remember = (p) => { try { localStorage.setItem(SAVED, p); } catch { /* private window */ } };

// Any way someone types it, as +1XXXXXXXXXX (or +country… for longer numbers).
function cleanPhone(v) {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d[0] === "1") return "+" + d;
  return d.length > 11 && d.length <= 15 ? "+" + d : "";
}

function askPhone(error = "", note = "") {
  const saved = savedPhone();
  show("form", `
    <p class="where">OKT · JLIC UCLA</p>
    <h1 class="small">Free lunch</h1>
    <p class="detail">Every 3 minyanim earns a free lunch at OKT. Enter the phone number you use for WhatsApp.</p>
    ${note ? `<p class="note">${esc(note)}</p>` : ""}
    <form id="f" class="ask" novalidate>
      <label for="phone">Phone number</label>
      <input id="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(310) 555-0123" value="${esc(prettyPhone(saved))}" required />
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
      <button class="btn" type="submit">Get my free lunch</button>
    </form>`);
  const input = document.getElementById("phone");
  if (!saved) input.focus();
  document.getElementById("f").onsubmit = (e) => {
    e.preventDefault();
    const phone = cleanPhone(input.value);
    if (!phone) return askPhone("Enter your 10-digit phone number.");
    claim(phone);
  };
}

function claim(phone) {
  message("loading", "Getting your lunch…", "This takes a few seconds.");
  const id = Array.from(crypto.getRandomValues(new Uint8Array(15)), (b) => b.toString(16).padStart(2, "0")).join("");
  const at = Date.now();
  let stop = () => {};
  const giveUp = setTimeout(() => { stop(); askPhone("", "The lunch service isn't answering right now. Try again in a minute."); }, 30_000);
  set(ref(db, `lunchRequests/${id}`), { at, phone })
    .then(() => {
      stop = onValue(ref(db, `lunchRequests/${id}/result`), (snap) => {
        const r = snap.val();
        if (!r) return;
        clearTimeout(giveUp);
        stop();
        remember(phone);
        if (r.ticket) location.hash = r.ticket;
        else askPhone("", r.message || "No free lunch right now.");
      });
    })
    .catch(() => { clearTimeout(giveUp); askPhone("", "Couldn't ask for a lunch. Check your connection and try again."); });
}

// ── Which screen ──

function route() {
  const token = location.hash.replace(/^#/, "").trim();
  if (token) return showTicket(token);
  askPhone();
}

route();
window.addEventListener("hashchange", route);
