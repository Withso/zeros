import { randomInt } from "node:crypto";
import { mcpSecretForms } from "@zeros/protocol/mcp-secret-forms";

/**
 * Safeguard 3: a turn whose output repeats a credential this host holds is
 * stopped before any of that output is published.
 *
 * Every value is fingerprinted in the forms it may be shown in: as written,
 * without an auth scheme, decoded when it is readable base64, as base64 at
 * each byte alignment, and as hex in either case; a value that is itself
 * base64 or hex also by its bytes. A JWT counts by its signature alone, since
 * every JWT starts alike. Forms and output alike are compared after NFKC and
 * with everything but ASCII letters and digits removed, so spaces, line
 * breaks, quotes, zero-width marks and full-width letters can't split a
 * match. Any 20 consecutive characters of a form match.
 *
 * Only fingerprints are kept: two polynomial rolling hashes over different
 * primes below 2^26, with bases chosen at random per process, in an
 * open-addressing table that is zeroed when it is rebuilt and when the host
 * stops. Buffers made along the way are zeroed after hashing. Strings can't
 * be: those live only while a value is fingerprinted. This is no secrecy
 * boundary (the same process holds the Relay token and the device key), and
 * no defence against an agent that disguises a value on purpose; it catches
 * a credential repeated as is or encoded.
 */
export const TRIPWIRE_WINDOW = 20;
/** Shown, as the turn's last text, when the tripwire ends it. Fixed: it never names what matched. */
export const HOST_TRIPWIRE_TEXT = "The host stopped this turn: its output matched a credential the host holds.";

const P1 = 67_108_859;
const P2 = 67_108_837;
const EMPTY = 0;
/** An environment value counts only when it looks random: a path or a host name doesn't. */
const ENV_MIN_ENTROPY_BITS = 3.5;

/** ASCII letters and digits as 1-62; every other character as 0. */
const CODE = (() => {
  const table = new Uint8Array(128);
  let next = 1;
  for (const [from, to] of [["0", "9"], ["A", "Z"], ["a", "z"]] as const)
    for (let code = from.charCodeAt(0); code <= to.charCodeAt(0); code++) table[code] = next++;
  return table;
})();

/** The letters and digits a character shows as, after NFKC: none for punctuation, spaces and marks. */
function codesOf(character: string): number[] {
  const code = character.charCodeAt(0);
  if (character.length === 1 && code < 128) return CODE[code] ? [CODE[code]!] : [];
  const codes: number[] = [];
  for (const unit of character.normalize("NFKC")) {
    const value = unit.charCodeAt(0);
    if (unit.length === 1 && value < 128 && CODE[value]) codes.push(CODE[value]!);
  }
  return codes;
}

/** The text as the matcher compares it: letters and digits only, after NFKC. */
export function normalizedForMatch(text: string): string {
  let out = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (character.length === 1 && code < 128) {
      if (CODE[code]) out += character;
    } else out += character.normalize("NFKC").replace(/[^A-Za-z0-9]/g, "");
  }
  return out;
}

function shannonBits(text: string): number {
  const counts = new Map<string, number>();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}

/**
 * The secret in an environment value, or null when it doesn't look like one:
 * a path, an address without a password, text with spaces, or anything short
 * or too regular (low entropy). For an address with a password, the password.
 */
export function secretValueOf(value: string): string | null {
  let candidate = value.trim();
  if (!candidate || /\s/.test(candidate) || /^(?:[A-Za-z]:)?[\\/](?:[^\\/]+[\\/])+/.test(candidate)) return null;
  if (/^[A-Za-z][\w+.-]*:/.test(candidate)) {
    let password = "";
    try {
      password = decodeURIComponent(new URL(candidate).password);
    } catch {
      // Not an address: a scheme-like prefix such as `unix:path=` names a place, not a secret.
    }
    if (!password) return null;
    candidate = password;
  }
  const normalized = normalizedForMatch(candidate);
  return normalized.length >= TRIPWIRE_WINDOW && shannonBits(normalized) >= ENV_MIN_ENTROPY_BITS ? candidate : null;
}

