import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";
import { wireSize } from "@zeros/protocol/relay/records";
import { PREVIEW_SHARE, PreviewShare } from "../preview-share";

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });
const DAY = 86_400_000, NOON = 20_000 * DAY + DAY / 2;
function world(root = mkdtempSync(join(tmpdir(), "zps-"))) {
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const time = { now: NOON, tick: 0 }, open = () => new PreviewShare(root, () => time.now, () => time.tick);
  return { root, time, open, share: open(), file: join(root, "relay-day.json") };
}

it("leaves chats half of what the Relay takes a second, and most of what it takes a day", () => {
  expect([PREVIEW_SHARE.messagesPerSecond * 2, PREVIEW_SHARE.bytesPerSecond * 2]).toEqual([50, 2 ** 21]);
  expect(PREVIEW_SHARE.pages + PREVIEW_SHARE.everything).toBeLessThan(1);
});

it("lets a burst through and then keeps to its pace, by messages and by bytes", () => {
  const { share, time } = world();
  const burst = (bytes: number) => { let sent = 0; while (!share.wait() && sent < 1_000) { share.sent(bytes, "ada"); sent++; } return sent; };
  expect(burst(1_000)).toBe(PREVIEW_SHARE.messagesPerSecond);
  expect(share.wait()).toBe(40);
  time.tick += 40;
  expect(burst(1_000)).toBe(1);
  // Ten seconds without a word save no more than one second's worth.
  time.tick += 10_000;
  const large = burst(65_000);
  expect([large, share.wait() > 0]).toEqual([Math.ceil(PREVIEW_SHARE.bytesPerSecond / wireSize("bulk", 65_004)), true]);
  time.tick += share.wait();
  expect(burst(65_000)).toBe(1);
});

it("pauses pages once they had their part of the day, by messages or by bytes, until the next day begins", () => {
  for (const [bytes, times] of [[100, RELAY_ALLOWANCE.dailyMessages * PREVIEW_SHARE.pages], [2 ** 20, RELAY_ALLOWANCE.dailyBytes * PREVIEW_SHARE.pages / 2 ** 20]] as const) {
    const { share, time } = world();
    for (let sent = 0; sent < times * 0.98; sent++) share.heard(bytes, "ada");
    expect(share.paused("ada", false)).toBeNull();
    for (let sent = 0; sent < times / 50; sent++) share.heard(bytes, "ada");
    expect(share.paused("ada", false)).toEqual({ resetIn: DAY / 2 });
    time.now += DAY / 2 - 1;
    expect(share.paused("ada", false)).toEqual({ resetIn: 1 });
    time.now += 1;
    expect(share.paused("ada", false)).toBeNull();
  }
});

it("leaves half of the pages' day to the others, where anybody else can use the computer", () => {
  for (const [bytes, times] of [[100, RELAY_ALLOWANCE.dailyMessages * PREVIEW_SHARE.pages / 2], [2 ** 20, RELAY_ALLOWANCE.dailyBytes * PREVIEW_SHARE.pages / 2 / 2 ** 20]] as const) {
    const w = world(), use = (account: string, part: number) => { for (let sent = 0; sent < times * part; sent++) w.share.heard(bytes, account); };
    use("ada", 0.98);
    expect(w.share.paused("ada", true)).toBeNull();
    use("ada", 0.02);
    // Where nobody else can, it is all theirs.
    expect([w.share.paused("ada", true), w.share.paused("ada", false), w.share.paused("ben", true)]).toEqual([{ resetIn: DAY / 2 }, null, null]);
    w.share.save();
    expect([w.open().paused("ada", true), w.open().paused("ben", true)]).toEqual([{ resetIn: DAY / 2 }, null]);
    use("ben", 0.5);
    expect([w.share.paused("ben", true), w.share.paused("cem", true)]).toEqual([null, null]);
    use("ben", 0.5);
    // All of it is used, whoever asks.
    expect(w.share.paused("cem", true)).toEqual({ resetIn: DAY / 2 });
    w.time.now += DAY / 2;
    expect([w.share.paused("ada", true), w.share.paused("cem", true)]).toEqual([null, null]);
  }
});

it("counts what confirms a page's bytes on the Relay with them", () => {
  const { share, time, file } = world();
  for (let sent = 0; sent < 160; sent++) share.heard(65_536 / 2, "ada");
  time.now += 60_000;
  share.save();
  const { pages } = JSON.parse(readFileSync(file, "utf8"));
  // 160 of them, and one confirmation for every second.
  expect(pages.messages).toBe(240);
  expect(pages.bytes).toBeGreaterThan(160 * 65_536 / 2);
});

it("stops pages before everything together reaches the day's end, and while the Relay is slow", () => {
  const { share } = world();
  const all = RELAY_ALLOWANCE.dailyBytes * PREVIEW_SHARE.everything;
  for (let sent = 0; sent < all / 2 ** 20 - 1; sent++) share.everything(2 ** 20);
  expect(share.paused("ada", false)).toBeNull();
  share.everything(2 ** 20); share.everything(2 ** 20);
  expect(share.paused("ada", false)).toEqual({ resetIn: DAY / 2 });
  const other = world().share;
  other.slow(true);
  expect(other.paused("ada", false)).toEqual({ resetIn: DAY / 2 });
  other.slow(true, true);
  // The month's end is nothing this computer knows.
  expect(other.paused("ada", false)).toEqual({});
  other.slow(false);
  expect(other.paused("ada", false)).toBeNull();
});

it("goes on counting after a restart, at most a minute behind", () => {
  const w = world();
  for (let sent = 0; sent < 1_100; sent++) { w.share.heard(2 ** 20, "ada"); w.share.everything(2 ** 20); }
  expect(w.share.paused("ada", false)).toEqual({ resetIn: DAY / 2 });
  expect(existsSync(w.file)).toBe(false);
  w.share.save();
  expect(w.open().paused("ada", false)).toEqual({ resetIn: DAY / 2 });
  // Only what is new is written, and never a page's address or anybody's name.
  const text = readFileSync(w.file, "utf8");
  expect(Object.keys(JSON.parse(text))).toEqual(["day", "pages", "people", "everything"]);
  w.time.now += DAY;
  expect(w.open().paused("ada", false)).toBeNull();
});

it("begins at nothing with a file that it can't read, and never fails for want of one", () => {
  for (const text of ["", "{", "[]", '{"day":20000,"pages":{"messages":-1,"bytes":0},"everything":{"messages":0,"bytes":0}}', '{"day":20000}', "x".repeat(5_000)]) {
    const w = world(); w.share.save();
    writeFileSync(w.file, text, { mode: 0o600 });
    const share = w.open();
    expect(share.paused("ada", false), text.slice(0, 20)).toBeNull();
    share.heard(5, "ada"); share.save();
    expect(JSON.parse(readFileSync(w.file, "utf8")).pages.messages, text.slice(0, 20)).toBeCloseTo(1, 3);
  }
  const w = world();
  w.share.heard(1, "ada");
  chmodSync(w.root, 0o500);
  if (process.getuid?.() !== 0) expect(() => w.share.save()).not.toThrow();
  chmodSync(w.root, 0o700);
});
