// Reads minyan polls in the WhatsApp group and adds each vote to the sign-ups, live,
// so the site, dashboard and TV count WhatsApp and the site together.
//
// Also answers "lunch" in a direct message with a free-lunch ticket (lunch.js).
//
// It is a linked device on its own WhatsApp number (like WhatsApp Web). Link it from the
// dashboard (Minyan → WhatsApp), which shows the code. Everything else is in README.md.
import { createHash } from "node:crypto";
// firebase-admin 13+ only has the per-service imports (admin.database() is gone).
import { initializeApp, cert } from "firebase-admin/app";
import { getDatabase, ServerValue } from "firebase-admin/database";
import { getAuth } from "firebase-admin/auth";
import pino from "pino";
import makeWASocket, {
  Browsers, DisconnectReason, decryptPollVote, fetchLatestBaileysVersion, fetchLatestWaWebVersion,
  isJidGroup, isLidUser, isPnUser, jidNormalizedUser, normalizeMessageContent,
} from "@whiskeysockets/baileys";
import { useDbAuthState } from "./auth.js";
import { asList, choiceOf, kindName, minyanOf, readPoll } from "./match.js";
import { asksForLunch, claimAny, lunchReply } from "./lunch.js";
import { gapBetweenReplies, lingerDelay, readDelay, thinkDelay, typingPlan } from "./human.js";
import { hasToken, lockActive } from "./safety.js";
import { watchWebLunches } from "./web-lunch.js";

const GROUP = (process.env.WA_GROUP || "minyan").toLowerCase();
const PHONE = (process.env.WA_PHONE || "").replace(/\D/g, "");
const DAY = 86_400_000;

