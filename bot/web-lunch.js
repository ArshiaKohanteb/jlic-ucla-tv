// Free lunches asked for on the website (uclaminyan.com/lunch/). Someone signs in there with
// their phone number and the page writes /lunchRequests/{their account} = { at }. This answers
// at /lunchRequests/{account}/result = { for: at, ticket } or { for: at, message }.
//
// It runs in the bot's process but doesn't use WhatsApp at all, so it keeps working even
// while the bot isn't linked. The phone number comes from Google's sign-in, never the page.
import { createHash } from "node:crypto";
import { claimLunch, lunchReply } from "./lunch.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");

// The keys this person's minyanim can be under: their WhatsApp number (how the bot records
// votes) and their site account.
export const keysFor = (uid, phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return [...new Set([digits && "wa_" + sha(digits).slice(0, 16), uid].filter(Boolean))];
};

// Uses up a lunch under whichever key has one; otherwise says why not.
export async function webLunch(db, uid, phone, now = Date.now()) {
  if (!phone) return { message: "Sign in with your phone number to get your lunch." };
  let best = null;
  for (const key of keysFor(uid, phone)) {
    const r = await claimLunch(db, key, now);
    if (r.ticket) return { ticket: r.ticket, left: r.left };
    if (!best || (!best.row && r.row)) best = r;
  }
  return { message: lunchReply(best || {}, () => 0) };
}

// Watches for requests and answers each one once.
export function watchWebLunches(db, phoneOf, log) {
  const busy = new Set();
  const handle = async (snap) => {
    const uid = snap.key;
    const req = snap.val();
    if (!req?.at || req.result?.for === req.at || busy.has(uid)) return;
    if (req.at < Date.now() - 2 * 60_000) return; // stale
    busy.add(uid);
    try {
      const phone = await phoneOf(uid);
      const out = await webLunch(db, uid, phone);
      await db.ref(`lunchRequests/${uid}/result`).set({ for: req.at, at: Date.now(), ...out });
      log.info({ ticket: !!out.ticket, left: out.left ?? 0 }, "website lunch request");
    } catch (e) {
      log.error(e, "website lunch request");
      await db.ref(`lunchRequests/${uid}/result`).set({ for: req.at, at: Date.now(), message: "Something went wrong. Try again in a minute." }).catch(() => {});
    } finally {
      busy.delete(uid);
    }
  };
  const ref = db.ref("lunchRequests");
  ref.on("child_added", handle);
  ref.on("child_changed", handle);
}
