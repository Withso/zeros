import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import { z } from "zod";
import type { HostAccessDirectory } from "./workspace-access";

type Git = NonNullable<RemoteDirectory["members"][number]["git"]>;
export type HostGitActor = Git & { accountId: string };
const git = z.strictObject({
  githubUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  name: z.string().min(1).max(200).regex(/^[^<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).refine(value => value.trim() === value),
  email: z.email().max(320),
});

/** Personal and unenrolled hosts retain checkout authorship. A missing organization identity must never inherit it. */
export function hostGitActor(access: HostAccessDirectory | undefined, controllerId: string, repositoryId: string): HostGitActor | null | undefined {
  if (!access || access.machine?.kind === "personal") return undefined;
  const member = access.member(controllerId, repositoryId);
  if (!member || !("git" in member)) return null;
  const parsed = git.safeParse(member.git);
  return parsed.success ? { accountId: member.accountId, ...parsed.data } : null;
}

export function sameGitActor(left: HostGitActor | null | undefined, right: HostGitActor | null | undefined): boolean {
  if (!left || !right) return left === right;
  return left.accountId === right.accountId && left.githubUserId === right.githubUserId &&
    left.name === right.name && left.email === right.email;
}
