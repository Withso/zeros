/** The runtime bundle's entry points, relative to apps/cloud-worker. Shared with the packaging tests, which bundle
 * these from the staged runtime source to prove the Docker build can resolve them. */
export const WORKER_ENTRY_POINTS = Object.freeze({
  worker: "src/main.ts", "small-backup": "src/small-backup-entry.ts", "cursor-host": "src/drivers/cursor/host-entry.ts", "git-askpass": "src/credentials/askpass-entry.ts",
  "git-credential": "src/credentials/git-credential-entry.ts", gh: "src/credentials/gh-entry.ts", zeros: "src/cli/zeros-entry.ts",
});
