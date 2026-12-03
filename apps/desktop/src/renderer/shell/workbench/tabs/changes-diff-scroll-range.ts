export interface ConflictScrollRangeProtection {
  key: string;
  offset: number;
  reservation: number;
  awaiting: ReadonlySet<string>;
  rendered: ReadonlySet<string>;
  measured: ReadonlySet<string>;
}

const rememberedConflictScrollRanges = new Map<
  string,
  { pixels: number; offset: number | null }
>();
const MAX_REMEMBERED_CONFLICT_SCROLL_RANGES = 24;

export function getRememberedConflictScrollRange(key: string): number {
  const remembered = rememberedConflictScrollRanges.get(key);
  if (remembered) {
    rememberedConflictScrollRanges.delete(key);
    rememberedConflictScrollRanges.set(key, remembered);
  }
  return remembered?.pixels ?? 0;
}

export function getRememberedConflictScrollOffset(key: string): number | null {
  return rememberedConflictScrollRanges.get(key)?.offset ?? null;
}

export function rememberConflictScrollRange(
  key: string,
  pixels: number,
  offset?: number,
): void {
  const previous = rememberedConflictScrollRanges.get(key);
  rememberedConflictScrollRanges.delete(key);
  if (Number.isFinite(pixels) && pixels > 0) {
    rememberedConflictScrollRanges.set(key, {
      pixels: Math.ceil(pixels),
      offset:
        offset !== undefined && Number.isFinite(offset) && offset > 0
          ? Math.ceil(offset)
          : (previous?.offset ?? null),
    });
    while (
      rememberedConflictScrollRanges.size >
      MAX_REMEMBERED_CONFLICT_SCROLL_RANGES
    ) {
      const oldest = rememberedConflictScrollRanges.keys().next().value;
      if (oldest === undefined) break;
      rememberedConflictScrollRanges.delete(oldest);
    }
  }
}

export function shouldApplyConflictScrollMeasurement({
  active,
  currentKey,
  frameKey,
}: {
  active: boolean;
  currentKey: string;
  frameKey: string;
}): boolean {
  return active && currentKey === frameKey;
}

export function changesDiffScrollKey(ownerKey: string): string {
  return JSON.stringify([ownerKey, "all"]);
}

export function shouldProtectVisibleConflictRead({
  isLocal,
  active,
  visible,
  scrollTop,
  startedNavigation,
  currentNavigation,
}: {
  isLocal: boolean;
  active: boolean;
  visible: boolean;
  scrollTop: number;
  startedNavigation: number;
  currentNavigation: number;
}): boolean {
  return (
    isLocal &&
    active &&
    visible &&
    Number.isFinite(scrollTop) &&
    scrollTop > 0 &&
    startedNavigation === currentNavigation
  );
}

export function beginConflictScrollRangeProtection(
  current: ConflictScrollRangeProtection | null,
  {
    key,
    path,
    scrollTop,
    clientHeight,
  }: {
    key: string;
    path: string;
    scrollTop: number;
    clientHeight: number;
  },
): ConflictScrollRangeProtection | null {
  const offset = Number.isFinite(scrollTop) ? Math.max(0, Math.ceil(scrollTop)) : 0;
  if (offset === 0) return null;
  const existing = current?.key === key ? current : null;
  const awaiting = new Set(existing?.awaiting ?? []);
  awaiting.add(path);
  return {
    key,
    offset: existing?.offset ?? offset,
    reservation:
      existing?.reservation ??
      Math.ceil(Math.max(0, clientHeight) + (existing?.offset ?? offset)),
    awaiting,
    rendered: new Set(existing?.rendered ?? []),
    measured: new Set(existing?.measured ?? []),
  };
}

export function markConflictScrollRangeRendered(
  protection: ConflictScrollRangeProtection | null,
  key: string,
  path: string,
): ConflictScrollRangeProtection | null {
  if (
    !protection ||
    protection.key !== key ||
    !protection.awaiting.has(path)
  )
    return protection;
  if (protection.rendered.has(path)) return protection;
  const rendered = new Set(protection.rendered);
  rendered.add(path);
  return { ...protection, rendered };
}

export function markConflictScrollRangeMeasured(
  protection: ConflictScrollRangeProtection | null,
  key: string,
  path: string,
): ConflictScrollRangeProtection | null {
  if (
    !protection ||
    protection.key !== key ||
    !protection.awaiting.has(path) ||
    !protection.rendered.has(path)
  )
    return protection;
  if (protection.measured.has(path)) return protection;
  const measured = new Set(protection.measured);
  measured.add(path);
  return { ...protection, measured };
}

export function requiredTrailingScrollRange({
  scrollTop,
  scrollHeight,
  scaffoldHeight,
  clientHeight,
  paddingTop,
  paddingBottom,
  currentReservation,
}: {
  scrollTop: number;
  scrollHeight: number;
  scaffoldHeight: number;
  clientHeight: number;
  paddingTop: number;
  paddingBottom: number;
  currentReservation: number;
}): number {
  const offset = Number.isFinite(scrollTop)
    ? Math.max(0, Math.ceil(scrollTop))
    : 0;
  if (offset === 0) return 0;
  const viewportHeight = Number.isFinite(clientHeight)
    ? Math.max(0, clientHeight)
    : 0;
  const reservation = Number.isFinite(currentReservation)
    ? Math.max(0, currentReservation)
    : 0;
  const naturalScrollHeight =
    Number.isFinite(scrollHeight) && scrollHeight > viewportHeight
      ? Math.max(0, scrollHeight - reservation)
      : 0;
  const naturalScaffoldHeight =
    Math.max(0, Number.isFinite(scaffoldHeight) ? scaffoldHeight : 0) +
    Math.max(0, Number.isFinite(paddingTop) ? paddingTop : 0) +
    Math.max(0, Number.isFinite(paddingBottom) ? paddingBottom : 0);
  const naturalContentHeight = Math.max(
    naturalScrollHeight,
    naturalScaffoldHeight,
  );
  return Math.max(
    0,
    Math.ceil(viewportHeight + offset - naturalContentHeight),
  );
}

export function settleConflictScrollRangeProtection(
  protection: ConflictScrollRangeProtection | null,
  {
    key,
    path,
    scrollHeight,
    scaffoldHeight,
    clientHeight,
    paddingTop,
    paddingBottom,
  }: {
    key: string;
    path: string;
    scrollHeight: number;
    scaffoldHeight: number;
    clientHeight: number;
    paddingTop: number;
    paddingBottom: number;
  },
): { protection: ConflictScrollRangeProtection | null; reservation: number } {
  if (
    !protection ||
    protection.key !== key ||
    !protection.awaiting.has(path) ||
    !protection.rendered.has(path) ||
    !protection.measured.has(path)
  )
    return {
      protection,
      reservation: protection?.reservation ?? 0,
    };
  const awaiting = new Set(protection.awaiting);
  awaiting.delete(path);
  if (awaiting.size > 0)
    return {
      protection: { ...protection, awaiting },
      reservation: protection.reservation,
    };
  return {
    protection: null,
    reservation: requiredTrailingScrollRange({
      scrollTop: protection.offset,
      scrollHeight,
      scaffoldHeight,
      clientHeight,
      paddingTop,
      paddingBottom,
      currentReservation: protection.reservation,
    }),
  };
}

export function releaseConflictScrollRangeProtection(): {
  protection: null;
  reservation: 0;
} {
  return { protection: null, reservation: 0 };
}
