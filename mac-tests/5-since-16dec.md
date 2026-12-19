# 5. Everything merged 16–17 Dec (PRs 2398–2447)

Run this after files 1–4. Use `pnpm electron:local` for parts A–D and `pnpm electron:alpha` for parts E–H. For the Alpha parts, wait until GitHub's "Release Alpha" run for `e00c28e5c` (or later) has finished. The control plane must have migrations 0326–0329 before the desktop features in E–H work.
The safety rules in README.md still apply: scratch repos only, This computer or Myself only, ask Arun before any sign-in.

## A. Composer and chat (electron:local; PRs 2421, 2425, 2433, 2440, 2407)
1. The composer's Tools button is an icon only (four squares with a plus), with no word and no count. The same icon is used for Customize in the sidebar, the tab and the command palette.
2. Open the Tools popover in a chat in `alpha-repo`. It lists the chat's MCP servers with their status, and a server not yet started reads "Starts on first use". A server turned off for `alpha-repo` (file 1 B) shows as off for this repository.
3. With two servers of the same name, each is labelled by owner. `electron:local` has no account, so there are no Myself servers there: run this in `electron:alpha` with a This computer Linear and a Myself Linear, which read "Linear · This computer" and "Linear" with the owner word "yours".

## B. Drawer (electron:local; PRs 2412, 2434, 2439, 2443, 2447)
1. Add a new http server that isn't running yet (`http://127.0.0.1:8799/mcp`). Before it connects, the drawer shows Repositories (Used in) and **no Tools card**.
2. Start the fixture on 8799 and press Check connection. The steps read Details saved, Server reached, MCP connection, Load tools. The Tools card appears. Quit and reopen the app: the drawer still shows that last check.
3. If a check finds the server needs sign-in (an OAuth server saved without oauth, such as Linear's URL added as a plain URL), the drawer offers Sign in.
4. Edit > Change logo (in the Edit form; the drawer's ⋯ menu has no logo item): pick an image. The row and the drawer use it, and it survives a restart.
5. A command server (`node fixture.mjs`) shows both a Repositories card and a Command card, and no Tools card until a chat starts it.

## C. Logs hardening (electron:local; PR 2444, 2401)
1. A server that has printed nothing yet has no ⋯ > Open logs. Once it prints a line, Open logs appears the next time Customize is focused.
2. Make the fixture print 2,000 lines quickly. Then `wc -c` the file that Open logs reveals. It stays at or under 256 KB, and it ends with the newest line.
3. A routed command server's start failure (a command that exits) shows its output in the drawer, just as a direct one does.

## D. Skills (electron:local; PRs 2399, 2410)
1. In `~/.zeros/skills/broken/SKILL.md`, misspell `description:` as `descripton:`. The skill appears under Needs attention as "Line 3: “description” is missing." Its drawer shows a yellow "SKILL.md needs a fix" with Reload, Open file and Edit here, not a red error. Agents still list the skill.
2. Make the file unreadable as YAML (an unclosed quote in the front matter): this time it is a red "SKILL.md can’t be read".
3. A skill in `~/.claude/skills/` shows under Found in other tools. Its drawer has no Use switch, and its Source reads "Found in Claude Code".
4. `alpha-repo/.zeros/skills/x/SKILL.md` appears in the `alpha-repo` view as "From Zeros · .zeros/skills".

## E. Members' stricter tool rules (electron:alpha; PRs 2417–2419). Needs a member test account
1. As an admin, share a test server with Read-only = Allow and Can make changes = Ask.
2. As a member, the drawer's Tools card says "Admins set the most it can do. You can make it stricter." Read-only offers Off / Ask / Allow. Can make changes offers only Off / Ask, with "Admins allow Ask at most".
3. The member sets Read-only to Ask. A Local chat and a cloud chat both ask before a read-only tool runs, for that member only.
If no member account exists, mark the part Couldn't run.

## F. Where a Zeros server works, and New repositories (electron:alpha; PRs 2420, 2424, 2428)
1. A Myself server's drawer shows its status per place (this computer and cloud) when the two differ.
2. Used in > New repositories: turned off, a repository added afterwards doesn't get the server; turned on, it does.
3. Share a Myself server that has a Used in exception: the shared copy keeps the same exception.

## G. Cloud chats (electron:alpha; PRs 2398, 2404, 2405, 2406, 2423, 2446)
1. Start a turn in a cloud chat that uses a Myself OAuth server, then sign out of it (or revoke it at the provider) while the turn runs, and have the agent call it: toast "<name> needs you to sign in again. The chat waits for it." with Sign in, and the chat waits. Sign in from the toast, and the call then goes through without a new message. Signing out before the turn instead fails at connect with an inline note (by design). Ask cards (a tool set to Ask) name the account, "· as ada@acme.example".
2. Remove a Myself server and ask a cloud chat to call it: the toast offers Add back.
3. A server that asks for form input (elicitation) shows the form in the chat's question card.
4. Open logs on a Zeros server that a cloud chat used shows its cloud output. Only servers the worker runs (a command or listen_url server) have output, and the cloud workspace must be connected; an HTTP server shows nothing.

## H. Accounts and grants (electron:alpha; PRs 2403, 2411)
1. With two accounts on a server, set Use for repositories on the second account, then remove the server and Undo: the repository goes back to the second account. Removing an account itself has no Undo.
2. The accounts rows, the ⋯ menu and the popover match the drawer pictures in Customize (names, Default badge, Make default).

Report each step as Pass / Fail / Couldn't run with one line, as README.md says.
