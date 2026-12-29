import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { DriveMachine } from "@zeros/drive-machine";
import { driveGuide } from "@zeros/drive-machine/instructions";
import { DriveError } from "@zeros/protocol/drive/names";
import type { CloudV2ControlFrame } from "@zeros/protocol/cloud-v2-relay";
import { commandRunner } from "./workspace/commands";
import type { WorkspaceScope } from "./workspace/scope";

export type DriveBinding = NonNullable<Extract<CloudV2ControlFrame, { t: "config" }>["drive"]>;
export type RequestTicket = (binding: DriveBinding, signal: AbortSignal) => Promise<unknown>;
const reply = z.object({
  ticket: z.string().min(1),
  origin: z.url(),
  expires: z.number().int(),
  drives: z
    .array(z.object({ id: z.uuid(), project: z.uuid(), kind: z.enum(["project", "private"]) }))
    .min(1)
    .max(2),
});

// The backup and the Mac both enumerate Git's ordinary files. A tracked
// path or an overriding negation is not a safe place to publish a Drive.
async function exclude(scope: WorkspaceScope, names: string[]) {
  if (scope.root !== scope.workspaceRoot) return;
  const run = commandRunner(scope.root);
  const git = async (...args: string[]) =>
    (await run("git", args, { readOnly: true, allowExitCodes: [1] })).stdout.trim();
  if (await git("ls-files", "--", ...names)) throw Error("Tracked Drive folder");
  const hidden = async () =>
    (await git("check-ignore", "--", ...names.map((n) => n + "/"))).split("\n").filter(Boolean).length === names.length;
  if (await hidden()) return;
  const path = resolve(scope.root, await git("rev-parse", "--git-path", "info/exclude"));
  await mkdir(dirname(path), { recursive: true });
  const current = await readFile(path, "utf8").catch(() => "");
  const rules = names.map((name) => "/" + name + "/").filter((rule) => !current.split("\n").includes(rule));
  if (rules.length) await appendFile(path, "\n" + rules.join("\n") + "\n");
  if (!(await hidden())) throw Error("Drive folders must be ignored");
}

const privateUnavailable = "The Private Drive is available only in your own private workspace of a personal project.";

