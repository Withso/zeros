import { describe, expect, it } from "vitest";

import {
  beginConflictScrollRangeProtection,
  changesDiffScrollKey,
  getRememberedConflictScrollOffset,
  getRememberedConflictScrollRange,
  markConflictScrollRangeMeasured,
  markConflictScrollRangeRendered,
  rememberConflictScrollRange,
  releaseConflictScrollRangeProtection,
  requiredTrailingScrollRange,
  settleConflictScrollRangeProtection,
  shouldProtectVisibleConflictRead,
  shouldApplyConflictScrollMeasurement,
} from "../changes-diff-scroll-range";

const shortScaffold = {
  scrollHeight: 1844,
  scaffoldHeight: 548.875,
  clientHeight: 972,
  paddingTop: 12,
  paddingBottom: 64,
};
const staleScaffold = {
  scrollHeight: 972,
  scaffoldHeight: 452.81,
  clientHeight: 972,
  paddingTop: 12,
  paddingBottom: 64,
};

it("keeps the exact owner-wide scroll restoration key", () => {
  expect(changesDiffScrollKey("local:/repo")).toBe(
    JSON.stringify(["local:/repo", "all"]),
  );
});

it("restores a settled late-read range after hide/show and releases it for navigation", () => {
  const key = "owner:late-read-restore";
  let protection = beginConflictScrollRangeProtection(null, {
    key,
    path: "a.txt",
    scrollTop: 248,
    clientHeight: 972,
  });
  protection = markConflictScrollRangeRendered(protection, key, "a.txt");
  protection = markConflictScrollRangeMeasured(protection, key, "a.txt");
  const settled = settleConflictScrollRangeProtection(protection, {
    key,
    path: "a.txt",
    ...shortScaffold,
  });
  expect(settled.reservation).toBe(596);

  rememberConflictScrollRange(key, settled.reservation, protection?.offset);
  expect(shouldApplyConflictScrollMeasurement({
    active: false,
    currentKey: key,
    frameKey: key,
  })).toBe(false);
  expect(shouldApplyConflictScrollMeasurement({
    active: true,
    currentKey: "another-owner:all",
    frameKey: key,
  })).toBe(false);
  expect(getRememberedConflictScrollRange(key)).toBe(596);
  expect(getRememberedConflictScrollOffset(key)).toBe(248);
  expect(shouldApplyConflictScrollMeasurement({
    active: true,
    currentKey: key,
    frameKey: key,
  })).toBe(true);

  const navigationRelease = releaseConflictScrollRangeProtection();
  rememberConflictScrollRange(key, navigationRelease.reservation);
  expect(getRememberedConflictScrollRange(key)).toBe(0);
  expect(getRememberedConflictScrollOffset(key)).toBeNull();
});

