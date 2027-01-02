import { relative } from "node:path";
import { recordRetry } from "./test-retries.mjs";

export default class RetryReporter {
  onTestCaseResult(test) {
    if (test.options.fails || !test.diagnostic()?.retryCount) return;
    const { state, errors } = test.result();
    const file = process.env.GITHUB_WORKSPACE
      ? relative(process.env.GITHUB_WORKSPACE, test.module.moduleId).replaceAll("\\", "/")
      : test.module.relativeModuleId;
    recordRetry(`${file} > ${test.fullName}`, state === "passed", errors?.[0]?.message ?? "test failed");
  }
}
