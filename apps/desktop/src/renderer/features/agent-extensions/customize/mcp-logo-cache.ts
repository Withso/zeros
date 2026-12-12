// ──────────────────────────────────────────────────────────
// Customize redesign: the resolved MCP logo cache
// ──────────────────────────────────────────────────────────
//
// A resolved logo is a small data URL kept on this device, keyed by the
// server's public identity (catalog product, host or package), so a row
// renders its logo synchronously on open and never blinks. Resolution runs
// quietly in the background: entries are checked again after a week (a day
// when nothing was found), a failed refresh keeps the logo it had, and
// nothing is fetched while offline. Images are fetched by the main process
// (`tool_artwork_images`: anonymous HTTPS, public addresses only, 64 KB,
// image types only); the renderer never requests a logo itself.

import { safeToolImageSource } from "@zeros/protocol/tool-artwork";

import { getSetting, setSetting } from "../../../platform/settings";

export const MCP_LOGO_STORAGE_KEY = "customize:mcp-logos";
export const MCP_LOGO_MAX_ENTRIES = 64;
/** Largest stored image; bigger ones are scaled down before they're kept. */
export const MCP_LOGO_MAX_SOURCE = 24 * 1024;
const MAX_TOTAL = 768 * 1024;
/** Candidates looked at per target; the history of tried ones holds as many,
 * so an unchanged list is always recognised. */
export const MCP_LOGO_MAX_CANDIDATES = 8;
export const MCP_LOGO_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
export const MCP_LOGO_RETRY_MS = 24 * 60 * 60 * 1000;

interface StoredLogo {
  /** The logo, or null when no candidate produced one. */
  src: string | null;
  /** The hash of the candidate that produced `src`. */
  from: string | null;
  /** Hashes of the candidates tried at `at`. */
  tried: string[];
  /** When the logo was last checked. */
  at: number;
}

export interface McpLogoTarget {
  key: string;
  /** Image sources in lookup order: https URLs or image data URLs. */
  candidates: readonly string[];
  /** Some candidates are unknown now: a stored logo stays until they are. */
  keepCached?: boolean;
}

export interface McpLogoDeps {
  /** An https image as a bounded data URL through the main process. */
  load: (url: string) => Promise<string | null>;
  /** A stored-size version of an image, or null when it can't be kept. */
  compact: (src: string) => Promise<string | null>;
  now: () => number;
  /** Whether the page that wants this logo is still shown and online. A
   * shared resolution checks every page that joined it before each fetch and
   * before a queued follow-up: once none is shown it starts no new loads, and
   * nothing is recorded for it. */
  active?: () => boolean;
}

