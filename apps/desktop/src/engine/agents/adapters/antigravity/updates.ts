import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { antigravityApiKeyDir } from "./launch";

const planInput = z.object({
  Path: z.string(),
  Content: z.string().optional(),
  ArtifactMetadata: z.object({ UserFacing: z.literal(true) }),
});
const childRole = z.object({ Role: z.string().min(1) });

export function enrichAntigravityUpdate(
  update: Record<string, unknown>,
  nativeSessionId: string,
  home = homedir(),
): void {
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  )
    return;
  if (update.name === "invoke_subagent") {
    update.kind = "subagent";
    const input = childRole.safeParse(update.rawInput);
    if (input.success) update.title = input.data.Role;
    return;
  }

  if (
    update.name !== "write_file" ||
    update.status !== "completed" ||
    !z.string().uuid().safeParse(nativeSessionId).success
  )
    return;
  const input = planInput.safeParse(update.rawInput);
  if (!input.success) return;
  const path = input.data.Path;
  const suffix = join(
    "antigravity-cli",
    "brain",
    nativeSessionId,
    "implementation_plan.md",
  );
  if (
    path !== join(home, ".gemini", suffix) &&
    path !== join(antigravityApiKeyDir(), suffix)
  )
    return;

  // Preserve the provider's diff. The read-only review uses bytes from the
  // completed write and never grants filesystem authority outside the checkout.
  const content: unknown[] = Array.isArray(update.content)
    ? update.content
    : [];
  const diff = content.find(
    (item) =>
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "diff" &&
      "path" in item &&
      item.path === path,
  );
  const text =
    diff && typeof diff === "object" && "newText" in diff
      ? diff.newText
      : input.data.Content;
  if (typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024) return;
  update.content = [
    ...content,
    {
      type: "content",
      content: {
        type: "resource",
        resource: {
          uri: pathToFileURL(path).href,
          mimeType: "text/markdown",
          text,
        },
      },
    },
  ];
}
