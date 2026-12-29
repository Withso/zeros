import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
export function workerd() {
  let cpu = 0,
    rss = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8").split(" ");
      if (stat[1] !== "(workerd)" || Number(stat[3]) !== process.pid) continue;
      cpu += ((Number(stat[13]) + Number(stat[14])) * 1000) / ticks;
      const status = readFileSync("/proc/" + pid + "/status", "utf8");
      rss += Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
    } catch {
      /* Process exited. */
    }
  }
  return { cpu, rss: Math.round(rss / 1024) };
}