/** Base64 of `bytes` at each of the three byte offsets it can start at inside longer data, without the edge characters. */
function base64Cores(bytes: Buffer): string[] {
  const cores: string[] = [];
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const encoded = padded.toString("base64").replace(/=+$/, "");
    padded.fill(0);
    cores.push(encoded.slice([0, 2, 3][offset]!, Math.floor(((offset + bytes.length) * 8) / 6)));
  }
  return cores;
}

function bytesForms(bytes: Buffer): string[] {
  const hex = bytes.toString("hex");
  return [...base64Cores(bytes), hex, hex.toUpperCase()];
}

/** The bytes a base64, base64url or hex value encodes, when it is one and long enough to be a key. */
function encodedBytes(value: string): Buffer | null {
  if (/^(?:[0-9a-fA-F]{2}){16,}$/.test(value)) return Buffer.from(value, "hex");
  if (value.length >= TRIPWIRE_WINDOW && /^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    const bytes = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64");
    if (bytes.length >= 15) return bytes;
    bytes.fill(0);
  }
  return null;
}

/** Every form a value may be shown in, before normalizing. */
export function credentialForms(value: Buffer | string): string[] {
  if (Buffer.isBuffer(value)) return bytesForms(value);
  const trimmed = value.trim();
  // A JWT's header and claims are shared or readable: its signature is the secret part.
  const jwt = /^eyJ[\w-]*\.[\w-]*\.([\w-]{16,})$/.exec(trimmed);
  if (jwt) return credentialForms(jwt[1]!);
  const forms = new Set(mcpSecretForms([trimmed], 1));
  const utf8 = Buffer.from(trimmed, "utf8");
  for (const form of bytesForms(utf8).slice(3)) forms.add(form);
  utf8.fill(0);
  const decoded = encodedBytes(trimmed);
  if (decoded) {
    for (const form of bytesForms(decoded)) forms.add(form);
    decoded.fill(0);
  }
  return [...forms];
}

interface Fingerprints { name: string; pairs: Uint32Array }

/** A stream of one turn's text, scanned as it arrives. */
export interface TripwireStream {
  /**
   * Scans more text. `release` is the text now safe to publish: all but the
   * last 19 letters and digits seen, which wait for the next piece. `match`
   * names the source that matched; nothing held or given may be published.
   */
  push(text: string): { release: string } | { match: string };
  /** The text still held: shorter than any match, so safe to publish. Scanning continues across it. */
  release(): string;
}

/** The host's credential fingerprints and the scanners that check a turn's output against them. */
export class CredentialTripwire {
  private b1: number;
  private b2: number;
  private pow1: number;
  private pow2: number;
  private readonly statics: Fingerprints[] = [];
  private readonly dynamics = new Map<string, Fingerprints>();
  private names: string[] = [];
  private table = new Uint32Array(0);
  private sources = new Uint16Array(0);
  private mask = 0;
  private dirty = false;
  private zeroed = false;
  private readonly logged = new Set<string>();

  constructor(private readonly log: (line: string) => void = line => console.error(line), random: (min: number, max: number) => number = randomInt) {
    this.b1 = random(1 << 16, P1 - 1);
    this.b2 = random(1 << 16, P2 - 1);
    this.pow1 = power(this.b1, TRIPWIRE_WINDOW - 1, P1);
    this.pow2 = power(this.b2, TRIPWIRE_WINDOW - 1, P2);
  }

  /** Registers a value for the host's lifetime. The caller still zeroes its own buffer. */
  add(name: string, value: Buffer | string | null | undefined): void {
    if (this.zeroed || value === null || value === undefined) return;
    const prints = this.fingerprint(name, [value]);
    if (prints) {
      this.statics.push(prints);
      this.dirty = true;
    } else this.notCovered(name);
  }

