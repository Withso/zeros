/** Why this Mac's data can't be opened. The engine says it and ends; the window shows it in place of the app. */
export const DATA_PROBLEMS = ["newer", "no-space", "other"] as const;
/** `detail`: for "Copy details" and the log, without anybody's name in a path. */
export interface DataProblem { reason: (typeof DATA_PROBLEMS)[number]; detail: string }

export const DATA_PROBLEM_MESSAGE = "engine.dataProblem";

export function parseDataProblem(value: unknown): DataProblem | null {
  const { reason, detail } = (value ?? {}) as { reason?: unknown; detail?: unknown };
  return DATA_PROBLEMS.some(known => known === reason) && typeof detail === "string" ? { reason: reason as DataProblem["reason"], detail: detail.slice(0, 2000) } : null;
}
