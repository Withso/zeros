import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { changeDirectory, ensurePrivateDirectory, readPrivateFile, writeNewPrivateFile } from "./controller-identity";

type Repository = { hostId: string; profileId: string; pairingAlias: string; repositoryId: string };
export type GithubConfirmation = (input: Readonly<Repository & { project: string }>) => Promise<boolean>;
const digest = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

/** Account-private, pairing-bound decisions. A different name invalidates the previous answer even when declined. `once`: a question that
 * the app asks by itself, so a no to it is kept as well. Whoever asks because the person pressed something still asks. */
export class GithubAgreements {
  private readonly pending = new Map<string, { project: string; result: Promise<boolean> }>();

  constructor(private readonly root: string, private readonly ask?: GithubConfirmation) {}

  /** Whether they said yes to exactly this before. It asks nothing. */
  agreed({ hostId, profileId, pairingAlias, repositoryId, project }: Repository & { project: string }): boolean {
    const key = digest(hostId, profileId, pairingAlias, repositoryId);
    try { return readPrivateFile(join(ensurePrivateDirectory(join(this.root, "github-approvals")), key), 64) === digest(key, project); } catch { return false; }
  }

  async allows(input: Repository & { project: string | null }, ask = this.ask, once = false) {
    const { hostId, profileId, pairingAlias, repositoryId, project } = input;
    const key = digest(hostId, profileId, pairingAlias, repositoryId);
    const active = this.pending.get(key);
    if (active?.project === project) return active.result;
    this.pending.delete(key);
    const valid = RemoteGithubProjectSchema.safeParse(project);
    try {
      const dir = ensurePrivateDirectory(join(this.root, "github-approvals"));
      const file = join(dir, key);
      const stored = readPrivateFile(file, 64), declined = valid.success && stored === digest(key, "declined", valid.data);
      if (declined && (once || !ask)) return false;
      if (stored !== null) {
        if (valid.success && stored === digest(key, valid.data)) return true;
        changeDirectory(dir, () => unlinkSync(file));
      }
      if (!valid.success || !ask) return false;
      const question = Object.freeze({ hostId, profileId, pairingAlias, repositoryId, project: valid.data });
      const result = Promise.resolve().then(() => ask(question)).then(answer => {
        if (this.pending.get(key)?.result !== result) return false;
        if (answer === true) changeDirectory(dir, () => writeNewPrivateFile(file, digest(key, valid.data)));
        else if (once || declined) changeDirectory(dir, () => writeNewPrivateFile(file, digest(key, "declined", valid.data)));
        return answer === true;
      }).catch(() => false).finally(() => {
        if (this.pending.get(key)?.result === result) this.pending.delete(key);
      });
      this.pending.set(key, { project: valid.data, result });
      return result;
    } catch { return false; }
  }
}
