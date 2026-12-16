# 2. Organization and Myself (pnpm electron:alpha)

Ask Arun to sign in to the dev app. Use a test organization if he has one, else only Myself plus his own organization in read-only ways (no new servers in a real team's list).
Have one This computer server (the http fixture from file 1) and one Myself server (Linear) in place.

## A. Organization Local chats keep This computer servers (D91, D41, D38; PR 2341)
In a Local workspace that the organization owns (a scratch repo under `~/zeros-mac-tests`, added under the organization):
1. Online: the agent lists both the This computer fixture and the Myself/organization servers.
2. Control plane unreachable: ask Arun before turning Wi-Fi off (Conductor loses its connection too, so write the steps down first), or block only Alpha's API host in `/etc/hosts` with his OK and undo it right after. Start a new chat: it starts, and the This computer fixture works; Zeros servers are missing. No error stops the chat.
3. Signed out of the dev app: new chat in that workspace starts with the This computer fixture.
4. Back online / signed in: a new chat gets both again.

## B. Zeros sign-out and accounts (PR 2352, 2381, 2382)
1. Myself > Linear drawer: Sign out of your own sign-in (inline confirm if it's the only account). The server stays listed with Sign in.
2. Add account, Make default, Use for repositories, Rename, Remove: as file 1 E, through the control plane. A running cloud chat keeps the account it started with after Make default.
3. As an organization member (if a member test account exists): you see and manage only your own accounts.

## C. Cloud chat toasts (PR 2362)
1. In a cloud chat, make a Myself server fail (sign out of it), ask the agent to use it: one toast above the composer with Sign in, opening Customize.
2. Known gap: removed servers give no Add back in cloud chats. Note what shows.

## D. Notices and role rules quick look (PR 2338, 2364)
1. An admin sees their own Use row only when off; members see Used in read-only.
2. Drawer Source shows who added the server and when; a removed server shows who removed it.
