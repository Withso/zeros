import type { z } from "zod";

import { AutomationRowSchema, AutomationRunSchema, type AutomationRow, type AutomationRun } from "@zeros/protocol/automations";

/** Read as a page reads them, so that a fixture can't drift from the contract. */
export const runOf = (patch: Partial<z.input<typeof AutomationRunSchema>> = {}): AutomationRun => {
  const at = patch.at ?? patch.startedAt ?? new Date(2027, 0, 5, 9).toISOString();
  return AutomationRunSchema.parse({
    automationId: "a",
    runId: "r",
    name: "Morning triage",
    startedBy: "schedule",
    at,
    state: "done",
    result: null,
    reason: null,
    startedAt: at,
    endedAt: null,
    place: "mac",
    project: null,
    sessionId: "s",
    workspaceId: "w",
    link: null,
    ...patch,
  });
};

export const rowOf = (id: string, patch: Partial<z.input<typeof AutomationRowSchema>> = {}): AutomationRow =>
  AutomationRowSchema.parse({
    id,
    organizationId: null,
    name: id,
    on: true,
    turnedOff: null,
    starts: "Every weekday at 9:00",
    projects: ["p"],
    place: "mac",
    agent: "claude",
    model: "claude-opus-5-6",
    effort: "high",
    nextRun: null,
    blocked: null,
    names: {},
    startsBy: ["schedule"],
    lastRun: null,
    ...patch,
  });

export const pullRequest = (number: number) => ({ kind: "pull_request", label: `#${number}` }) as const;
export const missing = (field: "projects" | "trigger" | "instructions") => ({ code: "missing", field, message: "It needs it." }) as const;
