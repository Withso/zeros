import { it, expect } from "vitest";
import { advance, flow } from "../src/flow";
import { spend, buckets } from "../src/meter";

function record(kind: number, control: boolean, size: number, grant = 0) {
  const b = new ArrayBuffer(size),
    v = new DataView(b);
  v.setUint8(0, 4);
  v.setUint8(1, kind);
  v.setUint8(2, Number(control));
  v.setUint32(16, grant);
  return b;
}
function pair() {
  const f = flow();
  const h = record(0, true, 72);
  expect(advance(f, "client", "pending", h)).toBe("control");
  expect(advance(f, "host", "pending", h)).toBe("control");
  return f;
}
it("requires ordered handshake records and valid padding and flags", () => {
  expect(advance(flow(), "host", "pending", record(0, true, 72))).toBeNull();
  expect(advance(pair(), "client", "pending", record(0, true, 72))).toBeNull();
  const bad = record(1, false, 296);
  new DataView(bad).setUint8(3, 1);
  for (const b of [
    bad,
    record(1, false, 300),
    record(1, false, 65560),
    record(1, true, 65559),
    record(2, true, 296, 1),
    record(3, false, 296),
  ])
    expect(advance(pair(), "client", "admitted", b)).toBeNull();
});
it("stops bulk independently and permits only earned lane-specific credit", () => {
  const f = pair(),
    bulk = record(1, false, 65559);
  for (let i = 0; i < 3; i++)
    expect(advance(f, "host", "admitted", bulk)).toBe("bulk");
  expect(advance(structuredClone(f), "host", "admitted", bulk)).toBeNull();
  expect(
    advance(structuredClone(f), "client", "admitted", record(2, true, 296, 1)),
  ).toBeNull();
  expect(advance(f, "client", "admitted", record(1, true, 32808))).toBe(
    "control",
  );
  expect(advance(f, "client", "admitted", record(2, false, 296, 65559))).toBe(
    "bulk",
  );
  expect(advance(f, "host", "admitted", bulk)).toBe("bulk");
  for (let i = 0; i < 7; i++)
    expect(advance(f, "client", "admitted", record(2, false, 296, 1))).toBe(
      "bulk",
    );
  expect(advance(f, "client", "admitted", record(2, false, 296, 1))).toBeNull();
});
it.each([
  ["pending", 3],
  ["pairing", 7],
] as const)("caps %s attempts independently by direction", (stage, n) => {
  const f = pair(),
    m = record(1, true, 2088);
  expect(
    advance(structuredClone(f), "client", stage, record(1, false, 296)),
  ).toBeNull();
  expect(
    advance(structuredClone(f), "client", stage, record(1, true, 4136)),
  ).toBeNull();
  for (let i = 0; i < n; i++)
    expect(advance(f, "client", stage, m)).toBe("control");
  expect(advance(f, "host", stage, m)).toBe("control");
  expect(advance(f, "client", stage, m)).toBeNull();
});
it("bounds both burst and refill, with distinct control capacity", () => {
  const b = buckets(0);
  for (let i = 0; i < 200; i++)
    expect(spend(b.bulk, "bulk", 0, 296)).toBe(true);
  expect(spend(b.bulk, "bulk", 0, 296)).toBe(false);
  expect(spend(b.bulk, "bulk", 20, 296)).toBe(true);
  expect(spend(b.control, "control", 0, 32808)).toBe(true);
  expect(spend(b.control, "control", 0, 32808)).toBe(false);
  expect(spend(b.control, "control", 1000, 32808)).toBe(true);
});