/** FNV-1a: a short, stable name for a candidate that may be a large data URL. */
export function candidateHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${value.length.toString(36)}.${(hash >>> 0).toString(36)}`;
}

function decodeEntry(value: unknown): StoredLogo | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<StoredLogo>;
  const src = entry.src === null ? null : typeof entry.src === "string" && entry.src.length <= MCP_LOGO_MAX_SOURCE ? safeToolImageSource(entry.src) ?? null : undefined;
  if (src === undefined || src?.startsWith("https:")) return null;
  if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) return null;
  return {
    src,
    from: typeof entry.from === "string" ? entry.from : null,
    tried: Array.isArray(entry.tried) ? entry.tried.filter((hash): hash is string => typeof hash === "string").slice(0, MCP_LOGO_MAX_CANDIDATES) : [],
    at: entry.at,
  };
}

/** The pages waiting on one resolution: it goes on while any of them is
 * shown. A caller without `active()` keeps it going. */
class Consumers {
  private always = false;
  private readonly checks = new Set<() => boolean>();
  add(deps: McpLogoDeps): void {
    if (deps.active) this.checks.add(deps.active);
    else this.always = true;
  }
  live = (): boolean => this.always || [...this.checks].some((check) => check());
}

interface Flight {
  signature: string;
  work: Promise<void>;
  consumers: Consumers;
  /** One follow-up for a target whose candidates differ, run when `work` ends. */
  next?: { target: McpLogoTarget; deps: McpLogoDeps; consumers: Consumers; work: Promise<void> };
}

const lookup = (target: McpLogoTarget) => target.candidates.slice(0, MCP_LOGO_MAX_CANDIDATES);
const signatureOf = (target: McpLogoTarget) => lookup(target).map(candidateHash).join(",");

export class McpLogoStore {
  private entries: Map<string, StoredLogo> | null = null;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly inflight = new Map<string, Flight>();

  constructor(private readonly storageKey = MCP_LOGO_STORAGE_KEY) {}

  private read(): Map<string, StoredLogo> {
    if (this.entries) return this.entries;
    const raw = getSetting<unknown>(this.storageKey, null);
    const stored = raw && typeof raw === "object" && (raw as { v?: unknown }).v === 1 ? (raw as { entries?: unknown }).entries : null;
    const entries = new Map<string, StoredLogo>();
    if (stored && typeof stored === "object") {
      for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
        const entry = decodeEntry(value);
        if (entry) entries.set(key, entry);
      }
    }
    this.entries = entries;
    this.bound();
    return entries;
  }

  /** Oldest checks go first past the entry or size bound. */
  private bound(): string[] {
    const entries = this.read();
    const evicted: string[] = [];
    const size = () => [...entries.values()].reduce((total, entry) => total + (entry.src?.length ?? 0) + 128, 0);
    while (entries.size > MCP_LOGO_MAX_ENTRIES || (entries.size > 0 && size() > MAX_TOTAL)) {
      const oldest = [...entries].reduce((a, b) => (b[1].at < a[1].at ? b : a));
      entries.delete(oldest[0]);
      evicted.push(oldest[0]);
    }
    return evicted;
  }

  private persist(): void {
    setSetting(this.storageKey, { v: 1, entries: Object.fromEntries(this.read()) });
  }

  private emit(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  /** The logo for `key`, synchronously. */
  get = (key: string | null): string | null => (key ? this.read().get(key)?.src ?? null : null);

  subscribe = (key: string | null, listener: () => void): (() => void) => {
    if (!key) return () => {};
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(key);
    };
  };

  /** Whether `target` should be resolved now: never checked, due again, or
   * a candidate ranked above the current logo hasn't been tried. A stored
   * logo under `keepCached` is never checked. */
  needsCheck(target: McpLogoTarget, now: number): boolean {
    const entry = this.read().get(target.key);
    if (!target.candidates.length || (target.keepCached && entry?.src)) return false;
    if (!entry || now - entry.at >= (entry.src ? MCP_LOGO_REFRESH_MS : MCP_LOGO_RETRY_MS)) return true;
    const hashes = lookup(target).map(candidateHash);
    const current = entry.from ? hashes.indexOf(entry.from) : -1;
    // A logo whose source isn't offered now (icons not reported yet) stays
    // until it is due; trying lower candidates would swap it back and forth.
    if (current < 0) return !entry.src && hashes.some((hash) => !entry.tried.includes(hash));
    return hashes.slice(0, current).some((hash) => !entry.tried.includes(hash));
  }

  private record(key: string, next: StoredLogo): void {
    const entries = this.read();
    const previous = entries.get(key);
    entries.delete(key);
    entries.set(key, next);
    const evicted = this.bound();
    this.persist();
    if (previous?.src !== next.src || evicted.includes(key)) this.emit(key);
    for (const other of evicted) if (other !== key) this.emit(other);
  }

  /** Tries the candidates in order and keeps the first that produces an
   * image. Nothing found keeps the logo already stored. Shared per key: the
   * same candidates join the running resolution, other candidates run once it
   * ends, with the latest target, if it still needs a check. */
  resolve(target: McpLogoTarget, deps: McpLogoDeps): Promise<void> {
    const signature = signatureOf(target);
    const running = this.inflight.get(target.key);
    if (running?.signature === signature) {
      running.consumers.add(deps);
      return running.work;
    }
    if (running) {
      // Whoever waits for the follow-up also keeps the running one going.
      running.consumers.add(deps);
      if (running.next) {
        running.next.target = target;
        running.next.deps = deps;
        running.next.consumers.add(deps);
        return running.next.work;
      }
      const next: NonNullable<Flight["next"]> = { target, deps, consumers: new Consumers(), work: Promise.resolve() };
      next.consumers.add(deps);
      next.work = running.work.catch(() => {}).then(() => {
        if (!next.consumers.live() || !this.needsCheck(next.target, next.deps.now())) return undefined;
        return this.resolve(next.target, { ...next.deps, active: next.consumers.live });
      });
      running.next = next;
      return next.work;
    }
    const consumers = new Consumers();
    consumers.add(deps);
    const work = (async () => {
      const candidates = lookup(target);
      const hashes = candidates.map(candidateHash);
      const tried: string[] = [];
      for (const [index, candidate] of candidates.entries()) {
        tried.push(hashes[index]!);
        let image: string | null = null;
        try {
          const safe = safeToolImageSource(candidate);
          if (safe?.startsWith("https:") && !consumers.live()) return;
          const loaded = !safe ? null : safe.startsWith("https:") ? await deps.load(safe) : safe;
          const usable = loaded ? safeToolImageSource(loaded) : undefined;
          if (usable && !usable.startsWith("https:")) image = await deps.compact(usable);
        } catch { image = null; }
        if (image && image.length <= MCP_LOGO_MAX_SOURCE && safeToolImageSource(image) === image) {
          this.record(target.key, { src: image, from: hashes[index]!, tried: tried.slice(-MCP_LOGO_MAX_CANDIDATES), at: deps.now() });
          return;
        }
      }
      const previous = this.read().get(target.key);
      this.record(target.key, {
        src: previous?.src ?? null,
        from: previous?.src ? previous.from : null,
        tried: [...new Set([...tried, ...(previous?.tried ?? [])])].slice(0, MCP_LOGO_MAX_CANDIDATES),
        at: deps.now(),
      });
    })().finally(() => this.inflight.delete(target.key));
    this.inflight.set(target.key, { signature, work, consumers });
    return work;
  }

  /** Test seam: forget the in-memory copy so the next read loads storage. */
  reload(): void {
    this.entries = null;
  }
}

export const mcpLogoStore = new McpLogoStore();

/** The image to store, or null when it doesn't decode: an image within the
 * stored limit as it is, a larger one scaled down to a 64 px PNG. */
export async function compactMcpLogo(src: string): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    if (src.length <= MCP_LOGO_MAX_SOURCE) return src;
    const size = 64;
    const width = image.naturalWidth || size, height = image.naturalHeight || size;
    const scale = Math.min(size / width, size / height, 1);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) return null;
    const drawWidth = width * scale, drawHeight = height * scale;
    context.drawImage(image, (size - drawWidth) / 2, (size - drawHeight) / 2, drawWidth, drawHeight);
    const out = canvas.toDataURL("image/png");
    return out.length <= MCP_LOGO_MAX_SOURCE ? safeToolImageSource(out) ?? null : null;
  } catch {
    return null;
  }
}
