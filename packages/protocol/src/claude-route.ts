import { bedrockCatalogModel, bedrockSdkModel } from "./claude-bedrock";
import { vertexCatalogModel, vertexSdkModel } from "./claude-vertex";

/** A company cloud that runs Claude in place of Anthropic. */
export type ClaudeRoute = "bedrock" | "vertex";
type RouteEnv = Record<string, string | undefined>;

export const CLAUDE_ROUTE_NAMES: Readonly<Record<ClaudeRoute, string>> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Cloud Vertex AI",
};

/** Whether Claude reads a `CLAUDE_CODE_USE_*` value as on. */
export function claudeRouteFlag(value: unknown): boolean {
  const flag = typeof value === "string" ? value.trim().toLowerCase() : value;
  return flag === "1" || flag === "true" || flag === "yes" || flag === "on" || flag === true || flag === 1;
}

/** Claude itself prefers Bedrock when both are on. */
export function claudeRoute(env: RouteEnv | undefined): ClaudeRoute | undefined {
  if (claudeRouteFlag(env?.CLAUDE_CODE_USE_BEDROCK)) return "bedrock";
  if (claudeRouteFlag(env?.CLAUDE_CODE_USE_VERTEX)) return "vertex";
}

/** The model ID the selected route expects for one of Zeros' catalog models. */
export function claudeSdkModel(model: string, env?: RouteEnv): string {
  const route = claudeRoute(env);
  return route === "bedrock" ? bedrockSdkModel(model, env!) : route === "vertex" ? vertexSdkModel(model) : model;
}

/** Back from an ID the route reported to Zeros' catalog model. */
export function claudeCatalogModel(model: string, env?: RouteEnv): string {
  const route = claudeRoute(env);
  return route === "bedrock" ? bedrockCatalogModel(model) : route === "vertex" ? vertexCatalogModel(model) : model;
}
