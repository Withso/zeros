import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  REMOTE_GITHUB_INTENT_AGE_MS, REMOTE_GITHUB_STANDING_MS, remoteGithubSigned, RemoteGithubStandingSchema, RemoteGithubUseReplySchema,
  type RemoteGithubUse, type RemoteGithubUseReply, type RemoteSignedIntent,
} from "@zeros/protocol/remote-github";
import { canonicalRemoteJson } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { nodeRemoteCrypto } from "./device-keys";
import { decodeGithubReply, type AskGithub } from "./github-access";
import type { HostDirectory } from "./host-directory";

/** What one command gets. `none`: nobody allows that repository here now. */
export type GithubHandOut =
  | { state: "token"; token: string; expiresAt: number }
  | { state: "refused"; reason: Reason | "unavailable" }
  | { state: "none" };

/** A command starts with an access that is good for this long at least. Until then the last one serves again: each takes seconds. */
const LEFT_MS = 3 * 60_000;
/** One that doesn't work is tried again after this long: when Zeros couldn't answer, and when it said no. */
const AGAIN_MS = 60_000, AFTER_NO_MS = 60 * 60_000;
type Reason = Extract<RemoteGithubUseReply, { state: "refused" }>["reason"];
/** `answer`: what Zeros said last. Null before it was asked. */
type Row = { project: string; device_key: string; payload: string; signature: string; signed_at: number; answer: "works" | Reason | null };
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const digest = (token: Buffer) => createHash("sha256").update(token).digest("hex");

/** What the word of this device counts for here now. */
export function standingDevice(device: { controllerId: string; revoked: boolean } | undefined, directory: Pick<HostDirectory, "refusal">): "counts" | "waits" | "gone" {
  if (!device || device.revoked) return "gone";
  const refusal = directory.refusal(device.controllerId);
  return !refusal ? "counts" : refusal === "not-a-member" ? "gone" : "waits";
}

/**
 * GitHub for `git` and `gh` on a person's own computer, in that person's name: one repository for each word they gave.
 * Zeros' server checks the word again at each use and lets it count only while it lists that device for this computer.
 */
