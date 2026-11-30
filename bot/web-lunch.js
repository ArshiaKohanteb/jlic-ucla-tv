// Free lunches asked for on the website (uclaminyan.com/lunch/). Someone types their phone
// number there and the page writes /lunchRequests/{random id} = { at, phone }. This answers at
// /lunchRequests/{id}/result = { ticket } or { message }, then clears the request a few
// minutes later.
//
// There's no text-message code: the number is taken on trust. It runs in the bot's process
// but doesn't use WhatsApp at all, so it keeps working even while the bot isn't linked.
import { createHash } from "node:crypto";
import { claimLunch, lunchReply } from "./lunch.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");

// The keys this person's minyanim can be under: their WhatsApp number (how the bot records
// votes) and their site account.
export const keysFor = (uid, phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return [...new Set([digits && "wa_" + sha(digits).slice(0, 16), uid].filter(Boolean))];
};

// Uses up a lunch under whichever key has one (their WhatsApp record, or the site account
// with that phone number); otherwise says why not.
export async function webLunch(db, phone, siteUid = null, now = Date.now()) {
  if (!String(phone || "").replace(/\D/g, "")) return { message: "Enter your phone number to get your lunch." };
  let best = null;
  for (const key of keysFor(siteUid, phone)) {
    const r = await claimLunch(db, key, now);
    if (r.ticket) return { ticket: r.ticket, left: r.left };
    if (!best || (!best.row && r.row)) best = r;
  }
  return { message: lunchReply(best || {}, () => 0) };
}

// Watches for requests and answers each one once. `siteUidOf(phone)` finds a site account
// with that number, if any.
export function watchWebLunches(db, siteUidOf, log) {
  const busy = new Set();
  const ref = db.ref("lunchRequests");
  ref.on("child_added", async (snap) => {
    const id = snap.key;
    const req = snap.val();
    const done = () => setTimeout(() => ref.child(id).remove().catch(() => {}), 10 * 60_000);
    if (!req?.at || req.result || busy.has(id)) return;
    if (req.at < Date.now() - 2 * 60_000) return void ref.child(id).remove().catch(() => {}); // stale
    busy.add(id);
    try {
      const out = await webLunch(db, req.phone, await siteUidOf(req.phone).catch(() => null));
      await ref.child(`${id}/result`).set({ at: Date.now(), ...out });
      log.info({ ticket: !!out.ticket, left: out.left ?? 0 }, "website lunch request");
    } catch (e) {
      log.error(e, "website lunch request");
      await ref.child(`${id}/result`).set({ at: Date.now(), message: "Something went wrong. Try again in a minute." }).catch(() => {});
    } finally {
      busy.delete(id);
      done();
    }
  });
}
