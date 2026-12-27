// https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens

/** GitHub has no Checks permission for these tokens: `actions` and `statuses` are what a token can read of checks. */
const PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "read",
  workflows: "write",
  actions: "write",
  statuses: "read",
  deployments: "read",
  merge_queues: "read",
} as const;

export const CREATE_GITHUB_TOKEN_URL = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
  name: "Zeros",
  description: "Lets Zeros work with your code, issues and pull requests.",
  expires_in: "365",
  ...PERMISSIONS,
})}`;

export const GITHUB_TOKEN_HINT =
  "Create token opens GitHub with the permissions filled in. Choose the owner and repositories there.";
