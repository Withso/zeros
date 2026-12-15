// Keep in sync with the copy in apps/control-plane/src/cloud/github-api.ts, which deploys on its own and imports no
// workspace package.

/** The head commit's GitHub deployments, newest first, in the pull request's own query. */
export const DEPLOYMENTS_SELECTION = `deployments(first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{
  environment state description latestStatus{state environmentUrl description}}}`;
const DEPLOYMENTS_SHOWN = 10;
const DEPLOYMENT_TEXT_MAX = 512;
/** Commit status contexts shown as deployments rather than checks. */
export const DEPLOYMENT_CONTEXT = /deploy|pages|vercel|netlify|cloudflare|preview/i;

export type DeploymentCard = { environment: string; state: string; description: string | null; url: string | null };
export type GithubDeploymentNode = {
  environment?: unknown; state?: unknown; description?: unknown;
  latestStatus?: { state?: unknown; environmentUrl?: unknown; description?: unknown } | null | undefined;
} | null;

const deploymentText = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, DEPLOYMENT_TEXT_MAX) : null;
/** Only a web address opens from a card. */
const deploymentUrl = (value: unknown) =>
  typeof value === "string" && value.length <= 2048 && /^https?:\/\/[^\s]+$/i.test(value) ? value : null;

/** GitHub deployments (GraphQL, newest first) as deployment cards: the newest per environment, with its latest status's
 * state and address. A deployment's own state stands in until it has a status. */
export function githubDeploymentCards(nodes: readonly GithubDeploymentNode[]): DeploymentCard[] {
  const cards = new Map<string, DeploymentCard>();
  for (const node of nodes) {
    const environment = deploymentText(node?.environment);
    if (!environment || cards.has(environment)) continue;
    const status = node?.latestStatus ?? null;
    const raw = (typeof status?.state === "string" ? status.state : typeof node?.state === "string" ? node.state : "pending")
      .toLowerCase().slice(0, 32);
    const state = raw === "active" ? "success" : raw === "abandoned" || raw === "destroyed" ? "inactive" : raw;
    cards.set(environment, { environment, state, description: deploymentText(status?.description) ?? deploymentText(node?.description),
      url: deploymentUrl(status?.environmentUrl) });
    if (cards.size === DEPLOYMENTS_SHOWN) break;
  }
  return [...cards.values()];
}

/** Deployment cards from commit statuses, then the GitHub deployments that repeat none of them by name or address. */
export function mergeDeploymentCards(fromStatuses: DeploymentCard[], githubNodes: readonly GithubDeploymentNode[]): DeploymentCard[] {
  const address = (url: string | null) => url?.toLowerCase().replace(/\/+$/, "") ?? null;
  const names = new Set(fromStatuses.map(card => card.environment.toLowerCase()));
  const urls = new Set(fromStatuses.map(card => address(card.url)).filter(Boolean));
  return [...fromStatuses, ...githubDeploymentCards(githubNodes)
    .filter(card => !names.has(card.environment.toLowerCase()) && !(card.url && urls.has(address(card.url))))];
}
