/** `updaterCacheDirName` from electron-builder's app-update.yml. */
export function parseUpdaterCacheDirName(yaml: string): string | null {
  const match = /^updaterCacheDirName:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(yaml);
  return match ? match[1]! : null;
}
