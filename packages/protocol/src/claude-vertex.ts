export const VERTEX_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
export const VERTEX_REGION_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
/** Serves every current model. A single region such as us-east5 only has older ones. */
export const VERTEX_DEFAULT_REGION = "global";

// Google serves Claude under Anthropic's own model IDs, apart from the dated
// ones. Claude Code 2.1.356 sends the ID it is given, so Zeros has to add the date.
const datedModels = new Map([["claude-haiku-4-5", "claude-haiku-4-5@20251001"]]);

export function vertexSdkModel(model: string): string {
  const base = model.replace(/\[1m\]$/i, "");
  return (datedModels.get(base) ?? base) + model.slice(base.length);
}

export function vertexCatalogModel(model: string): string {
  return model.replace(/@\d{8}(?=(?:\[1m\])?$)/i, "");
}

/** Google's sign-in on this computer is missing, expired or revoked. */
export function isVertexCredentialError(message: string): boolean {
  return /\bGoogle Cloud credentials\b|could not load the default credentials|\binvalid_(?:grant|rapt)\b|\breauth related error\b/i.test(message);
}

/** The sign-in works, but Google refused the request: permissions, an API that
 * is off, or terms to accept for a model. Signing in again doesn't help. */
export function isVertexAccessError(message: string): boolean {
  return /\bGoogle Cloud authentication failed\b|\bPERMISSION_DENIED\b|\bcheck GCP IAM permissions\b/i.test(message);
}

export function isVertexModelMissing(message: string): boolean {
  return /\bnot available on your vertex deployment\b|\bPublisher Model\b[^\n]{0,512}\bnot found\b/i.test(message);
}
