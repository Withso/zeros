export interface PreviewEnv {
  ZEROS_PREVIEW_LEASE?: string;
  APP_ORIGIN?: string;
}

export declare const PREVIEW_LEASE_HEADER: "X-Zeros-Preview-Lease";
export declare function previewLease(env: PreviewEnv | undefined): string | null;
export declare function withPreviewLease(
  env: PreviewEnv,
  headers: HeadersInit | undefined,
): HeadersInit | undefined;
export declare function publicOrigin(request: Request, env: PreviewEnv): string;
export declare function previewHealthResponse(
  request: Request,
  env: PreviewEnv,
): Response | null;
