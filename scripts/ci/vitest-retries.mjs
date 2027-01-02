import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { recordRetry } from "./test-retries.mjs";

export default class RetryReporter {
  onTestCaseResult(test) {
    if (test.options.fails || !test.diagnostic()?.retryCount) return;
    const { state, errors } = test.result();
    // The installed host harness suppresses child output. Only closed
    // diagnostics cross that boundary, never a child assertion or stack.
    if (process.env.ZEROS_SHARED_RUN) {
      const kind = errors?.[0]?.name === "AssertionError" ? "assertion failed" : "host check failed";
      writeFileSync(join(process.env.ZEROS_SHARED_RUN, "retry.json"), JSON.stringify({ state, kind }));
      return;
    }
    const file = process.env.GITHUB_WORKSPACE
      ? relative(process.env.GITHUB_WORKSPACE, test.module.moduleId).replaceAll("\\", "/")
      : test.module.relativeModuleId;
    recordRetry(`${file} > ${test.fullName}`, state === "passed", errors?.[0]?.message ?? "test failed");
  }
}
