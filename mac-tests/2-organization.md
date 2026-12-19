# 2. Organization and Myself (pnpm electron:alpha)

Ask Arun to sign in to the dev app. Use a test organization if he has one, else only Myself plus his own organization in read-only ways (no new servers in a real team's list).
Have one This computer server (the http fixture from file 1) and one Myself server (Linear) in place.

## A. Organization Local chats keep This computer servers (D91, D41, D38; PR 2341)
New Local workspaces are Personal (this Mac owns them) and resolve for the organization selected in the switcher. Myself and organization servers reach their chats only when the checkout's `origin` is a GitHub repository (Customize and the engine read `git config --get remote.origin.url`, so an `insteadOf` rewrite no longer matters) and the organization's GitHub connection can reach that repository. Use a scratch repo under `~/zeros-mac-tests` cloned from a GitHub repository the organization can see:
1. Online: the agent lists both the This computer fixture and the Myself/organization servers. If GitHub can't confirm access, the chat's Tools list says "GitHub couldn't confirm your access to this repository, so this chat started with This computer's servers only. Check Settings → GitHub, then start a new chat."
2. Control plane unreachable: ask Arun before turning Wi-Fi off (Conductor loses its connection too, so write the steps down first), or block only Alpha's API host in `/etc/hosts` with his OK and undo it right after. Start a new chat: it starts, and the This computer fixture works; Zeros servers are missing. No error stops the chat.
3. Signed out of the dev app: new chat in that workspace starts with the This computer fixture.
4. Back online / signed in: a new chat gets both again.

## B. Zeros sign-out and accounts (PR 2352, 2381, 2382)
1. Myself > Linear drawer: Sign out of your own sign-in (inline confirm if it's the only account). The server stays listed with Sign in.
2. Add account, Make default, Use for repositories, Rename, Remove: as file 1 E, through the control plane. A running cloud chat keeps the account it started with after Make default.
3. As an organization member (if a member test account exists): you see and manage only your own accounts.

## C. Cloud chat toasts (PR 2362)
1. In a cloud chat, sign out of a Myself server BEFORE the turn: the server fails as the chat connects and shows only an inline note, no toast (by design). Signing out while a turn runs and the agent then calls it: toast "<name> needs you to sign in again. The chat waits for it." with Sign in.
2. Remove a Zeros server, then ask the agent in a running cloud chat to use it: toast "<name> was removed in Customize, so the agent can’t use it here." with Add back (Claude, Codex and Cursor). Add back restores it ("added back — New turns can use it."); a member sees no Add back for a server an admin removed.

## D. Notices and role rules quick look (PR 2338, 2364)
1. An admin sees their own Use row only when off; members see Used in read-only.
2. Drawer Source shows who added the server and when; a removed server shows who removed it.
