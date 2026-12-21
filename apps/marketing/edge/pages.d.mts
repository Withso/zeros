export const DEFAULT_APP_ORIGIN: "https://app.zeros.build";
export const DEPLOYMENT_MANIFEST_PATH: "/zeros-deployment.json";
export const MARKETING_CSP: string;
export const SECURITY_HEADERS: Readonly<Record<string, string>>;
export const MARKETING_SPA_PATHS: readonly string[];
export const STATIC_EXCLUSIONS: readonly string[];
export const ROBOTS_TXT: string;

export interface AssetFetcher {
  fetch(input: Request | string): Promise<Response>;
}

export interface MarketingDeploymentManifest {
  version: 1;
  commitSha: string;
  surface: "marketing";
}

export function normalizeMarketingPath(pathname: string): string;
export function isAppOnlyPath(pathname: string): boolean;
export function appOrigin(raw: string | undefined): string;
export function withSecurityHeaders(response: Response): Response;
export function handleMarketingRequest(
  request: Request,
  options: { assets: AssetFetcher; appOrigin?: string },
): Promise<Response>;
export function pagesRoutes(): { version: 1; include: string[]; exclude: string[] };
export function pagesHeaders(): string;
export function createDeploymentManifest(commitSha: string): MarketingDeploymentManifest;
