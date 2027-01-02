import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { PAIRING_ALIAS } from "./controller-identity";
import { PAIRED_HOSTS_LIMIT } from "./paired-hosts";

const Aliases = z.array(z.string().regex(PAIRING_ALIAS)).max(PAIRED_HOSTS_LIMIT);

/** Pairings by alias, so a computer paired again starts anew. */
class PairingFile {
  constructor(private readonly root: string, private readonly file: string) {}

  /** Null: it can't be read. */
  read(): string[] | null {
    try {
      const text = readPrivateFile(this.root, this.file, 16 * 1024);
      return text === null ? [] : Aliases.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }

  write(aliases: readonly string[]): void {
    writePrivateFile(this.root, this.file, JSON.stringify(aliases), { exclusive: false });
  }
}

/** `paired`: every alias still in use. Any other is dropped. */
const changed = (current: readonly string[], alias: string, on: boolean, paired: readonly string[]) => {
  const others = current.filter(entry => entry !== alias && paired.includes(entry));
  return on ? [...others, alias] : others;
};

/** Some of an account's pairings. */
export class PairingList {
  private readonly file: PairingFile;
  constructor(root: string, name: "reconnect.json" | "no-access.json" | "taken-off.json" | "added-again.json") { this.file = new PairingFile(root, name); }

  /** None on a list that can't be read. */
  aliases(): readonly string[] {
    return this.file.read() ?? [];
  }

  set(alias: string, on: boolean, paired: readonly string[]): void {
    const current = this.file.read();
    if (current?.includes(alias) !== on) this.file.write(changed(current ?? [], alias, on, paired));
  }
}

/**
 * The pairings one account connects by itself at the next start: the person
 * pressed Connect and has not pressed Disconnect since.
 */
export class ReconnectList extends PairingList {
  constructor(root: string) { super(root, "reconnect.json"); }
}

/**
 * How this device's access to the person's own computer ended. `refused` and
 * `revoked`: only the computer's word so far, that this device isn't one of its
 * own any more or that somebody there ended it. Zeros' list then tells which one
 * the person hears: `computer` ended it, or it left the `account`.
 */
export type Ending = "refused" | "revoked" | "computer" | "account";
const Endings = z.array(z.tuple([z.string().regex(PAIRING_ALIAS), z.enum(["refused", "revoked", "computer", "account"])])).max(PAIRED_HOSTS_LIMIT);

export class EndingList {
  constructor(private readonly root: string) {}

  /** None on a list that can't be read. */
  of(alias: string): Ending | undefined { return this.read().get(alias); }

  /** `paired`: every alias still in use. Any other is dropped. */
  set(alias: string, ending: Ending | undefined, paired: readonly string[]): void {
    const rows = this.read();
    if (rows.get(alias) === ending) return;
    rows.delete(alias);
    if (ending) rows.set(alias, ending);
    writePrivateFile(this.root, "endings.json", JSON.stringify([...rows].filter(([key]) => paired.includes(key))), { exclusive: false });
  }

  private read(): Map<string, Ending> {
    try {
      return new Map(Endings.parse(JSON.parse(readPrivateFile(this.root, "endings.json", 16 * 1024) ?? "[]")));
    } catch {
      return new Map();
    }
  }
}

const Registered = z.strictObject({ session: z.string().min(1).max(512), aliases: Aliases });

/** The pairings whose own key Zeros has named for their computer. One that it no longer names was removed there. */
export class ListedPairings {
  private readonly file: PairingFile;
  constructor(private readonly root: string) { this.file = new PairingFile(root, "listed.json"); }

  /** On a list that can't be read, none was. */
  has(alias: string): boolean { return this.file.read()?.includes(alias) ?? false; }

  add(alias: string, paired: readonly string[]): void {
    const current = this.file.read();
    if (!current?.includes(alias)) this.file.write(changed(current ?? [], alias, true, paired));
  }

  /** Whether Zeros has it under this sign-in. On a file that can't be read, it hasn't. */
  registered(session: string, alias: string): boolean { return this.under(session).includes(alias); }

  register(session: string, alias: string, paired: readonly string[]): void {
    writePrivateFile(this.root, "registered.json", JSON.stringify({ session, aliases: changed(this.under(session), alias, true, paired) }), { exclusive: false });
  }

  private under(session: string): readonly string[] {
    try {
      const saved = Registered.parse(JSON.parse(readPrivateFile(this.root, "registered.json", 16 * 1024) ?? "null"));
      return saved.session === session ? saved.aliases : [];
    } catch {
      return [];
    }
  }
}

const LIMITS = "host-limits.json";
const EXTENSION_MS = 5 * 60_000;
const COUNTDOWN_DRIFT_MS = 10_000;
const Limit = z.tuple([z.string().regex(PAIRING_ALIAS), z.number().int().positive()]);
const Limits = z.array(Limit.optional().catch(undefined)).max(PAIRED_HOSTS_LIMIT);

/**
 * Computers that couldn't confirm access or reached their limit while offline.
 * What this device keeps of one stays closed until it answers, also after a
 * restart.
 */
export class OverdueList {
  private readonly file: PairingFile;
  /** Holds also when it could not be written. */
  private held: readonly string[] | null | undefined;
  private readonly limits: Map<string, number>;
  private written: ReadonlyMap<string, number>;
  constructor(private readonly root: string) {
    this.file = new PairingFile(root, "overdue.json");
    try {
      const rows = Limits.parse(JSON.parse(readPrivateFile(root, LIMITS, 16 * 1024) ?? "[]"));
      this.limits = new Map(rows.filter(row => row !== undefined));
    } catch {
      this.limits = new Map();
    }
    this.written = new Map(this.limits);
  }

  /** Only after sign-out removed the saved pages and names. Keep unrelated refusals. */
  static forgetLimits(root: string): void {
    const saved = new OverdueList(root), overdue = saved.file.read();
    if (overdue?.some(alias => saved.limits.has(alias)))
      saved.file.write(overdue.filter(alias => !saved.limits.has(alias)));
    removePrivateFile(root, LIMITS);
  }

  /** Only for explaining expiry. Each saved page still checks its own limit. */
  until(alias: string): number | undefined { return this.limits.get(alias); }

  answered(alias: string, until: number | undefined): void {
    if (until === undefined) this.limits.delete(alias);
    else this.limits.set(alias, until);
    // Use the exact answer here. Compare with the last successful write so small renewals add up.
    const before = this.written.get(alias);
    if (before === until) return;
    if (before !== undefined && until !== undefined && until - before < EXTENSION_MS && before - until <= COUNTDOWN_DRIFT_MS) return;
    try {
      if (!this.limits.size) removePrivateFile(this.root, LIMITS);
      else writePrivateFile(this.root, LIMITS, JSON.stringify([...this.limits]), { exclusive: false });
      this.written = new Map(this.limits);
    } catch { /* The answer still holds in this window. */ }
  }

  /** On a list that can't be read, every computer has to answer first. */
  has(alias: string): boolean {
    return this.list()?.includes(alias) ?? true;
  }

  set(alias: string, on: boolean, paired: readonly string[]): void {
    if (this.has(alias) === on && this.held) return;
    this.held = changed(this.held ?? paired, alias, on, paired);
    this.file.write(this.held);
  }

  private list() {
    return this.held === undefined ? this.held = this.file.read() : this.held;
  }
}
