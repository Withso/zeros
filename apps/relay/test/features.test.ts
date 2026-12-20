import { expect, it } from "vitest";
import { features } from "../src/features";

it("reads known features from a comma-separated list, in one order", () => {
  expect(features("split-rates", "/host")).toEqual(["split-rates"]);
  expect(features(" RECOVERY ,split-rates , split-rates", "/host")).toEqual(["split-rates", "recovery"]);
  expect(features("split-rates,recovery", "/stream")).toEqual(["split-rates"]);
  expect(features("split-rates,recovery", "/certificate")).toEqual([]);
  expect(features("split, rates, anything", "/host")).toEqual([]);
  expect(features("", "/host")).toEqual([]);
  expect(features(null, "/host")).toEqual([]);
});

it("ignores a header that is too long or has too many tokens", () => {
  expect(features(["split-rates", ...Array(7).fill("x")].join(","), "/host")).toEqual(["split-rates"]);
  expect(features(["split-rates", ...Array(8).fill("x")].join(","), "/host")).toEqual([]);
  expect(features("split-rates," + " ".repeat(116), "/host")).toEqual(["split-rates"]);
  expect(features("split-rates," + " ".repeat(117), "/host")).toEqual([]);
});
