import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { CHECK_LOG_MAX_BYTES, CHECK_LOG_TAIL_BYTES, checkLogTail } from "../../../../shared/check-run-log";

const stream = (chunks: Array<string | Uint8Array>) => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
};

describe("a job log's end", () => {
  it("keeps a short log whole, without its byte order mark", async () => {
    await expect(checkLogTail(stream(["﻿first\n", "second\n"]))).resolves.toEqual({ log: "first\nsecond\n", truncated: false });
    await expect(checkLogTail(null)).resolves.toEqual({ log: "", truncated: false });
  });

  it("keeps only the last lines of a long log, starting at a whole line", async () => {
    const line = (n: number) => `line ${String(n).padStart(6, "0")} ${"é".repeat(20)}\n`;
    const lines = Array.from({ length: 12_000 }, (_, n) => line(n));
    const { log, truncated } = await checkLogTail(stream(lines.map((text) => text)));
    expect(truncated).toBe(true);
    expect(new TextEncoder().encode(log!).byteLength).toBeLessThanOrEqual(CHECK_LOG_TAIL_BYTES);
    expect(log!.startsWith("line ")).toBe(true);
    expect(log!.endsWith(line(11_999))).toBe(true);
    expect(log).not.toContain("�");
  });

  it("stops reading a log past its size limit and reports it too large", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    await expect(checkLogTail(body)).resolves.toEqual({ log: null, truncated: true });
    expect(pulled).toBeLessThanOrEqual(CHECK_LOG_MAX_BYTES + 2 * chunk.byteLength);
  });

  it("matches the control plane's copy, which cloud workspaces read through", () => {
    const body = (path: string) => {
      const text = readFileSync(resolve(__dirname, path), "utf8").replace(/^export /gm, "");
      const start = text.indexOf("/** How much of a job log's end one read keeps");
      const end = text.indexOf("\n}\n", text.indexOf("async function checkLogTail("));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    expect(body("../../../../../control-plane/src/cloud/github-http.ts")).toBe(body("../../../../shared/check-run-log.ts"));
  });
});