  /**
   * The unlock key as the platform key stores keep it: the key itself, and the base64
   * of the text the platform stores seal (`zeros.host.unlock.v1:<profile>:<hex key>`),
   * as PowerShell receives it. Only the base64 is added for that text: as
   * written it holds the profile id, which isn't secret. On macOS the
   * Keychain's wrapping key opens the entry, so it counts as the key does.
   */
  addStoredUnlockKey({ key, profileId, wrappingKey }: { key: Buffer; profileId: string; wrappingKey?: Buffer }): void {
    this.add("unlock key", key);
    const sealed = Buffer.from(`zeros.host.unlock.v1:${profileId}:${key.toString("hex")}`, "utf8");
    this.addForms("unlock key", base64Cores(sealed));
    sealed.fill(0);
    if (wrappingKey) this.add("unlock wrapping key", wrappingKey);
  }

  /** Registers forms exactly as given, for the host's lifetime. */
  private addForms(name: string, forms: string[]): void {
    if (this.zeroed) return;
    const prints = this.fingerprintForms(name, forms);
    if (prints) {
      this.statics.push(prints);
      this.dirty = true;
    }
  }

  /**
   * Replaces what a re-read source holds. `null` means it couldn't be read
   * this time: the last good fingerprints stay. An empty list means it holds
   * nothing (it is gone).
   */
  setSource(name: string, values: Array<Buffer | string> | null): void {
    if (this.zeroed || values === null) return;
    const previous = this.dynamics.get(name);
    const prints = values.length ? this.fingerprint(name, values) : null;
    if (previous) previous.pairs.fill(0);
    if (prints) this.dynamics.set(name, prints);
    else {
      this.dynamics.delete(name);
      if (values.length) this.notCovered(name);
    }
    this.dirty = true;
  }

  /** Reads changeable sources again; here every source is registered once, so there is nothing to read. */
  refresh(_force?: boolean): void {}

  /** Logs once that a source can't be covered, by its name only. */
  notCovered(name: string): void {
    if (this.logged.has(name)) return;
    this.logged.add(name);
    this.log(`credential tripwire: not covered: ${name}`);
  }

  /** Logs a match: the source's name and the turn, never the text. */
  matched(name: string, turnId: string): void {
    this.log(`credential tripwire: stopped turn ${turnId}: its output matched ${name}`);
  }

  /** The name of the source a whole field matches, or null. */
  scan(text: string): string | null {
    const result = this.stream().push(text);
    return "match" in result ? result.match : null;
  }

  stream(): TripwireStream {
    const ring = new Uint8Array(TRIPWIRE_WINDOW);
    let seen = 0;
    let h1 = 0;
    let h2 = 0;
    let held = "";
    // Where in `held` each of its letters and digits starts.
    let starts: number[] = [];
    return {
      push: text => {
        this.build();
        let offset = held.length;
        for (const character of text) {
          for (const code of codesOf(character)) {
            const slot = seen % TRIPWIRE_WINDOW;
            if (seen >= TRIPWIRE_WINDOW) {
              const out = ring[slot]!;
              h1 = (h1 - ((out * this.pow1) % P1) + P1) % P1;
              h2 = (h2 - ((out * this.pow2) % P2) + P2) % P2;
            }
            ring[slot] = code;
            h1 = (h1 * this.b1 + code) % P1;
            h2 = (h2 * this.b2 + code) % P2;
            seen++;
            starts.push(offset);
            if (seen >= TRIPWIRE_WINDOW) {
              const match = this.lookup(h1, h2);
              if (match !== null) {
                held = "";
                starts = [];
                return { match };
              }
            }
          }
          offset += character.length;
        }
        held += text;
        const keep = TRIPWIRE_WINDOW - 1;
        if (starts.length <= keep) return { release: "" };
        const cut = starts[starts.length - keep]!;
        const release = held.slice(0, cut);
        held = held.slice(cut);
        starts = starts.slice(starts.length - keep).map(start => start - cut);
        return { release };
      },
      release: () => {
        const text = held;
        held = "";
        starts = [];
        return text;
      },
    };
  }

