import type { DesignLintViolationWire } from "../../platform/git";

export interface DesignLintViolationGroup {
  ruleId: DesignLintViolationWire["ruleId"];
  label: string;
  count: number;
  first: DesignLintViolationWire;
}

const RULE_LABELS: Record<DesignLintViolationWire["ruleId"], string> = {
  "audit-limit": "Audit limit",
  "canvas-item-invalid": "Canvas items",
  "canvas-item-link-missing": "Missing linked files",
  "canvas-item-link-unsafe": "Unsafe link cards",
  "component-expression-invalid": "Component expressions",
  "component-invalid": "Component definition",
  "component-instance-override": "Instance overrides",
  "component-class": "Component classes",
  "component-control-shadowed": "Styles over a control",
  "component-control-unread": "Unread controls",
  "component-option-invalid": "Component controls",
  "component-undefined": "Missing component",
  "component-unregistered": "Unregistered component",
  "component-value-invalid": "Component control values",
  contrast: "Text contrast",
  "frame-class": "Frame classes",
  "frames-are-valid-html": "HTML structure",
  "layer-tree-limit": "Layer tree limit",
  "literal-token-value": "Literal token values",
  "local-refs-only": "Local references",
  "no-event-handlers": "Event handlers",
  "no-external-url": "External resources",
  "no-script": "Scripts",
  "oid-duplicate": "Duplicate layer ids",
  "oid-missing": "Missing layer ids",
  overflow: "Layout overflow",
  "render-budget": "Render budget",
  "repeated-inline-style": "Repeated inline styles",
  "repeated-markup": "Repeated markup",
  "spacing-scale": "Spacing scale",
  "unknown-token": "Unknown tokens",
  "unknown-class": "Unknown classes",
};

/** Runtime audits intentionally report one finding per affected layer. Group
 * those exact findings for presentation so a repeated rule reads as one
 * review area without discarding the underlying count or locations. */
export function groupDesignLintViolations(
  violations: readonly DesignLintViolationWire[],
): DesignLintViolationGroup[] {
  const groups = new Map<
    DesignLintViolationWire["ruleId"],
    DesignLintViolationGroup
  >();
  for (const violation of violations) {
    const current = groups.get(violation.ruleId);
    if (current) {
      current.count += 1;
      continue;
    }
    groups.set(violation.ruleId, {
      ruleId: violation.ruleId,
      // The wire's rule id is open: an engine newer than this renderer can
      // report one it has no label for.
      label: RULE_LABELS[violation.ruleId] ?? violation.ruleId,
      count: 1,
      first: violation,
    });
  }
  return [...groups.values()].sort(
    (left, right) =>
      right.count - left.count || left.label.localeCompare(right.label),
  );
}

/** The same said without words from the code, where the label has some. */
const PLAIN_LABELS: Record<string, string> = {
  contrast: "Text is hard to read",
  overflow: "Something doesn’t fit",
  "literal-token-value": "This value isn’t a token",
  "unknown-token": "This token doesn’t exist",
  "unknown-class": "This class doesn’t exist",
  "spacing-scale": "Spacing off the scale",
  "repeated-inline-style": "The same style, written many times",
  "repeated-markup": "The same part, built many times",
  "component-undefined": "Its main component is gone",
  "component-control-unread": "This control changes nothing",
  "component-control-shadowed": "A style covers a control",
  "canvas-item-link-missing": "The linked file is gone",
};

export interface DesignWarning {
  key: string;
  title: string;
  severity: DesignLintViolationWire["severity"];
  /** What is wrong, or for several places what to do about it. */
  detail: string;
  file: string;
  /** Every layer it is about, once each. */
  layers: readonly string[];
  findings: readonly DesignLintViolationWire[];
}

/** What is wrong on a page: one line for each problem of a frame, with all the
 * layers that have it. Errors first, then in the order of the frames. */
export function designPageWarnings(
  violations: readonly DesignLintViolationWire[],
  files: readonly string[],
): DesignWarning[] {
  const byFrame = designLintFindingsByFrame(violations);
  const warnings = files.flatMap((file) => {
    const byRule = new Map<string, DesignLintViolationWire[]>();
    for (const finding of byFrame.get(file) ?? []) {
      const key = `${finding.severity}:${finding.ruleId}`, same = byRule.get(key);
      if (same) same.push(finding);
      else byRule.set(key, [finding]);
    }
    return [...byRule].map(([key, findings]): DesignWarning => {
      const { ruleId, severity, message, fix } = findings[0]!;
      return { key: `${file}:${key}`, title: PLAIN_LABELS[ruleId] ?? RULE_LABELS[ruleId] ?? ruleId, severity,
        detail: findings.length > 1 && fix ? fix : message, file, findings,
        layers: [...new Set(findings.flatMap(({ oid }) => oid ?? []))] };
    });
  });
  return [...warnings.filter(({ severity }) => severity === "error"), ...warnings.filter(({ severity }) => severity !== "error")];
}

export function lintReviewBadgeLabel(
  groups: readonly DesignLintViolationGroup[],
): string {
  return `Review ${groups.length} ${groups.length === 1 ? "rule" : "rules"}`;
}

export function designLintFindingsByFrame(
  violations: readonly DesignLintViolationWire[],
): ReadonlyMap<string, DesignLintViolationWire[]> {
  const byFrame = new Map<string, DesignLintViolationWire[]>();
  for (const violation of violations) {
    const rows = byFrame.get(violation.file);
    if (rows) rows.push(violation);
    else byFrame.set(violation.file, [violation]);
  }
  return byFrame;
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function designFindingsLabel(
  violations: readonly DesignLintViolationWire[],
): string {
  const errors = violations.filter((violation) => violation.severity === "error").length;
  const warnings = violations.length - errors;
  const parts = [errors ? counted(errors, "error") : "", warnings ? counted(warnings, "warning") : ""].filter(Boolean);
  return parts.join(" and ");
}

export const designFrameLintBadgeLabel = (violations: readonly DesignLintViolationWire[]): string =>
  `${designFindingsLabel(violations)} to review`;

export function frameBlockingDesignLintErrors(
  violations: readonly DesignLintViolationWire[],
  frameFile: string | undefined,
): DesignLintViolationWire[] {
  if (!frameFile) return [];
  return violations.filter((violation) => violation.severity === "error" && violation.file === frameFile);
}

/** Name the first exact blocking location in compact button/alert copy. */
export function blockingDesignLintReason(
  violation: DesignLintViolationWire,
): string {
  return `${violation.file}:${violation.line} · ${violation.ruleId}`;
}
