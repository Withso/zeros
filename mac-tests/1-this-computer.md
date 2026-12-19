# 1. This computer (pnpm electron:local)

Setup: `mkdir -p ~/zeros-mac-tests && cd ~/zeros-mac-tests`; create repos `alpha-repo` and `beta-repo` (`git init`, one commit each), and a worktree of `alpha-repo` (`git -C alpha-repo worktree add ../alpha-wt`). Copy the fixture server from `4-gateway.md` step 0.3 and start `node fixture.mjs http 8765`.
Find the instance: after the first launch, `ls ~/.zeros-local/instances/` and `ls -d ~/Library/Application\ Support/com.zeros.local*`; `ZDB=<that folder>/zeros.db`. Check `sqlite3 "$ZDB" "SELECT key,value FROM settings WHERE key LIKE 'mcp_%'"` shows the local MCP store on.

## A. One-time move notices (D11, D60, D63; PR 2344). Needs a fresh instance
Before the instance's first launch (or after quitting and deleting only that instance's folder), write `~/.zeros-local/instances/<slug>/settings.toml` with two `[[mcp.servers]]` (one http to `http://127.0.0.1:8765/mcp`, one stdio `node fixture.mjs`). For D60, give `alpha-wt/.zeros/settings.toml` a server turned on only in the worktree. For D63, put a server named `fixture` in `beta-repo/.zeros/settings.toml` and also a This computer server named `fixture` (see `apps/desktop/src/engine/settings/__tests__/settings-notices.test.ts` and `repo-adoption.test.ts` for exact shapes).
1. First launch: one toast "Moved 2 servers from settings.toml to This computer". It does not show again after a restart.
2. Open `alpha-repo`: one toast "Worktree-only on/off choices now apply to the whole repository", naming the server and the repository. Once only.
3. D63 clash: toast "Removed the moved fixture" with Undo. Undo brings it back as `fixture-2`. Restart: no toast again.

## B. Used in for one repository (D45, D85; PR 2345)
1. Customize > MCP > This computer: add the http fixture for every repository.
2. Open the `alpha-repo` view: the row has a switch. Turn it off: toast "<name> is off in alpha-repo." with Undo; the row reads "Myself · off in this repository" (drawer: "Off in this repository").
3. In a chat in `alpha-repo` the agent does not list the fixture's tools; in `beta-repo` it does; in `alpha-wt` (same repository) it does not.
4. Drawer > Used in lists the repositories on this Mac with the right on/off. Undo restores.

## C. Couldn't start and logs (PR 2366, 2352)
1. Add a command server with a command that exits (`node -e "console.error('boom'); process.exit(3)"`). Start a chat that uses it.
2. The row reads "Couldn’t start". The drawer's status card shows `$ <command>` and the last lines including `boom` and exit code 3. ⋯ > Open logs reveals a file under the data folder's `logs/mcp/` (mode 600). Put a fake secret in the server's env, print it from the command, and confirm the log shows it masked.
3. Fix the command (`node fixture.mjs`), Retry: the failure clears and steps read Details saved, Server reached, MCP connection, Load tools.

## D. Sign-in edges (D33, D34, D35, expired; PR 2368, 2352)
Needs a real OAuth MCP server; Linear (`https://mcp.linear.app/mcp`) works. Ask Arun to approve the browser sign-in.
1. Add it to This computer. During sign-in the drawer shows the steps with "Connecting". The browser page reads "Signed in to Linear. You can close this tab. Zeros has updated." and Zeros updates by itself.
2. Revoke the app at the provider (or delete its token in the vault for that server only), then use it: the row reads "Sign-in expired" with Sign in again.
3. Sign out (its only account): inline "This is Linear’s only account. Agents lose its tools until you sign in again." with Cancel / Sign out.
4. "Needs a client identity": if a server without dynamic registration is at hand, Fix opens Advanced client identity in place with a Callback URL and Copy. Otherwise mark Couldn't run.

## E. Several accounts (PR 2382)
1. In Linear's drawer: Add account, sign in with a second account (ask Arun; skip if he has one only). Both show; one has Default.
2. ⋯ > Make default, Rename, Use for repositories… (pick `beta-repo`). A chat in `beta-repo` uses that account (ask the agent who it is); `alpha-repo` uses the Default.
3. Remove the only remaining account: inline confirm. Known gap to note: right after a second account signs in, the success message may show while status still shows the Default.

## F. Toasts above the composer (B17; PR 2362)
Notices are kept once per chat and server, whatever the reason: use a new chat (or a server not used yet in that chat) for each step.
1. In a chat, have the agent call a tool on the fixture, then stop the fixture (`kill`) and call again: one toast above the composer, centred in the chat column, "<name> didn’t respond. The agent continued without it." with Retry. ("… is unavailable right now" is what the gateway tells the agent, not the toast.) A second failure in the same chat shows no second toast. Retry on a server no gateway fronts (a routed or command server) opens Customize.
2. Signing out of Linear in its drawer takes its tools away from the agent ("Agents lose its tools until you sign in again."), so asking the agent to use it shows no toast: that is by design. To see the sign-in toast, open a chat that has Linear's tools, revoke the token at Linear (as in D.2) while the chat stays open, then have the agent call it: toast "Linear needs you to sign in. The agent continued without it." with Sign in. Opening the chat later does not toast again.
3. Remove the fixture server, ask the agent to call it in a new chat: toast "<name> was removed in Customize, so the agent can’t use it here." with Add back; Add back restores it ("added back — New turns can use it.").
4. Opening a chat never toasts by itself.
