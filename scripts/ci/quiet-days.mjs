#!/usr/bin/env node
// For some days before a release `main` takes only repairs, so that what is tested is what goes out. The check "pr rules"
// is required for every merge and asks here. The days stand in quiet-days.json, both `null` outside of them:
//   { "from": "2027-01-01T06:00:00Z", "until": "2027-01-03T18:00:00Z" }
// A repair gets the label `release-repair`. A check that was green before stays green until it runs again, so at the
// beginning every open pull request gets any other label once, and loses it at the end: both start this check anew.
//   node scripts/ci/quiet-days.mjs --labels '["bug"]'      (reads the file beside it)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const REPAIR = "release-repair";
const DAY = 86_400_000, STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** The days as { from, until } in milliseconds, null outside of any, or an error that names what is wrong. */
export function readQuietDays(text) {
  const { from, until, ...rest } = JSON.parse(text);
  if (Object.keys(rest).length) throw new Error(`quiet-days.json knows only "from" and "until", not "${Object.keys(rest)[0]}".`);
  if (from === null && until === null) return null;
  for (const [name, value] of Object.entries({ from, until }))
    if (typeof value !== "string" || !STAMP.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`"${name}" in quiet-days.json must be a time like 2027-01-01T06:00:00Z.`);
  const days = { from: Date.parse(from), until: Date.parse(until) };
  if (days.until <= days.from || days.until - days.from > 14 * DAY) throw new Error("The quiet days must end after they begin, and within two weeks.");
  return days;
}

/** Null when this pull request may be merged now, else the sentence for its author. */
export function quietDaysRefusal(days, labels, now) {
  if (!days || now < days.from || now >= days.until || labels.includes(REPAIR)) return null;
  const end = new Date(days.until).toISOString().slice(0, 16).replace("T", " ");
  return `\`main\` takes only repairs for the release until ${end} UTC. Leave this one open, it goes in right after. A repair for the release gets the label "${REPAIR}".`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const labels = JSON.parse(process.argv[process.argv.indexOf("--labels") + 1]);
  let days = null;
  // A test holds the file on `main` to its form. Should it be broken all the same, it stops nobody.
  try { days = readQuietDays(readFileSync(new URL("quiet-days.json", import.meta.url), "utf8")); }
  catch (error) { console.log(`::warning title=Quiet days::${error.message}`); }
  const refusal = quietDaysRefusal(days, labels, Date.now());
  if (refusal) { console.log(`::error title=Quiet days::${refusal}`); process.exit(1); }
  console.log(days && Date.now() < days.until ? "This one may be merged in the quiet days." : "No quiet days.");
}
