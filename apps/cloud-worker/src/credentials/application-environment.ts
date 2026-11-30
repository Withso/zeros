import { parseEnv } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { CloudEnvironmentMaterialSchema, type CloudEnvironmentMaterial } from "@zeros/protocol/cloud-v2-relay";
import { tagged } from "../sharing/closed-failure";

const identifiers = new Set(["id", "type", "kind", "role", "status", "state", "source", "sessionUpdate", "stopReason", "agentId", "providerId",
  "agent", "provider", "model", "fromModel", "toModel", "previousModel", "effort", "modeId", "currentModeId", "optionId", "optionIds", "requestId", "sessionId", "chatId", "msgId", "toolCallId", "nativeToolCallId",
  "parentToolId", "turnId", "userMessageId", "noticeId", "folder", "cwd", "workspaceId", "versionId", "revision", "deliveryEpoch", "beforeEpoch"]);
const protocolFields = new Set(["code", "severity", "failureKind", "phase", "costKind", "approvalKind", "availability", "scope", "axis", "permissionMode", "outcome", "mimeType", "audience",
  "inputType", "presentation", "autoResolution", "queuedDelivery", "queuedPresentation", "marker", "textMode", "delivery", "event"]);
const rawFields = new Set(["rawInput", "rawOutput"]);
const MIN_REDACTED_LINE_LENGTH = 16;

function redactionVariants(values: readonly (string | undefined)[]): string[] {
  const raw = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    raw.add(value);
    const lines = value.split(/\r\n?|\n/);
    if (lines.length < 2) continue;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_REDACTED_LINE_LENGTH) raw.add(trimmed);
    }
  }
  const variants = [...new Set([...raw].flatMap(value => {
    const json = JSON.stringify(value).slice(1, -1);
    let uri = value;
    try { uri = encodeURIComponent(value); } catch { /* JSON also permits unpaired UTF-16 surrogates. */ }
    return [value, json, JSON.stringify(json).slice(1, -1), uri, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")];
  }))];
  if (variants.length) variants.push("[redacted]");
  return variants.sort((a, b) => b.length - a.length);
}
const redactionPattern = (variants: readonly string[]) => variants.length
  ? new RegExp(variants.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;

/** Each child receives a snapshot. Redaction retains previous values while
 * processes launched with those snapshots can still emit them. */
export class ApplicationEnvironment {
  private current: Readonly<Record<string, string>> = Object.freeze({});
  private pattern?: RegExp;
  private carry = 0;
  private variants: readonly string[] = [];
  private readonly values: string[] = [];

  constructor(material: CloudEnvironmentMaterial = { variables: {}, files: [] }) {
    this.replace(material);
  }

  get variables(): Readonly<Record<string, string>> { return this.current; }

  replace(material: CloudEnvironmentMaterial = { variables: {}, files: [] }): void {
    const checked = CloudEnvironmentMaterialSchema.safeParse(material);
    if (!checked.success) throw tagged(Object.assign(new Error("Invalid application environment."), { code: checked.error.issues[0]?.message }), "environment_invalid");
    this.protectMaterial(material);
    this.current = Object.freeze({ ...material.variables });
  }

  protectMaterial(material: CloudEnvironmentMaterial): void {
    this.protect([...Object.values(material.variables), ...material.files.flatMap(file => [file.content, ...Object.values(parseEnv(file.content))])]);
  }

  /** Worker-delivered secrets (the workspace API token) are scrubbed exactly
   * like application values. The set only grows for the life of this process. */
  protect(values: readonly (string | undefined)[]): void {
    const added = [...new Set(values.filter((value): value is string => !!value && !this.values.includes(value)))];
    if (!added.length) return;
    this.values.push(...added);
    this.rebuild();
  }

  private rebuild(): void {
    const variants = this.variants = redactionVariants(this.values);
    this.pattern = redactionPattern(variants);
    this.carry = variants.reduce((longest, value) => Math.max(longest, value.length - 1), 0);
  }

  text(value: string): string { return this.pattern ? value.replace(this.pattern, "[redacted]") : value; }

  value<T>(value: T): T { return this.sanitize(value, false); }

  private sanitize<T>(value: T, raw: boolean): T {
    if (!this.pattern) return value;
    const visit = (input: unknown, key = "", depth = 0, raw = false): unknown => {
      raw ||= rawFields.has(key);
      if (!raw && (identifiers.has(key) || protocolFields.has(key) || /(?:Id|Ids)$/.test(key)) &&
        (typeof input !== "object" || Array.isArray(input) && input.every(item => typeof item === "string"))) return input;
      if (typeof input === "string") {
        if (key === "data" || key === "payload") {
          try { const parsed = JSON.parse(input); if (parsed && typeof parsed === "object") return JSON.stringify(visit(parsed, "", depth + 1, raw)); } catch { /* Plain text. */ }
        }
        return this.text(input);
      }
      if (!input || typeof input !== "object") return input;
      if (depth > 64) return "[redacted]";
      if (Array.isArray(input)) return input.map(item => visit(item, "", depth + 1, raw));
      const object = input as Record<string, unknown>, context = object.sessionUpdate ?? object.kind ?? key;
      return Object.fromEntries(Object.entries(input).map(([name, item]) => {
        const fact = (name === "reason" && ["model_fallback", "modelFallback", "provider_binding_detached"].includes(String(context))) ||
          (["from", "to"].includes(name) && context === "mode_switch");
        return [raw ? this.text(name) : name, !raw && fact && typeof item === "string" ? item : visit(item, name, depth + 1, raw)];
      }));
    };
    return visit(value, "", 0, raw) as T;
  }

  diagnostic(value: string): string {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return JSON.stringify(this.sanitize(parsed, true));
    } catch { /* Ordinary diagnostic text. */ }
    return this.text(value);
  }

  stream(write: (text: string) => void, privateText: readonly string[] = []): { push(chunk: Buffer): void; end(truncated?: boolean): void } {
    const decoder = new StringDecoder("utf8");
    const privateVariants = redactionVariants(privateText);
    let baseline: readonly string[] | undefined, pattern: RegExp | undefined, carry = 0;
    let pending = "";
    const drain = (final: boolean) => {
      if (baseline !== this.variants) {
        baseline = this.variants;
        const combined = privateVariants.length ? [...new Set([...baseline, ...privateVariants])].sort((a, b) => b.length - a.length) : baseline;
        pattern = privateVariants.length ? redactionPattern(combined) : this.pattern;
        carry = privateVariants.length ? Math.max(this.carry, privateVariants[0]!.length - 1) : this.carry;
      }
      let boundary = final ? pending.length : Math.max(0, pending.length - carry);
      if (!boundary) return;
      let cursor = 0, output = "";
      if (pattern) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(pending)) && match.index < boundary) {
          output += pending.slice(cursor, match.index) + "[redacted]";
          cursor = match.index + match[0].length;
          boundary = Math.max(boundary, cursor);
        }
      }
      output += pending.slice(cursor, boundary);
      pending = pending.slice(boundary); write(output);
    };
    return { push: chunk => { pending += decoder.write(chunk); drain(false); }, end: truncated => {
      pending += decoder.end();
      // A byte cap can cut a secret before its match completes. Discard that
      // ambiguous suffix instead of publishing it as ordinary final output.
      drain(!truncated); pending = "";
    } };
  }
}
