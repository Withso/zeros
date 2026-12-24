import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const chatIds = Array.from({ length: 10 }, (_, i) => `chat-mac-speed-${i}`);
export const entries = index => index === 1 ? 2500 : 60;
export const marker = index => `Fixture-${index}-row-${entries(index)}`;
export const workspace = "ws_123abc-main";
export const projectId = repo => "repo-" + createHash("sha256").update(repo).digest("hex").slice(0, 12);

export function navigation(repo) {
  const landing = chatIds[0];
  return {
    "zeros-chats-v1": chatIds.map((id, i) => ({ id, folder: repo, kind: "chat", agentId: "claude", title: "Chat " + i,
      createdAt: 1700000000000 + i * 10000, updatedAt: 1700000000000 + i * 10000 + entries(i), sessionId: "fixture-" + i })),
    "zeros-active-chat-id": landing,
    "zeros-projects-v1": [{ id: projectId(repo), name: "Notes", repoRoot: repo, repoSlug: "notes", originUrl: null,
      addedAt: 1700000000000, isGitRepository: true }],
    "zeros:ui-state:v1": { activePage: "workspace", activeChatId: landing, lastWorkspaceFolder: repo,
      lastWorkspaceByRepoRoot: { [repo]: repo }, activeChatByFolder: { [repo]: landing } },
  };
}

// Run with that checkout's Bun imports. Templates are made oldest first and are never opened by a measured engine.
async function prepare() {
  const [templates, repo] = process.argv.slice(2);
  const load = file => import(pathToFileURL(join(process.cwd(), "apps/desktop/src/engine/db", file)).href);
  const { MIGRATIONS, latestSchemaVersion, runMigrations } = await load("migrations.ts");
  const schema = latestSchemaVersion();
  const hash = createHash("sha256").update(JSON.stringify(MIGRATIONS)).digest("hex");
  const file = join(templates, hash + ".db");
  if (!existsSync(file)) {
    const { openSqlite } = await load("sqlite.ts");
    const db = openSqlite(file);
    try {
      runMigrations(db);
      db.transaction(() => {
        db.prepare("INSERT INTO repos (id, canonical_id, name, root_path, repo_slug) VALUES (?, ?, 'Notes', ?, 'notes')")
          .run(projectId(repo), "01000000-0000-4000-8000-000000000001", repo);
        db.prepare(`INSERT INTO workspaces (id, canonical_id, repo_slug, repo_root, base_branch, status, created_at,
          branch, path, organization_id, placement, title) VALUES (?, ?, 'notes', ?, 'main', 'in-progress', 1700000000000,
          'main', ?, NULL, 'local', 'Notes')`).run(workspace, "01000000-0000-4000-8000-000000000002", repo, repo);
        const chat = db.prepare(`INSERT INTO chats (id, folder, workspace_id, kind, title, agent_id, session_id, created_at, updated_at)
          VALUES (?, ?, ?, 'chat', ?, 'claude', ?, ?, ?)`);
        const message = db.prepare(`INSERT INTO chat_messages (chat_id, msg_id, ord, kind, payload, content, created_at, rev)
          VALUES (?, ?, ?, 'text', ?, ?, ?, ?)`);
        let rev = 100;
        for (const [index, chatId] of chatIds.entries()) {
          const at = 1700000000000 + index * 10000;
          chat.run(chatId, repo, workspace, "Chat " + index, "fixture-" + index, at, at + entries(index));
          for (let n = 1; n <= entries(index); n++) {
            const id = chatId + "-" + n;
            const role = n % 2 ? "user" : "agent";
            const text = `Fixture-${index}-row-${n} ` + (role === "user" ? "Summarize this note." :
              "A synthetic note for the Local speed comparison. ".repeat(5));
            const row = { id, kind: "text", role, text, createdAt: at + n, turnId: chatId + "-" + (n % 2 ? n : n - 1) };
            message.run(chatId, id, n, JSON.stringify(row), text, at + n, ++rev);
          }
        }
        db.prepare("UPDATE sync_meta SET next_rev = ? WHERE id = 0").run(rev + 1);
      })();
      const counts = db.prepare("SELECT chat_id, count(*) AS n FROM chat_messages GROUP BY chat_id ORDER BY chat_id").all();
      if (counts.length !== 10 || counts.some((row, i) => row.chat_id !== chatIds[i] || row.n !== entries(i)))
        throw new Error("Unexpected history");
    } finally { db.close(); }
  }
  process.stdout.write(JSON.stringify({ schema, hash }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await prepare();
