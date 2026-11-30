import test from "node:test";
import assert from "node:assert/strict";
import { keysFor, webLunch } from "./web-lunch.js";

function fakeDb(data) {
  const parts = (p) => p.split("/").filter(Boolean);
  const read = (p) => parts(p).reduce((o, k) => (o == null ? undefined : o[k]), data) ?? null;
  const write = (p, v) => { const ks = parts(p); let o = data; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; o[ks.at(-1)] = v; };
  return {
    data,
    ref: (p) => ({
      get: async () => ({ val: () => structuredClone(read(p)) }),
      set: async (v) => write(p, v),
      transaction: async (fn) => { const r = fn(structuredClone(read(p))); if (r !== undefined) write(p, r); },
    }),
  };
}

test("the same keys the bot records votes under", () => {
  // The WhatsApp key for +1 818-447-6105 is wa_7bd6876105ec2009.
  assert.deepEqual(keysFor("uidA", "+18184476105"), ["wa_7bd6876105ec2009", "uidA"]);
  assert.deepEqual(keysFor("uidA", ""), ["uidA"]);
});

test("a website request uses a lunch from the WhatsApp record", async () => {
  const db = fakeDb({ tv: { minyanim: [] }, signups: {}, lunches: { wa_7bd6876105ec2009: { used: 1, name: "Etai T.", extra: 3 } } });
  const now = Date.parse("2026-11-30T12:00:00-08:00");
  const r = await webLunch(db, "uidA", "+18184476105", now);
  assert.ok(r.ticket);
  assert.equal(r.left, 1);
  assert.equal(db.data.lunches.wa_7bd6876105ec2009.used, 2);
  assert.equal(db.data.lunches.uidA, undefined);
});

test("no lunches, or no phone", async () => {
  const db = fakeDb({ tv: { minyanim: [] }, signups: {}, lunches: {} });
  assert.match((await webLunch(db, "uidB", "+13105550123")).message, /don't see any minyanim/);
  assert.match((await webLunch(db, "uidB", null)).message, /Sign in with your phone/);
});
