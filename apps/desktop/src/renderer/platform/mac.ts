export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform ?? "");
}
