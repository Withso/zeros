import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { PAIRING_ALIAS } from "./controller-identity";
import { PAIRED_HOSTS_LIMIT } from "./paired-hosts";

const FILE = "reconnect.json";
const Aliases = z.array(z.string().regex(PAIRING_ALIAS)).max(PAIRED_HOSTS_LIMIT);

/**
 * The pairings one account connects by itself at the next start: the person
 * pressed Connect and has not pressed Disconnect since. Kept by alias, so a
 * computer paired again waits for a Connect of its own.
 */
export class ReconnectList {
  constructor(private readonly root: string) {}

  /** Nothing is connected on a list that can't be read. */
  aliases(): readonly string[] {
    return this.read() ?? [];
  }

  /** `paired`: every alias still in use. Any other is dropped. */
  set(alias: string, on: boolean, paired: readonly string[]): void {
    const current = this.read();
    if (current?.includes(alias) === on) return;
    const others = (current ?? []).filter(entry => entry !== alias && paired.includes(entry));
    writePrivateFile(this.root, FILE, JSON.stringify(on ? [...others, alias] : others), { exclusive: false });
  }

  private read(): string[] | null {
    try {
      const text = readPrivateFile(this.root, FILE, 16 * 1024);
      return text === null ? [] : Aliases.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }
}
