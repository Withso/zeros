import reasons from "./native-reasons.json" with { type: "json" };
import steps from "./native-steps.json" with { type: "json" };

export function checked(result, json = true) {
  if (!json && result.status === 0) return result.stdout.trim();
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* Launch failures can precede the guest summary. */ }
  if (result.status === 0 && data?.ok === true) return data;
  const error = new Error("Native check failed");
  error.exitCode = result.status;
  if (steps.includes(data?.step)) error.lastStep = data.step;
  if (reasons.includes(data?.reason)) error.reason = data.reason;
  throw error;
}

// A cleanup failure must not replace the original failure. Child output can include private paths or session data.
export function failed(report, error) {
  report.ok = false;
  if (report.step === "arguments" || "exitCode" in report) return;
  report.exitCode = Number.isInteger(error.exitCode) ? error.exitCode : null;
  if (reasons.includes(error.reason)) report.reason = error.reason;
  report.lastStep = error.lastStep ?? (report.step === "complete" ? "cleanup" : report.step);
}
