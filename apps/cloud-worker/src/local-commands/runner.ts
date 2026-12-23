import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { LOCAL_COMMAND_LIMITS, type LocalCommandMacResult } from "@zeros/protocol/local-commands";

const KILL_GRACE_MS = 2_000, CLOSE_GRACE_MS = 500;

/** `text` within `limit` bytes of UTF-8, never ending inside a character. */
function clip(text: string, limit: number): string {
  const encoded = Buffer.from(text);
  if (encoded.length <= limit) return text;
  let end = limit;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.toString("utf8", 0, end);
}

class Stream {
  private readonly decoder = new StringDecoder("utf8");
  private readonly parts: string[] = [];
  private bytes = 0;
  cut = false;
  constructor(private readonly limit: number) {}
  take(chunk: Buffer): void { if (!this.cut) this.add(this.decoder.write(chunk)); }
  private add(text: string): void {
    // Measured as text: a byte that isn't UTF-8 takes three once decoded.
    const kept = clip(text, this.limit - this.bytes);
    this.cut = kept.length < text.length;
    this.bytes += Buffer.byteLength(kept); this.parts.push(kept);
  }
  text(redact: (text: string) => string): string {
    if (!this.cut) this.add(this.decoder.end());
    const text = redact(this.parts.join("")), kept = clip(text, this.limit);
    this.cut ||= kept.length < text.length;
    return kept;
  }
}

/** One command in a login shell, as its own process group. Output stays in memory and is never logged; `redact` takes this
 * workspace's own secrets out before it leaves. */
export async function runCommand(input: { command: string; cwd: string; timeoutMs: number }, options: { env: NodeJS.ProcessEnv; signal: AbortSignal; redact(text: string): string; streamBytes?: number }): Promise<LocalCommandMacResult> {
  const cwd = await realpath(input.cwd).then(async path => (await stat(path)).isDirectory() ? path : undefined, () => undefined).catch(() => undefined);
  if (!cwd) return { outcome: "failed", error: "cwd_not_found" };
  if (options.signal.aborted) return { outcome: "cancelled" };
  const limit = options.streamBytes ?? LOCAL_COMMAND_LIMITS.streamChars, stdout = new Stream(limit), stderr = new Stream(limit);
  return new Promise(resolve => {
    const child = spawn("/bin/bash", ["-lc", input.command], { cwd, env: { ...options.env, PWD: cwd }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let ended: "command_timed_out" | "cancelled" | undefined, killer: ReturnType<typeof setTimeout> | undefined;
    const group = (signal: NodeJS.Signals) => { if (child.pid) try { process.kill(-child.pid, signal); } catch { /* Already gone. */ } };
    const end = (reason: "command_timed_out" | "cancelled") => {
      if (ended) return;
      ended = reason; group("SIGTERM");
      killer = setTimeout(() => {
        group("SIGKILL");
        // A child that left the group can keep the output open for good. Without this its workspace would never be idle again.
        killer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, CLOSE_GRACE_MS);
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => end("command_timed_out"), input.timeoutMs), abort = () => end("cancelled");
    options.signal.addEventListener("abort", abort, { once: true });
    const finish = (result: LocalCommandMacResult) => {
      clearTimeout(timer); clearTimeout(killer); options.signal.removeEventListener("abort", abort);
      resolve(result);
    };
    child.stdout.on("data", chunk => stdout.take(chunk)); child.stderr.on("data", chunk => stderr.take(chunk));
    child.once("error", () => finish({ outcome: "failed", error: "spawn_failed", cwd }));
    child.once("close", code => {
      // The shell can leave background children in its group.
      group("SIGKILL");
      const output = { stdout: stdout.text(options.redact), stderr: stderr.text(options.redact) };
      finish({ outcome: ended ?? "completed", code: ended ? null : code, cwd, ...output,
        stdoutTruncated: stdout.cut, stderrTruncated: stderr.cut, ...(ended === "command_timed_out" ? { timedOut: true } : {}) });
    });
  });
}
