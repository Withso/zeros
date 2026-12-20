import type * as Engine from "@zeros/design-engine/host/workspace-params";
import { GitError } from "@zeros/design-engine/git-errors";

export type { Params } from "@zeros/design-engine/host/workspace-params";

export const reqStr: typeof Engine.reqStr = (params, key) => {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) throw new GitError({ code: "VALIDATION_FAILED", message: `missing required string '${key}'` });
  return value;
};
export const reqNum: typeof Engine.reqNum = (params, key) => {
  const value = params[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new GitError({ code: "VALIDATION_FAILED", message: `missing required number '${key}'` });
  return value;
};
export const optStr: typeof Engine.optStr = (params, key) => typeof params[key] === "string" && (params[key] as string).length > 0 ? params[key] as string : undefined;
export const optNum: typeof Engine.optNum = (params, key) => typeof params[key] === "number" && Number.isFinite(params[key]) ? params[key] as number : undefined;
export const optBool: typeof Engine.optBool = (params, key) => typeof params[key] === "boolean" ? params[key] as boolean : undefined;