export class CloudDrive {
  private machine?: DriveMachine;
  private primary?: string;
  private personal?: string;
  private identity?: string;
  private timer?: NodeJS.Timeout;
  private controller = new AbortController();
  private opening?: Promise<void>;
  private refreshing?: Promise<void>;
  private ended = false;
  private since?: number;
  private retry = 1000;
  constructor(
    readonly binding: DriveBinding,
    private scope: WorkspaceScope,
    private directory: string,
    private issue: RequestTicket,
    private log?: (s: string) => void,
    private now: () => number = Date.now,
  ) {}
  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (!this.ended) this.timer = setTimeout(() => this.start(), ms).unref();
  }
  start() {
    if (this.ended || this.refreshing) return;
    this.refreshing = this.open()
      .catch(() => {
        if (this.ended) return;
        this.schedule(this.retry);
        this.retry = Math.min(60000, this.retry * 2);
      })
      .finally(() => {
        this.refreshing = undefined;
      });
  }
  private async open() {
    const { binding, scope } = this;
    const raw = await this.issue(binding, this.controller.signal);
    if (this.ended) return;
    if (raw === null) {
      this.revoke();
      return;
    }
    const { origin, ticket, drives, expires } = reply.parse(raw);
    const project = drives.find((d) => d.kind === "project");
    if (
      !project ||
      drives.some((d) => d.project !== binding.project) ||
      new Set(drives.map((d) => d.kind)).size !== drives.length
    )
      throw Error("Invalid Drive binding");
    const folders = drives
      .filter((d) => d.kind === "project" || binding.private)
      .map((d) => ({
        drive: d.id,
        root: join(scope.workspaceRoot, ".context", d.kind === "project" ? "drive" : "drive-private"),
      }));
    const identity = JSON.stringify([origin, ...folders.map((f) => f.drive).sort()]);
    if (this.machine && identity !== this.identity) {
      this.revoke();
      return;
    }
    if (this.machine) await this.machine.renew(ticket);
    else {
      await exclude(scope, binding.private ? [".context/drive", ".context/drive-private"] : [".context/drive"]);
      if (this.ended) return;
      this.identity = identity;
      this.primary = project.id;
      this.personal = binding.private ? drives.find((d) => d.kind === "private")?.id : undefined;
      this.machine = new DriveMachine({
        directory: join(dirname(this.directory), "drive", scope.workspace.id),
        origin,
        ticket,
        folders,
        report: (_, reason) => {
          if (reason === "removed" || reason === "replaced") this.revoke();
          else if (reason === "expired") this.schedule(0);
          else this.log?.("[drive] " + reason);
        },
      });
      // Network retries belong to the machine. Configuration and startup
      // must not wait for the inventory or an unavailable room.
      this.opening = this.machine.start().catch(() => {});
    }
    this.retry = 1000;
    this.schedule(Math.max(1000, Math.min(3590000, expires - Date.now() - 10000)));
  }
  private revoke() {
    this.ended = true;
    clearTimeout(this.timer);
    this.controller.abort();
    void this.machine?.renew(null);
  }
  async waitForOpening() {
    if (this.ended) return;
    // Do not delay an agent for the whole inventory in a large room.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          if (!this.opening) await this.refreshing;
          await this.opening;
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  get available() {
    return !!this.machine && !this.ended;
  }
  get busy() {
    if (!this.machine?.pending || this.ended) {
      this.since = undefined;
      return false;
    }
    this.since ??= this.now();
    return this.now() - this.since < 60000;
  }
  guide() {
    if (!this.available) return "";
    const has = (name: string) => this.machine!.has(this.primary!, name);
    const intro = driveGuide(has("memory.md"), has("agents.md"), true).replaceAll(
      "{WORKSPACE_DIR}",
      this.scope.workspaceRoot,
    );
    return (
      intro +
      " " +
      (this.personal
        ? 'Your private files are in .context/drive-private/. Use ["drive", "--private", "list"] for that Drive.'
        : privateUnavailable)
    );
  }
  async run(args: string[], chatId: string, signal: AbortSignal, assertWrite: () => void) {
    if (!this.available) throw new DriveError("Drive unavailable.");
    // Only interpret the command's path operand. An addition may itself
    // contain a path or the word "--private" as text.
    const [group, verb, operand] = args;
    const root = this.scope.workspaceRoot + "/";
    const path = operand?.startsWith(root) ? operand.slice(root.length) : operand;
    const prefix = /^(?:\.\/)*\.context\/drive-private(?:\/|$)/;
    const byPath = ["list", "history", "restore", "get", "delete", "add"].includes(verb) && prefix.test(path ?? "");
    const byFlag = verb === "--private" || (verb === "list" && operand === "--private");
    let target = this.primary!;
    if (byFlag || byPath) {
      if (!this.personal) throw new DriveError(privateUnavailable);
      target = this.personal;
      if (byPath) {
        const file = path!.replace(prefix, "");
        args = [group, verb, ...(file ? [file] : []), ...args.slice(3)];
      } else args = verb === "--private" ? [group, ...args.slice(2)] : [group, verb, ...args.slice(3)];
    }
    return this.machine!.command(target, args, {
      workspace: this.scope.workspaceRoot,
      workspaceId: this.scope.workspace.id,
      chatId,
      signal,
      assertWrite,
    });
  }
  async stop(flush = false) {
    clearTimeout(this.timer);
    this.controller.abort();
    const machine = this.machine;
    this.ended = true;
    if (!machine) return;
    if (flush) {
      const signal = AbortSignal.timeout(12000);
      await Promise.race([
        machine.drain(signal).catch(() => {}),
        new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
      ]);
      if (machine.pending) this.log?.("[drive] pending saves=" + machine.pending);
    }
    this.machine = undefined;
    const close = machine.stop();
    if (flush) void close.catch(() => {});
    else await close;
  }
}