  /** Zeroes every fingerprint, the table and the bases; nothing matches or registers afterwards. */
  zero(): void {
    this.zeroed = true;
    for (const prints of [...this.statics, ...this.dynamics.values()]) prints.pairs.fill(0);
    this.statics.length = 0;
    this.dynamics.clear();
    this.table.fill(0);
    this.sources.fill(0);
    this.table = new Uint32Array(0);
    this.sources = new Uint16Array(0);
    this.mask = 0;
    this.b1 = this.b2 = this.pow1 = this.pow2 = 0;
    this.dirty = false;
  }

  private fingerprint(name: string, values: Array<Buffer | string>): Fingerprints | null {
    return this.fingerprintForms(name, values.flatMap(value => credentialForms(value)));
  }

  private fingerprintForms(name: string, forms: string[]): Fingerprints | null {
    const windows: number[] = [];
    for (const form of forms) {
      const normalized = normalizedForMatch(form);
      if (normalized.length < TRIPWIRE_WINDOW) continue;
      let h1 = 0;
      let h2 = 0;
      for (let index = 0; index < normalized.length; index++) {
        const code = CODE[normalized.charCodeAt(index)]!;
        if (index >= TRIPWIRE_WINDOW) {
          const out = CODE[normalized.charCodeAt(index - TRIPWIRE_WINDOW)]!;
          h1 = (h1 - ((out * this.pow1) % P1) + P1) % P1;
          h2 = (h2 - ((out * this.pow2) % P2) + P2) % P2;
        }
        h1 = (h1 * this.b1 + code) % P1;
        h2 = (h2 * this.b2 + code) % P2;
        if (index >= TRIPWIRE_WINDOW - 1) windows.push(h1, h2);
      }
    }
    if (!windows.length) return null;
    const pairs = Uint32Array.from(windows);
    windows.fill(0);
    return { name, pairs };
  }

  private build(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const all = [...this.statics, ...this.dynamics.values()];
    const entries = all.reduce((sum, prints) => sum + prints.pairs.length / 2, 0);
    let capacity = 16;
    while (capacity < entries * 2) capacity *= 2;
    this.table.fill(0);
    this.sources.fill(0);
    this.table = new Uint32Array(capacity * 2);
    this.sources = new Uint16Array(capacity);
    this.mask = capacity - 1;
    this.names = all.map(prints => prints.name);
    all.forEach((prints, source) => {
      for (let index = 0; index < prints.pairs.length; index += 2) this.insert(prints.pairs[index]!, prints.pairs[index + 1]!, source);
    });
  }

  private slot(h1: number, h2: number): number {
    return ((Math.imul(h1, 0x9e3779b1) ^ h2) >>> 0) & this.mask;
  }

  private insert(h1: number, h2: number, source: number): void {
    for (let slot = this.slot(h1, h2); ; slot = (slot + 1) & this.mask) {
      const stored = this.table[slot * 2]!;
      if (stored === EMPTY) {
        this.table[slot * 2] = h1 + 1;
        this.table[slot * 2 + 1] = h2;
        this.sources[slot] = source;
        return;
      }
      if (stored === h1 + 1 && this.table[slot * 2 + 1] === h2) return;
    }
  }

  private lookup(h1: number, h2: number): string | null {
    if (!this.mask) return null;
    for (let slot = this.slot(h1, h2); ; slot = (slot + 1) & this.mask) {
      const stored = this.table[slot * 2]!;
      if (stored === EMPTY) return null;
      if (stored === h1 + 1 && this.table[slot * 2 + 1] === h2) return this.names[this.sources[slot]!] ?? "a credential";
    }
  }
}

function power(base: number, exponent: number, modulus: number): number {
  let result = 1;
  for (let index = 0; index < exponent; index++) result = (result * base) % modulus;
  return result;
}
