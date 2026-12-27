export const VERTEX_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const VERTEX_REGION_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
/** For a connection picked in Zeros. It serves every current model; a single region only has older ones. */
export const VERTEX_DEFAULT_REGION = "global";
/** Where Claude Code itself sends requests when no region is set. */
export const VERTEX_UNSET_REGION = "us-east5";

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
  return !isVertexAccessError(message) &&
    /\bGoogle Cloud credentials\b|could not load the default credentials|\binvalid_(?:grant|rapt)\b|\breauth related error\b/i.test(message);
}

/** The sign-in works, but Google refused the request: permissions, an API that
 * is off, or terms to accept for a model. Signing in again doesn't help. */
export function isVertexAccessError(message: string): boolean {
  return /\bGoogle Cloud authentication failed\b|\bPERMISSION_DENIED\b|\bcheck GCP IAM permissions\b/i.test(message);
}

/** The project or region doesn't have the model, or nobody enabled it there. */
export function isVertexModelMissing(message: string): boolean {
  return /\bnot available on your vertex deployment\b|\bPublisher Model\b[^\n]{0,512}\bnot (?:found|servable)\b|\bnot allowed to use Publisher Model\b/i.test(message);
}

export function isVertexProjectMissing(message: string): boolean {
  return /\bNo projectId was given\b/i.test(message);
}
