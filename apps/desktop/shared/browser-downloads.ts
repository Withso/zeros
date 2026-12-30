// Downloads of pages in the built-in browser: what main tells the renderer
// about them, and the words both use (cards, the chat's question, the sheet of
// a separate preview window).

export const DOWNLOAD_PERMISSIONS = ["always", "ask", "never"] as const;
export type DownloadPermission = (typeof DOWNLOAD_PERMISSIONS)[number];

export function isDownloadPermission(value: unknown): value is DownloadPermission {
  return (DOWNLOAD_PERMISSIONS as readonly unknown[]).includes(value);
}

/** The setting as the settings page shows it. The folder is a label, never a
 * path the renderer could send back. */
export interface BrowserDownloadSettings {
  permission: DownloadPermission;
  folder: string;
}

export function parseBrowserDownloadSettings(value: unknown): BrowserDownloadSettings | null {
  if (!value || typeof value !== "object") return null;
  const { permission, folder } = value as Record<string, unknown>;
  return isDownloadPermission(permission) && typeof folder === "string" && folder
    ? { permission, folder }
    : null;
}

/** `ask`: waits for an answer. `gone`: ended without a word (refused,
 * stopped). `off`: downloads are turned off. `limit`: the page started more
 * files than one click may. */
export const DOWNLOAD_STATES = ["ask", "progress", "done", "failed", "gone", "off", "limit"] as const;
export type DownloadState = (typeof DOWNLOAD_STATES)[number];

export const DOWNLOAD_FAILURES = ["too-large", "timed-out", "interrupted", "not-saved"] as const;
export type DownloadFailure = (typeof DOWNLOAD_FAILURES)[number];

/** Files a page started with one click: one question, one card. */
export interface DownloadView {
  id: string;
  state: DownloadState;
  /** The first file, or the one that was saved. */
  fileName: string;
  count: number;
  /** Where the files come from; null when only the tab knows its address. */
  site: string | null;
  receivedBytes: number;
  /** 0 when the site didn't say. */
  totalBytes: number;
  /** The folder's own name. */
  folder: string;
  failure?: DownloadFailure;
}

export interface TabDownload extends DownloadView {
  frameName: string;
}

const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const bytes = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export function parseTabDownload(value: unknown): TabDownload | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const { id, frameName, state, fileName, count, site, receivedBytes, totalBytes, folder, failure } = raw;
  if (
    !bounded(id, 400) ||
    !bounded(frameName, 320) ||
    !(DOWNLOAD_STATES as readonly unknown[]).includes(state) ||
    !bounded(fileName, 300) ||
    !Number.isSafeInteger(count) ||
    (count as number) < 1 ||
    (site !== null && !bounded(site, 2_048)) ||
    !bytes(receivedBytes) ||
    !bytes(totalBytes) ||
    !bounded(folder, 300) ||
    (failure !== undefined && !(DOWNLOAD_FAILURES as readonly unknown[]).includes(failure))
  ) {
    return null;
  }
  return {
    id,
    frameName,
    state: state as DownloadState,
    fileName,
    count: count as number,
    site,
    receivedBytes,
    totalBytes,
    folder,
    ...(failure ? { failure: failure as DownloadFailure } : {}),
  };
}

/** Short enough that a card's two lines also show where the file comes from. */
const NAME_LENGTH = 36;
const NAME_END = 16;

/** A long name loses its middle: its ending says what the file is. */
export function shortDownloadName(name: string): string {
  const letters = Array.from(name);
  if (letters.length <= NAME_LENGTH) return name;
  return `${letters.slice(0, NAME_LENGTH - NAME_END - 1).join("").trimEnd()}…${letters.slice(-NAME_END).join("").trimStart()}`;
}

/** "report.csv", or "3 files". */
export function downloadSubject(fileName: string, count: number): string {
  return count > 1 ? `${count} files` : shortDownloadName(fileName);
}

/** A site as a person knows it: without its scheme. */
export function downloadSiteName(site: string): string {
  try {
    return new URL(site).host || site;
  } catch {
    return site;
  }
}

export function downloadQuestion(view: Pick<DownloadView, "fileName" | "count">, site: string): string {
  return `Download ${downloadSubject(view.fileName, view.count)} from ${downloadSiteName(site)}?`;
}
