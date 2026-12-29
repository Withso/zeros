import { expect, it, vi } from "vitest";
import { ChatSlots } from "../chat-slots";

it.each([1, 20, 21, 200])("shares consecutive slots a round at a time between %i computers", count => {
  let now = 0;
  const places = Array.from({ length: count }, (_, position) => new ChatSlots({ position, count, server: 0 }, () => now));
  for (; now < 25000; now += 100) {
    const due = places.flatMap((place, i) => place.next(now) === now ? [i] : []);
    expect(due).toEqual([now / 100 % count]);
    places[due[0]!]!.sent();
  }
  if (count === 1) return;
  places.pop();
  places.forEach((place, position) => place.set({ position, count: count - 1, server: now }));
  for (; now < 45000; now += 100) {
    const due = places.flatMap((place, i) => place.next(now) === now ? [i] : []);
    expect(due).toEqual([now / 100 % places.length]);
    places[due[0]!]!.sent();
  }
});

it("uses server time then elapsed time and falls back after 45 seconds", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(3600000);
    const slots = new ChatSlots({ count: 20, position: 15, server: 700 });
    expect(slots.next(0)).toBe(800);
    vi.advanceTimersByTime(800);
    slots.sent();
    vi.setSystemTime(-3600000);
    expect(slots.next(800)).toBe(2800);
    vi.advanceTimersByTime(44000);
    slots.sent();
    expect(slots.next(44800)).toBe(64800);
    vi.advanceTimersByTime(20000);
    slots.sent();
    expect(slots.next(64800)).toBe(84800);
    slots.set({ count: 1, position: 0, server: 1000 });
    expect(slots.next(64800)).toBe(64900);
  } finally { vi.useRealTimers(); }
});

it.each([false, true])("settles within thirty seconds after 200 computers join over 25 seconds, shuffled %s", shuffled => {
  let now = 0;
  const computers: ChatSlots[] = [], times: number[] = [];
  // Same ranking as ordering by machine ID. Use a repeatable permutation of 0..199.
  const ids = Array.from({ length: 200 }, (_, i) => i);
  let seed = 731;
  if (shuffled) for (let i = ids.length - 1; i > 0; i--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const j = Math.floor(seed / 2 ** 32 * (i + 1));
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
  }
  const place = (id: number, count: number) => ({
    position: ids.slice(0, count).filter(value => value < id).length, count, server: now,
  });
  for (; now < 75000; now += 25) {
    if (now < 25000 && now % 125 === 0)
      computers.push(new ChatSlots(place(ids[computers.length]!, computers.length + 1), () => now));
    computers.forEach((computer, i) => {
      const age = now - i * 125;
      if (age >= 30000 && (age - 30000) % 25000 === 0)
        computer.set(place(ids[i]!, computers.length));
      if (computer.next(now) <= now) {
        times.push(now);
        computer.sent();
      }
    });
  }
  let first = 0, worst = 0;
  for (const [i, at] of times.entries()) {
    while (times[first]! <= at - 1000) first++;
    worst = Math.max(worst, i - first + 1);
  }
  const clock = new Map<number, number>();
  for (const t of times) clock.set(Math.floor(t / 1000), (clock.get(Math.floor(t / 1000)) ?? 0) + 1);
  expect([worst, Math.max(...clock.values())]).toEqual(shuffled ? [70, 67] : [68, 64]);
  // Ten in *any* rolling second, including windows beginning between simulated ticks.
  const steady = times.filter(t => t >= 55_000);
  expect(steady).toEqual(Array.from({ length: 200 }, (_, i) => 55_000 + i * 100));
});

it("waits whole rounds for all copies, including when the answer has expired", () => {
  let now = 0;
  const slots = new ChatSlots({ position: 0, count: 20, server: 0 }, () => now);
  slots.sent(3);
  expect(slots.next(now)).toBe(6000);
  now = 46_000;
  slots.sent(3);
  expect(slots.next(now)).toBe(106_000);
});
