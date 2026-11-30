// Credits someone with minyanim by hand (for a demo, or someone who came but didn't vote).
// Each one is added on a past weekday as a Shacharit they were at, marked as added by hand.
// They count toward the leaderboard and free lunches like any other minyan.
//
//   FIREBASE_SERVICE_ACCOUNT="$(cat ~/firebase-key.json)" node give-minyanim.js 18184476105 3 "Etai Turgeman"
//
// The minyanim go under the person's WhatsApp-number key (the same one the bot uses for votes
// and extra lunches), so they show up as one row on the TV.
import { createHash } from "node:crypto";
import { initializeApp, cert } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";

const [phone, howMany = "3", name = "Guest"] = process.argv.slice(2);
const digits = String(phone || "").replace(/\D/g, "");
const count = Number(howMany);
if (digits.length < 10 || !(count > 0 && count <= 20)) {
  console.error('Usage: node give-minyanim.js <phone with country code> <how many> "<name>"');
  process.exit(1);
}
const full = digits.length === 10 ? "1" + digits : digits;
const key = "wa_" + createHash("sha256").update(full).digest("hex").slice(0, 16);

initializeApp({
  credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}")),
  databaseURL: process.env.FIREBASE_DATABASE_URL || "https://jlic-ucla-tv.firebaseio.com",
});
const db = getDatabase();

const raw = (await db.ref("tv/minyanim").get()).val();
const minyanim = (Array.isArray(raw) ? raw : Object.values(raw || {})).filter(Boolean);
const shacharit = minyanim.find((m) => /shach/i.test(m.name)) || minyanim[0];
if (!shacharit) {
  console.error("No minyanim set up on the TV yet.");
  process.exit(1);
}

// Past weekdays (Monday–Thursday), most recent first, skipping days they're already on.
const attendance = (await db.ref("attendance").get()).val() || {};
const day = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(d);
const added = [];
for (let back = 1; added.length < count && back < 120; back++) {
  const d = new Date(Date.now() - back * 86_400_000);
  const wd = new Date(day(d) + "T12:00:00Z").getUTCDay();
  if (wd < 1 || wd > 4) continue;
  const date = day(d);
  if (attendance[date]?.[shacharit.id]?.people?.[key]) continue;
  await db.ref(`attendance/${date}/${shacharit.id}`).update({
    held: true,
    manual: true,
    name: shacharit.name,
    time: shacharit.time?.value || "",
    [`people/${key}`]: { name },
  });
  added.push(date);
}
console.log(`Added ${added.length} ${shacharit.name} for ${name} (${key}): ${added.join(", ")}`);
process.exit(0);