describe("requiredTrailingScrollRange", () => {
  it("keeps the floor through stale layout work and settles after the confirmed item renders", () => {
    const protection = beginConflictScrollRangeProtection(null, {
      key: "owner:all",
      path: "a.txt",
      scrollTop: 248,
      clientHeight: 972,
    });
    expect(protection?.reservation).toBe(1220);

    const staleMeasurement = settleConflictScrollRangeProtection(protection, {
      key: "owner:all",
      path: "a.txt",
      ...staleScaffold,
    });
    expect(staleMeasurement.protection).toBe(protection);
    expect(staleMeasurement.reservation).toBe(1220);

    const rendered = markConflictScrollRangeRendered(
      protection,
      "owner:all",
      "a.txt",
    );
    const preMeasurement = settleConflictScrollRangeProtection(rendered, {
      key: "owner:all",
      path: "a.txt",
      ...staleScaffold,
    });
    expect(preMeasurement.protection).toBe(rendered);
    expect(preMeasurement.reservation).toBe(1220);

    const measuredItem = markConflictScrollRangeMeasured(
      rendered,
      "owner:all",
      "a.txt",
    );
    const settled = settleConflictScrollRangeProtection(measuredItem, {
      key: "owner:all",
      path: "a.txt",
      ...shortScaffold,
    });
    expect(settled.protection).toBeNull();
    expect(settled.reservation).toBe(596);
  });

  it("does not let a second read extend the protected offset", () => {
    const first = beginConflictScrollRangeProtection(null, {
      key: "owner:all",
      path: "a.txt",
      scrollTop: 248,
      clientHeight: 972,
    });
    const second = beginConflictScrollRangeProtection(first, {
      key: "owner:all",
      path: "b.txt",
      scrollTop: 800,
      clientHeight: 972,
    });
    expect(second?.offset).toBe(248);
    expect(second?.reservation).toBe(1220);
    expect(second?.awaiting).toEqual(new Set(["a.txt", "b.txt"]));
  });

  it("settles only after every affected item has rendered and measured", () => {
    let protection = beginConflictScrollRangeProtection(null, {
      key: "owner:all",
      path: "a.txt",
      scrollTop: 248,
      clientHeight: 972,
    });
    protection = beginConflictScrollRangeProtection(protection, {
      key: "owner:all",
      path: "b.txt",
      scrollTop: 800,
      clientHeight: 972,
    });
    protection = markConflictScrollRangeRendered(
      protection,
      "owner:all",
      "a.txt",
    );
    protection = markConflictScrollRangeMeasured(
      protection,
      "owner:all",
      "a.txt",
    );
    const first = settleConflictScrollRangeProtection(protection, {
      key: "owner:all",
      path: "a.txt",
      ...shortScaffold,
    });
    expect(first.protection?.awaiting).toEqual(new Set(["b.txt"]));
    expect(first.reservation).toBe(1220);
  });

  it("retains range when the viewport is shorter than natural content", () => {
    expect(
      requiredTrailingScrollRange({
        scrollTop: 248,
        ...shortScaffold,
        currentReservation: 1220,
      }),
    ).toBe(596);
  });

  it("measures the scaffold when root scroll height is clamped", () => {
    expect(
      requiredTrailingScrollRange({
        scrollTop: 248,
        scrollHeight: 972,
        scaffoldHeight: 548.875,
        clientHeight: 972,
        paddingTop: 12,
        paddingBottom: 64,
        currentReservation: 0,
      }),
    ).toBe(596);
  });

  it("removes the reservation when confirmed content naturally supports the offset", () => {
    expect(
      requiredTrailingScrollRange({
        scrollTop: 248,
        scrollHeight: 2596,
        scaffoldHeight: 1300,
        clientHeight: 972,
        paddingTop: 12,
        paddingBottom: 64,
        currentReservation: 1220,
      }),
    ).toBe(0);
  });

  it("shrinks the trailing range as the reader returns toward the top", () => {
    expect(
      requiredTrailingScrollRange({
        scrollTop: 100,
        scrollHeight: 1844,
        scaffoldHeight: 548.875,
        clientHeight: 972,
        paddingTop: 12,
        paddingBottom: 64,
        currentReservation: 1220,
      }),
    ).toBe(448);
    expect(
      requiredTrailingScrollRange({
        scrollTop: 0,
        scrollHeight: 1844,
        scaffoldHeight: 548.875,
        clientHeight: 972,
        paddingTop: 12,
        paddingBottom: 64,
        currentReservation: 1220,
      }),
    ).toBe(0);
  });

  it("does not add range when natural scroll space already supports the offset", () => {
    expect(
      requiredTrailingScrollRange({
        scrollTop: 248,
        scaffoldHeight: 1300,
        scrollHeight: 1376,
        clientHeight: 972,
        paddingTop: 12,
        paddingBottom: 64,
        currentReservation: 0,
      }),
    ).toBe(0);
  });
});

describe("visible conflict read protection", () => {
  it("protects only an active Local read still in view without a navigation change", () => {
    const base = {
      isLocal: true,
      active: true,
      visible: true,
      scrollTop: 248,
      startedNavigation: 3,
      currentNavigation: 3,
    };
    expect(shouldProtectVisibleConflictRead(base)).toBe(true);
    expect(shouldProtectVisibleConflictRead({ ...base, visible: false })).toBe(
      false,
    );
    expect(shouldProtectVisibleConflictRead({ ...base, isLocal: false })).toBe(
      false,
    );
    expect(shouldProtectVisibleConflictRead({ ...base, active: false })).toBe(
      false,
    );
    expect(
      shouldProtectVisibleConflictRead({ ...base, currentNavigation: 4 }),
    ).toBe(false);
    expect(shouldProtectVisibleConflictRead({ ...base, scrollTop: 0 })).toBe(
      false,
    );
  });

  it("cannot settle on another path or scroll owner and releases for navigation", () => {
    const protection = beginConflictScrollRangeProtection(null, {
      key: "owner-a:all",
      path: "a.txt",
      scrollTop: 248,
      clientHeight: 972,
    });
    const wrongPath = markConflictScrollRangeRendered(
      protection,
      "owner-a:all",
      "b.txt",
    );
    expect(wrongPath).toBe(protection);
    const wrongOwner = settleConflictScrollRangeProtection(protection, {
      key: "owner-b:all",
      path: "a.txt",
      ...shortScaffold,
    });
    expect(wrongOwner.protection).toBe(protection);
    expect(releaseConflictScrollRangeProtection()).toEqual({
      protection: null,
      reservation: 0,
    });
  });
});
