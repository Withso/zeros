// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { HIDDEN_PREFIX, HiddenSessions } from "../hidden-sessions";

let online: Set<string>, killed: string[], deaf: boolean, silent: boolean, followers: Map<string, () => void>;
const window_ = () => new HiddenSessions({
  storage: localStorage, online: cwd => online.has(cwd), end: async id => { killed.push(id); if (deaf) throw new Error("Not connected"); return !silent; },
  follow: (cwd, listener) => { followers.set(cwd, listener); return () => { followers.delete(cwd); }; },
});
const sent = async () => { for (let i = 0; i < 5; i++) await null; };
const written = (name: string) => JSON.parse(localStorage.getItem(HIDDEN_PREFIX + name) ?? "[]").map(({ sessionId }: { sessionId: string }) => sessionId);
beforeEach(() => { localStorage.clear(); online = new Set(["/repo"]); killed = []; deaf = silent = false; followers = new Map(); });

it("writes down what a window has until it ended or somebody opened it", async () => {
  const one = window_();
  one.add("early", "/repo");
  one.own("one");
  one.add("a", "/repo");
  one.add("b", "/repo");
  expect(written("one")).toEqual(["early", "a", "b"]);
  one.forget("a");
  one.end("b", "/repo");
  await sent();
  expect([written("one"), killed]).toEqual([["early"], ["b"]]);
  one.forget("early");
  expect(localStorage.length).toBe(0);
});

it("ends one as soon as its computer answers, and not before", async () => {
  const one = window_();
  one.own("one");
  one.add("far", "cloud://x");
  one.end("far", "cloud://x");
  one.forget("far");
  expect([killed, written("one")]).toEqual([[], ["far"]]);
  online.add("cloud://x");
  followers.get("cloud://x")!();
  await sent();
  expect([killed, written("one"), followers.size]).toEqual([["far"], [], 0]);
});

it("ends what a window left that is gone, and touches no other's", async () => {
  const one = window_(), two = window_();
  one.own("one"); one.add("a", "/repo"); one.add("far", "cloud://x");
  two.own("two"); two.add("b", "/repo");
  const later = window_();
  later.own("later");
  expect(later.windows().sort()).toEqual(["one", "two"]);
  later.inherit("one");
  await sent();
  expect([killed, written("one"), written("later"), written("two")]).toEqual([["a"], [], ["far"], ["b"]]);
});

it("keeps after a reload what it finds again", async () => {
  window_().own("one");
  localStorage.setItem(`${HIDDEN_PREFIX}one`, JSON.stringify([{ sessionId: "a", cwd: "/repo" }, { sessionId: "b", cwd: "/repo" }, { bad: 1 }]));
  const reloaded = window_();
  reloaded.own("one");
  reloaded.keep(new Set(["a"]));
  await sent();
  expect([killed, written("one")]).toEqual([["b"], ["a"]]);
});

it("stops trying after a day", async () => {
  vi.useFakeTimers();
  try {
    const one = window_();
    one.own("one");
    one.end("far", "cloud://x");
    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    one.add("a", "/repo");
    one.end("a", "/repo");
    await sent();
    expect([killed, written("one"), followers.size]).toEqual([["a"], [], 0]);
  } finally { vi.useRealTimers(); }
});

it("tells it again until its computer says that it is gone", async () => {
  vi.useFakeTimers();
  try {
    const one = window_();
    one.own("one");
    silent = true;
    one.add("a", "/repo");
    one.end("a", "/repo");
    await vi.advanceTimersByTimeAsync(25_000);
    expect([killed, written("one")]).toEqual([["a", "a", "a"], ["a"]]);
    silent = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([killed, written("one"), followers.size]).toEqual([["a", "a", "a", "a"], [], 0]);
    silent = true;
    one.end("b", "/repo");
    await vi.advanceTimersByTimeAsync(0);
    one.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(killed.slice(4)).toEqual(["b"]);
  } finally { vi.useRealTimers(); }
});

it("keeps one written down that couldn't be told, and tells it once", async () => {
  const one = window_();
  one.own("one");
  deaf = true;
  one.end("a", "/repo");
  one.end("a", "/repo");
  await sent();
  expect([killed, written("one"), followers.size]).toEqual([["a"], ["a"], 1]);
  deaf = false;
  followers.get("/repo")!();
  await sent();
  expect([killed, written("one"), followers.size]).toEqual([["a", "a"], [], 0]);
});
