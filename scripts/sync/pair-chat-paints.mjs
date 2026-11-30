#!/usr/bin/env node
// Pairs two Macs' Zeros app logs (app.jsonl and its rotation app.jsonl.1, or a dated app-YYYY-MM-DD.jsonl) by the
// `chat_change_painted` lines both wrote for the same
// numbered cloud chat change (worker epoch + sequence), and reports how far apart they painted it and each Mac's
// receipt-to-paint time. Wall clocks differ between Macs, so the skew includes their offset.
//
//   node scripts/sync/pair-chat-paints.mjs <mac-a.jsonl[,more…]> <mac-b.jsonl[,more…]>
// Each argument may list several of one Mac's files, comma-separated (for example app.jsonl.1,app.jsonl).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "chat_change_painted ";

export function paints(text) {
  const byChange = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const message = typeof entry?.text === "string" ? entry.text : "";
    if (!message.startsWith(PREFIX)) continue;
    let trace;
    try { trace = JSON.parse(message.slice(PREFIX.length)); } catch { continue; }
    if (typeof trace?.epoch !== "string" || !Number.isSafeInteger(trace.sequence) || !Number.isFinite(trace.paintedAtMs)) continue;
    const key = `${trace.epoch}:${trace.sequence}`;
    if (!byChange.has(key)) byChange.set(key, trace);
  }
  return byChange;
}

const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
};

export function pair(a, b) {
  const skew = [], receiptA = [], receiptB = [];
  for (const [key, left] of a) {
    const right = b.get(key);
    if (!right) continue;
    skew.push(Math.abs(left.paintedAtMs - right.paintedAtMs));
    receiptA.push(left.receiptToPaintMs); receiptB.push(right.receiptToPaintMs);
  }
  const summary = values => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: values.length ? Math.max(...values) : null });
  return { paired: skew.length, onlyA: a.size - skew.length, onlyB: b.size - skew.length,
    skewMs: summary(skew), receiptToPaintMsA: summary(receiptA), receiptToPaintMsB: summary(receiptB) };
}

const read = files => files.split(",").filter(Boolean).map(file => readFileSync(file, "utf8")).join("\n");

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [left, right] = process.argv.slice(2);
  if (!left || !right) { console.error("usage: pair-chat-paints.mjs <mac-a.jsonl[,more…]> <mac-b.jsonl[,more…]>"); process.exit(2); }
  console.log(JSON.stringify(pair(paints(read(left)), paints(read(right))), null, 2));
}