export class HostGithubStanding {
  /** Other repositories work from here on. */
  onChange: () => void = () => undefined;
  /** An access that came in, so that none leaves this computer in a chat. The one before may still count for some minutes, so each
   * repository has two names by turns. */
  onAccess: (name: string, token: Buffer) => void = () => undefined;
  private readonly given = new Map<string, number>();
  private readonly held = new Map<string, { token: Buffer; until: number }>();
  private readonly asking = new Map<string, Promise<GithubHandOut>>();
  private readonly tried = new Map<string, number>();
  /** Zeros didn't answer when these were last tried. */
  private readonly unanswered = new Set<string>();
  private trying: Promise<void> | null = null;
  private again: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly deps: {
    db: Database.Database; signer: RemoteDeviceSigner; hostId: string; profileId: string; ask: AskGithub;
    deviceKey(controllerId: string): string | undefined;
    /** `counts`: this device may connect now. `gone`: it was taken off this computer. `waits`: Zeros can't say at the moment. */
    device(deviceKey: string): "counts" | "waits" | "gone";
    /** The repositories here that have a GitHub name, one for each checkout that isn't a worktree. */
    repositories(): { project: string; gitDir: string }[];
    now?: () => number; log?: (line: string) => void;
  }) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Keeps what this device signed for one of `projects`, those it may push to. Null: it doesn't count. The newest one for a repository wins. */
  allow(controllerId: string, standing: RemoteSignedIntent, projects: readonly string[]): { until: number } | null {
    const said = this.read(standing), { hostId, profileId } = this.deps, now = this.now(), deviceKey = this.deps.deviceKey(controllerId);
    if (!said || !deviceKey || said.hostId !== hostId || said.profileId !== profileId || said.at > now + REMOTE_GITHUB_INTENT_AGE_MS ||
        said.at + REMOTE_GITHUB_STANDING_MS <= now || this.deps.device(deviceKey) !== "counts" || !projects.some(name => same(name, said.project)) ||
        !nodeRemoteCrypto.verify(deviceKey, remoteGithubSigned("standing", standing.payload), standing.signature)) return null;
    this.deps.db.prepare(`INSERT INTO host_github_standing (project, device_key, payload, signature, signed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (project) DO UPDATE SET device_key = excluded.device_key, payload = excluded.payload, signature = excluded.signature,
        signed_at = excluded.signed_at WHERE excluded.signed_at > signed_at`).run(said.project, deviceKey, standing.payload, standing.signature, said.at);
    this.tried.delete(said.project.toLowerCase());
    void this.try();
    return { until: this.row(said.project)!.signed_at + REMOTE_GITHUB_STANDING_MS };
  }

  /** What this computer may use, until when, and what Zeros said last. */
  list(): { project: string; until: number; answer: Row["answer"] }[] {
    const here = this.deps.repositories();
    return this.rows().flatMap(row => {
      const project = here.find(each => same(each.project, row.project))?.project, until = row.signed_at + REMOTE_GITHUB_STANDING_MS;
      return project && until > this.now() && this.deps.device(row.device_key) === "counts" ? [{ project, until, answer: row.answer }] : [];
    });
  }

  /** Those that worked when they were last tried: for them Zeros comes before this computer's own login, and only for them. */
  projects(): string[] { return this.list().filter(each => this.works(each)).map(each => each.project); }

  /** Those that Zeros couldn't answer for when they were last tried. */
  away(): string[] { return this.list().filter(each => this.unanswered.has(each.project.toLowerCase())).map(each => each.project); }

  checkouts(): { project: string; gitDir: string }[] { return this.deps.repositories(); }

  private works({ project, answer }: Pick<Row, "project" | "answer">): boolean { return answer === "works" && !this.unanswered.has(project.toLowerCase()); }

  /** `rejected`: the SHA-256 of an access that GitHub turned down. `branch`: for a push to this one of GitHub's, which Zeros decides
   * each time. */
  async access(project: string, rejected?: string, branch?: string | null): Promise<GithubHandOut> {
    const key = project.toLowerCase(), held = this.held.get(key);
    if (held && rejected === digest(held.token)) this.drop(project);
    const row = this.list().some(each => same(each.project, project)) && this.row(project);
    if (!row) {
      this.drop(project);
      this.onChange();
      return { state: "none" };
    }
    if (branch) return this.ask(row, branch);
    const now = this.held.get(key);
    if (now && now.until - this.now() >= LEFT_MS) return { state: "token", token: now.token.toString("ascii"), expiresAt: now.until };
    let asked = this.asking.get(key);
    if (!asked) {
      asked = this.ask(row).finally(() => this.asking.delete(key));
      this.asking.set(key, asked);
    }
    return asked;
  }

  /** Tries those that don't work, one after the other, now and again later. An address changes to Zeros' login only once GitHub has let it in. */
  try(): Promise<void> {
    return this.trying ??= (async () => {
      while (!this.stopped) {
        const waiting = this.list().filter(each => !this.works(each)).map(({ project, answer }) => {
          const key = project.toLowerCase(), now = this.now(), tried = this.tried.get(key) ?? 0;
          // Somebody may have set the clock back.
          return { project, wait: tried > now ? 0 : tried + (answer && !this.unanswered.has(key) ? AFTER_NO_MS : AGAIN_MS) - now };
        }).sort((a, b) => a.wait - b.wait), next = waiting[0];
        if (!next || next.wait > 0) {
          clearTimeout(this.again);
          this.again = next && setTimeout(() => void this.try(), next.wait).unref();
          return;
        }
        this.tried.set(next.project.toLowerCase(), this.now());
        await this.access(next.project);
      }
    })().catch(error => this.say((error as NodeJS.ErrnoException).code ?? "unknown")).finally(() => { this.trying = null; });
  }

  /** Zeros' list of devices or the repositories here changed. What a device signed goes with it for good. */
  changed(): void {
    for (const row of this.rows()) if (this.deps.device(row.device_key) === "gone") this.deps.db.prepare("DELETE FROM host_github_standing WHERE project = ?").run(row.project);
    const left = new Set(this.list().map(each => each.project.toLowerCase()));
    for (const project of [...this.held.keys()]) if (!left.has(project)) this.drop(project);
    this.onChange();
    void this.try();
  }

  /** The person switched GitHub off. Their app gives new permissions once it is on again. */
  end(): void {
    this.deps.db.prepare("DELETE FROM host_github_standing").run();
    this.dropAll();
    this.onChange();
  }

  /** Forgets every access, also one that is still on its way. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.again);
    this.dropAll();
  }

  private dropAll(): void { for (const project of [...this.held.keys()]) this.drop(project); }

  private rows(): Row[] { return this.deps.db.prepare("SELECT * FROM host_github_standing ORDER BY project").all() as Row[]; }

  private row(project: string): Row | undefined {
    return this.deps.db.prepare("SELECT * FROM host_github_standing WHERE project = ?").get(project) as Row | undefined;
  }

  private read({ payload }: { payload: string }) {
    try { return RemoteGithubStandingSchema.parse(JSON.parse(payload)); } catch { return null; }
  }

  private drop(project: string): void {
    const key = project.toLowerCase(), held = this.held.get(key);
    if (!held) return;
    this.held.delete(key);
    held.token.fill(0);
  }

  private async ask(row: Row, branch?: string): Promise<GithubHandOut> {
    const { signer, hostId, profileId } = this.deps, started = this.now(), known = this.rows();
    const payload = canonicalRemoteJson({ format: 1, hostId, profileId, operationId: randomUUID(), at: started,
      standing: { payload: row.payload, deviceKey: row.device_key, signature: row.signature }, ...(branch && { branch }) } satisfies RemoteGithubUse);
    let reply;
    try {
      const bytes = await this.deps.ask({ payload, keyId: createHash("sha256").update(signer.publicKey).digest("base64url").slice(0, 16), signature: signer.sign(remoteGithubSigned("use", payload)) });
      try { reply = decodeGithubReply(bytes, RemoteGithubUseReplySchema); } finally { bytes.fill(0); }
    } catch { /* below */ }
    // The database may be closed by now.
    if (this.stopped) {
      if (reply?.state === "token") reply.token.fill(0);
      return { state: "refused", reason: "unavailable" };
    }
    const key = row.project.toLowerCase(), silent = this.unanswered.has(key);
    if (reply?.state === "token") {
      const until = started + reply.expiresInMs;
      this.drop(row.project);
      if (this.row(row.project)?.signature !== row.signature || this.deps.device(row.device_key) !== "counts") {
        reply.token.fill(0);
        return { state: "refused", reason: "ended" };
      }
      this.unanswered.delete(key);
      this.answered(row, "works", silent);
      this.held.set(key, { token: reply.token, until });
      const count = this.given.get(key) ?? 0;
      this.given.set(key, count + 1);
      this.onAccess(`GitHub access ${[...this.given.keys()].indexOf(key) * 2 + count % 2 + 1}`, reply.token);
      return { state: "token", token: reply.token.toString("ascii"), expiresAt: until };
    }
    const reason = reply?.state === "refused" ? reply.reason : "unavailable";
    // Only about this push.
    if (reason === "default-branch") return { state: "refused", reason };
    if (reply || !silent) this.say(reason);
    if (reason === "switched-off") {
      // That is about every repository. One that was allowed again meanwhile stays.
      for (const each of known) if (this.forget(each)) this.drop(each.project);
      this.onChange();
      return { state: "refused", reason };
    }
    this.tried.set(key, this.now());
    if (reason === "unavailable") {
      this.unanswered.add(key);
      if (!silent) this.onChange();
    } else {
      this.unanswered.delete(key);
      this.answered(row, reason);
      this.drop(row.project);
    }
    void this.try();
    return { state: "refused", reason };
  }

  private say(why: string): void { (this.deps.log ?? (line => console.error(line)))(`GitHub for git and gh stopped: ${why}`); }

  private forget({ project, signature }: Row): boolean {
    return this.deps.db.prepare("DELETE FROM host_github_standing WHERE project = ? AND signature = ?").run(project, signature).changes > 0;
  }

  /** `changed`: this repository goes another way from here on, also with the same answer. */
  private answered(row: Row, answer: "works" | Reason, changed = false): void {
    // The person's app gives another word when it counts again.
    if (answer === "ended") this.forget(row);
    else this.deps.db.prepare("UPDATE host_github_standing SET answer = ? WHERE project = ? AND signature = ?").run(answer, row.project, row.signature);
    if (changed || answer !== row.answer) this.onChange();
  }
}
