import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

function clean(value, limit) {
  return stripVTControlCharacters(String(value)).replace(/[\p{C}\s]+/gu, " ").trim()
    .replaceAll("@", "＠").replaceAll("`", "ʼ").replaceAll("|", "¦").replaceAll("[", "［").replaceAll("]", "］").slice(0, limit);
}

export function recordRetry(test, passed, first) {
  const name = clean(test, 500);
  if (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) {
    appendFileSync(join(process.env.RUNNER_TEMP, "test-retries.jsonl"),
      JSON.stringify({ name, outcome: passed ? "passed" : "failed" }) + "\n");
  }
  if (!passed) return;
  const message = clean(first, 240);
  console.log(`::warning::${name} passed on retry, first failure: ${message}`.replaceAll("%", "%25"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- \`${name}\` passed on retry, first failure: \`${message}\`\n`);
  }
}
