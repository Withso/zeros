import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { z } from "zod";

import { spawnStdioAgent, type SpawnStdioAgentOptions } from "../shared/stdio-process";
import { antigravitySupportsUsage } from "./runtime";

export const USAGE_TIMEOUT_MS = 30_000;
export const USAGE_MAX_STDOUT_BYTES = 256 * 1024;
const USAGE_UNAVAILABLE = "Usage limits unavailable";

const usage = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({
        name: z.string(),
        buckets: z.array(z.object({
          name: z.string(),
          remaining_fraction: z.number().min(0).max(1),
          reset_time: z.string().nullish(),
        })),
      })),
    }),
  }),
});

export function parseAntigravityUsage(output: string) {
  return usage.parse(JSON.parse(output)).command.data.groups.flatMap(group =>
    group.buckets.map(bucket => {
      const resetsAt = Date.parse(bucket.reset_time ?? "");
      return {
        label: [group.name, bucket.name].filter(Boolean).join(" · "),
        usedPercent: Math.round(100 * (1 - bucket.remaining_fraction)),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      };
    }),
  );
}

async function collectUsageOutput(child: ChildProcess): Promise<string> {
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout) throw new Error(USAGE_UNAVAILABLE);

  const cancelled = new AbortController();
  const cancel = () => cancelled.abort();
  const closed = once(child, "close", { signal: cancelled.signal });
  const timer = setTimeout(cancel, USAGE_TIMEOUT_MS);
  const chunks: Buffer[] = [];
  let size = 0;

  try {
    stdin.on("error", cancel);
    stderr?.on("error", cancel).resume();
    stdout.on("error", cancel).on("data", (chunk: Buffer) => {
      if (cancelled.signal.aborted) return;
      size += chunk.length;
      if (size > USAGE_MAX_STDOUT_BYTES) cancel();
      else chunks.push(chunk);
    });
    stdin.end();

    const [code] = await closed;
    if (code !== 0 || cancelled.signal.aborted) throw new Error(USAGE_UNAVAILABLE);
    return Buffer.concat(chunks, size).toString("utf8");
  } finally {
    clearTimeout(timer);
  }
}

export async function readAntigravityUsage(
  { version, ...opts }: Omit<SpawnStdioAgentOptions, "args"> & { version: string },
) {
  // Older CLIs can interpret an unrecognized subcommand as a prompt.
  if (!antigravitySupportsUsage(version)) throw new Error(USAGE_UNAVAILABLE);

  try {
    const proc = spawnStdioAgent({ ...opts, args: ["usage", "--json"] });
    try {
      return parseAntigravityUsage(await collectUsageOutput(proc.child));
    } finally {
      await proc.stop();
    }
  } catch {
    throw new Error(USAGE_UNAVAILABLE);
  }
}
