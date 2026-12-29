import { it, expect } from "vitest";
import {
  charge, lifetime,
  reachedDaily, initialLedger,
  settle,
  openMeter,
  type Ledger,
  type Progress,
} from "../src/meter";
function store() {
  let row: Ledger | undefined;
  let writes = 0;
  const save = (l: Ledger) => {
    row = { ...l };
    writes++;
  };
  return {
    start: (now = 0) => openMeter(row, now, save),
    add: (p: Progress, now: number, size: number) =>
      charge(row, p, now, size, save),
    close: (p: Progress) => settle(row, p, save),
    get row() {
      return row!;
    },
    get writes() {
      return writes;
    },
  };
}
it("charges 24 hours of minute wakes exactly with no per-message writes", () => {
  const s = store();
  let p = s.start();
  for (let i = 0; i < 1440; i++) {
    p = structuredClone(p);
    if (!s.add(p, i * 60_000, 296)) throw Error("early quota");
  }
  expect(s.writes).toBe(2);
  s.close(p);
  expect(s.writes).toBe(3);
  expect(s.row).toMatchObject({ messages: 1440, bytes: 1440 * 296 });
});
it("enforces the exact aggregate message and byte caps, renewing at UTC midnight", () => {
  const s = store(),
    p = s.start();
  for (let i = 0; i < 1000000; i++)
    if (!s.add(p, 1, 296)) throw Error("early quota");
  expect(s.writes).toBe(1000);
  expect(s.add(p, 1, 296)).toBe(false);
  expect(s.add(p, 86400000, 296)).toBe(true);
  const b = store(),
    q = b.start();
  for (let i = 0; i < 131072; i++)
    if (!b.add(q, 1, 32768)) throw Error("early byte quota");
  expect(b.add(q, 1, 296)).toBe(false);
  b.close(q);
  expect(b.row.bytes).toBe(2 ** 32);
});
it("charges interrupted blocks conservatively and rejects stale progress", () => {
  const s = store();
  for (let i = 0; i < 32; i++) {
    const p = s.start();
    expect(s.add(p, 100, 296)).toBe(true);
    const q = s.start();
    expect(() => s.add(p, 200, 296)).toThrow();
    expect(s.row.messages).toBeGreaterThanOrEqual(i + 1);
    expect(s.row.messages).toBeLessThanOrEqual(1875 + 64 * (i + 1));
    expect(s.add(q, 200, 65559)).toBe(true);
    s.close(q);
  }
  expect(s.row.bytes).toBeGreaterThanOrEqual(32 * (65559 + 296));
});

it("bounds overcharging even when pairs of clean disconnects separate every crash", () => {
  const s = store();
  for (let i = 1; i <= 24; i++) {
    const p = s.start();
    expect(s.add(p, 10, 72)).toBe(true);
    for (let j = 0; j < 2; j++) {
      const q = s.start();
      expect(s.add(q, 10, 296)).toBe(true);
      s.close(q);
    }
    expect(s.row.messages - 3 * i).toBeLessThanOrEqual(1875 + 64 * i);
    expect(s.row.bytes - (72 + 2 * 296) * i).toBeLessThanOrEqual(
      1.875 * 2 ** 20 + 65536 * i,
    );
  }
});

it("counts past the byte boundary only for an opted-in host and resets at midnight", () => {
  let row = { ...initialLedger(0), bytes: 2 ** 32 - 100 };
  const save = (next: Ledger) => { row = next; };
  const progress = openMeter(row, 0, save);
  expect(charge(row, progress, 1, 101, save)).toBe(false);
  expect(charge(row, progress, 2, 99, save, true)).toBe(true);
  expect(reachedDaily(row, progress, 2)).toBe(false);
  expect(charge(row, progress, 3, 12, save, true)).toBe(true);
  expect(reachedDaily(row, progress, 3)).toBe(true);
  settle(row, progress, save);
  expect(row.bytes).toBe(2 ** 32 + 11);
  expect(reachedDaily(row, progress, 86_400_000)).toBe(false);
});

it("keeps the messages and bytes actually sent across midnight and a clean close", () => {
  const s = store(), p = s.start();
  s.add(p, 0, 20);
  s.add(p, 10, 30);
  expect(lifetime(s.row, p)).toEqual({ messages: 2, bytes: 50 });
  s.add(p, 86400001, 7);
  expect(lifetime(s.row, p)).toEqual({ messages: 3, bytes: 57 });
  s.close(p);
  expect(lifetime(s.row)).toEqual({ messages: 3, bytes: 57 });
  const again = s.start(172800000);
  s.add(again, 172800000, 8);
  expect(lifetime(s.row, again)).toEqual({ messages: 4, bytes: 65 });
  expect(s.writes).toBe(4);
});
