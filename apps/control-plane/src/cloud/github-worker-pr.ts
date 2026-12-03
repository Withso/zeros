/** Record the PR a worker's agent reported creating: the control plane's own lookup (`gh.prSync`) selects and records
 * the branch's PR, as for a desktop. The report names no PR; it only prompts this lookup. */
export async function recordWorkerPullRequest(
  execute: (workspaceId: string, userId: string, value: unknown) => Promise<{ result?: unknown }>,
  input: { workspaceId: string; userId: string; repository?: string },
): Promise<{ prNumber: number | null }> {
  const reply = await execute(input.workspaceId, input.userId, { op: "gh.prSync", params: {},
    ...(input.repository ? { repository: input.repository } : {}) });
  const number = (reply.result as { number?: unknown } | null | undefined)?.number;
  return { prNumber: typeof number === "number" ? number : null };
}
