/** A wake may use either immutable archive. Retry missing evidence, cache definite answers. */
export function wakeRuntimeFeature(runtime: { sha256: string; previousSha256?: string },
  features: (pin: string) => Promise<readonly string[] | undefined>, feature: string) {
  const pins = runtime.previousSha256 ? [runtime.sha256, runtime.previousSha256] : [runtime.sha256];
  let pending: Promise<boolean | undefined> | undefined;
  return () => pending ??= Promise.all(pins.map(pin => features(pin).catch(() => undefined))).then(records => {
    if (records.some(record => record && !record.includes(feature))) return false;
    if (records.every(Boolean)) return true;
    pending = undefined;
    return undefined;
  });
}