// For a test on one computer: with FIREBASE_DATABASE_EMULATOR_HOST set (e.g. 127.0.0.1:9000)
// it talks to the local database emulator instead, and needs no key.
const EMULATOR = !!process.env.FIREBASE_DATABASE_EMULATOR_HOST;
initializeApp({
  ...(EMULATOR ? { projectId: "jlic-ucla-tv" } : { credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}")) }),
  databaseURL: process.env.FIREBASE_DATABASE_URL || "https://jlic-ucla-tv.firebaseio.com",
});
const db = getDatabase();
const log = pino({ level: process.env.LOG_LEVEL || "info" });
const quiet = pino({ level: "warn" });

const status = (patch) => db.ref("waBot/status").update({ ...patch, at: ServerValue.TIMESTAMP }).catch((e) => log.warn(e, "status"));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const digits = (jid) => (jid || "").split("@")[0].split(":")[0];

// ── Who's who: a WhatsApp number that matches a site account counts as that person ──

let people = { at: 0, byPhone: new Map(), users: {} };
async function directory() {
  if (Date.now() - people.at < 5 * 60_000) return people;
  const byPhone = new Map();
  const users = (await db.ref("users").get()).val() || {};
  for (const [uid, u] of Object.entries(users)) if (u?.phone) byPhone.set(u.phone.replace(/\D/g, ""), uid);
  let page;
  // The local test has no sign-in accounts to look through.
  if (!EMULATOR) do {
    page = await getAuth().listUsers(1000, page?.pageToken);
    for (const u of page.users) if (u.phoneNumber) byPhone.set(u.phoneNumber.replace(/\D/g, ""), u.uid);
  } while (page.pageToken);
  people = { at: Date.now(), byPhone, users };
  return people;
}

// ── Groups ──

const subjects = new Map();
async function isMinyanGroup(sock, jid) {
  if (!isJidGroup(jid)) return false;
  if (!subjects.has(jid)) subjects.set(jid, (await sock.groupMetadata(jid).catch(() => null))?.subject || "");
  return subjects.get(jid).toLowerCase().includes(GROUP);
}

// ── Polls ──

const pollRef = (id) => db.ref(`waBot/polls/${id.replace(/[.#$[\]/]/g, "_")}`);
const meIds = (sock) => [sock.user?.id, sock.user?.lid].filter(Boolean).map(jidNormalizedUser);
const authors = (sock, key) => (key.fromMe ? meIds(sock) : [key.participant, key.participantAlt].filter(Boolean).map(jidNormalizedUser));

async function minyanim() {
  return (await db.ref("tv/minyanim").get()).val() || [];
}
const keyOf = (raw, id) => (Array.isArray(raw) ? raw.findIndex((x) => x?.id === id) : Object.keys(raw).find((k) => raw[k]?.id === id));

// The site's minyan for a kind of prayer. One that isn't set up yet is added with no regular
// days, so the TV only shows it on a day it has a poll; an admin can rename or schedule it.
async function ensureMinyan(kind, date) {
  let found = null;
  await db.ref("tv/minyanim").transaction((cur) => {
    const list = asList(cur);
    found = minyanOf(kind, list, date);
    if (found) return undefined;
    found = { id: kind, name: kindName(kind), note: "", days: [], place: "", options: [], time: { type: "fixed", value: "" }, auto: true };
    return [...list, found];
  });
  if (found?.auto) log.info({ minyan: found.name }, "added a minyan the site didn't have");
  return found;
}

async function onPollCreated(sock, msg, poll) {
  const question = poll.name || "";
  const sentAt = Number(msg.messageTimestamp || 0) * 1000 || Date.now();
  const options = (poll.options || []).map((o) => o.optionName || "");
  const plan = readPoll(question, options, await minyanim(), sentAt);
  const record = {
    question, sentAt, options,
    creators: authors(sock, msg.key),
    secret: Buffer.from(msg.message?.messageContextInfo?.messageSecret || []).toString("base64"),
  };
  status({ lastPollSeen: question.slice(0, 120), lastPollSeenAt: Date.now() });
  if (!plan) {
    await pollRef(msg.key.id).set(record);
    status({ lastPollIgnored: question.slice(0, 120) });
    return log.info({ question }, "poll isn't about a minyan; ignoring it");
  }

  // Each kind of prayer in the poll gets its minyan ("6:25 mincha/maariv" in a Mincha poll
  // goes to Mincha/Arvit).
  const kinds = [...new Set([plan.kind, ...plan.options.filter((o) => o.time).map((o) => o.kind)])];
  const ids = {};
  for (const k of kinds) ids[k] = (await ensureMinyan(k, plan.date)).id;
  await pollRef(msg.key.id).set({ ...record, date: plan.date, kind: plan.kind, read: plan.options, minyanIds: ids, minyanId: ids[plan.kind] });

  const unread = plan.options.filter((o) => o.yes).map((o) => o.text);
  if (unread.length) log.warn({ question, options: unread }, "these options aren't times; votes for them won't count");
  const names = kinds.map(kindName).join(" + ");
  log.info({ question, minyan: names, date: plan.date, times: plan.options.filter((o) => o.time).map((o) => `${o.time} ${kindName(o.kind)}`) }, "minyan poll");
  status({ lastPoll: `${question} (${names}, ${plan.date})` });

  // The poll's times become each minyan's choices for that day.
  const raw = await minyanim();
  for (const k of kinds) {
    const times = [...new Set(plan.options.filter((o) => o.kind === k && o.time).map((o) => o.time))];
    const key = keyOf(raw, ids[k]);
    if (!times.length || key == null || key === -1) continue;
    await db.ref(`tv/minyanim/${key}/live`).transaction((live) => {
      const mine = live?.date === plan.date ? live : { date: plan.date, state: "voting", count: 0 };
      return { ...mine, options: [...new Set([...asList(mine.options), ...times])].sort() };
    });
  }
}

function decrypt(update, poll, voters) {
  const pollEncKey = Buffer.from(poll.secret, "base64");
  for (const pollCreatorJid of poll.creators) {
    for (const voterJid of voters) {
      try {
        return decryptPollVote(update.vote, { pollEncKey, pollCreatorJid, pollMsgId: update.pollCreationMessageKey.id, voterJid });
      } catch { /* try the voter's other address */ }
    }
  }
  return null;
}

// Who a WhatsApp address is: their site account if the number matches one, otherwise a key
// made from the number (never the number itself). Votes and lunch requests use the same key.
async function personOf(sock, jids) {
  let pn = jids.find(isPnUser);
  const lid = jids.find(isLidUser);
  if (!pn && lid) pn = await sock.signalRepository.lidMapping.getPNForLID(lid).catch(() => null);
  const dir = await directory();
  const uid = pn ? dir.byPhone.get(digits(pn)) : null;
  const user = uid ? dir.users[uid] : null;
  const numberKey = "wa_" + sha(digits(pn || lid || jids[0])).slice(0, 16);
  // keys: everywhere this person's minyanim and lunches can be (see claimAny in lunch.js).
  return { key: uid || numberKey, keys: [uid, numberKey].filter(Boolean), uid, user };
}

// A direct message. The bot only answers "lunch"/"meal" (see lunch.js) and ignores the rest.
// It answers the way a person would (human.js): replies go out one at a time, a few seconds
// apart; for each it comes online, opens the message after a while, types for about as long
// as the reply takes (sometimes stopping for a moment), sends it without a link preview, and
// goes offline again. At most one reply a minute per person.
const lastReply = new Map();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let replies = Promise.resolve();
let lastSent = 0;
let waiting = 0; // replies queued or being typed
// LUNCH_NEEDS_TOKEN=off turns the privacy-token check off (if it turns out WhatsApp doesn't
// hand the bot tokens and it stays quiet for everyone).
const NEED_TOKEN = !/^(off|0|false|no)$/i.test(process.env.LUNCH_NEEDS_TOKEN || "");
let reachout = null; // WhatsApp's reach-out timelock, as it last told us
async function onDirect(sock, msg, content) {
  const text = content.conversation || content.extendedTextMessage?.text || "";
  if (!asksForLunch(text)) return;
  const jid = msg.key.remoteJid;
  const { key, keys } = await personOf(sock, [jid, msg.key.remoteJidAlt].filter(Boolean).map(jidNormalizedUser));
  if (Date.now() - (lastReply.get(key) || 0) < 60_000) return log.info({ name: msg.pushName }, "lunch request again within a minute; not answering");
  lastReply.set(key, Date.now());

  waiting += 1;
  replies = replies.then(async () => {
    try {
      const gap = gapBetweenReplies() - (Date.now() - lastSent);
      if (gap > 0) await pause(gap);
      await pause(readDelay());
      // Safeguards (safety.js): never send while WhatsApp has the account in a reach-out
      // timelock, or to someone whose privacy token the bot doesn't have (that send is what
      // gets a linked device removed). Nothing is used up when it stays quiet.
      if (lockActive(reachout)) return log.warn({ name: msg.pushName, until: reachout.timeEnforcementEnds }, "WhatsApp reach-out timelock is on; not replying");
      if (NEED_TOKEN && !(await hasToken(sock, [jid, msg.key.remoteJidAlt]))) {
        lastReply.delete(key);
        return log.warn({ name: msg.pushName }, "no privacy token from this person yet; not replying (they can ask again, or get one reply from the phone first)");
      }
      const result = await claimAny(db, keys);
      const reply = lunchReply(result);
      await sock.sendPresenceUpdate("available").catch(() => {});
      await sock.readMessages([msg.key]).catch(() => {});
      await pause(thinkDelay());
      for (const step of typingPlan(reply)) {
        await sock.sendPresenceUpdate(step.typing ? "composing" : "paused", jid).catch(() => {});
        await pause(step.ms);
      }
      await sock.sendPresenceUpdate("paused", jid).catch(() => {});
      if (lockActive(reachout)) return log.warn({ name: msg.pushName }, "reach-out timelock came on while typing; not sending");
      await sock.sendMessage(jid, { text: reply, linkPreview: null });
      lastSent = Date.now();
      log.info({ name: msg.pushName, ticket: !!result.ticket, again: !!result.again, left: result.left ?? result.row?.free ?? 0 }, "lunch request");
    } finally {
      waiting -= 1;
      pause(lingerDelay()).then(() => { if (!waiting) sock.sendPresenceUpdate("unavailable").catch(() => {}); });
    }
  }).catch((e) => log.error(e, "lunch reply"));
}

async function onVote(sock, msg, update) {
  const snap = await pollRef(update.pollCreationMessageKey.id).get();
  const poll = snap.val();
  if (!poll?.read || !poll.secret) return;
  const voters = authors(sock, msg.key);
  const vote = decrypt(update, { ...poll, creators: asList(poll.creators) }, voters);
  if (!vote) return log.warn({ poll: poll.question }, "couldn't read a vote");

  const read = asList(poll.read);
  const byHash = new Map(read.map((o) => [sha(o.text), o]));
  const picked = (vote.selectedOptions || []).map((h) => byHash.get(Buffer.from(h).toString("hex"))).filter(Boolean);
  const timed = read.some((o) => o.time);

  const { key, uid, user } = await personOf(sock, voters);

  // One sign-up per minyan in the poll: set where they picked a time, gone where they didn't.
  let name = (user?.name || msg.pushName || "").trim().slice(0, 40);
  const going = {};
  for (const [kind, id] of Object.entries(poll.minyanIds || { [poll.kind]: poll.minyanId })) {
    const ref = db.ref(`signups/${poll.date}/${id}/${key}`);
    const had = (await ref.get()).val();
    name = name || had?.name || "Guest";
    const choice = choiceOf(picked.filter((p) => p.kind === kind), timed);
    if (!choice) {
      if (had?.via === "whatsapp") await ref.remove();
      continue;
    }
    going[kindName(kind)] = choice.times;
    await ref.set(JSON.parse(JSON.stringify({
      ...had,
      name,
      at: had?.at || Date.now(),
      via: had ? had.via : "whatsapp",
      counts: had?.counts ?? (user ? user.counts !== false : undefined),
      times: choice.times.length ? Object.fromEntries(choice.times.map((t) => [t, true])) : undefined,
    })));
  }
  log.info({ name, going, poll: poll.question }, Object.keys(going).length ? "coming" : "not coming");
  status({ lastVote: `${name} · ${poll.question}`, lastVoteAt: Date.now() });
}

// What the bot has seen in the group, for the dashboard: written at most once a minute each.
const noted = {};
function note(key, patch) {
  if (Date.now() - (noted[key] || 0) < 60_000) return;
  noted[key] = Date.now();
  status(patch);
}

async function handle(sock, msg, fresh = false) {
  try {
    const chat = msg.key?.remoteJid;
    const content = normalizeMessageContent(msg.message);
    // A group message WhatsApp wouldn't let us decrypt (no keys for this device yet).
    if (!content && isJidGroup(chat) && msg.messageStubType && (await isMinyanGroup(sock, chat))) {
      note("undecryptable", { undecryptableAt: Date.now(), undecryptableWhy: String(msg.messageStubParameters?.[0] || "no keys") });
      return;
    }
    if (!content) return;
    // Lunch requests: only new messages (never ones replayed when the bot links), sent to it.
    if (!isJidGroup(chat) && !msg.key.fromMe && (isPnUser(chat) || isLidUser(chat))) {
      if (fresh && Number(msg.messageTimestamp || 0) * 1000 > Date.now() - 5 * 60_000) await onDirect(sock, msg, content);
      return;
    }
    if (!(await isMinyanGroup(sock, chat))) return;
    if (fresh) note("message", { lastMessageAt: Date.now() });
    if (Number(msg.messageTimestamp || 0) * 1000 < Date.now() - 3 * DAY) return;
    const poll = content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3 || content.pollCreationMessageV4 || content.pollCreationMessageV5;
    if (poll) return await onPollCreated(sock, { ...msg, message: { ...content, messageContextInfo: msg.message?.messageContextInfo || content.messageContextInfo } }, poll);
    if (content.pollUpdateMessage) return await onVote(sock, msg, content.pollUpdateMessage);
  } catch (e) {
    log.error(e, "message");
  }
}

// ── Connection ──

async function start() {
  const auth = await useDbAuthState(db);
  // Say we're the WhatsApp Web version that's live right now (WhatsApp turns away outdated
  // clients when linking). Fall back to the library's list, then its built-in version.
  const { version } = await fetchLatestWaWebVersion().catch(() => null) || await fetchLatestBaileysVersion().catch(() => ({}));
  log.info({ version: version?.join(".") }, "WhatsApp Web version");
  const sock = makeWASocket({
    auth: auth.state,
    version,
    logger: quiet,
    // Shows up as WhatsApp Web in Chrome on a Mac, matching the version above.
    browser: Browsers.macOS("Chrome"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async () => undefined,
  });
  let asked = false;
  sock.ev.on("creds.update", auth.saveCreds);
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr, reachoutTimeLock }) => {
    if (reachoutTimeLock) {
      reachout = reachoutTimeLock;
      const until = reachoutTimeLock.timeEnforcementEnds ? new Date(reachoutTimeLock.timeEnforcementEnds).toISOString() : null;
      log.warn({ active: !!reachoutTimeLock.isActive, until, type: reachoutTimeLock.enforcementType }, "WhatsApp reach-out timelock");
      status({ reachout: reachoutTimeLock.isActive ? { until, type: reachoutTimeLock.enforcementType || null } : null });
    }
    if (qr) {
      let code = null;
      if (PHONE && !asked) { asked = true; code = await sock.requestPairingCode(PHONE).catch(() => null); }
      status({ state: "pairing", qr, ...(code ? { code } : {}) });
      log.info(code ? `Link code: ${code}` : "Waiting to be linked (scan the code in the dashboard)");
    }
    if (connection === "open") {
      subjects.clear();
      const groups = await sock.groupFetchAllParticipating().catch(() => ({}));
      const names = Object.values(groups).map((g) => g.subject).filter((s) => s.toLowerCase().includes(GROUP));
      status({ state: "online", qr: null, code: null, phone: digits(sock.user?.id), groups: names.length ? names : null });
      log.info({ groups: names }, "online");
      // Ask WhatsApp up front whether the account is in a reach-out timelock.
      sock.fetchAccountReachoutTimelock?.().catch(() => {});
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log.warn("logged out; waiting to be linked again");
        await auth.clear();
        status({ state: "logged-out", qr: null, code: null });
      } else status({ state: "reconnecting" });
      setTimeout(start, code === DisconnectReason.loggedOut ? 1000 : 5000);
    }
  });
  sock.ev.on("messages.upsert", async ({ messages, type }) => { for (const m of messages) await handle(sock, m, type === "notify"); });
  sock.ev.on("messaging-history.set", async ({ messages }) => {
    const recent = messages.filter((m) => Number(m.messageTimestamp || 0) * 1000 > Date.now() - 3 * DAY);
    recent.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp));
    for (const m of recent) await handle(sock, m);
  });
}

status({ state: "starting", alive: Date.now() });
// A heartbeat, so the dashboard can tell a running bot from one that stopped.
setInterval(() => status({ alive: Date.now() }), 2 * 60_000);
// Lunches asked for on the website: no WhatsApp involved, so this runs whether or not the bot
// is linked. The phone number comes from the person's Google sign-in. (The local test has no
// sign-in accounts, so there it reads a test number from the request.)
watchWebLunches(db, async (uid) => (EMULATOR
  ? (await db.ref(`lunchRequests/${uid}/testPhone`).get()).val()
  : (await getAuth().getUser(uid).catch(() => null))?.phoneNumber || null), log);
start().catch((e) => { log.error(e, "start"); process.exit(1); });
process.on("unhandledRejection", (e) => log.error(e, "unhandled"));
