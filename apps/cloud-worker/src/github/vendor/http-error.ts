// GENERATED from apps/control-plane/src/authz.ts by apps/cloud-worker/scripts/sync-github-reads.mjs. Do not edit: change the source and
// run `node apps/cloud-worker/scripts/sync-github-reads.mjs`.
export class HttpError extends Error {
  constructor(
    public status:
      | 400
      | 401
      | 403
      | 404
      | 409
      | 410
      | 411
      | 413
      | 415
      | 422
      | 429
      | 502
      | 503,
    public code: string,
    message: string,
    /** Bounded, deliberately non-secret machine-readable recovery context. */
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
