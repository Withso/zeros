import { redactSensitive, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { AgentFailureError } from "../../types";
import { JsonRpcRequestError } from "../shared/jsonrpc";
import { record } from "./translate";

const LIMIT = /\b(?:quota|insufficient[_ -](?:quota|balance|credits?)|payment required|out of credits|too many requests|(?:usage|rate|token)[_ -]?limit(?:ed|[_ -]exceeded)?|resource[_ -]exhausted)\b/i;
const LIMIT_STATUS = /^(?:internal error:\s*)?(?:(?:HTTP|API error)[: ]+)?(?:402|429)\b/i;
const GENERIC = /^(?:internal error|invalid (?:params|request)|method not found|undefined|null|\[object Object\]|the provider reported an error)[.:]?$/i;

/** Error messages go into history and may be sent to another computer. Strip
 * private detail before shortening, so a cut cannot leave part of a key. */
export function acpReason(input: unknown): string {
  if (typeof input !== "string" || input.length > 64_000) return "";
  const plain = sanitizeProviderDisplayText(input)
    .replace(/^(?:internal error|invalid params|error):\s*/i, "")
    .replace(/^(?:(?:API error|HTTP)[: ]+)?[45]\d\d\b[: -]*/i, "");
  const lines: string[] = [];
  for (const line of plain.split(/[\r\n]+/)) {
    // Diagnostics following a path or credential can themselves contain spaces.
    const prose = line.replace(/\p{Cc}/gu, " ")
      .replace(/\b(?:https?|file):\/\/.*$/i, "")
      .replace(/(?:^|[\s("`'=:])(?:[a-z]:[\\/]|(?:~|\.{1,2})?[\\/]|[\w.-]+(?:\\|\/[\w.-]+[\\/]|\/[\w.-]+\.[a-z]{1,8}\b)).*$/i, "")
      .replace(/\b(?:authorization|(?:(?:x[-_])?api[-_ ]?)?key|(?:access[-_ ]?|refresh[-_ ]?|id[-_ ]?)?token|password|secret|bearer|basic)["']?\s*[:=].*$/i, "")
      .replace(/\b(?:(?:Bearer|Basic|token(?!\s+limit\b)|api[-_ ]?key)\s+|sk-|AIza|gh[pousr]_).*$/i, "")
      .replace(/\[(?:redacted|jwt|api-key|email)\].*$/i, "")
      .trim();
    const text = redactSensitive(prose).replace(/\[(?:redacted|email)\].*$/, "").trim();
    if (!text || GENERIC.test(text) || /[{}]|^\s*at\s+/.test(text)) continue;
    lines.push(text.length > 96 ? text.slice(0, 95).trimEnd() + "…" : text);
    if (lines.length === 2) break;
  }
  return lines.join("\n");
}

export function acpLimit(message: string, ...codes: unknown[]) {
  return LIMIT.test(message) || codes.some(code => code === 402 || code === 429 ||
    (typeof code === "string" && (LIMIT_STATUS.test(code) || LIMIT.test(code))));
}

export function acpRequestFailure(error: JsonRpcRequestError, agentId: string, stage: "prompt" | "loadSession" | "newSession") {
  const data = record(error.data);
  const detail = record(data.error);
  const original = error.message.slice(error.method.length + 2);
  const message = acpReason(detail.message) || acpReason(data.message) || acpReason(original);
  const limited = LIMIT_STATUS.test(original) || error.data === "quota" ||
    acpLimit(message, error.code, data.status, data.statusCode, data.code, data.type, detail.code);
  if (!message && !limited && stage !== "prompt")
    return new JsonRpcRequestError(error.method, { code: error.code, message: "The agent could not open the session." });
  return new AgentFailureError({
    agentId, stage, kind: limited ? "rate-limited" : "protocol-error",
    message: message || (stage === "prompt" ? "The agent could not complete the turn." : "The agent could not open the session."),
  });
}
