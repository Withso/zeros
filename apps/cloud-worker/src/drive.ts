import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { lstatSync, renameSync } from "node:fs";
import { openBoundedDirectorySync } from "@zeros/drive-machine/directory";
import { absent, readMark } from "@zeros/drive-machine/folder-io";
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

// Never adopt the previous Drive's files as new edits. Keep that directory
// beside its journal and put it back if the original grant returns.
async function switchFolder(state: string, root: string, previous: string | undefined, drive: string) {
  const old = await readMark(root).catch((e) => {
    if (!absent(e)) throw e;
    return undefined;
  });
  if (old?.id === drive) return;
  if (old && old.id !== previous) throw new DriveError("Another Drive owns this folder.");
  const storage = openBoundedDirectorySync(state, true, 0o700);
  try {
    const parked = join(storage.path, "inactive-" + drive);
    if (!old && !lstatSync(parked, { throwIfNoEntry: false })) return;
    const parent = openBoundedDirectorySync(dirname(root), true, 0o700);
    try {
      const target = join(parent.path, basename(root));
      if (old) {
        const aside = join(storage.path, "inactive-" + previous);
        if (lstatSync(aside, { throwIfNoEntry: false })) throw new DriveError("Previous Drive folder already stored.");
        renameSync(target, aside);
      }
      if (lstatSync(parked, { throwIfNoEntry: false })?.isDirectory() && !lstatSync(target, { throwIfNoEntry: false }))
        renameSync(parked, target);
    } finally {
      parent.close();
    }
  } finally {
    storage.close();
  }
}

const privateUnavailable = "The Private Drive is available only in your own private workspace of a personal project.";

export class CloudDrive {
  private machine?: DriveMachine;
  private primary?: string;
  private personal?: string;
  private previousPrivate?: string;
  private identity?: string;
  private timer?: NodeJS.Timeout;
  private controller = new AbortController();
  private opening?: Promise<void>;
  private refreshing?: Promise<void>;
  private ended = false;
  private since?: number;
  private refusals = 0;
  private nextRequest = 0;
  private serverDelay = 0;
  private refreshNeeded = false;
  private primaryRemoved = false;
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
    if (!this.ended)
      this.timer = setTimeout(() => this.start(), Math.max(ms, this.nextRequest - performance.now())).unref();
  }
  start() {
    if (this.ended || this.refreshing) return;
    if (performance.now() < this.nextRequest) return this.schedule(0);
    clearTimeout(this.timer);
    this.nextRequest = performance.now() + 30000;
    this.refreshNeeded = false;
    this.refreshing = this.open()
      .catch((error: unknown) => {
        const status = z.object({ status: z.number() }).safeParse(error).data?.status;
        const busy = status === 429 || (status !== undefined && status >= 500);
        this.serverDelay = busy ? Math.min(600000, this.serverDelay * 2 || 60000) : 0;
        this.nextRequest = performance.now() + (this.serverDelay || 60000);
        this.schedule(0);
      })
      .finally(() => {
        this.refreshing = undefined;
        if (this.refreshNeeded) this.schedule(0);
      });
  }
  private async disconnect() {
    const old = this.machine;
    this.machine = undefined;
    this.opening = undefined;
    await old?.stop();
  }
  private async open() {
    const { binding, scope } = this;
    const raw = await this.issue(binding, this.controller.signal);
    if (this.ended) return;
    this.serverDelay = 0;
    const refused =
      raw === null
        ? 403
        : z.object({ refused: z.union([z.literal(401), z.literal(403), z.literal(404)]) }).safeParse(raw).data?.refused;
    if (refused) {
      if (!this.refusals) this.log?.("[drive] ticket refused (" + refused + ")");
      this.nextRequest = performance.now() + ([2000, 5000, 15000, 60000][this.refusals++] ?? 600000);
      await this.disconnect();
      this.schedule(0);
      return;
    }
    const { origin, ticket, drives } = reply.parse(raw);
    const received = performance.now();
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
    const identity = JSON.stringify([
      origin,
      project.id,
      binding.private && drives.find((d) => d.kind === "private")?.id,
    ]);
    if (this.machine && identity !== this.identity) {
      await this.disconnect();
      if (this.ended) return;
    }
    if (this.machine) {
      this.primaryRemoved = false;
      this.personal = binding.private ? drives.find((d) => d.kind === "private")?.id : undefined;
      await this.machine.renew(ticket);
    } else {
      await exclude(scope, binding.private ? [".context/drive", ".context/drive-private"] : [".context/drive"]);
      if (this.ended) return;
      const directory = join(dirname(this.directory), "drive", scope.workspace.id);
      for (const folder of folders)
        await switchFolder(
          directory,
          folder.root,
          folder.drive === project.id ? this.primary : this.previousPrivate,
          folder.drive,
        );
      if (this.ended) return;
      this.identity = identity;
      this.primaryRemoved = false;
      this.primary = project.id;
      this.personal = binding.private ? drives.find((d) => d.kind === "private")?.id : undefined;
      if (this.personal) this.previousPrivate = this.personal;
      const machine: DriveMachine = new DriveMachine({
        directory,
        origin,
        ticket,
        folders,
        report: (id, reason, retryMs) => {
          if (this.ended || this.machine !== machine) return;
          if (reason === "replaced") {
            this.ended = true;
            clearTimeout(this.timer);
            void this.disconnect();
          } else if (reason === "removed" || reason === "expired") {
            // The room has already stopped that replica. Other grants on
            // this ticket can still be live until the next issuance.
            if (id === this.primary) this.primaryRemoved = true;
            if (id === this.personal) this.personal = undefined;
            // A removed replica is stopped. An expired one keeps its
            // journal and retry history and can accept the next ticket.
            if (reason === "removed") this.identity = undefined;
            else if (retryMs === 0) {
              // Sleep can leave the monotonic startup guard in the future.
              if (this.refreshing) return;
              if (!this.serverDelay) this.nextRequest = 0;
            } else this.nextRequest = Math.max(this.nextRequest, performance.now() + (retryMs ?? 0));
            this.refreshNeeded = true;
            this.schedule(0);
          } else this.log?.("[drive] " + reason);
        },
      });
      // Network retries belong to the machine. Configuration and startup
      // must not wait for the inventory or an unavailable room.
      this.machine = machine;
      this.opening = machine.start().catch(() => {});
    }
    this.refusals = 0;
    this.schedule(received + 3590000 - performance.now());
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
    return !!this.machine && !this.ended && !this.primaryRemoved;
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
    if (this.ended || this.refusals || this.primaryRemoved) return "";
    const has = (name: string) => this.machine!.has(this.primary!, name);
    const known = this.machine?.openingKnown(this.primary!);
    const intro = driveGuide(known ? has("memory.md") : undefined, !!known && has("agents.md"), true).replaceAll(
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
